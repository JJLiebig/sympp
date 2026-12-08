import { expect } from 'e2e';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { contract, unknownRequest } from '../support/factory.js';
import { blockerActive, board, close, head, installReviewSuite, pr, prUrl, progress, row, sync, test } from '../support/delivery.js';
import { git, repository, githubCheckout } from '../support/worktree-git.js';

test('deployment observations cover every delivered revision and preserve completion through rollback and unavailable history', async ({ delivery: { factory, provider } }) => {
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Deployment truth');
  const ids = (await orchestrator.addPackages([contract('First revision'), contract('Second revision')]));
  const configRoot = join(factory.home, '.agents', 'splusplus');
  await mkdir(configRoot, { recursive: true });
  const configure = (workflow: string) => writeFile(join(configRoot, 'operator-board.json'), JSON.stringify({
    repos: { 'example/service': { deploy_workflows: { dev: workflow } } },
  }));
  const api = (path: string, value: object, exitCode = 0) => provider.apiReplies.set(path, { stdout: JSON.stringify(value), exitCode });
  api('repos/example/service', { default_branch: 'trunk' });
  const hydrated = async () => {
    const response = await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated');
    return response.work_request_details.find((detail: any) => detail.work_request.id === request).work_request;
  };
  await configure('unfinished.yml');
  expect((await hydrated()).deployments['example/service'].dev.reason).toBe('unfinished');
  // An open ask does not hold back delivered work.
  const ask = (await chief.call('ask', { work_request_id: request, question: 'Has the delivered scope answered the remaining operator choice?' })).ask.id;
  for (const [index, wp] of ids.entries()) {
    await orchestrator.call('dispatch_work_package', { work_package_id: wp });
    const number = 710 + index;
    const sha = head(index === 0 ? 'a' : 'b');
    provider.set(number, pr(number, sha, { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: sha } }));
    await sync(orchestrator, wp, number, sha);
  }
  const completed = (await hydrated()).completed_at;
  expect(completed).toBeTruthy();
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.phase).toBe('done');
  await orchestrator.call('resolve_ask', { ask_id: ask, to: 'withdrawn' });
  expect((await hydrated()).completed_at).toBe(completed);
  const run = (id: number, sha: string, conclusion: string | null, hour = 11, patch: object = {}) => ({
    id, head_sha: sha, conclusion, status: 'completed', event: 'push',
    updated_at: `2026-10-10T${hour}:00:00Z`, repository: { full_name: 'example/service' },
    head_repository: { full_name: 'example/service' }, ...patch,
  });
  for (const sha of ['a', 'b']) {
    api(`repos/example/service/compare/${head(sha)}...${head('c')}?per_page=1`, { status: 'ahead' });
    api(`repos/example/service/compare/${head(sha)}...${head('e')}?per_page=1`, { status: 'ahead' });
  }
  api(`repos/example/service/compare/${head('a')}...${head('d')}?per_page=1`, { status: 'ahead' });
  api(`repos/example/service/compare/${head('b')}...${head('d')}?per_page=1`, { status: 'diverged' });
  const observe = async (workflow: string, runs: object[], expected: object, total = runs.length) => {
    api(`repos/example/service/actions/workflows/${workflow}/runs?per_page=100&page=1`, { workflow_runs: runs, total_count: total });
    await configure(workflow);
    let current: any;
    await expect.poll(async () => {
      current = await hydrated();
      return current.deployments['example/service'].dev;
    }).toMatchObject(expected);
    expect(current.completed_at).toBe(completed);
    await expect.poll(async () => (await hydrated()).default_branch).toBe('trunk');
    return current.deployments['example/service'].dev;
  };
  const deployed = await observe('deployed.yml', [run(1, head('c'), 'success')], { status: 'ok' });
  expect(deployed.status).toBe('ok');
  expect(deployed.revision).toBe(head('c'));
  expect((await observe('missing-revision.yml', [run(2, head('d'), 'success')], { reason: 'not_deployed' })).status).toBe('pending');
  const old = run(3, head('c'), 'success');
  const rollback = run(4, head('d'), 'success', 12);
  const failed = run(5, head('e'), 'failure', 13);
  expect((await observe('rollback.yml', [old, rollback, failed], { status: 'failed' })).status).toBe('failed');
  expect((await observe('failed-after-success.yml', [failed, old], { status: 'ok' })).status).toBe('ok');
  const retry = run(1, head('d'), 'success', 14, { run_attempt: 2 });
  const foreign = run(6, head('c'), 'success', 15, { head_repository: { full_name: 'outsider/service' } });
  const pullRequest = run(7, head('c'), 'success', 16, { event: 'pull_request' });
  expect((await observe('retry.yml', [pullRequest, foreign, old, retry], { reason: 'not_deployed' })).status).toBe('pending');
  const pages = Array.from({ length: 100 }, (_, index) => run(index + 20, head('c'), 'success'));
  api('repos/example/service/actions/workflows/pages.yml/runs?per_page=100&page=2', { workflow_runs: [retry], total_count: 101 });
  expect((await observe('pages.yml', pages, { reason: 'not_deployed' }, 101)).status).toBe('pending');
  const calls = provider.calls.filter((call) => call.argv[0] === 'api').length;
  await hydrated();
  expect(provider.calls.filter((call) => call.argv[0] === 'api')).toHaveLength(calls);
  for (const [workflow, page] of [
    ['duplicate-page.yml', { workflow_runs: [pages[0]], total_count: 101 }],
    ['changing-total.yml', { workflow_runs: [retry], total_count: 102 }],
    ['incomplete.yml', { workflow_runs: [], total_count: 101 }],
  ] as const) {
    api(`repos/example/service/actions/workflows/${workflow}/runs?per_page=100&page=2`, page);
    expect((await observe(workflow, pages, { reason: 'unavailable', observed_at: expect.any(String) }, 101)).reason).toBe('unavailable');
  }
  await configure('permission.yml');
  api('repos/example/service/actions/workflows/permission.yml/runs?per_page=100&page=1', { message: 'Unavailable synthetic provider' }, 1);
  await expect.poll(async () => (await hydrated()).deployments['example/service'].dev).toMatchObject({ reason: 'unavailable', observed_at: expect.any(String) });
  expect((await observe('missing-comparison.yml', [run(8, head('f'), 'success')], { reason: 'unavailable', observed_at: expect.any(String) })).reason).toBe('unavailable');
});

test('separate repository deployments preserve live attempt time and no-PR work has no invented revision', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Independent deployments');
  const [service, client, noPr] = (await orchestrator.addPackages([
    contract('Service deployment'), contract('Client deployment', { repo: 'example/client', base_branch: 'integration' }),
    contract('Accepted investigation', { kind: 'investigation' }),
  ]));
  for (const wp of [service, client, noPr]) await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  await close(orchestrator, noPr);
  for (const [wp, number, repo, base] of [[service, 720, 'example/service', 'beta'], [client, 721, 'example/client', 'integration']] as const) {
    provider.set(number, pr(number, head('a'), { url: `https://github.com/${repo}/pull/${number}`, baseRefName: base,
      state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('a') } }));
    await orchestrator.call('sync_pr', { work_package_id: wp, url: `https://github.com/${repo}/pull/${number}`, head_sha: head('a') });
  }
  const configRoot = join(factory.home, '.agents', 'splusplus');
  await mkdir(configRoot, { recursive: true });
  await writeFile(join(configRoot, 'operator-board.json'), JSON.stringify({ repos: {
    'example/service': { deploy_workflows: { dev: 'service.yml' } }, 'example/client': { deploy_workflows: { prod: 'client.yml' } },
  } }));
  for (const [repo, workflow, live] of [['example/service', 'service.yml', false], ['example/client', 'client.yml', true]] as const) {
    provider.apiReplies.set(`repos/${repo}`, { stdout: JSON.stringify({ default_branch: 'trunk' }), exitCode: 0 });
    provider.apiReplies.set(`repos/${repo}/actions/workflows/${workflow}/runs?per_page=100&page=1`, { exitCode: 0, stdout: JSON.stringify({ total_count: 1, workflow_runs: [{
      id: 1, head_sha: head('a'), event: 'push', status: live ? 'in_progress' : 'completed', conclusion: live ? null : 'success',
      updated_at: '2026-10-10T11:00:00Z', run_started_at: '2026-10-10T10:30:00Z', repository: { full_name: repo }, head_repository: { full_name: repo },
    }] }) });
  }
  let current: any;
  await expect.poll(async () => {
    const response = await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated');
    current = response.work_request_details.find((detail: any) => detail.work_request.id === request).work_request;
    return current.deployments;
  }).toMatchObject({
    'example/service': { dev: { status: 'ok' } },
    'example/client': { prod: { status: 'pending', at: '2026-10-10T10:30:00Z' } },
  });
  expect(current.completed_at).toBeTruthy();
  expect(current.deployments['example/service'].dev.status).toBe('ok');
  expect(current.deployments['example/client'].prod.status).toBe('pending');
  expect(current.deployments['example/client'].prod.at).toBe('2026-10-10T10:30:00Z');
  expect(current.deployments['example/client'].dev).toBeUndefined();
  const onlyNoPr = await orchestrator.request('No deployed revision');
  const [investigation] = (await orchestrator.addPackages([contract('No code delivery', { kind: 'investigation' })]));
  await orchestrator.call('dispatch_work_package', { work_package_id: investigation });
  await close(orchestrator, investigation);
  const final = await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated');
  expect(final.work_request_details.find((detail: any) => detail.work_request.id === onlyNoPr).work_request.deployments).toBeUndefined();
});

