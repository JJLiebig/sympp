import { expect } from 'e2e';
import { access, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, snapshot } from '../support/authority.js';
import { installReviewSuite } from '../support/delivery.js';
import { Client, contract, unknownRequest } from '../support/factory.js';
import { git, githubOrigin, repository, workPackage } from '../support/worktree-git.js';
import { requestPath } from '../support/retention-history.js';

const exists = async (path: string) => access(path).then(() => true, () => false);

function launch(client: Client, name: string, args: object) {
  const params = client.toolParams(name, args);
  return client.rpc('tools/call', { ...params, _meta: { ...params._meta, 'herdr/launch': true } });
}

test('Herdr resolves a checkout or owner and reuses an authorized worker dispatch', async ({ processes }) => {
  const { root } = processes;
  const repos = join(root, 'repos');
  await mkdir(repos);
  const factory = processes.factory('launch', { env: { SYMPP_REPOS_ROOT: repos } });
  const client = await factory.client();
  const peer = await factory.client();
  const request = await client.request('Delegate the existing request');
  const read = { view: 'request', work_request_id: request };
  const normal = (await client.tool('read_work_request', read)).result;
  expect(normal._meta).toBeUndefined();
  expect((await launch(client, 'read_work_request', read)).error.data.code).toBe('target_repo_root_required');
  expect(await exists(join(repos, 'service'))).toBe(false);
  const checkout = await repository(repos, 'renamed');
  await githubOrigin(root, checkout, 'example/service');
  const { _meta, ...document } = (await launch(client, 'read_work_request', read)).result;
  expect(document).toEqual(normal);
  const target = _meta['herdr/launch'];
  expect(target.machine).toBeTruthy();
  expect(target).toEqual({ machine: target.machine, cwd: await realpath(checkout.checkout), name: request,
    labels: { 'sympp.role': 'orchestrator', 'sympp.work_request_id': request } });
  expect((await launch(peer, 'read_work_request', read)).result._meta).toEqual(_meta);
  expect((await launch(peer, 'read_work_request', { work_request_id: request })).result._meta).toBeUndefined();

  await client.call('set_report', { default_review_mode: 'fast' });
  const [wp, assigned] = await client.addPackages([contract('Delegate one package'), contract('Keep an assigned review')]);
  expect((await launch(peer, 'read_work_request', read)).result._meta['herdr/launch']).toEqual({
    owner: { core_id: 'acceptance-core', address: client.terminal, display_address: client.address },
  });
  const args = { work_package_id: wp, agent: 'claude', review_mode: undefined };
  const dispatch = 'dispatch_work_package';
  expect((await launch(await factory.client(null), dispatch, args)).error.data.code).toBe('read_only_outside_herdr');
  expect((await launch(peer, dispatch, args)).error.data.code).toBe('owned_by_other_terminal');
  const first = (await launch(client, dispatch, args)).result;
  const { worktree, work_package, assignment_file, replay, launch_line } = first.structuredContent;
  expect(replay).toBe(false);
  expect(await readFile(assignment_file, 'utf8')).toContain(work_package.review_id);
  const labels = { 'sympp.role': 'worker', 'sympp.work_package_id': wp, 'sympp.review_id': work_package.review_id };
  expect(first._meta['herdr/launch']).toEqual({ machine: target.machine, cwd: worktree.path, name: wp, labels });
  expect(launch_line).toContain(`--name ${wp} --label sympp.role=worker --label sympp.work_package_id=${wp} --label sympp.review_id=${work_package.review_id} -- claude`);
  const { _meta: retryTarget, ...retry } = (await launch(client, dispatch, args)).result;
  expect(retry.structuredContent.replay).toBe(true);
  expect(retry.structuredContent.assignment_file).toBe(assignment_file);
  expect(retryTarget).toEqual(first._meta);
  expect(retry).toEqual((await client.tool(dispatch, args)).result);

  await (await installReviewSuite(factory.home)).cycles({});
  const original = await client.call(dispatch, { work_package_id: assigned, review_mode: 'normal' });
  expect(original.work_package.review_mode).toBe('normal');
  for (const machine of [undefined, 'suggested-host']) {
    const resumed = (await launch(client, dispatch, { ...args, work_package_id: assigned, machine })).result;
    expect(resumed.structuredContent.work_package).toEqual(original.work_package);
    expect(resumed.structuredContent.assignment_file).toBe(original.assignment_file);
    expect(resumed._meta['herdr/launch']).toEqual({
      machine: original.worktree.machine, cwd: original.worktree.path, name: assigned,
      labels: { ...labels, 'sympp.work_package_id': assigned, 'sympp.review_id': original.work_package.review_id },
    });
  }
});

