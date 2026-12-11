import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Platform branches and process/path adapters used by installed runtime journeys.
const windowsBackend = [
  'shell', 'ssh', 'local_command', 'workspace', 'path_safety',
  'symphony_plus_plus/repo', 'symphony_plus_plus/cards/git',
  'symphony_plus_plus/operator_dashboard_opener', 'symphony_plus_plus/herdr_core',
  'symphony_plus_plus/github/client', 'symphony_plus_plus/github/api',
  'symphony_plus_plus/git_checkout', 'symphony_plus_plus/product_tree/repository',
  'symphony_plus_plus/work_packages/worktree_target_root',
  'symphony_plus_plus/work_packages/worktree_path',
  'symphony_plus_plus/work_packages/worktree_lifecycle',
  'symphony_plus_plus/mcp/worktree_scope', 'symphony_plus_plus/mcp/client_leases',
  'symphony_plus_plus/mcp/config', 'symphony_plus_plus/mcp/work_package_launch',
].map(name => `elixir/lib/symphony_elixir/${name}.ex`);
windowsBackend.push('elixir/lib/mix/tasks/sympp.cockpit.ex', 'elixir/lib/mix/tasks/workspace.before_remove.ex');

export function windowsJobs(event, paths = []) {
  if (event !== 'pull_request') return { runtime: true, frontend: true };
  // Both jobs consume the Node toolchain and frontend/Herdr build inputs.
  const frontend = paths.some(path => /^(\.github\/workflows\/|elixir\/assets\/|integrations\/herdr-next\/|packages\/sympp\/herdr\/)/.test(path)
    || ['elixir/mise.toml', 'package.json', 'package-lock.json', '.npmrc', '.gitattributes', '.gitmodules'].includes(path));
  const runtime = frontend || paths.some(path => /^(packages\/sympp\/|skills\/sympp\/|scripts\/|tests\/|\.e2e\/|elixir\/config\/|elixir\/rel\/|elixir\/priv\/)/.test(path)
    || windowsBackend.includes(path)
    || /\.(ps1|psm1|psd1|cmd|bat)$/i.test(path)
    || ['elixir/mix.exs', 'elixir/mix.lock', 'elixir/Makefile', 'e2e.config.ts'].includes(path));
  return { runtime, frontend };
}

function documentationPath(path) {
  return /^(?:(?:docs|elixir\/docs|packages\/sympp\/skills|skills\/sympp\/references|\.codex\/skills)\/.+\.md|skills\/sympp\/(?:SKILL|connection)\.md)$/.test(path)
    || /^docs\/.+\.(?:excalidraw|svg)$/.test(path)
    || ['AGENTS.md', 'DESIGN.md', 'PRODUCT.md', 'README.md', 'SPEC.md',
      'elixir/AGENTS.md', 'elixir/README.md', 'integrations/herdr-next/README.md',
      'packages/sympp/README.md', '.github/pull_request_template.md',
      'scripts/benchmarks/sympp-dashboard/README.md',
      'plugins/symphony-plus-plus/skills/sympp-moved/SKILL.md',
      'plugins/symphony-plus-plus-mcp/skills/sympp-moved/SKILL.md'].includes(path);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = process.env.GITHUB_EVENT_NAME;
  let range;
  if (event === 'pull_request') {
    range = `${process.env.PR_BASE_SHA}...${process.env.PR_HEAD_SHA}`;
  } else if (event === 'push' && process.env.PUSH_BEFORE_SHA && !/^0+$/.test(process.env.PUSH_BEFORE_SHA)) {
    range = `${process.env.PUSH_BEFORE_SHA}..${process.env.GITHUB_SHA}`;
  }
  // Raw entries carry both modes. With renames disabled each entry has one
  // path, so a rename out of a runtime directory includes its old path too.
  const entries = range
    ? execFileSync('git', ['diff', '--raw', '-z', '--no-renames', range, '--'], { encoding: 'utf8' }).split('\0')
    : [];
  const paths = [];
  let docsOnly = entries.length > 1;
  for (let index = 0; index < entries.length - 1; index += 2) {
    const modes = entries[index].slice(1).split(' ', 2);
    const path = entries[index + 1];
    paths.push(path);
    docsOnly &&= modes.every(mode => mode === '100644' || mode === '000000') && documentationPath(path);
  }
  const windows = docsOnly ? { runtime: false, frontend: false } : windowsJobs(event, paths);
  const result = { ...windows, docs_only: docsOnly };
  for (const [job, needed] of Object.entries(result)) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${job}=${needed}\n`);
  }
  console.log(`runtime=${result.runtime} frontend=${result.frontend} docs_only=${result.docs_only}`);
}