test('installed Review Suite state for the review id gates qualification', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Reviewed delivery');
  const [wp] = (await orchestrator.addPackages([contract('Reviewed change')]));
  const reviewId = (await orchestrator.call('dispatch_work_package', { work_package_id: wp, review_mode: 'fast' })).work_package.review_id;
  expect(reviewId).toMatch(/^rvw_[0-9a-f]{16}$/);
  provider.set(110, pr(110, head('a')));

  // No provider installed: the review state is unknown and names where to look.
  const unknown = await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(110) });
  expect(unknown.pr_sync.readiness_reasons).toContain('review_unknown');
  expect(unknown.pr_sync.next_action).toMatch(/^review state unknown: check /);

  const review = await installReviewSuite(factory.home);
  await review.answer({ error: `unknown review cycle id: ${reviewId}`, status: 'usage_error' }, 2);
  const notStarted = await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(110) });
  expect(notStarted.pr_sync.readiness_reasons).toContain('review_not_done');
  expect((await row(orchestrator, request, wp)).status).toBe('dispatched');

  await review.answer({ review: reviewId, done: true, status: 'done', reviewed_head: head('b'), accepted_head: head('b'), progress: '1/1' });
  const otherHead = await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(110) });
  expect(otherHead.pr_sync.readiness_reasons).toContain('review_not_done');

  // Review Suite carries the review to the PR's head when its patch is unchanged.
  await review.answer({ review: reviewId, done: true, status: 'done', reviewed_head: head('b'), accepted_head: head('a'), progress: '1/1' });
  const done = await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(110) });
  expect(done.work_package.status).toBe('ready');
  for (const argv of await review.calls()) expect(argv).toEqual(['--id', reviewId, '--show-status', '--json']);
});

test('large pull requests qualify with only the first page of changed files', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Qualify repository imports');
  const imports = [
    { number: 120, sha: head('a'), count: 250 },
    { number: 121, sha: head('b'), count: 2162 },
    { number: 122, sha: head('c'), count: 3001 },
  ];
  const packages = await orchestrator.addPackages(imports.map(({ number }) =>
    contract(`Import ${number}`, { branch_pattern: `feature/delivery-${number}` })));
  const reviews: Record<string, object> = {};
  const files = Array.from({ length: 100 }, (_, i) => ({ path: `src/import-${i}.ts`, changeType: 'ADDED' }));
  for (const [i, { number, sha, count }] of imports.entries()) {
    const branch = `feature/delivery-${number}`;
    const { work_package: { review_id: id } } = await orchestrator.call('dispatch_work_package', { work_package_id: packages[i], review_mode: 'fast' });
    reviews[id] = { review: id, branch, done: true, status: 'done', accepted_head: sha, reviewed_head: sha };
    provider.set(number, pr(number, sha, { changedFiles: count, files }));
  }

  // A first sweep reads the PRs and their commits; an unchanged sweep reuses the commits.
  const calls = () => [provider.graphql.length, provider.rest.length, provider.calls.length];
  const [graphql, rest, gh] = calls();
  await factory.tick('sweep');
  expect(calls()).toEqual([graphql + 2, rest, gh]);
  await factory.tick('sweep');
  expect(calls()).toEqual([graphql + 3, rest, gh]);

  const review = await installReviewSuite(factory.home);
  await review.cycles(reviews);
  const results = [];
  for (const [i, { number, sha }] of imports.entries()) {
    const response = await orchestrator.rpc('tools/call', { name: 'sync_pr', arguments: {
      work_request_id: request, work_package_id: packages[i], url: prUrl(number), head_sha: sha,
    } });
    results.push(response.error?.data?.code ?? response.result.structuredContent.pr_sync.status);
  }
  expect(results).toEqual(imports.map(() => 'ready'));
  expect((await row(orchestrator, request, packages[1])).review_signal.observation_state).toBe('current');
  for (const [i, { count }] of imports.entries()) {
    const detail = await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${packages[i]}`);
    expect(detail.metadata.pr).toMatchObject({ changed_files_count: count, changed_files_available: false, changed_files_count_available: true });
    expect(detail.metadata.pr.changed_files).toHaveLength(100);
  }
});

test('a ready package replays in its existing worktree, switches review mode under a fresh review id and must requalify before merge', async ({ delivery: { factory, provider, root } }) => {
  const local = await repository(root, 'ready-replay');
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Continue ready work', 'beta', local.checkout);
  const [wp] = await orchestrator.addPackages([contract('Finish proof', { branch_pattern: 'feature/delivery-113' })]);
  const args = { work_package_id: wp, review_mode: 'fast', target_repo_root: local.checkout };
  const first = await orchestrator.call('dispatch_work_package', args);
  // Initial preparation fetches locally; replay reuses the prepared worktree.
  await git(root, local.checkout, 'remote', 'set-url', 'origin', 'https://github.com/example/service.git');
  const reviewId = first.work_package.review_id;
  const review = await installReviewSuite(factory.home);
  await review.answer({ review: reviewId, done: true, status: 'done', accepted_head: head('a') });
  provider.set(113, pr(113, head('a')));
  const qualified = await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(113) });
  expect(qualified.work_package.status).toBe('ready');
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
  // Another mode needs its own review: the old review's pass no longer qualifies the package.
  const deepArgs = { ...args, review_mode: 'deep' };
  const deep = await orchestrator.call('dispatch_work_package', deepArgs);
  expect([deep.replay, deep.work_package.status, deep.work_package.review_mode, deep.worktree.path]).toEqual([true, 'dispatched', 'deep', first.worktree.path]);
  const deepId = deep.work_package.review_id;
  expect(deepId).toMatch(/^rvw_[0-9a-f]{16}$/);
  expect(deepId).not.toBe(reviewId);
  expect(await readFile(deep.assignment_file, 'utf8')).toContain(`--id ${deepId} --mode deep`);
  expect((await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(113) })).work_package.status).toBe('dispatched');
  await review.answer({ review: deepId, done: true, status: 'done', accepted_head: head('a') });
  expect((await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(113) })).work_package.status).toBe('ready');
  await orchestrator.call('set_blocker', { work_package_id: wp, target: unknownRequest('proof'), active: true, summary: 'Required regression proof remains' });

  const replay = await orchestrator.call('dispatch_work_package', deepArgs);
  expect(replay.replay).toBe(true);
  expect(replay.work_package.status).toBe('dispatched');
  expect([replay.worktree.path, replay.work_package.review_id, replay.launch_line])
    .toEqual([first.worktree.path, deepId, deep.launch_line]);
  expect(await git(root, replay.worktree.path, 'branch', '--show-current')).toBe('feature/delivery-113');
  const assignment = await readFile(replay.assignment_file, 'utf8');
  expect(assignment).toContain('Required regression proof remains');
  expect(assignment).toContain(deepId);
  const resumed = await row(orchestrator, request, wp);
  expect(resumed.status).toBe('dispatched');
  expect(resumed.merge_eligibility.eligible).toBe(false);
  expect(resumed.pr_signal.url).toBe(prUrl(113));
  expect(resumed.merge_eligibility.reason_codes).toContain('active_blocker');
  // Clearing the blocker alone cannot restore the old ready status.
  await orchestrator.call('set_blocker', { work_package_id: wp, target: unknownRequest('proof'), active: false, summary: 'Regression proof accepted' });
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(false);
  await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(113) });
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
});

test('linked review successors gate sync and the board without rewriting dispatch or predecessor evidence', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Linked reviews');
  const branch = 'feature/delivery-112';
  const [wp] = await orchestrator.addPackages([contract('Replanned change', { branch_pattern: branch })]);
  const reviewId = (await orchestrator.call('dispatch_work_package', { work_package_id: wp, review_mode: 'fast' })).work_package.review_id;
  const review = await installReviewSuite(factory.home);
  const successor = 'rvw_successor0001';
  const latest = 'rvw_successor0002';
  const predecessor = { review: reviewId, branch, done: false, status: 'replan',
    round_history: [{ number: 1, outcome: 'findings' }], superseded_by: { review: successor } };
  const intermediate = { review: successor, branch, done: true, status: 'done', accepted_head: head('a'),
    superseded_by: { review: latest } };
  const completed = { review: latest, branch, mode: 'deep', done: true, status: 'done',
    reviewed_head: head('a'), accepted_head: head('a'), progress: '3/3' };
  provider.set(112, pr(112, head('a')));

  // An intermediate done cycle cannot hide an unfinished or stale latest cycle.
  for (const patch of [{ done: false, status: 'created' }, { accepted_head: head('b') }, {}]) {
    await review.cycles({ [reviewId]: predecessor, [successor]: intermediate, [latest]: { ...completed, ...patch } });
    const result = await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(112) });
    const ready = Object.keys(patch).length === 0;
    expect(result.pr_sync.readiness_reasons).toEqual(ready ? [] : ['review_not_done']);
    // Three valid commands can exceed the old eight-second observer deadline.
    if (ready) await review.cycles({ [reviewId]: predecessor, [successor]: intermediate, [latest]: completed }, 2_800);
    await factory.tick('sweep');
    const current = await row(orchestrator, request, wp);
    expect(current.status).toBe(ready ? 'ready' : 'dispatched');
    expect(current.merge_eligibility.eligible).toBe(ready);
    expect(current.review_signal).toMatchObject({ evidence_id: latest, mode: 'deep',
      provider_status: ready ? 'done' : patch.status ?? 'done' });
  }

  // Bad links cannot authorize a merge or fall back to an accepted predecessor.
  for (const patch of [{ branch: 'feature/another' }, { superseded_by: { review: reviewId } }]) {
    await review.cycles({ [reviewId]: predecessor, [successor]: intermediate, [latest]: { ...completed, ...patch } });
    const result = await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(112) });
    expect(result.pr_sync.readiness_reasons).toContain('review_unknown');
    await factory.tick('sweep');
    expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(false);
  }
  // Every sync and watcher read still starts at the immutable dispatch id.
  expect((await review.calls()).filter((argv: string[]) => argv[1] === reviewId).length).toBe(10);
});

test('ordinary PR handoff observes pending qualification then reconciles an exact external merge once', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Qualified delivery');
  const [wp] = (await orchestrator.addPackages([contract('Service change')]));
  const dispatch = await orchestrator.call('dispatch_work_package', { work_package_id: wp, future_field: 'ignored' });
  expect(dispatch.work_package.status).toBe('dispatched');
  const detail = () => orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`);
  const completion = async () => (await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.completed_at;
  expect(await completion()).toBeNull();

  // GitHub CLI includes the new path of each rename.
  const fileListing = {
    changedFiles: 70,
    files: Array.from({ length: 70 }, (_, i) => ({ path: `src/service-${i}.ts`, changeType: i < 45 ? 'RENAMED' : 'MODIFIED' })),
  };
  provider.set(101, pr(101, head('a'), {
    ...fileListing,
    statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: null }], reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED',
  }));
  const tools = await orchestrator.rpc('tools/list', {});
  const syncSchema = tools.result.tools.find((tool: any) => tool.name === 'sync_pr').inputSchema;
  expect(syncSchema.properties.head_sha.type).toBe('string');
  expect(syncSchema.required).not.toContain('head_sha');
  await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(101) });
  const waiting = await detail();
  expect(waiting.metadata.pr.check_summary.status).toBe('pending');
  expect(waiting.metadata.pr.review_state.status).toBe('review_required');
  expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
  expect(await completion()).toBeNull();
  // Pending CI keeps the package dispatched until its checks pass.
  const pending = await row(orchestrator, request, wp);
  expect(pending.status).toBe('dispatched');
  expect(pending.merge_eligibility.next_action).toBe('wait');

  provider.set(101, pr(101, head('a'), fileListing));
  await orchestrator.call('sync_pr', { work_package_id: wp, number: 101, repository: 'example/service' });
  const qualified = await detail();
  expect(qualified.metadata.pr).toMatchObject({ changed_files_count: 70, changed_files_available: true });
  expect(qualified.metadata.pr.changed_files).toHaveLength(70);
  expect(qualified.metadata.pr.changed_files[0]).toEqual({ path: 'src/service-0.ts' });
  expect(qualified.metadata.pr.check_summary.status).toBe('passing');
  expect(qualified.metadata.pr.review_state.status).toBe('approved');
  expect(qualified.metadata.pr.head_sha).toBe(head('a'));
  expect(qualified.metadata.pr.head_changed_at).toBe(waiting.metadata.pr.head_changed_at);
  expect(qualified.metadata.pr.checks_changed_at).not.toBe(waiting.metadata.pr.checks_changed_at);
  await sync(orchestrator, wp, 101, head('a'));
  const repeated = await detail();
  expect(repeated.metadata.pr.head_changed_at).toBe(qualified.metadata.pr.head_changed_at);
  expect(repeated.metadata.pr.checks_changed_at).toBe(qualified.metadata.pr.checks_changed_at);
  const ready = await row(orchestrator, request, wp);
  expect(ready.status).toBe('ready');
  expect(ready.merge_eligibility.eligible).toBe(true);
  expect(await completion()).toBeNull();

  const mergeTime = new Date().toISOString();
  provider.set(101, pr(101, head('a'), { ...fileListing, state: 'MERGED', mergedAt: mergeTime, mergeCommit: { oid: head('f') } }));
  await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(101) });
  const delivered = await row(orchestrator, request, wp);
  expect(delivered.status).toBe('ended');
  expect(delivered.delivery.outcome).toBe('pr_merged');
  expect(delivered.delivery.pr_number).toBe(101);
  expect(delivered.delivery.merge_commit_sha).toBe(head('f'));
  expect(Date.parse(delivered.delivery.pr_merged_at)).toBe(Date.parse(mergeTime));
  expect(await completion()).toBeTruthy();
  const recorded = await progress(orchestrator, wp);
  const replay = await orchestrator.call('sync_pr', { work_package_id: wp });
  expect(replay.pr_sync.status).toBe('already_merged');
  expect((await row(orchestrator, request, wp)).delivery).toEqual(delivered.delivery);
  expect(await progress(orchestrator, wp)).toEqual(recorded);
  const calls = provider.calls.filter(({ argv }) => argv[0] === 'pr');
  expect(calls.length).toBeGreaterThan(0);
  for (const { argv } of calls) {
    expect(argv.slice(0, 6)).toEqual(['pr', 'view', '101', '--repo', 'example/service', '--json']);
    for (const field of ['headRefOid', 'files', 'statusCheckRollup', 'reviewDecision', 'mergedAt', 'mergeCommit', 'commits']) expect(argv[6].split(',')).toContain(field);
  }
});