test('dispatch prepares and replays a scoped checkout at the current remote base', async ({ processes }) => {
  const { root } = processes;
  const repo = await repository(root, 'source');
  const foreign = await repository(root, 'foreign');
  const updater = join(root, 'updater');
  await git(root, root, 'clone', '--branch', 'beta', repo.origin, updater);
  await git(root, repo.checkout, 'config', '--unset-all', 'remote.origin.fetch');
  const stale = await git(root, repo.checkout, 'rev-parse', 'origin/beta');
  await writeFile(join(updater, 'update.txt'), 'Remote base advanced\n');
  await git(root, updater, 'add', 'update.txt');
  await git(root, updater, 'commit', '-m', 'Advance remote base');
  await git(root, updater, 'push', 'origin', 'beta');
  const current = await git(root, updater, 'rev-parse', 'HEAD');
  expect(current).not.toBe(stale);
  const factory = processes.factory();
  const client = await factory.client();
  const local = await client.request('Local checkout', 'beta', repo.checkout);
  const lookup = await launch(client, 'read_work_request', { view: 'request', work_request_id: local });
  expect(lookup.result._meta['herdr/launch'].cwd).toBe(await realpath(repo.checkout));
  const wp = await workPackage(client, repo.origin, 'feature/owned');
  await client.call('set_blocker', {
    work_package_id: wp, target: unknownRequest('prior'), active: true, summary: 'new delivery terms', blocked_step: 'Handoff',
  });
  const args = { work_package_id: wp, review_mode: 'fast', target_repo_root: repo.checkout };
  const failed = (await launch(client, 'dispatch_work_package', { ...args, target_repo_root: foreign.checkout })).result;
  expect(failed._meta).toBeUndefined();
  const refused = failed.structuredContent;
  expect(refused.error.reason).toBe('target_repo_root_scope_mismatch');
  expect(refused.work_package.status).toBe('dispatched');
  const reviewId = refused.work_package.review_id;
  expect(reviewId).toMatch(/^rvw_[0-9a-f]{16}$/);

  const dispatched = await client.call('dispatch_work_package', args);
  const path = dispatched.worktree.path;
  expect(dispatched.replay).toBe(true);
  expect(dispatched.work_package.review_id).toBe(reviewId);
  expect(await git(root, path, 'branch', '--show-current')).toBe('feature/owned');
  expect(await git(root, path, 'rev-parse', 'HEAD')).toBe(current);
  // The worker reads its assignment from the worktree's git dir, outside its diff.
  const file = dispatched.assignment_file;
  expect(dirname(file)).toBe(await git(root, path, 'rev-parse', '--absolute-git-dir'));
  expect(await git(root, path, 'status', '--porcelain')).toBe('');
  const assignment = await readFile(file, 'utf8');
  expect(assignment).toContain(`--id ${reviewId} --mode fast --cd ${path}`);
  for (const text of ['src/**', 'The agreed behavior is available.', 'Make no sympp MCP calls']) expect(assignment).toContain(text.trim());

  // Agents that read only the text content still see the whole launch line.
  expect((await client.tool('dispatch_work_package', args)).result.content[0].text).toContain(JSON.stringify(dispatched.launch_line));
  const replay = await client.call('dispatch_work_package', args);
  expect([replay.worktree.path, replay.work_package.review_id, replay.launch_line]).toEqual([path, reviewId, dispatched.launch_line]);

  // Omitting review_mode uses the WorkRequest default, which switches the package under a fresh review id.
  await client.reject('dispatch_work_package', { ...args, review_mode: undefined }, 'missing_review_mode');
  const retained = await launch(client, 'dispatch_work_package', { ...args, review_mode: undefined });
  expect(retained.result.structuredContent.work_package.review_id).toBe(reviewId);
  const request = client.workRequest;
  expect((await client.call('set_report', { work_request_id: request, default_review_mode: 'deep' })).applied).toEqual({ default_review_mode: 'set' });
  expect((await client.call('read_work_request', { work_request_id: request, view: 'request' })).work_request.default_review_mode).toBe('deep');
  const decided: string[] = [];
  for (const text of ['Oldest decision stays out of the assignment.', `Review every package with deep mode. ${'Long rationale. '.repeat(20)}Tail beyond the cut.`, 'Decision 3.', 'Decision 4.', 'Decision 5.', 'Decision 6.']) {
    decided.push((await client.call('record_decision', { work_request_id: request, decision: text, rationale: 'Agreed with the operator.', scope_impact: 'Delivery only.' })).decision_log_entry.id);
  }
  await client.call('edit_plan', { ops: [{ op: 'update_package', work_package_id: wp, expected_revision: 1,
    patch: { acceptance_criteria: [`Apply ${decided[1]}`] } }] });
  await (await installReviewSuite(factory.home)).cycles({});
  const defaulted = await client.call('dispatch_work_package', { ...args, review_mode: undefined });
  expect([defaulted.replay, defaulted.worktree.path, defaulted.work_package.review_mode]).toEqual([true, path, 'deep']);
  const delivery = await readFile(defaulted.assignment_file, 'utf8');
  for (const text of ['Review mode: `deep`.', 'Tail beyond the cut.', 'Agreed with the operator.', 'Delivery only.']) expect(delivery).toContain(text);
  for (const id of decided.filter(id => id !== decided[1])) expect(delivery).not.toContain(id);
  expect(delivery).not.toContain('Superseded delivery terms');
  // An explicit mode still wins over the default.
  const explicit = await client.call('dispatch_work_package', args);
  expect(explicit.work_package.review_mode).toBe('fast');
  expect(await readFile(join(foreign.checkout, 'README.md'), 'utf8')).toBe('Initial fixture content\n');

  const divergentWp = await workPackage(client, repo.origin, 'feature/divergent');
  await git(root, repo.checkout, 'checkout', '-b', 'feature/divergent', 'origin/beta');
  await writeFile(join(repo.checkout, 'stale.txt'), 'Preserve divergent local work\n');
  await git(root, repo.checkout, 'add', 'stale.txt');
  await git(root, repo.checkout, 'commit', '-m', 'Local divergent work');
  const divergent = await git(root, repo.checkout, 'rev-parse', 'HEAD');
  await git(root, repo.checkout, 'checkout', 'beta');
  const diverged = await client.call('dispatch_work_package', { work_package_id: divergentWp, review_mode: 'none', target_repo_root: repo.checkout });
  expect(diverged.error.reason).toBe('stale_existing_branch');
  expect(await git(root, repo.checkout, 'rev-parse', 'feature/divergent')).toBe(divergent);
  const distinct: string[] = [];
  for (const branch of ['feature/a-b', 'feature-a/b']) {
    const id = await workPackage(client, repo.origin, branch);
    distinct.push((await client.call('dispatch_work_package', { work_package_id: id, target_repo_root: repo.checkout })).worktree.path);
  }
  expect(distinct[0]).not.toBe(distinct[1]);
  for (const owned of distinct) expect(await exists(owned)).toBe(true);
});

