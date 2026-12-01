import { expect } from 'e2e';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { contract } from '../support/factory.js';
import { head, pr, prUrl, progress, row, sync, test } from '../support/delivery.js';
import { git, githubOrigin, repository } from '../support/worktree-git.js';

const source = 'example/service';
const destination = 'example/client';
const canonicalDestination = 'Example/Client';
const renameUrl = (number: number) => `https://github.com/${canonicalDestination}/pull/${number}`;
const merged = { state: 'MERGED', mergedAt: '2026-11-17T21:11:14Z', mergeCommit: { oid: head('f') } };

test('moving a renamed repository keeps its attached PR and records the merge under the new name', async ({ delivery: { factory, provider, root } }) => {
  const orchestrator = await factory.client();
  const outsider = await factory.client();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const checkout = await repository(root, 'renamed');
  await githubOrigin(root, checkout, source);
  const request = await orchestrator.request('Move renamed service', 'beta', checkout.checkout);
  const [ended, open, alreadyRenamed, planned] = await orchestrator.addPackages([
    contract('Earlier delivery'), contract('Tracked change'), contract('New pull request'),
    contract('Planned change', { repo: source, base_branch: 'beta' }),
  ]);
  const move = { work_request_id: request, repo: ' git@github.com:example/client.git ', base_branch: 'integration', rationale: 'GitHub renamed the service repository.' };
  await githubOrigin(root, checkout, destination);
  await orchestrator.reject('move_work_request', move, 'ambiguous_source_repository');
  await githubOrigin(root, checkout, source);
  for (const wp of [ended, open, alreadyRenamed]) {
    await orchestrator.call('dispatch_work_package', { work_package_id: wp, target_repo_root: checkout.checkout });
  }
  provider.set(830, pr(830, head('a'), merged));
  await sync(orchestrator, ended, 830, head('a'));
  provider.set(831, pr(831, head('b')));
  await sync(orchestrator, open, 831, head('b'));

  await orchestrator.call('record_decision', {
    work_request_id: request, source_type: 'orchestrator', decision: 'Keep the current plan',
    rationale: 'The rename changes repository scope.', scope_impact: 'Delivery', created_by: orchestrator.address,
  });
  const read = () => orchestrator.inspect(`/api/v1/sympp/herdr/work-requests/${request}`);
  const original = await read();
  const endedContract = await orchestrator.readPackage(request, ended);
  const endedDelivery = (await row(orchestrator, request, ended)).delivery;
  const endedProgress = await progress(orchestrator, ended);
  const openProgress = await progress(orchestrator, open);

  provider.apiReplies.set(`repos/${source}`, { stdout: JSON.stringify({ id: 7301, full_name: canonicalDestination }), exitCode: 0 });
  provider.set(831, pr(831, head('b'), { url: renameUrl(831) }));
  await orchestrator.reject('sync_pr', { work_package_id: open, url: renameUrl(831) }, 'repository_mismatch');

  await githubOrigin(root, checkout, destination);
  provider.set(834, pr(834, head('c'), { url: renameUrl(834) }));
  await orchestrator.call('sync_pr', { work_package_id: alreadyRenamed, url: renameUrl(834) });
  const currentProgress = await progress(orchestrator, alreadyRenamed);
  await outsider.reject('move_work_request', move, 'owned_by_other_terminal');

  // Release while the authorized caller is waiting for GitHub, before any ledger writes.
  const releasePath = `/api/v1/sympp/operator/work-requests/${request}/release`;
  const pause = provider.pauseApiReply(`repos/${source}`);
  const pendingMove = orchestrator.tool('move_work_request', move);
  await Promise.race([pause.started, pendingMove.then(() => { throw new Error('Move returned before GitHub was queried'); })]);
  try {
    expect((await orchestrator.operator(releasePath, {})).status).toBe(200);
  } finally {
    pause.release();
  }
  expect((await pendingMove).error.data.code).toBe('work_request_owner_changed');
  expect((await read()).work_request.repo).toBe(checkout.checkout);
  await orchestrator.call('set_report', { work_request_id: request, eta: 'After the repository move' });

  expect(await chief.call('move_work_request', move)).toMatchObject({
    status: 'moved', repo: 'git@github.com:example/client.git', base_branch: 'integration', moved_work_package_count: 3,
  });
  // The original owner can still write and repeating the move adds no evidence.
  const moved = await read();
  expect(await orchestrator.call('move_work_request', { ...move, repo: destination, base_branch: 'irrelevant' })).toMatchObject({
    status: 'unchanged', base_branch: 'integration', moved_work_package_count: 0,
  });
  expect(await read()).toEqual(moved);
  expect(moved.decision_logs).toEqual([expect.objectContaining({
    source_id: 'move_work_request', decision: expect.stringContaining(`from ${checkout.checkout}`),
    rationale: move.rationale, created_by: chief.address,
  }), ...original.decision_logs]);
  expect(moved.decision_logs[0].decision).toContain(destination);

  const inScope = async (repo: string) => (await orchestrator.call('list_work_requests', { repo })).work_requests.map((work: any) => work.id);
  expect(await inScope(checkout.checkout)).not.toContain(request);
  expect(await inScope(destination)).toContain(request);
  const board = await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`);
  expect(board.work_request.repo).toBe('git@github.com:example/client.git');
  expect(board.decision_logs.find((decision: any) => decision.source_id === 'move_work_request').rationale).toBe(move.rationale);
  const tracked = moved.work_packages.find((work: any) => work.id === open);
  expect(tracked).toMatchObject({ id: open, repo: 'git@github.com:example/client.git', base_branch: 'beta', status: 'ready' });
  expect(moved.work_packages.find((work: any) => work.id === planned)).toMatchObject({
    repo: 'git@github.com:example/client.git', base_branch: 'integration',
  });
  expect(await orchestrator.readPackage(request, ended)).toEqual(endedContract);
  expect((await row(orchestrator, request, ended)).delivery).toEqual(endedDelivery);
  expect(await progress(orchestrator, ended)).toEqual(endedProgress);
  expect(await progress(orchestrator, open)).toEqual(expect.arrayContaining(openProgress));
  expect(await progress(orchestrator, alreadyRenamed)).toEqual(currentProgress);

  provider.set(831, pr(831, head('b'), { ...merged, url: renameUrl(831) }));
  expect((await orchestrator.call('sync_pr', { work_package_id: open, url: renameUrl(831) })).pr_sync).toMatchObject({
    status: 'merged', pr_url: renameUrl(831), repository: canonicalDestination,
  });
  expect((await row(orchestrator, request, open)).delivery).toMatchObject({
    outcome: 'pr_merged', pr_repository: canonicalDestination, merge_commit_sha: head('f'),
  });
  expect((await orchestrator.call('sync_pr', { work_package_id: open })).pr_sync.status).toBe('already_merged');

  expect((await orchestrator.operator(releasePath, {})).status).toBe(200);
  await orchestrator.reject('move_work_request', move, 'work_request_unowned');
  expect((await chief.call('move_work_request', move)).status).toBe('unchanged');
  await outsider.call('set_report', { work_request_id: request, brief: 'The new owner can continue the plan.' });
});

test('moving a checkout scope preserves packages already scoped explicitly to the destination', async ({ delivery: { factory, root } }) => {
  const orchestrator = await factory.client();

  for (const origin of ['local', 'destination']) {
    const checkout = await repository(root, `scope-${origin}`);
    const request = await orchestrator.request('Move checkout scope', 'beta', checkout.checkout);
    const [inherited, independent] = await orchestrator.addPackages([
      contract('Inherited checkout'), contract('Independent base', { repo: destination, base_branch: 'beta' }),
    ]);
    if (origin === 'destination') await githubOrigin(root, checkout, destination);

    expect(await orchestrator.call('move_work_request', {
      work_request_id: request, repo: destination, base_branch: 'integration', rationale: 'Publish the work in its hosted repository.',
    })).toMatchObject({ status: 'moved', moved_work_package_count: 1 });
    const read = await orchestrator.inspect(`/api/v1/sympp/herdr/work-requests/${request}`);
    const scopes = Object.fromEntries(read.work_packages.map((work: any) => [work.id, [work.repo, work.base_branch]]));
    expect(scopes).toEqual({ [inherited]: [destination, 'integration'], [independent]: [destination, 'beta'] });
  }
});

test('moving imported work waits for source PRs and dispatches inherited scope from the destination', async ({ delivery: { factory, provider, root } }) => {
  const orchestrator = await factory.client();
  const checkout = await repository(root, 'imported');
  const attachedCheckout = await repository(root, 'attached');
  await git(root, checkout.checkout, 'push', 'origin', 'beta:integration');
  await githubOrigin(root, checkout, source);
  await githubOrigin(root, attachedCheckout, source);
  const request = await orchestrator.request('Move imported service');
  const [open, planned, alternateBase, otherRepo] = await orchestrator.addPackages([
    contract('Source pull request', { repo: attachedCheckout.checkout, base_branch: 'beta' }),
    contract('Inherited scope'),
    contract('Release branch', { repo: checkout.checkout, base_branch: 'release' }),
    contract('Independent repository', { repo: 'example/other', base_branch: 'stable' }),
  ]);
  await orchestrator.call('dispatch_work_package', { work_package_id: open });
  provider.set(832, pr(832, head('a')));
  await sync(orchestrator, open, 832, head('a'));
  provider.apiReplies.set(`repos/${source}`, { stdout: JSON.stringify({ id: 7301, full_name: source }), exitCode: 0 });
  await githubOrigin(root, attachedCheckout, destination);

  const read = () => orchestrator.inspect(`/api/v1/sympp/herdr/work-requests/${request}`);
  const before = await read();
  const move = { work_request_id: request, repo: destination, base_branch: 'integration', rationale: 'The service moved into the shared repository.' };
  await orchestrator.reject('move_work_request', { ...move, base_branch: 'release candidate' }, 'invalid_base_branch');
  expect((await orchestrator.reject('move_work_request', move, 'attached_pull_requests')).packages).toEqual([
    { work_package_id: open, pr_url: prUrl(832) },
  ]);
  expect(await read()).toEqual(before);

  await githubOrigin(root, attachedCheckout, source);
  provider.set(832, pr(832, head('a'), merged));
  await sync(orchestrator, open, 832, head('a'));
  await orchestrator.call('move_work_request', move);
  const after = await read();
  const scopes = Object.fromEntries(after.work_packages.map((work: any) => [work.id, [work.repo, work.base_branch]]));
  expect(scopes).toEqual({
    [open]: [attachedCheckout.checkout, 'beta'],
    [planned]: [destination, 'integration'],
    [alternateBase]: [destination, 'release'],
    [otherRepo]: ['example/other', 'stable'],
  });
  expect((await row(orchestrator, request, open)).delivery.pr_repository).toBe(source);

  const dispatchArgs = { work_package_id: planned, target_repo_root: checkout.checkout };
  expect((await orchestrator.call('dispatch_work_package', dispatchArgs)).error.reason).toBe('target_repo_root_scope_mismatch');
  await githubOrigin(root, checkout, destination);
  const dispatch = await orchestrator.call('dispatch_work_package', dispatchArgs);
  expect(dispatch.worktree.base_branch).toBe('integration');
  expect(await git(root, dispatch.worktree.path, 'rev-parse', 'HEAD')).toBe(await git(root, checkout.checkout, 'rev-parse', 'origin/integration'));
});

test('moving an import refuses to guess the source of a relocated or retargeted checkout with a PR', async ({ delivery: { factory, provider, root } }) => {
  const orchestrator = await factory.client();
  const requestCheckout = await repository(root, 'request-source');
  const packageCheckout = await repository(root, 'package-source');
  for (const checkout of [requestCheckout, packageCheckout]) await githubOrigin(root, checkout, source);
  const request = await orchestrator.request('Move checkout import', 'beta', requestCheckout.checkout);
  const [wp] = await orchestrator.addPackages([contract('Existing source PR', { repo: packageCheckout.checkout, base_branch: 'beta' })]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp, target_repo_root: packageCheckout.checkout });
  provider.set(835, pr(835, head('a')));
  await sync(orchestrator, wp, 835, head('a'));

  const move = { work_request_id: request, repo: destination, rationale: 'Import the old repository.' };
  const relocated = join(root, 'relocated');
  await rename(requestCheckout.checkout, relocated);
  await orchestrator.reject('move_work_request', move, 'ambiguous_source_repository');
  await rename(relocated, requestCheckout.checkout);

  const relativeMirror = 'mirrors/service.git';
  await git(root, requestCheckout.checkout, 'clone', '--bare', requestCheckout.origin, relativeMirror);
  for (const origin of [requestCheckout.origin, relativeMirror]) {
    await git(root, requestCheckout.checkout, 'remote', 'set-url', 'origin', origin);
    await orchestrator.reject('move_work_request', move, 'ambiguous_source_repository');
  }

  for (const checkout of [requestCheckout, packageCheckout]) await githubOrigin(root, checkout, destination);
  await orchestrator.reject('move_work_request', move, 'ambiguous_source_repository');
  const result = await orchestrator.inspect(`/api/v1/sympp/herdr/work-requests/${request}`);
  expect(result.work_request.repo).toBe(requestCheckout.checkout);
  expect(result.work_packages[0].repo).toBe(packageCheckout.checkout);
});