test('provider errors and incomplete or wrong-head evidence cannot complete a dispatched package', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Untrusted delivery evidence');
  const [wp] = (await orchestrator.addPackages([contract('Evidence refusal')]));
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  const handoff = { work_package_id: wp, url: prUrl(102), head_sha: head('a') };
  await orchestrator.reject('sync_pr', { ...handoff, url: 'https://example.invalid/not-a-pr' }, 'invalid_pr_url');
  for (const [stdout, exitCode, reason] of [
    ['HTTP 401 private synthetic diagnostics', 1, 'gh_unauthorized'], ['HTTP 404 private synthetic diagnostics', 1, 'gh_not_found'],
    ['no such file private synthetic diagnostics', 1, 'gh_unavailable'], ['unexpected private synthetic diagnostics', 2, 'request_failed'],
    ['not JSON', 0, 'invalid_github_response'], ['[]', 0, 'invalid_github_response'],
  ] as const) {
    provider.replies.set(102, { stdout, exitCode });
    const response = await orchestrator.rpc('tools/call', { name: 'sync_pr', arguments: handoff });
    expect(response.error?.data?.code).toBe(reason);
    expect(provider.calls.at(-1)?.reply.exitCode).toBe(exitCode);
    expect(JSON.stringify(response)).not.toContain('private synthetic diagnostics');
    expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
  }
  for (const patch of [
    { headRefOid: null }, { headRefOid: head('b') }, { baseRefName: 'other' },
    { statusCheckRollup: {} }, { url: prUrl(999), number: 999 },
  ]) {
    provider.set(102, pr(102, head('a'), patch));
    const rejected = await orchestrator.rpc('tools/call', { name: 'sync_pr', arguments: handoff });
    expect(rejected.error).toBeTruthy();
    expect((await row(orchestrator, request, wp)).status).toBe('dispatched');
    expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
  }
  provider.set(102, pr(102, head('a'), { changedFiles: undefined, files: [{ path: 'src/new.ts', changeType: 'RENAMED', previous_filename: 'src/old.ts' }], additional_field: true }));
  await sync(orchestrator, wp, 102, head('a'));
  const initial = await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`);
  expect(initial.metadata.pr.changed_files[0].previous_path).toBe('src/old.ts');
  expect(initial.metadata.pr.changed_files_count).toBe(1);
  provider.set(102, pr(102, head('a'), {
    state: 'CLOSED', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN',
    files: [{ path: '', changeType: 'MODIFIED' }],
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'STARTUP_FAILURE' }],
  }));
  await sync(orchestrator, wp, 102, head('a'));
  const failed = await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`);
  expect(failed.metadata.pr.check_summary.status).toBe('failing');
  expect(failed.metadata.pr.merge_state).toEqual({ merged: false, status: 'closed' });
  expect(failed.metadata.pr).toMatchObject({ changed_files: [], changed_files_count: 1, changed_files_available: false });
  expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
  for (const missing of [{ mergedAt: new Date().toISOString(), mergeCommit: null }, { mergedAt: null, mergeCommit: { oid: head('f') } }]) {
    provider.set(102, pr(102, head('a'), { state: 'MERGED', ...missing }));
    await orchestrator.reject('sync_pr', { work_package_id: wp }, 'missing_strong_pr_evidence');
    expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
  }
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.completed_at).toBeNull();
  // An explicitly supplied head still refuses a mismatch, including after merge.
  provider.set(102, pr(102, head('b'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('f') } }));
  await orchestrator.reject('sync_pr', handoff, 'provider_head_mismatch');
  await orchestrator.reject('sync_pr', { work_package_id: wp, head_sha: head('a') }, 'provider_head_mismatch');
  expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
  // GitHub's merge evidence closes the attached PR even when the handoff head is old.
  expect((await orchestrator.call('sync_pr', { work_package_id: wp })).pr_sync.status).toBe('merged');
  expect((await row(orchestrator, request, wp)).status).toBe('ended');
  expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBe('pr_merged');
  expect((await orchestrator.call('sync_pr', { work_package_id: wp })).pr_sync.status).toBe('already_merged');
});

test('typed no-PR closeout resolves blockers once and terminal packages cannot reactivate', async ({ delivery: { factory } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('No code needed');
  const [wp, abandoned, remaining] = (await orchestrator.addPackages([contract('Findings', { repo: 'example/client', base_branch: 'integration' }), contract('Unstarted attempt'), contract('Remaining work')]));
  for (const id of [wp, abandoned]) {
    await orchestrator.call('dispatch_work_package', { work_package_id: id });
    await orchestrator.call('set_blocker', { work_package_id: id, target: unknownRequest('prerequisite'), active: true, summary: 'An explicit prerequisite is missing.' });
    expect(await blockerActive(orchestrator, id)).toBe(true);
  }
  // Merges are recorded from GitHub; close_work_package ends a package without one.
  for (const [args, reason] of [
    [{ outcome: 'merged' }, 'invalid_outcome'],
    [{ outcome: 'pr_merged' }, 'invalid_outcome'],
    [{ outcome: 'completed_no_pr' }, 'missing_evidence'],
    [{ outcome: 'completed_no_pr', evidence: '   ' }, 'missing_evidence'],
    [{ outcome: 'superseded', rationale: 'Replaced.' }, 'missing_successor_work_package_id'],
    [{ outcome: 'abandoned' }, 'missing_rationale'],
    [{ outcome: 'completed_no_pr', evidence: 'Done.', rationale: 'Not used.' }, 'argument_not_used'],
    [{ outcome: 'completed_no_pr', evidence: 'Done.', pr_url: prUrl(105) }, 'unexpected_argument'],
  ] as const) {
    const refused = await orchestrator.reject('close_work_package', { work_package_id: wp, ...args }, reason);
    expect(refused).toMatchObject({ state: 'dispatched', next_action: 'fix_arguments' });
    expect(typeof refused.message).toBe('string');
    expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
    expect(await blockerActive(orchestrator, wp)).toBe(true);
  }
  await orchestrator.call('dispatch_work_package', { work_package_id: remaining });
  expect(((await row(orchestrator, request, remaining)).delivery?.outcome ?? null)).toBeNull();
  const result = await close(orchestrator, wp);
  const scoped = await row(orchestrator, request, wp);
  expect(scoped.repo).toBe('example/client');
  expect(scoped.base_branch).toBe('integration');
  expect((await orchestrator.call('read_work_request', { work_request_id: request, view: 'request' })).work_request.base_branch).toBe('beta');
  const recorded = await progress(orchestrator, wp);
  expect((await close(orchestrator, wp)).work_package_delivery.id).toBe(result.work_package_delivery.id);
  expect(await progress(orchestrator, wp)).toEqual(recorded);
  const conflict = await orchestrator.reject('close_work_package', { work_package_id: wp, outcome: 'completed_no_pr', evidence: 'Replace original evidence' }, 'delivery_outcome_conflict');
  expect(conflict).toMatchObject({ outcome: 'completed_no_pr', state: 'ended', next_action: 'none' });
  expect((await row(orchestrator, request, wp)).delivery).toEqual(scoped.delivery);
  await close(orchestrator, abandoned, 'abandoned', { rationale: 'No implementation was started.' });
  for (const [id, status] of [[wp, 'ended'], [abandoned, 'ended']]) {
    const before = await row(orchestrator, request, id);
    expect(before.status).toBe(status);
    expect(await blockerActive(orchestrator, id)).toBe(false);
    await orchestrator.reject('set_blocker', { work_package_id: id, target: unknownRequest('prerequisite'), active: false, summary: 'Already resolved.' }, 'work_package_ended');
    expect((await row(orchestrator, request, id)).status).toBe(status);
    await orchestrator.reject('edit_plan', { ops: [{ op: 'update_package', work_package_id: id, expected_revision: 1, patch: { title: 'Reactivate' } }] }, 'work_package_ended');
    await orchestrator.reject('close_work_package', { work_package_id: id, outcome: 'skipped' }, 'delivery_outcome_conflict');
    expect((await row(orchestrator, request, id)).delivery).toEqual(before.delivery);
  }
  await close(orchestrator, remaining);
  // An abandoned required scope is still unresolved, even though all statuses are terminal.
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.completed_at).toBeNull();
});