test('offline snapshot lifecycle changes leave copied live worktree paths and source history untouched', async ({ processes }) => {
  const { root } = processes;
  const repo = await repository(root, 'source');
  const source = processes.factory();
  const orchestrator = await source.client();
  const wp = await workPackage(orchestrator, repo.origin, 'feature/offline');
  const request = (await orchestrator.call('list_work_requests')).work_requests[0].id;
  const args = { work_package_id: wp, target_repo_root: repo.checkout };
  const path = (await orchestrator.call('dispatch_work_package', args)).worktree.path;
  await writeFile(join(path, 'keep.txt'), 'Source worktree content\n');
  await source.stop();
  const database = await snapshot(source);
  const offline = processes.factory('offline', { database, offline: true });
  const client = new Client(await offline.endpoint, offline.receipt);
  for (const [action, body] of [['complete', {}], ['archive', {}], ['restore', {}], ['delete', {}]] as const) {
    expect((await client.operator(`${requestPath(request)}/${action}`, body)).status).toBe(200);
    expect(await readFile(join(path, 'keep.txt'), 'utf8')).toBe('Source worktree content\n');
  }
  await offline.stop();
  const restarted = processes.factory();
  const original = await restarted.client();
  expect((await original.call('list_work_requests')).work_requests.map((row: any) => row.id)).toContain(request);
  expect(await readFile(join(path, 'keep.txt'), 'utf8')).toBe('Source worktree content\n');
});

