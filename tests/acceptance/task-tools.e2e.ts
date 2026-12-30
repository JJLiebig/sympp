import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'e2e';
import { test } from '../support/task-tools.js';

test('demo CLI requires an explicit database and force before replacing selected data', async ({ tasks }) => {
  const missing = await tasks.run(['sympp.demo_ledger']);
  expect(missing.code).toBe(1);
  expect(missing.output).toContain('Usage: blood/bin/sympp sympp.demo_ledger --database');
  const database = join(tasks.root, "operator's ledger.sqlite3");
  const other = join(tasks.root, 'unselected.sqlite3');
  for (const path of [database, other]) {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE operator_marker(value TEXT); INSERT INTO operator_marker VALUES (\'preserve\')');
    db.close();
  }
  const original = await readFile(database);
  const untouched = await readFile(other);
  const refused = await tasks.run(['sympp.demo_ledger', '--database', database]);
  expect(refused.code).not.toBe(0);
  expect(refused.output).toContain('already exists');
  expect(await readFile(database)).toEqual(original);
  const seeded = await tasks.run(['sympp.demo_ledger', '--database', database, '--force']);
  expect(seeded.code).toBe(0);
  expect(JSON.parse(seeded.output).cockpit_hint).toContain(
    `' sympp.cockpit --database '${tasks.root}/operator'"'"'s ledger.sqlite3'`);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    expect(db.prepare('SELECT COUNT(*) AS count FROM sympp_work_requests').get()!.count).toBeGreaterThan(0);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'operator_marker'").all()).toEqual([]);
    // Preserve the raw-secret guard against actual persisted demo data and CLI output.
    for (const table of ['sympp_work_requests', 'sympp_work_packages', 'sympp_progress_events',
      'sympp_asks', 'sympp_artifacts']) {
      const text = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());
      expect(/ghp_|bearer |api_key|access_token|secret_hash/i.test(text)).toBe(false);
    }
    expect(/ghp_|bearer |api_key|access_token|secret_hash/i.test(seeded.output)).toBe(false);
  } finally { db.close(); }
  expect(await readFile(other)).toEqual(untouched);
});

test('cockpit CLI refuses public hosts and remote origins before starting a ledger', async ({ tasks }) => {
  for (const args of [
    ['--host', '0.0.0.0'],
    ['--dashboard-origin', 'http://example.com:5174'],
    ['--dashboard-origin', 'http://example.invalid\\@localhost'],
  ]) {
    const result = await tasks.run(['sympp.cockpit', '--database', join(tasks.root, 'refused.sqlite3'), ...args]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('loopback');
  }
});

test('cockpit CLI honors opener opt-in and explicit flags override the environment', async ({ tasks }) => {
  const log = join(tasks.root, 'opener.jsonl');
  const opener = join(tasks.bin, 'xdg-open');
  await writeFile(opener, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$ACCEPTANCE_OPEN_LOG"\n');
  await chmod(opener, 0o755);
  for (const [name, flags, env, opens] of [
    ['flag', ['--open-dashboard'], { SYMPP_OPEN_DASHBOARD: '0' }, true],
    ['disabled', ['--no-open-dashboard'], { SYMPP_OPEN_DASHBOARD: '1' }, false],
  ] as const) {
    await writeFile(log, '');
    const child = tasks.start(['sympp.cockpit', '--database', join(tasks.root, `${name}.sqlite3`),
      '--port', '0', '--dashboard-origin', 'http://127.0.0.1:1', ...flags], { ...env, ACCEPTANCE_OPEN_LOG: log });
    // Opening is synchronous in the task; its completion message is the barrier.
    await expect.poll(() => child.output, { timeout: 30_000 }).toContain('Dashboard browser');
    const origin = child.output.match(/sympp API bridge: (http:\/\/127\.0\.0\.1:\d+)/)![1];
    expect((await fetch(`${origin}/mcp/readiness`)).status).toBe(200);
    const urls = (await readFile(log, 'utf8')).trim();
    expect(urls).toBe(opens ? 'http://127.0.0.1:1/sympp/board' : '');
    await child.stop();
  }
});

test('workspace hook CLI scopes PR closure and tolerates provider failures', async ({ tasks }) => {
  const log = join(tasks.root, 'provider.jsonl');
  const gh = join(tasks.bin, 'gh');
  const git = join(tasks.bin, 'git');
  await writeFile(gh, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.ACCEPTANCE_HOOK_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'auth') process.exit(0);
if (args[1] === 'list') {
  console.log('101\\n102'); process.exit(0);
}
if (args[1] === 'close') process.exit(args[2] === '102' ? 17 : 0);
process.exit(99);
`);
  await writeFile(git, '#!/bin/sh\nif [ "$ACCEPTANCE_HOOK_MODE" != "blank-branch" ]; then printf "feature/acceptance\\n"; fi\n');
  await chmod(gh, 0o755);
  await chmod(git, 0o755);
  for (const mode of ['implicit', 'explicit', 'blank-branch']) {
    await writeFile(log, '');
    const args = ['workspace.before_remove', ...(mode === 'explicit' ? ['--branch', 'feature/selected'] : [])];
    const result = await tasks.run(args, { ACCEPTANCE_HOOK_MODE: mode, ACCEPTANCE_HOOK_LOG: log });
    expect(result.code).toBe(0);
    const calls = (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const closes = calls.filter((args: string[]) => args[1] === 'close');
    if (mode === 'explicit' || mode === 'implicit') {
      const branch = mode === 'explicit' ? 'feature/selected' : 'feature/acceptance';
      expect(calls.find((args: string[]) => args[1] === 'list')).toEqual([
        'pr', 'list', '--repo', 'openai/symphony', '--head', branch, '--state', 'open', '--json', 'number', '--jq', '.[].number',
      ]);
      expect(closes.map((args: string[]) => args[2])).toEqual(['101', '102']);
      expect(closes.every((args: string[]) => args[3] === '--repo' && args[4] === 'openai/symphony')).toBe(true);
      expect(result.output).toContain('Closed PR #101');
      expect(result.output).toContain('Failed to close PR #102');
    } else {
      expect(closes).toEqual([]);
      expect(calls).toEqual([]);
    }
  }
});
