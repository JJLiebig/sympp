import { expect } from 'e2e';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from '../support/authority.js';
import { blood, childPath } from '../support/backend.js';
import type { Client } from '../support/factory.js';
import { git, repository, workPackage } from '../support/worktree-git.js';

// The watcher runs the packaged cleanup job with external observations disabled.
const watcher = 'http://127.0.0.1:1';

async function checkout(client: Client, repo: { origin: string; checkout: string }, branch: string) {
  const id = await workPackage(client, repo.origin, branch);
  const result = await client.call('dispatch_work_package', { work_package_id: id, target_repo_root: repo.checkout });
  return result.worktree.path as string;
}

if (blood) test('startup retries archived cleanup after a failed write and a foreign checkout substitution', async ({ processes }) => {
  const { root } = processes;
  const repo = await repository(root, 'source');
  const foreign = await repository(root, 'foreign');
  const factory = processes.factory();
  const client = await factory.client();
  const failed = await checkout(client, repo, 'feature/write');
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const finish = () => chief.call('complete_work_request', { work_request_id: client.workRequest, then: 'archive' });
  await finish();
  const locked = await checkout(client, repo, 'feature/locked');
  await git(root, repo.checkout, 'worktree', 'lock', locked);
  await finish();
  const path = await checkout(client, repo, 'feature/substitution');
  await finish();
  await factory.stop();

  // Both repositories list the same path. Only the checkout on disk tells them apart.
  const saved = join(root, 'saved');
  await rename(path, saved);
  await git(root, foreign.checkout, 'worktree', 'add', '--detach', path, 'beta');
  await writeFile(join(path, 'keep'), 'foreign');
  using db = new DatabaseSync(factory.database);
  db.exec(`CREATE TRIGGER obstruct BEFORE UPDATE ON sympp_work_packages
    WHEN OLD.branch_pattern='feature/write' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  const first = processes.factory('factory', { watcher });
  await first.endpoint;
  const pending = db.prepare('SELECT worktree_path FROM sympp_worktree_cleanup_queue WHERE attempts > 0');
  await expect.poll(() => pending.all().map(row => row.worktree_path).sort()).toEqual([failed, locked, path].sort());
  await first.stop();
  expect(existsSync(join(locked, 'README.md'))).toBe(true);
  expect(existsSync(join(failed, 'README.md'))).toBe(true);
  expect(await readFile(join(path, 'keep'), 'utf8')).toBe('foreign');

  await git(root, repo.checkout, 'worktree', 'unlock', locked);
  const moved = join(root, 'other');
  await git(root, foreign.checkout, 'worktree', 'move', path, moved);
  await rename(saved, path);
  db.exec('DROP TRIGGER obstruct; UPDATE sympp_worktree_cleanup_queue SET next_attempt_at=NULL');
  await processes.factory('factory', { watcher }).endpoint;
  await expect.poll(() => db.prepare('SELECT * FROM sympp_worktree_cleanup_queue').all()).toEqual([]);
  expect(db.prepare('SELECT worktree_path FROM sympp_work_packages WHERE worktree_path IS NOT NULL').all()).toEqual([]);
  expect([failed, locked, path].filter(existsSync)).toEqual([]);
  expect(await readFile(join(moved, 'keep'), 'utf8')).toBe('foreign');
});

if (blood) test('Cargo cleanup isolates private builds from shared builds and external targets', async ({ processes }) => {
  const { root } = processes;
  const repo = await repository(root, 'source');
  const shared = join(root, 'shared');
  await mkdir(shared);
  await writeFile(join(shared, 'keep'), 'other build');
  await writeFile(join(root, 'cargo'), `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
root = Path(os.environ['TMPDIR'])
cwd = Path.cwd()
layout = (cwd / 'layout').read_text()
private = root / layout
shared = root / 'shared'
target = shared if layout == 'external' else cwd / 'target'
build = shared if layout == 'shared-build' else private
args = sys.argv[1:]
if args[0] == 'metadata':
    if 'build.build-dir="{cargo-cache-home}/build/{workspace-path-hash}"' in args:
        build = private
    for arg in args:
        if arg.startswith('build.target-dir='):
            target = json.loads(arg.split('=', 1)[1])
    print(json.dumps(dict(workspace_root=str(cwd), target_directory=str(target), build_directory=str(build))))
elif args[0] == 'clean':
    if '--target-dir' in args:
        target = Path(args[args.index('--target-dir') + 1])
    if build == shared or not target.resolve().is_relative_to(cwd):
        (shared / 'keep').unlink(missing_ok=True)
    else:
        (private / 'keep').unlink(missing_ok=True)
    sys.exit(101)
`, { mode: 0o700 });
  const factory = processes.factory('factory', { watcher, env: { PATH: childPath(root, root) } });
  const client = await factory.client();
  for (const layout of ['local', 'external', 'linked', 'shared-build']) {
    const path = await checkout(client, repo, 'feature/' + layout);
    await writeFile(join(path, 'Cargo.toml'), '[workspace]\n');
    await git(root, path, 'add', 'Cargo.toml');
    await writeFile(join(path, 'layout'), layout);
    if (layout === 'linked') await symlink(shared, join(path, 'target'));
    const build = join(root, layout);
    await mkdir(build);
    await writeFile(join(build, 'keep'), 'private build');
    await client.call('complete_work_request', { work_request_id: client.workRequest });
    await expect.poll(() => existsSync(path)).toBe(false);
    expect(existsSync(join(build, 'keep'))).toBe(layout === 'shared-build');
    expect(await readFile(join(shared, 'keep'), 'utf8')).toBe('other build');
  }
});
