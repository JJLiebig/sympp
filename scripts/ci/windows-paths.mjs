import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function windowsFrontend(event, paths = []) {
  return event !== 'pull_request' || paths.some(path => /^(\.github\/workflows\/|assets\/|integrations\/herdr-next\/|packages\/sympp\/herdr\/)/.test(path)
    || ['mise.toml', 'package.json', 'package-lock.json', '.npmrc', '.gitattributes', '.gitmodules'].includes(path));
}

export function desktopClients(event, paths = []) {
  return event !== 'pull_request' || paths.some(path =>
    /^(\.github\/workflows\/|packages\/sympp\/|skills\/sympp\/|scripts\/ci\/|tests\/support\/)/.test(path)
    || ['tests/acceptance/installed-runtime.e2e.ts', 'scripts/package-portable-skills.mjs',
      'e2e.config.ts', 'mise.toml', 'package.json', 'package-lock.json', '.npmrc', '.gitattributes'].includes(path));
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
  const result = { frontend: !docsOnly && windowsFrontend(event, paths), desktop: !docsOnly && desktopClients(event, paths), docs_only: docsOnly };
  for (const [job, needed] of Object.entries(result)) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${job}=${needed}\n`);
  }
  console.log(`frontend=${result.frontend} desktop=${result.desktop} docs_only=${result.docs_only}`);
}
