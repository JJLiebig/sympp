import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { desktopClients, windowsFrontend } from '../ci/windows-paths.mjs';

const workflow = readFileSync(new URL('../../.github/workflows/make-all.yml', import.meta.url), 'utf8');
const gate = workflow.split("node --input-type=module <<'NODE'\n")[1].split('\n          NODE')[0];

test('PR selection covers Windows consumers and leaves ordinary source/docs on Linux', () => {
  for (const path of ['docs/testing.md', 'README.md', 'blood/main.blood', 'packages/sympp/scripts/start.js']) {
    assert.equal(windowsFrontend('pull_request', [path]), false, path);
  }
  for (const path of ['assets/src/fresh/main.tsx', 'assets/package-lock.json',
    'integrations/herdr-next/install.mjs', 'packages/sympp/herdr/dist/sympp-herdr.mjs',
    'mise.toml', 'package-lock.json', '.github/workflows/make-all.yml']) {
    assert.equal(windowsFrontend('pull_request', [path]), true, path);
  }
  for (const event of ['push', 'workflow_dispatch']) {
    assert.equal(windowsFrontend(event, ['docs/testing.md']), true);
  }
});

test('desktop clients follow installed skill, host, and acceptance inputs', () => {
  for (const path of ['packages/sympp/scripts/setup-sympp.js', 'skills/sympp/scripts/start-sympp-mcp-bridge.js',
    'tests/acceptance/installed-runtime.e2e.ts', 'tests/support/installed-runtime.ts', 'mise.toml',
    'package-lock.json', '.github/workflows/make-all.yml', 'scripts/ci/windows-paths.mjs']) {
    assert.equal(desktopClients('pull_request', [path]), true, path);
  }
  assert.equal(desktopClients('pull_request', ['blood/main.blood', 'assets/src/main.tsx']), false);
  for (const event of ['push', 'workflow_dispatch']) assert.equal(desktopClients(event), true);
});

test('actual gate accepts intentional skips and refuses failed/cancelled/missing qualifications', () => {
  const jobs = ['windows-paths', 'desktop', 'blood-linux', 'windows-frontend', 'frontend', 'portable-package-check'];
  const results = Object.fromEntries(jobs.map(job => [job, { result: 'success' }]));
  const run = value => spawnSync(process.execPath, ['--input-type=module', '-e', gate], {
    env: { ...process.env, REQUIRED_RESULTS: JSON.stringify(value) }, encoding: 'utf8',
  }).status;
  for (const [docs_only, frontend, desktop, skips] of [
    ['false', 'true', 'true', []],
    ['false', undefined, undefined, []],
    ['false', 'false', 'true', ['windows-frontend']],
    ['false', 'true', 'false', ['desktop']],
    ['true', 'false', 'false', ['desktop', 'blood-linux', 'windows-frontend', 'frontend']],
  ]) {
    results['windows-paths'].outputs = { docs_only, frontend, desktop };
    for (const job of jobs) results[job].result = skips.includes(job) ? 'skipped' : 'success';
    assert.equal(run(results), 0);
    for (const job of jobs) {
      for (const status of ['skipped', 'failure', 'cancelled', undefined]) {
        const changed = { ...results, [job]: { ...results[job], result: status } };
        assert.equal(run(changed) === 0, status === 'skipped' && skips.includes(job), `${job}/${status}`);
      }
    }
  }
});

test('Git selection includes renamed-away paths and excludes base-only changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'sympp-ci-paths-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    git('config', 'user.name', 'CI test');
    git('config', 'user.email', 'ci@example.invalid');
    writeFileSync(join(root, 'package-lock.json'), 'launcher');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    git('mv', 'package-lock.json', 'README.md');
    git('commit', '-qm', 'rename launcher');
    const head = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--detach', base);
    writeFileSync(join(root, 'blood-main'), 'base');
    git('add', '.');
    git('commit', '-qm', 'base advanced');
    const output = join(root, 'output');
    const script = new URL('../ci/windows-paths.mjs', import.meta.url);
    execFileSync(process.execPath, [script.pathname], { cwd: root, env: { ...process.env,
      GITHUB_EVENT_NAME: 'pull_request', PR_BASE_SHA: git('rev-parse', 'HEAD'), PR_HEAD_SHA: head,
      GITHUB_OUTPUT: output } });
    assert.equal(readFileSync(output, 'utf8'), 'frontend=true\ndesktop=true\ndocs_only=false\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('only nonempty docs and skill text diffs qualify, and pushes always qualify', () => {
  const root = mkdtempSync(join(tmpdir(), 'sympp-ci-docs-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    git('add', path);
    git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  };
  const output = join(root, 'output');
  const script = new URL('../ci/windows-paths.mjs', import.meta.url);
  const select = env => {
    rmSync(output, { force: true });
    return spawnSync(process.execPath, [script.pathname], { cwd: root, env: {
      ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: output, ...env,
    } });
  };
  const expect = (env, expected) => {
    assert.equal(select(env).status, 0);
    const outputs = readFileSync(output, 'utf8');
    assert.match(outputs, new RegExp(`^docs_only=${expected}$`, 'm'));
    if (expected) assert.equal(outputs, 'frontend=false\ndesktop=false\ndocs_only=true\n');
  };
  try {
    git('init', '-q');
    git('config', 'user.name', 'CI test');
    git('config', 'user.email', 'ci@example.invalid');
    const base = commit('elixir/WORKFLOW.md', 'runtime config');
    commit('packages/sympp/skills/symphony-worker/SKILL.md', 'skill');
    const procedure = 'skills/sympp/references/symphony-worker/procedure.md';
    const docs = commit(procedure, 'generated procedure');
    expect({ PR_BASE_SHA: base, PR_HEAD_SHA: docs }, true);
    expect({ PR_BASE_SHA: docs, PR_HEAD_SHA: docs }, false);
    assert.notEqual(select({ PR_BASE_SHA: 'missing-base', PR_HEAD_SHA: docs }).status, 0);
    assert.throws(() => readFileSync(output), { code: 'ENOENT' });

    for (const path of ['docs/design/factory-workflow.excalidraw', 'docs/design/factory-workflow.svg',
      'scripts/benchmarks/sympp-dashboard/README.md', 'plugins/symphony-plus-plus/skills/sympp-moved/SKILL.md',
      'plugins/symphony-plus-plus-mcp/skills/sympp-moved/SKILL.md']) {
      commit(path, 'documentation');
    }
    expect({ PR_BASE_SHA: docs, PR_HEAD_SHA: git('rev-parse', 'HEAD') }, true);

    commit('elixir/WORKFLOW.md', 'changed runtime config');
    const mixed = commit('docs/testing.md', 'docs update');
    expect({ PR_BASE_SHA: docs, PR_HEAD_SHA: mixed }, false);
    expect({ GITHUB_EVENT_NAME: 'push', PUSH_BEFORE_SHA: base, GITHUB_SHA: docs }, false);

    git('update-index', '--chmod=+x', procedure);
    git('commit', '-qm', 'change executable bit');
    expect({ PR_BASE_SHA: mixed, PR_HEAD_SHA: git('rev-parse', 'HEAD') }, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