test('blocked handoff accepts new PR and head observations without reviving an older candidate', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Replacement PR observation');
  const [wp] = (await orchestrator.addPackages([contract('Changing candidate')]));
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  await orchestrator.call('set_blocker', { work_package_id: wp, target: unknownRequest('scope'), active: true, summary: 'Resolve scope before accepting handoff.' });
  let priorHeadChanged: string | undefined;
  for (const [number, sha] of [[103, head('a')], [103, head('b')], [104, head('c')], [104, head('a')]] as const) {
    provider.set(number, pr(number, sha));
    const waiting = await sync(orchestrator, wp, number, sha);
    expect(waiting.pr_sync.readiness_reasons).toContain('no_active_blockers');
    const detail = await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`);
    expect(detail.metadata.pr.head_sha).toBe(sha);
    expect(detail.metadata.pr.number).toBe(number);
    expect(detail.metadata.pr.head_changed_at).not.toBe(priorHeadChanged);
    priorHeadChanged = detail.metadata.pr.head_changed_at;
    expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
  }
  await orchestrator.call('set_blocker', { work_package_id: wp, target: unknownRequest('scope'), active: false, summary: 'Scope accepted; continue handoff.' });
  expect((await sync(orchestrator, wp, 104, head('a'))).pr_sync.readiness_reasons).toEqual([]);
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
  provider.set(103, pr(103, head('b'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('e') } }));
  await orchestrator.reject('sync_pr', { work_package_id: wp, url: prUrl(103) }, 'pr_reference_mismatch');
  await orchestrator.reject('sync_pr', { work_package_id: wp }, 'pr_not_merged');
  expect(provider.calls.at(-1)?.argv[2]).toBe('104');
  expect(((await row(orchestrator, request, wp)).delivery?.outcome ?? null)).toBeNull();
  provider.set(104, pr(104, head('a'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('f') } }));
  await orchestrator.call('sync_pr', { work_package_id: wp });
  expect((await row(orchestrator, request, wp)).delivery.pr_number).toBe(104);
  await orchestrator.reject('set_blocker', { work_package_id: wp, target: unknownRequest('scope'), active: false, summary: 'Late resolution.' }, 'work_package_ended');
  expect((await row(orchestrator, request, wp)).status).toBe('ended');
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.completed_at).toBeTruthy();
  await factory.stop();
  let disconnected: unknown;
  try { await orchestrator.rpc('tools/list'); } catch (error) { disconnected = error; }
  expect(disconnected).toBeTruthy();
  const receipts = (await readFile(factory.receipt, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  expect(receipts.at(-2).phase).toBe('request');
  expect(receipts.at(-2).method).toBe('tools/list');
  expect(receipts.at(-1).phase).toBe('failure');
  expect(receipts.at(-1).error).toBe(String(disconnected));
});


test('orchestrator integration holds gate a ready PR without reopening work or changing reviewed evidence', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Final integration authority');
  const [wp, sibling] = (await orchestrator.addPackages([contract('Held delivery'), contract('Independent delivery')]));
  for (const [id, number, sha] of [[wp, 801, head('a')], [sibling, 802, head('b')]] as const) {
    await orchestrator.call('dispatch_work_package', { work_package_id: id });
    provider.set(number, pr(number, sha));
    await sync(orchestrator, id, number, sha);
  }
  const before = await row(orchestrator, request, wp);
  expect(before.status).toBe('ready');
  expect(before.merge_eligibility.eligible).toBe(true);
  const metadata = (await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).metadata;
  const hold = { work_package_id: wp, target: unknownRequest('integration-authority'), active: true, summary: 'Integration requires a final human decision.' };
  await orchestrator.reject('set_blocker', { ...hold, target: { kind: 'pr', id: 'Example/Service#801' } }, 'blocker_cycle');
  const outsider = await factory.client();
  await outsider.request('Unrelated authority');
  expect((await outsider.rpc('tools/call', { name: 'set_blocker', arguments: hold })).error).toBeTruthy();
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
  for (const target of [{ kind: 'work_request', id: ' ' }, { kind: 'free_text', id: 'unknown' }, { kind: 'pr', id: 'example/service#0' }]) {
    await orchestrator.reject('set_blocker', { ...hold, target }, 'invalid_blocker_target');
  }
  expect((await orchestrator.call('set_blocker', hold)).changed).toBe(true);
  expect((await orchestrator.call('set_blocker', hold)).changed).toBe(false);
  const held = (await orchestrator.board(request)).work_packages.find((entry: any) => entry.id === wp);
  expect(held.status).toBe('ready');
  expect(held.merge_eligibility.eligible).toBe(false);
  expect(held.merge_eligibility.reason_codes).toContain('active_blocker');
  expect(held.merge_eligibility.next_action).toBe('wait');
  expect(held.blocker_ids).toEqual(['work_request:' + hold.target.id]);
  expect((await row(orchestrator, request, sibling)).merge_eligibility.eligible).toBe(true);
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).metadata).toEqual(metadata);
  const resolution = { work_package_id: wp, target: hold.target, active: false, summary: 'Integration authorized.' };
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(false);
  expect((await orchestrator.call('set_blocker', resolution)).changed).toBe(true);
  expect((await orchestrator.call('set_blocker', resolution)).changed).toBe(false);
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
  expect((await row(orchestrator, request, wp)).status).toBe('ready');
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).metadata).toEqual(metadata);
  provider.set(801, pr(801, head('a'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('f') } }));
  await orchestrator.call('sync_pr', { work_package_id: wp });
  expect((await row(orchestrator, request, wp)).status).toBe('ended');
  await orchestrator.reject('set_blocker', hold, 'work_package_ended');
  expect(await blockerActive(orchestrator, wp)).toBe(false);
});

test('the watcher wakes a busy orchestrator once for merged and closed PR blockers', async ({ watched: { factory, provider, restart } }) => {
  const orchestrator = await factory.client();
  provider.terminal({ address: orchestrator.terminal!, state: 'live', status: 'working' });
  const request = await orchestrator.request('External prerequisites');
  const [wp, replanning] = await orchestrator.addPackages([contract('Dependent work'), contract('Needs replanning')]);
  const target = (number: number) => ({ kind: 'pr', id: `example/client#${number}` });
  const observe = (number: number, state: 'OPEN' | 'CLOSED' | 'MERGED') => provider.set(number, pr(number, head('a'), {
    url: `https://github.com/example/client/pull/${number}`, state,
  }));
  observe(971, 'OPEN');
  observe(972, 'OPEN');
  observe(973, 'MERGED');
  observe(974, 'OPEN');

  const declaration = { work_package_id: wp, target: { kind: 'pr', id: 'Example/Client#971' }, active: true, summary: 'Wait for the shared change.' };
  expect((await orchestrator.call('set_blocker', declaration)).blocker).toMatchObject({ id: 'pr:example/client#971', target: target(971), state: 'waiting', unknown: false });
  const impossible = { ...declaration, work_package_id: replanning, target: target(974) };
  await orchestrator.call('set_blocker', impossible);
  await orchestrator.call('set_report', { parking: { targets: [target(972), target(973)] } });
  const initial = await orchestrator.board(request);
  expect(initial.blockers).toMatchObject([
    { target: target(972), state: 'waiting' }, { target: target(973), state: 'cleared', next_action: 'dispatch' },
    { target: target(971), work_package_id: wp, state: 'waiting' },
    { target: target(974), work_package_id: replanning, state: 'waiting' },
  ]);

  provider.unreadable.add(971);
  await factory.tick('sweep');
  expect(provider.sent).toEqual([]);
  expect(await blockerActive(orchestrator, wp)).toBe(true);
  expect((await orchestrator.board(request)).blockers.find((blocker: any) => blocker.work_package_id === wp))
    .toMatchObject({ state: 'waiting', unknown: true, next_action: 'wait' });

  provider.unreadable.delete(971);
  observe(971, 'MERGED');
  observe(972, 'CLOSED');
  observe(974, 'CLOSED');
  const restored = await restart();
  const reader = await restored.client(orchestrator.terminal);
  await restored.tick('sweep');
  const wake = [
    '--raw', orchestrator.terminal,
    `<sympp> ${request} example/client#971 cleared. Dispatch. | ${request} example/client#972 impossible. Replan. | ${request} example/client#974 impossible. Replan.</sympp>`,
  ];
  expect(provider.sent).toEqual([wake]);
  expect(await blockerActive(reader, wp)).toBe(false);
  const read = await reader.call('read_work_request', { work_request_id: request });
  expect(read.work_request.next_action).toBe('replan');
  expect((await reader.board(request)).blockers).toMatchObject([
    { target: target(972), state: 'impossible', next_action: 'replan' },
    { target: target(973), state: 'cleared', next_action: 'dispatch' },
    { target: target(971), work_package_id: wp, summary: declaration.summary, state: 'cleared', next_action: 'dispatch' },
    { target: target(974), work_package_id: replanning, state: 'impossible', next_action: 'replan' },
  ]);
  const panel = await reader.inspect('/api/v1/sympp/herdr/dashboard');
  const summary = panel.work_request_details.find((entry: any) => entry.work_request.id === request);
  const detail = await reader.inspect(`/api/v1/sympp/herdr/work-requests/${request}`);
  for (const surface of [summary, detail]) {
    expect(surface.work_request.blockers).toMatchObject([{ target: target(972), state: 'impossible' }, { target: target(973), state: 'cleared' }]);
    expect(surface.work_packages[0].blockers).toMatchObject([{ target: target(971), state: 'cleared' }]);
  }
  await restored.tick('sweep');
  provider.unreadable.add(972);
  provider.unreadable.add(974);
  await restored.tick('sweep');
  await reader.call('set_report', { work_request_id: request, parking: { targets: [target(972), target(973)] } });
  await reader.call('set_blocker', { ...impossible, summary: 'Keep this blocker while the provider is unavailable.' });
  provider.unreadable.delete(972);
  provider.unreadable.delete(974);
  const restarted = await restart();
  await restarted.tick('sweep');
  expect(provider.sent).toEqual([wake]);

  // Reopening gives the PR a new transition. A nonzero send result may still
  // have submitted text, so it does not get a second attempt.
  const replan = ['--raw', orchestrator.terminal, `<sympp> ${request} example/client#972 impossible. Replan.</sympp>`];
  observe(972, 'OPEN');
  await restarted.tick('sweep');
  observe(972, 'CLOSED');
  provider.sendExitCode = 1;
  await restarted.tick('sweep');
  provider.sendExitCode = 0;
  await restarted.tick('sweep');
  expect(provider.sent).toEqual([wake, replan]);

  observe(972, 'OPEN');
  await restarted.tick('sweep');
  const core = provider.core;
  provider.core = null;
  observe(972, 'CLOSED');
  await restarted.tick('sweep');
  const observer = await restarted.client(null);
  expect((await observer.board(request)).blockers[0]).toMatchObject({ target: target(972), state: 'impossible' });
  expect(provider.sent).toEqual([wake, replan]);
  provider.core = core;
  await restarted.tick('sweep');
  expect(provider.sent).toEqual([wake, replan]);
});