for (const mode of ['factory', 'local']) {
  test(`dispatch reuses the repaired worktree and its base in ${mode} mode`, async ({ processes }) => {
    const { root } = processes;
    const reposRoot = join(root, 'repos');
    await mkdir(reposRoot);
    const old = await repository(reposRoot, 'original');
    await githubOrigin(root, old, 'example/service');
    const factory = processes.factory('worktree-move', { env: mode === 'factory' ? { SYMPP_REPOS_ROOT: reposRoot } : {} });
    const orchestrator = await factory.client();
    const request = await orchestrator.request('Move factory checkout');
    const [wp] = await orchestrator.addPackages([contract('Continue existing checkout')]);
    const original = await orchestrator.call('dispatch_work_package', { work_package_id: wp, target_repo_root: old.checkout });

    const checkout = join(reposRoot, 'renamed');
    await rename(old.checkout, checkout);
    await githubOrigin(root, { ...old, checkout }, 'example/client');
    await git(root, checkout, 'worktree', 'repair', original.worktree.path);
    const move = await orchestrator.call('move_work_request', {
      work_request_id: request, repo: 'example/client', base_branch: 'integration', rationale: 'The checkout moved with the repository.',
    });

    const args = { work_package_id: wp, target_repo_root: checkout };
    const relativeMirror = 'example/client.git';
    await git(root, checkout, 'clone', '--bare', old.origin, relativeMirror);
    await git(root, checkout, 'remote', 'set-url', 'origin', relativeMirror);
    const denied = await orchestrator.call('dispatch_work_package', args);
    expect(denied.error?.reason).toBe(mode === 'factory' ? 'target_repo_root_required' : 'target_repo_root_scope_mismatch');
    expect(denied.launch_line).toBeUndefined();
    await githubOrigin(root, { ...old, checkout }, 'example/client');

    const replay = await orchestrator.call('dispatch_work_package', args);
    expect(move.base_branch).toBe('integration');
    expect(replay.replay).toBe(true);
    expect(replay.worktree).toMatchObject({ path: original.worktree.path, base_branch: 'beta' });
    expect(await readFile(replay.assignment_file, 'utf8')).toContain('example/client');

    await git(root, checkout, 'config', 'protocol.https.allow', 'never');
    await git(root, checkout, 'remote', 'set-url', 'origin', 'https://fixture-user:fixture-password@github.com/example/client.git');
    const retry = await orchestrator.call('dispatch_work_package', args);
    expect(retry.worktree).toMatchObject({ path: replay.worktree.path });
  });
}

test('a chief can retry completion after restoring a legacy checkout without losing work', async ({ processes }) => {
  const root = await realpath(processes.root);
  const { checkout } = await repository(root, 'source');
  const factory = processes.factory('legacy', { env: { SYMPP_REPOS_ROOT: root } });
  const client = await factory.client();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const request = await client.request('Finish older work', 'beta', checkout);
  const ids = await client.addPackages([contract('First feature'), contract('Second feature')]);
  const paths = ids.map((id) => join(root, '.worktrees', 'previous', id));
  await git(root, checkout, 'worktree', 'add', '--detach', paths[0], 'beta');

  // Older ledgers recorded the worktree path without its owning checkout.
  const db = new DatabaseSync(factory.database);
  try {
    const legacy = db.prepare("UPDATE sympp_work_packages SET status='dispatched', worktree_path=? WHERE id=?");
    ids.forEach((id, index) => legacy.run(paths[index], id));
  } finally { db.close(); }

  const finish = { work_request_id: request, then: 'delete' };
  const failure = await chief.tool('complete_work_request', finish);
  expect(failure.error).toMatchObject({ code: -32009, data: { code: 'worktree_cleanup_failed', next_action: 'read_work_request' } });
  for (const id of ids) expect((await client.readPackage(request, id)).status).toBe('dispatched');

  await git(root, checkout, 'worktree', 'add', '--detach', paths[1], 'beta');
  expect(await chief.call('complete_work_request', finish)).toEqual({ work_request_id: request, phase: 'deleted' });
  await client.reject('read_work_request', { work_request_id: request }, 'not_found');
});

test('dispatch can prepare a new branch while another writer holds the shared Git config lock', async ({ processes }) => {
  const { root } = processes;
  const repo = await repository(root, 'source');
  const client = await processes.factory().client();
  const wp = await workPackage(client, repo.origin, 'feature/independent');
  const lock = join(repo.checkout, '.git', 'config.lock');
  await writeFile(lock, 'other writer', { flag: 'wx' });

  const result = await client.call('dispatch_work_package', {
    work_package_id: wp, review_mode: 'none', target_repo_root: repo.checkout,
  });
  expect(result.error).toBeUndefined();
  expect(await readFile(lock, 'utf8')).toBe('other writer');
  expect(await git(root, result.worktree.path, 'branch', '--show-current')).toBe('feature/independent');
  expect(await git(root, result.worktree.path, 'rev-parse', 'HEAD')).toBe(await git(root, repo.checkout, 'rev-parse', 'origin/beta'));
});