test('a package plan edge wakes the orchestrator when its prerequisite delivers', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Package prerequisite');
  const [prerequisite, dependent] = await orchestrator.addPackages([contract('Prerequisite'), contract('Dependent work')]);
  const blocker = await orchestrator.call('set_blocker', {
    work_package_id: dependent, target: { kind: 'work_package', id: prerequisite }, active: true, summary: 'Wait for delivery.',
  });
  expect(blocker.blocker.state).toBe('waiting');
  await close(orchestrator, prerequisite);
  await factory.tick('sweep');
  expect(provider.sent).toEqual([
    ['--raw', orchestrator.terminal, `<sympp> ${request} ${prerequisite} cleared. Dispatch.</sympp>`],
  ]);
  expect((await orchestrator.call('dispatch_work_package', { work_package_id: dependent })).work_package.id).toBe(dependent);
});

test('the watcher wakes a busy owning orchestrator once per merge-ready head, after the core is reachable', async ({ watched: { factory, provider, restart } }) => {
  const orchestrator = await factory.client();
  provider.terminal({ address: orchestrator.terminal!, state: 'live', status: 'working' });
  const request = await orchestrator.request('Merge wakes');
  const [wp] = await orchestrator.addPackages([contract('Ready change', { branch_pattern: 'feature/delivery-911' })]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  const merge = (sha: string) => ['--raw', orchestrator.terminal, `<sympp> ${request} ${wp} example/service#911 ready at ${sha.slice(0, 7)}. Merge.</sympp>`];
  provider.set(911, pr(911, head('a'), { statusCheckRollup: [{ name: 'required', status: 'IN_PROGRESS', conclusion: null }] }));
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).status).toBe('dispatched');
  expect(provider.sent).toEqual([]);

  const core = provider.core;
  provider.core = null;
  provider.set(911, pr(911, head('a')));
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
  expect(provider.sent).toEqual([]);
  provider.core = core;
  await factory.tick('sweep');
  expect(provider.sent).toEqual([merge(head('a'))]);

  const restarted = await restart();
  const reader = await restarted.client(orchestrator.terminal);
  await restarted.tick('sweep');
  await restarted.tick('sweep');
  expect(provider.sent).toEqual([merge(head('a'))]);

  provider.set(911, pr(911, head('b')));
  await restarted.tick('sweep');
  await restarted.tick('sweep');
  expect((await row(reader, request, wp)).status).toBe('ready');
  await restarted.tick('sweep');
  expect(provider.sent).toEqual([merge(head('a')), merge(head('b'))]);
});

test('the watcher wakes the owning orchestrator once per entry into unresolved, and only once someone owns it', async ({ watched: { factory, provider, restart } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Unresolved wakes');
  const [first] = await orchestrator.addPackages([contract('First attempt')]);
  const unresolved = (terminal: string) => ['--raw', terminal, `<sympp> ${request} Unresolved. Complete or replan.</sympp>`];
  await close(orchestrator, first, 'abandoned', { rationale: 'The first approach did not work.' });
  await factory.tick('sweep');
  expect(provider.sent).toEqual([unresolved(orchestrator.terminal!)]);

  const restarted = await restart();
  const reader = await restarted.client(orchestrator.terminal);
  await restarted.tick('sweep');
  expect(provider.sent).toEqual([unresolved(orchestrator.terminal!)]);

  // Replanning leaves unresolved; ending the new package enters it again.
  const [second] = await reader.addPackages([contract('Second attempt')], { work_request_id: request });
  await restarted.tick('sweep');
  await close(reader, second, 'abandoned', { rationale: 'The second approach did not work.' });
  await restarted.tick('sweep');
  await restarted.tick('sweep');
  expect(provider.sent).toEqual([unresolved(orchestrator.terminal!), unresolved(orchestrator.terminal!)]);

  // With no owner the request stays silent until an orchestrator claims it.
  const [third] = await reader.addPackages([contract('Third attempt')], { work_request_id: request });
  await restarted.tick('sweep');
  await close(reader, third, 'abandoned', { rationale: 'The third approach did not work.' });
  provider.terminal({ address: orchestrator.terminal!, state: 'finished' });
  await restarted.tick('terminals');
  await restarted.tick('sweep');
  expect((await reader.call('read_work_request', { work_request_id: request })).work_request.owner_status).toBe('No owner');
  expect(provider.sent).toHaveLength(2);
  const successor = await restarted.client();
  await successor.call('set_report', { work_request_id: request, brief: 'I own this closeout.' });
  await restarted.tick('sweep');
  await restarted.tick('sweep');
  expect(provider.sent.slice(2)).toEqual([unresolved(successor.terminal!)]);
});

test('attached PRs cannot create blocker cycles, including a PR discovered after declaration', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('PR blocker cycles');
  const [first, second, late] = await orchestrator.addPackages([974, 975, 976]
    .map((number) => contract(`Package ${number}`, { branch_pattern: `feature/delivery-${number}` })));
  const declare = (work_package_id: string, number: number) => ({
    work_package_id, target: { kind: 'pr', id: `example/service#${number}` }, active: true, summary: 'The prerequisite PR must merge.',
  });
  for (const [id, number, sha] of [[first, 974, head('a')], [second, 975, head('b')], [late, 976, head('c')]] as const) {
    await orchestrator.call('dispatch_work_package', { work_package_id: id });
    provider.set(number, pr(number, sha));
    if (id !== late) await sync(orchestrator, id, number, sha);
  }

  provider.set(975, pr(975, head('b'), { state: 'CLOSED' }));
  expect((await orchestrator.call('set_blocker', declare(first, 975))).blocker.state).toBe('impossible');
  provider.set(975, pr(975, head('b')));
  await orchestrator.reject('set_blocker', declare(second, 974), 'blocker_cycle');
  await orchestrator.reject('edit_plan', { ops: [{ op: 'set_dependency', from: second, to: first }] }, 'blocker_cycle');
  expect((await orchestrator.call('set_blocker', declare(late, 976))).blocker.state).toBe('waiting');
  await sync(orchestrator, late, 976, head('c'));
  provider.unreadable.add(976);
  await factory.tick('sweep');
  expect((await row(orchestrator, request, late)).blockers).toMatchObject([{ state: 'waiting', unknown: true }]);
  provider.unreadable.delete(976);
  for (const _sweep of [1, 2]) {
    await factory.tick('sweep');
    expect((await row(orchestrator, request, late)).blockers).toMatchObject([{ state: 'impossible', next_action: 'replan' }]);
  }
});

test('the watcher carries a dispatched package through ready to a recorded merge with no orchestrator call, and a restart replays nothing', async ({ watched: { factory, provider, restart } }) => {
  let orchestrator = await factory.client();
  const request = await orchestrator.request('Watched delivery');
  const [wp] = await orchestrator.addPackages([contract('Watched change', { branch_pattern: 'feature/delivery-901' })]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  provider.terminal({
    address: 't7', name: wp, state: 'live', status: 'done',
    labels: { 'sympp.role': 'worker', 'sympp.work_package_id': wp },
  });
  await factory.tick('terminals');
  const detail = () => orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`);
  // A PR from the package branch into another base isn't this package's delivery.
  provider.set(900, pr(900, head('9'), { headRefName: 'feature/delivery-901', baseRefName: 'other' }));
  await factory.tick('sweep');
  expect((await detail()).metadata.pr).toBeFalsy();
  provider.set(901, pr(901, head('a'), { statusCheckRollup: [{ name: 'required', status: 'IN_PROGRESS', conclusion: null }] }));
  await factory.tick('sweep');
  const waiting = await detail();
  expect(waiting.metadata.pr.number).toBe(901);
  expect(waiting.metadata.pr.check_summary.status).toBe('pending');
  expect((await row(orchestrator, request, wp)).status).toBe('dispatched');
  // A head turning failing is recorded, and reads which checks failed, once.
  const pending = (await progress(orchestrator, wp)).length;
  provider.set(901, pr(901, head('a'), { statusCheckRollup: [{ name: 'required', status: 'COMPLETED', conclusion: 'FAILURE' }] }));
  await factory.tick('sweep');
  expect((await progress(orchestrator, wp)).length).toBeGreaterThan(pending);
  expect((await row(orchestrator, request, wp)).pr_signal.checks).toMatchObject({ status: 'failing', failing: ['required'] });
  // A new watcher process starts with no memory: the stored snapshot keeps it
  // from recording the same state, or reading the check details, again.
  const reads = provider.rest.length;
  const recorded = await progress(orchestrator, wp);
  factory = await restart();
  orchestrator = await factory.client(orchestrator.terminal);
  await factory.tick('sweep');
  expect(provider.rest).toHaveLength(reads);
  expect(await progress(orchestrator, wp)).toEqual(recorded);
  provider.set(901, pr(901, head('a')));
  await factory.tick('sweep');
  const ready = await row(orchestrator, request, wp);
  expect(ready.status).toBe('ready');
  expect(ready.merge_eligibility.eligible).toBe(true);
  const qualified = await detail();
  expect(qualified.metadata.pr.check_summary.status).toBe('passing');
  await factory.tick('terminals');
  expect(provider.terminals.get('t7')?.state).toBe('live');
  await factory.tick('sweep');
  expect((await detail()).metadata.pr.checks_changed_at).toBe(qualified.metadata.pr.checks_changed_at);
  const mergeTime = new Date().toISOString();
  provider.set(901, pr(901, head('a'), { state: 'MERGED', mergedAt: mergeTime, mergeCommit: { oid: head('f') } }));
  await factory.tick('sweep');
  const delivered = await row(orchestrator, request, wp);
  expect(delivered.status).toBe('ended');
  expect(delivered.delivery.outcome).toBe('pr_merged');
  expect(delivered.delivery.merge_commit_sha).toBe(head('f'));
  expect(Date.parse(delivered.delivery.pr_merged_at)).toBe(Date.parse(mergeTime));
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.completed_at).toBeTruthy();
  await factory.tick('terminals');
  expect(provider.terminals.get('t7')?.state).toBe('finished');
  // A merged PR is no longer watched.
  const documents = provider.graphql.length;
  await factory.tick('sweep');
  expect(provider.graphql).toHaveLength(documents);
  expect(provider.calls.filter(({ argv }) => argv[0] === 'pr')).toEqual([]);
});

test('an explicit end closes the worker at its forwarded address when Herdr is reachable', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Worker closeout');
  const [wp, skipped, active] = await orchestrator.addPackages([contract('Remote worker'), contract('Unused package'), contract('Active worker')]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp, machine: 'workers' });
  await orchestrator.call('dispatch_work_package', { work_package_id: active, machine: 'stalled' });
  const stalled = 'stalled/t7';
  provider.terminal({
    address: stalled, name: active, state: 'live', labels: { 'sympp.role': 'worker', 'sympp.work_package_id': active },
  });
  await factory.tick('terminals');

  await orchestrator.call('close_work_package', { work_package_id: wp, outcome: 'abandoned', rationale: 'The work is no longer needed.' });
  await orchestrator.call('close_work_package', { work_package_id: skipped, outcome: 'skipped' });

  const labels = { 'sympp.role': 'worker', 'sympp.work_package_id': wp };
  // The worker can be first observed after close. Only the forwarded address owns this binding.
  provider.terminal({ address: 'workers/t7', name: wp, state: 'live', labels });
  provider.terminal({ address: 't7', name: wp, state: 'live', labels: { ...labels, 'sympp.role': 'chief' } });
  provider.terminal({ address: 'other/t7', name: wp, state: 'live', labels: { ...labels, 'sympp.role': 'orchestrator' } });
  provider.terminal({ address: 'workers/t8', name: 'unrelated', state: 'live', labels });
  provider.terminal({ address: 't9', name: skipped, state: 'live', labels: { ...labels, 'sympp.work_package_id': skipped } });

  const core = provider.core;
  provider.core = null;
  await factory.tick('terminals');
  expect(provider.terminals.get('workers/t7')?.state).toBe('live');

  provider.core = core;
  provider.terminalListReplies.push(null, [...provider.terminals.values()].filter(({ address }) => address !== stalled));
  await factory.tick('terminals');
  expect(provider.terminals.get('workers/t7')?.state).toBe('finished');
  for (const address of ['t7', 'other/t7', 'workers/t8', 't9']) {
    expect(provider.terminals.get(address)?.state).toBe('live');
  }
  const detail = await orchestrator.raw(undefined, {}, 'GET', `/api/v1/sympp/herdr/work-requests/${request}`);
  expect(detail.body.work_packages.find((item: any) => item.id === active).worker_terminal.state).toBe('live');
});

test('the watcher unqualifies a retargeted, closed or elsewhere-merged PR and watches a closed one again only once it is synced', async ({ watched: { factory, provider, root } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Watched retargets');
  await mkdir(join(root, 'checkouts'));
  // A package scoped to a local checkout is delivered by its origin's PRs.
  const local = (await githubCheckout(root, 'local', 'beta')).dir;
  const [wp, closing, scoped] = await orchestrator.addPackages([
    contract('Retargeted change', { branch_pattern: 'feature/delivery-920' }), contract('Closed change', { branch_pattern: 'feature/delivery-921' }),
    contract('Local checkout change', { repo: local, base_branch: 'beta', branch_pattern: 'feature/delivery-922' }),
  ]);
  for (const id of [wp, closing, scoped]) await orchestrator.call('dispatch_work_package', { work_package_id: id });
  provider.set(922, pr(922, head('c'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('d') } }));
  provider.set(920, pr(920, head('a')));
  provider.set(921, pr(921, head('b')));
  await factory.tick('sweep');
  for (const id of [wp, closing]) expect((await row(orchestrator, request, id)).status).toBe('ready');
  expect(((await row(orchestrator, request, scoped)).delivery?.outcome ?? null)).toBe('pr_merged');
  // A PR retargeted to another base no longer delivers its package.
  provider.set(920, pr(920, head('a'), { baseRefName: 'other' }));
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).status).toBe('dispatched');
  await orchestrator.reject('sync_pr', { work_package_id: wp, url: prUrl(920) }, 'base_branch_mismatch');
  provider.set(920, pr(920, head('a')));
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).status).toBe('ready');
  // Merged into another base, it unqualifies instead of ending.
  provider.set(920, pr(920, head('a'), { baseRefName: 'other', state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('e') } }));
  await factory.tick('sweep');
  const elsewhere = await row(orchestrator, request, wp);
  expect(elsewhere.status).toBe('dispatched');
  expect(elsewhere.delivery).toBeNull();
  // A closed PR unqualifies its package and is no longer read.
  provider.set(921, pr(921, head('b'), { state: 'CLOSED' }));
  await factory.tick('sweep');
  expect((await row(orchestrator, request, closing)).status).toBe('dispatched');
  const closedReads = () => provider.graphql.filter(({ variables }) => Object.values(variables).includes(921)).length;
  const before = closedReads();
  await factory.tick('sweep');
  expect(closedReads()).toBe(before);
  // Reopened and synced by the orchestrator, it is watched again.
  provider.set(921, pr(921, head('b')));
  expect((await orchestrator.call('sync_pr', { work_package_id: closing, url: prUrl(921) })).work_package.status).toBe('ready');
  provider.set(921, pr(921, head('b'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('f') } }));
  await factory.tick('sweep');
  expect(((await row(orchestrator, request, closing)).delivery?.outcome ?? null)).toBe('pr_merged');
});

test('the watcher holds work on unknown GitHub or Review Suite input and follows the accepted head across base and head changes', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Watched reviews');
  const [wp, other] = await orchestrator.addPackages([
    contract('Reviewed change', { branch_pattern: 'feature/delivery-910' }), contract('Unreviewed change', { branch_pattern: 'feature/delivery-911' }),
  ]);
  const reviewId = (await orchestrator.call('dispatch_work_package', { work_package_id: wp, review_mode: 'fast' })).work_package.review_id;
  await orchestrator.call('dispatch_work_package', { work_package_id: other });
  const review = await installReviewSuite(factory.home);
  const done = (reviewed: string, accepted: string, extra: object = {}) =>
    review.answer({ review: reviewId, done: true, status: 'done', reviewed_head: head(reviewed), accepted_head: head(accepted), progress: '1/1', ...extra });
  const interaction = (check: boolean) => ({ required_checks: 'current_head_required',
    base_interaction: { check, reason: check ? 'shared_paths' : 'inspect_dependencies', paths: check ? ['src/service.ts'] : [], line_overlap_paths: [] } });
  const status = async (id: string) => (await row(orchestrator, request, id)).status;
  // A review accepted for another head doesn't count.
  await done('9', '9');
  provider.set(910, pr(910, head('a')));
  provider.set(911, pr(911, head('b')));
  await factory.tick('sweep');
  expect(await status(wp)).toBe('dispatched');
  expect(await status(other)).toBe('ready');
  await done('a', 'a');
  await factory.tick('sweep');
  expect(await status(wp)).toBe('ready');
  // Unreachable GitHub: nothing moves, and stale work is not merge-eligible.
  provider.github = 'down';
  provider.set(911, pr(911, head('b'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('f') } }));
  await factory.tick('sweep');
  for (const id of [wp, other]) {
    const stale = await row(orchestrator, request, id);
    expect(stale.status).toBe('ready');
    expect(stale.observation_stale).toEqual(['github']);
    expect(stale.merge_eligibility.eligible).toBe(false);
    expect(stale.merge_eligibility.reason_codes).toContain('observation_stale');
  }
  expect((await orchestrator.board(request)).work_packages.find((row: any) => row.id === wp)).toMatchObject({
    next_action: 'wait', observation_stale: ['github'],
    merge_eligibility: { eligible: false, reason_codes: expect.arrayContaining(['observation_stale']) },
  });
  provider.github = 'up';
  await factory.tick('sweep');
  expect(((await row(orchestrator, request, other)).delivery?.outcome ?? null)).toBe('pr_merged');
  expect((await row(orchestrator, request, wp)).observation_stale).toEqual([]);
  // The base merged in with the PR's patch unchanged: the review carries to the new head.
  await done('a', 'c', interaction(false));
  provider.set(910, pr(910, head('c')));
  await factory.tick('sweep');
  expect(await status(wp)).toBe('ready');
  expect((await row(orchestrator, request, wp)).review_signal).toMatchObject({ accepted_head: head('c'), reviewed_head: head('a'), status: 'passed' });
  expect((await orchestrator.board(request)).work_packages.find((row: any) => row.id === wp)).toMatchObject({
    head_sha: head('c'), review: { accepted_head: head('c'), reviewed_head: head('a'), status: 'passed' },
    merge_eligibility: { eligible: true },
  });
  // A base change that touches the PR's paths still needs a targeted check.
  await done('a', 'd', interaction(true));
  provider.set(910, pr(910, head('d')));
  await factory.tick('sweep');
  expect(await status(wp)).toBe('dispatched');
  expect((await row(orchestrator, request, wp)).review_signal).toMatchObject({ accepted_head: head('d'), status: 'inspection_needed' });
  // An unusable Review Suite answer is unknown: it blocks qualifying only.
  await review.answer({ traceback: 'Traceback (most recent call last)' } as object, 1);
  await factory.tick('sweep');
  expect(await status(wp)).toBe('dispatched');
  expect((await orchestrator.board(request)).work_packages.find((entry: any) => entry.id === wp).observation_stale).toEqual(['review']);
  await done('d', 'd');
  await factory.tick('sweep');
  expect(await status(wp)).toBe('ready');
  await review.answer({ traceback: 'Traceback (most recent call last)' } as object, 1);
  await factory.tick('sweep');
  expect(await status(wp)).toBe('ready');
  // A fix commit changed the patch: the review no longer covers the head.
  await review.answer({ review: reviewId, done: false, status: 'stale', review_ladder: 'invalidated', reviewed_head: head('d'), current_head: head('e') });
  provider.set(910, pr(910, head('e')));
  await factory.tick('sweep');
  expect(await status(wp)).toBe('dispatched');
  const recorded = await progress(orchestrator, wp);
  await factory.tick('sweep');
  expect(await progress(orchestrator, wp)).toEqual(recorded);
  // The repository reports checks, so a new head whose checks aren't reported yet stays unproven.
  await done('e', 'g');
  provider.set(910, pr(910, head('g'), { statusCheckRollup: [] }));
  await factory.tick('sweep');
  expect(await status(wp)).toBe('dispatched');
  provider.set(910, pr(910, head('g'), { statusCheckRollup: [{ name: 'required', status: 'COMPLETED', conclusion: 'FAILURE' }] }));
  await factory.tick('sweep');
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).metadata.pr.check_summary.status).toBe('failing');
  provider.set(910, pr(910, head('g')));
  await factory.tick('sweep');
  expect(await status(wp)).toBe('ready');
});

test('the watcher and manual sync read reviews locally for workers on the factory core', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Review routes');
  const factoryCore = provider.core!;
  const desktopRoute = 'operator-desktop-route';
  const localBranch = 'feature/delivery-913';
  const remoteBranch = 'feature/delivery-914';
  const noCiPr = pr(915, head('c'), {
    url: 'https://github.com/example/client/pull/915', baseRefName: 'integration', statusCheckRollup: [],
  });
  const [local, remote, manual] = await orchestrator.addPackages([
    contract('Local worker', { branch_pattern: localBranch }), contract('Remote worker', { branch_pattern: remoteBranch }),
    contract('Local worker without CI', { repo: 'example/client', base_branch: 'integration', branch_pattern: noCiPr.headRefName }),
  ]);
  const dispatch = (id: string) => orchestrator.call('dispatch_work_package', { work_package_id: id, review_mode: 'fast', machine: desktopRoute });
  const localReview = (await dispatch(local)).work_package.review_id;
  const remoteReview = (await dispatch(remote)).work_package.review_id;
  const manualReview = (await dispatch(manual)).work_package.review_id;

  // Bind each worker through the real terminal pass. Their addresses match,
  // but the remote worker was bound from a different core on the same ledger.
  const worker = (address: string, id: string) => provider.terminal({ address, state: 'live', labels: { 'sympp.role': 'worker', 'sympp.work_package_id': id } });
  provider.core = { id: 'remote-core-id', name: 'remote-core' };
  worker('w1', remote);
  await factory.tick('terminals');
  provider.core = factoryCore;
  worker('w1', local);
  worker('w2', manual);
  await factory.tick('terminals');

  const successor = 'rvw_local_successor';
  const review = await installReviewSuite(factory.home);
  const localProgress = { review: localReview, branch: localBranch, done: false, status: 'running', progress: '1/2' };
  await review.cycles({ [localReview]: localProgress });
  for (let sweep = 0; sweep < 2; sweep += 1) await factory.tick('sweep');
  expect(provider.graphql).toHaveLength(2);
  expect(await review.calls()).toEqual([]);
  expect(provider.execRoutes).toEqual([]);

  await orchestrator.board(request);
  const before = (await board(orchestrator, request)).work_packages;
  expect(before.find((item: any) => item.id === local)).toMatchObject({
    status: 'dispatched',
    review_signal: { evidence_id: localReview, current: 1, total: 2, status: 'in_progress' },
  });
  expect(before.find((item: any) => item.id === remote)).toMatchObject({
    status: 'dispatched',
    observation_stale: ['review'], review_signal: { observation_state: 'unknown' },
  });
  const localCalls = async () => (await review.calls()).filter((argv) => argv[1] === localReview).length;
  expect(await localCalls()).toBe(1);
  expect(provider.execRoutes).toEqual([desktopRoute]);

  // A failed discovery does not mean the branch has no PR. The usual sweep
  // still checks reviews and a consumer can use the result it recorded.
  provider.github = 'down';
  await review.cycles({ [localReview]: { ...localProgress, progress: '2/2' }, [manualReview]: {} });
  await factory.tick('sweep');
  expect(await row(orchestrator, request, local)).toMatchObject({
    status: 'dispatched',
    observation_stale: ['github'], review_signal: { current: 2 },
  });
  expect(await localCalls()).toBe(2);
  expect(provider.execRoutes).toEqual([desktopRoute, desktopRoute]);
  provider.github = 'up';
  await factory.tick('sweep');
  expect(await localCalls()).toBe(2);
  expect(provider.execRoutes).toEqual([desktopRoute, desktopRoute]);

  await review.cycles({
    [localReview]: { review: localReview, branch: localBranch, done: false, status: 'replan', superseded_by: { review: successor } },
    [successor]: { review: successor, branch: localBranch, done: true, status: 'done', accepted_head: head('a') },
    [remoteReview]: { review: remoteReview, branch: remoteBranch, done: true, status: 'done', accepted_head: head('b') },
    [manualReview]: {},
  });
  provider.set(913, pr(913, head('a')));
  provider.set(914, pr(914, head('b')));

  await factory.tick('sweep');
  const manualBeforeSync = await row(orchestrator, request, manual);
  expect(manualBeforeSync).toMatchObject({
    status: 'dispatched',
    observation_stale: ['review'],
  });
  await review.cycles({
    [manualReview]: { review: manualReview, branch: noCiPr.headRefName, done: true, status: 'done', accepted_head: noCiPr.headRefOid },
  });
  provider.set(915, noCiPr);
  const synced = await orchestrator.call('sync_pr', { work_package_id: manual, url: noCiPr.url });

  expect(new Set([factoryCore.name, hostname(), desktopRoute]).size).toBe(3);
  expect(await row(orchestrator, request, local)).toMatchObject({
    status: 'ready',
    observation_stale: [], review_signal: { evidence_id: successor, accepted_head: head('a'), status: 'passed' },
  });
  expect(await row(orchestrator, request, remote)).toMatchObject({
    status: 'dispatched',
    observation_stale: ['review'], review_signal: { observation_state: 'unknown' },
    merge_eligibility: { eligible: false, reason_codes: expect.arrayContaining(['observation_stale']) },
  });
  expect(synced.work_package.status).toBe('ready');
  expect(await row(orchestrator, request, manual)).toMatchObject({
    status: 'ready',
    observation_stale: [], review_signal: { accepted_head: noCiPr.headRefOid, status: 'passed' },
  });
  expect(provider.execRoutes).toEqual([desktopRoute, desktopRoute, desktopRoute]);
});

test('a manual sync needs known CI once the repository has CI, unless the orchestrator records an override for that head', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Known CI');
  const [seed, wp, noCi] = await orchestrator.addPackages([
    contract('Checked change'), contract('Unchecked change'), contract('Repository without CI', { repo: 'example/client', base_branch: 'integration' }),
  ]);
  for (const id of [seed, wp, noCi]) await orchestrator.call('dispatch_work_package', { work_package_id: id });
  // One reported check is enough to know the repository has CI.
  provider.set(930, pr(930, head('1')));
  expect((await sync(orchestrator, seed, 930, head('1'))).work_package.status).toBe('ready');
  const quiet = { statusCheckRollup: [] };
  provider.set(931, pr(931, head('a'), quiet));
  const held = await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(931) });
  expect(held.work_package.status).toBe('dispatched');
  expect(held.pr_sync.readiness_reasons).toContain('ci_unknown');
  expect(held.pr_sync.next_action).toBe('wait for CI, or sync_pr with ci_override: "<why CI can be skipped for this head>"');
  await orchestrator.reject('sync_pr', { work_package_id: wp, url: prUrl(931), ci_override: '  ' }, 'blank_ci_override');
  // Without a URL the override names the attached PR's current head.
  const reason = 'Docs-only change; this repository\'s CI does not run on docs.';
  expect((await orchestrator.call('sync_pr', { work_package_id: wp, ci_override: reason })).work_package.status).toBe('ready');
  expect((await row(orchestrator, request, wp)).ci_override).toEqual({ reason, by: orchestrator.address, head: head('a') });
  // The watcher honours the override through pending CI on that head.
  provider.set(931, pr(931, head('a'), { statusCheckRollup: [{ name: 'required', status: 'IN_PROGRESS', conclusion: null }] }));
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).status).toBe('ready');
  // A new head clears it.
  provider.set(931, pr(931, head('b'), { statusCheckRollup: [{ name: 'required', status: 'IN_PROGRESS', conclusion: null }] }));
  await factory.tick('sweep');
  const moved = await row(orchestrator, request, wp);
  expect(moved.status).toBe('dispatched');
  expect(moved.ci_override).toBeUndefined();
  // Failing CI is never overridden: the failure is still recorded, and the error says why.
  provider.set(931, pr(931, head('b'), { statusCheckRollup: [{ name: 'required', status: 'COMPLETED', conclusion: 'FAILURE' }] }));
  const failing = await orchestrator.reject('sync_pr', { work_package_id: wp, url: prUrl(931), ci_override: reason }, 'ci_failing');
  expect(failing).toMatchObject({ state: 'dispatched', next_action: 'fix the failing checks, then sync_pr' });
  expect(failing.message).toContain('never skips failing checks');
  expect((await row(orchestrator, request, wp)).ci_override).toBeUndefined();
  // Each qualification fact that stops holding unqualifies a ready package; a green sync qualifies it again.
  for (const [patch, unmet] of [
    [{ isDraft: true }, 'pr_draft'],
    [{ statusCheckRollup: [{ name: 'required', status: 'COMPLETED', conclusion: 'FAILURE' }] }, 'ci_not_green'],
    [{ state: 'CLOSED' }, 'pr_not_open'],
  ] as const) {
    provider.set(931, pr(931, head('b')));
    expect((await sync(orchestrator, wp, 931, head('b'))).work_package.status).toBe('ready');
    provider.set(931, pr(931, head('b'), patch));
    const unqualified = await sync(orchestrator, wp, 931, head('b'));
    expect(unqualified.work_package.status).toBe('dispatched');
    expect(unqualified.pr_sync.readiness_reasons).toContain(unmet);
  }
  // A repository that has never reported checks qualifies a head without CI.
  provider.set(932, pr(932, head('c'), { ...quiet, url: 'https://github.com/example/client/pull/932', baseRefName: 'integration' }));
  const clientSync = await orchestrator.call('sync_pr', { work_package_id: noCi, url: 'https://github.com/example/client/pull/932' });
  expect(clientSync.work_package.status).toBe('ready');
});

test('only a later check from the same context replaces a cancelled check', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Reopened PR checks');
  const [wp] = await orchestrator.addPackages([contract('Reopened change')]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });

  const check = {
    __typename: 'CheckRun', name: 'PR Checks', workflowName: 'PR Checks', status: 'COMPLETED',
    checkSuite: {
      app: { databaseId: 15368, slug: 'github-actions' },
      workflowRun: { runNumber: 10173, event: 'pull_request_target', workflow: { id: 'workflow-pr-checks' } },
    },
  };
  const cancelled = {
    ...check, conclusion: 'CANCELLED', startedAt: '2026-12-02T16:32:41Z', completedAt: '2026-12-02T16:39:32Z',
    detailsUrl: 'https://github.com/example/service/actions/runs/46926445434/job/143622481372',
  };
  const replacement = {
    ...check, conclusion: 'SUCCESS', startedAt: '2026-12-02T16:40:04Z', completedAt: '2026-12-02T16:51:20Z',
    detailsUrl: 'https://github.com/example/service/actions/runs/46927597531/job/143626832480',
    checkSuite: { ...check.checkSuite, workflowRun: { ...check.checkSuite.workflowRun, runNumber: 10179 } },
  };
  const setChecks = (...checks: object[]) => provider.set(933, pr(933, head('a'), { statusCheckRollup: checks }));
  const read = () => sync(orchestrator, wp, 933, head('a'));

  setChecks(cancelled);
  expect((await read()).pr_sync.readiness_reasons).toContain('ci_not_green');
  for (const candidate of [
    { ...replacement, checkSuite: { ...replacement.checkSuite, workflowRun: { ...replacement.checkSuite.workflowRun, runNumber: 10172 } } },
    { ...replacement, checkSuite: cancelled.checkSuite },
    { ...replacement, checkSuite: { ...replacement.checkSuite, workflowRun: { ...replacement.checkSuite.workflowRun, event: 'push' } } },
    { ...replacement, name: 'Different job' },
    { ...replacement, checkSuite: { ...replacement.checkSuite, app: { databaseId: 500, slug: 'other-app' } } },
    { ...replacement, checkSuite: { ...replacement.checkSuite, workflowRun: { ...replacement.checkSuite.workflowRun, workflow: { id: 'workflow-other' } } } },
  ]) {
    setChecks(cancelled, candidate);
    expect((await read()).pr_sync.readiness_reasons).toContain('ci_not_green');
  }

  const manual = (job: typeof cancelled) => ({
    ...job, checkSuite: { ...job.checkSuite, workflowRun: { ...job.checkSuite.workflowRun, event: 'workflow_dispatch' } },
  });
  setChecks(manual(cancelled), manual(replacement));
  expect((await read()).pr_sync.readiness_reasons).toContain('ci_not_green');

  setChecks(cancelled, { ...replacement, status: 'IN_PROGRESS', conclusion: null });
  expect((await read()).work_package.status).toBe('dispatched');

  setChecks(cancelled, { ...replacement, conclusion: 'FAILURE' });
  await orchestrator.reject('sync_pr', {
    work_package_id: wp, url: prUrl(933), ci_override: 'Skip CI',
  }, 'ci_failing');

  setChecks(replacement, cancelled);
  expect((await read()).work_package.status).toBe('ready');
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).status).toBe('ready');
});

test('the watcher follows worker terminals from launch to exit and never treats an unreachable core as finished', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Watched workers');
  const [wp, quick] = await orchestrator.addPackages([contract('Worker change'), contract('Quick worker')]);
  for (const id of [wp, quick]) await orchestrator.call('dispatch_work_package', { work_package_id: id });
  const next = async (id: string) => (await row(orchestrator, request, id)).activity_signal.next_action;
  expect(await next(wp)).toBe('run_launch_line');
  const worker = (address: string, id: string, state: 'live' | 'finished') =>
    provider.terminal({ address, state, labels: { 'sympp.role': 'worker', 'sympp.work_package_id': id } });
  worker('w1', wp, 'live');
  await factory.tick('terminals');
  expect(await next(wp)).toBe('wait');
  provider.core = null;
  await factory.tick('terminals');
  expect(await next(wp)).toBe('wait');
  provider.core = { id: 'acceptance-core', name: 'acceptance' };
  worker('w1', wp, 'finished');
  await factory.tick('terminals');
  expect(await next(wp)).toBe('inspect_worker');
  // Ending a package ends its worker's work on it.
  const [replaced] = await orchestrator.addPackages([contract('Replaced attempt')]);
  await orchestrator.call('dispatch_work_package', { work_package_id: replaced });
  worker('w3', replaced, 'live');
  await factory.tick('terminals');
  // Herdr's request detail shows each package's worker terminal.
  const workerTerminal = async (id: string) => (await orchestrator.raw(undefined, {}, 'GET', `/api/v1/sympp/herdr/work-requests/${request}`))
    .body.work_packages.find((item: any) => item.id === id).worker_terminal;
  expect(await workerTerminal(replaced)).toMatchObject({ address: 'acceptance/w3', state: 'live', status: 'live' });
  await close(orchestrator, replaced, 'superseded', { successor_work_package_id: quick, rationale: 'The quick worker owns this scope.' });
  expect((await workerTerminal(replaced)).state).toBe('finished');
  // A worker that started and exited between two reads still counts as exited.
  worker('w2', quick, 'finished');
  await factory.tick('terminals');
  await factory.tick('terminals');
  expect(await next(quick)).toBe('inspect_worker');
});

test('only a confirmed vacancy marks No owner and wakes one live chief per vacancy', async ({ watched: { factory, provider, restart } }) => {
  const chief = (address: string, domain: string, state: 'live' | 'finished' = 'live') =>
    provider.terminal({ address, state, labels: { 'sympp.role': 'chief', 'sympp.domain': domain } });
  const creator = await factory.client('t10', { 'sympp.role': 'chief', 'sympp.domain': 'delivery' });
  const request = await creator.request('Needs an orchestrator');
  chief('t01', 'other');
  chief('t02', 'other');
  chief('t10', 'different');
  chief('t20', 'delivery');
  const orchestrator = await factory.client('t30');
  const claim = (client: typeof orchestrator) => client.call('set_report', { work_request_id: request, brief: 'I own this delivery.' });
  const read = async (client = creator) => (await client.call('read_work_request', { work_request_id: request })).work_request;
  const dashboard = async () => (await creator.inspect('/api/v1/sympp/operator/dashboard/hydrated'))
    .work_request_details.find((entry: any) => entry.work_request.id === request).work_request;
  const notice = (target: string) => ['--raw', target, `<sympp> ${request} No owner. Assign an orchestrator.</sympp>`];

  await claim(orchestrator);
  await factory.tick('terminals');
  expect((await dashboard()).worked_on.address).toBe(orchestrator.address);
  provider.terminals.delete(orchestrator.terminal!);
  const core = provider.core;
  provider.core = null;
  await factory.tick('terminals');
  await factory.tick('sweep');
  expect((await read()).owner_status).toBeUndefined();
  expect((await dashboard()).worked_on.address).toBe(orchestrator.address);
  expect(provider.sent).toEqual([]);

  // The longer worker closeout lookup can see a partial roster. It cannot
  // confirm the orchestrator's absence when the normal read fails.
  provider.core = core;
  provider.terminalListReplies.push(null, [...provider.terminals.values()]);
  await factory.tick('terminals');
  expect((await read()).owner_status).toBeUndefined();
  expect(provider.sent).toEqual([]);

  await factory.tick('terminals');
  expect((await dashboard()).owner_status).toBe('No owner');
  expect((await dashboard()).worked_on).toBeFalsy();
  expect((await read()).owner_status).toBe('No owner');
  const native = await creator.inspect(`/api/v1/sympp/herdr/work-requests/${request}`);
  expect(native.work_request.owner_status).toBe('No owner');
  expect(provider.sent).toEqual([notice('t20')]);

  const restored = await restart();
  const reader = await restored.client(null);
  await restored.tick('terminals');
  expect((await read(reader)).owner_status).toBe('No owner');
  expect(provider.sent).toEqual([notice('t20')]);

  for (const [address, exited, expected] of [
    ['t31', ['t20'], 't10'],
    ['t32', ['t10'], 't01'],
    ['t33', ['t01', 't02'], null],
  ] as const) {
    const successor = await restored.client(address);
    await claim(successor);
    expect((await read(reader)).owner_status).toBeUndefined();
    for (const terminal of exited) provider.terminal({ address: terminal, state: 'finished' });
    provider.terminal({ address, state: 'finished' });
    const count = provider.sent.length;
    await restored.tick('terminals');
    expect((await read(reader)).owner_status).toBe('No owner');
    expect(provider.sent.slice(count)).toEqual(expected ? [notice(expected)] : []);
  }
});
