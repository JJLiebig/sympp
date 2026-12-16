import { expect } from 'e2e';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseBoard } from '../../integrations/herdr-next/mods/sympp/model.js';
import { contract, unknownRequest } from '../support/factory.js';
import { blockerActive, close, head, installReviewSuite, pr, prUrl, progress, row, sync, test } from '../support/delivery.js';
import { git, githubOrigin, repository } from '../support/worktree-git.js';

test('deployment truth requires every delivered revision and survives rollback or unavailable history', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Deployment truth');
  const ids = await orchestrator.addPackages([contract('First revision'), contract('Second revision')]);
  for (const [index, wp] of ids.entries()) {
    await orchestrator.call('dispatch_work_package', { work_package_id: wp });
    const sha = head(index === 0 ? 'a' : 'b');
    provider.set(710 + index, pr(710 + index, sha, { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: sha } }));
    await sync(orchestrator, wp, 710 + index, sha);
  }
  const hydrated = async () => (await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated'))
    .work_request_details.find((detail: any) => detail.work_request.id === request).work_request;
  const completed = (await hydrated()).completed_at;
  expect(completed).toBeTruthy();
  const configRoot = join(factory.home, '.agents', 'splusplus');
  await mkdir(configRoot, { recursive: true });
  const api = (path: string, value: object, exitCode = 0) => provider.apiReplies.set(path, { stdout: JSON.stringify(value), exitCode });
  api('repos/example/service', { default_branch: 'trunk' });
  for (const [sha, target, status] of [['a', 'c', 'ahead'], ['b', 'c', 'ahead'], ['a', 'd', 'ahead'], ['b', 'd', 'diverged']]) {
    api(`repos/example/service/compare/${head(sha)}...${head(target)}?per_page=1`, { status });
  }
  const run = (id: number, sha: string, hour: number, patch: object = {}) => ({
    id, head_sha: head(sha), conclusion: 'success', status: 'completed', event: 'push',
    updated_at: `2026-10-10T${hour}:00:00Z`, repository: { full_name: 'example/service' },
    head_repository: { full_name: 'example/service' }, ...patch,
  });
  const observe = async (workflow: string, runs: object[], expected: object, exitCode = 0, total = runs.length) => {
    api(`repos/example/service/actions/workflows/${workflow}/runs?per_page=100&page=1`, { workflow_runs: runs, total_count: total }, exitCode);
    await writeFile(join(configRoot, 'operator-board.json'), JSON.stringify({
      repos: { 'example/service': { deploy_workflows: { dev: workflow } } },
    }));
    await expect.poll(async () => (await hydrated()).deployments['example/service'].dev).toMatchObject(expected);
    expect((await hydrated()).completed_at).toBe(completed);
  };
  const good = run(3, 'c', 11);
  const rollback = run(2, 'd', 12);
  await observe('deployed.yml', [good], { status: 'ok', revision: head('c') });
  await observe('rollback.yml', [good, rollback], { reason: 'not_deployed' });
  const firstPage = [
    run(7, 'c', 16, { event: 'pull_request' }),
    run(4, 'c', 15, { head_repository: { full_name: 'outsider/service' } }),
    ...Array.from({ length: 98 }, (_, i) => run(20 + i, 'c', 11)),
  ];
  api('repos/example/service/actions/workflows/retry.yml/runs?per_page=100&page=2', {
    workflow_runs: [run(1, 'd', 14, { run_attempt: 2 })], total_count: 101,
  });
  await observe('retry.yml', firstPage, { reason: 'not_deployed' }, 0, 101);
  await observe('unavailable.yml', [], { reason: 'unavailable', observed_at: expect.any(String) }, 1);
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
  const onlyNoPr = await orchestrator.request('No deployed revision');
  const [investigation] = (await orchestrator.addPackages([contract('No code delivery', { kind: 'investigation' })]));
  await orchestrator.call('dispatch_work_package', { work_package_id: investigation });
  await close(orchestrator, investigation);
  const final = await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated');
  expect(final.work_request_details.find((detail: any) => detail.work_request.id === onlyNoPr).work_request.deployments).toBeUndefined();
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
  const deep = await orchestrator.call('dispatch_work_package', { ...args, review_mode: 'deep' });
  expect(deep.worktree.path).toBe(first.worktree.path);
  expect(deep.work_package.review_id).not.toBe(reviewId);
  expect(await row(orchestrator, request, wp)).toMatchObject({ status: "dispatched", merge_eligibility: { eligible: false } });
  expect((await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(113) })).work_package.status).toBe('dispatched');
  await review.answer({ review: deep.work_package.review_id, done: true, status: 'done', accepted_head: head('a') });
  expect((await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(113) })).work_package.status).toBe('ready');
});

const impact = {
  approved_outcome: 'A write commits atomically.',
  consequence: 'A timeout leaves a partial payment recorded.',
};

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
  // The provisional attachment during an outage can be corrected on the reviewed branch.
  provider.set(111, pr(111, head('a')));
  await review.answer({}, 1);
  await sync(orchestrator, wp, 111, head('a'));
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(false);
  provider.set(112, pr(112, head('a')));
  await review.answer({ ...completed, review: reviewId });
  await sync(orchestrator, wp, 112, head('a'));
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);

  // Even a missing successor prevents a later rollback to the accepted root.
  await review.cycles({ [reviewId]: predecessor });
  expect((await sync(orchestrator, wp, 112, head('a'))).pr_sync.readiness_reasons).toContain('review_unknown');
  await orchestrator.reject('dispatch_work_package', { work_package_id: wp, review_mode: 'none' }, 'review_in_progress');
  await review.answer({ ...completed, review: reviewId });
  await factory.tick('sweep');
  expect(await row(orchestrator, request, wp)).toMatchObject({ observation_stale: ['review'], merge_eligibility: { eligible: false } });
  await review.cycles({ [reviewId]: predecessor, [successor]: intermediate, [latest]: { ...completed, done: false, status: 'created' } });
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(false);
  await review.cycles({ [reviewId]: predecessor, [successor]: intermediate, [latest]: completed });
  await factory.tick('sweep');
  expect(await row(orchestrator, request, wp)).toMatchObject({
    status: 'ready', merge_eligibility: { eligible: true },
    review_signal: { evidence_id: latest, mode: 'deep' },
  });
  // A previously accepted ancestor cannot take the place of its clean successor.
  await review.cycles({ [reviewId]: { ...completed, review: reviewId } });
  await factory.tick('sweep');
  expect(await row(orchestrator, request, wp)).toMatchObject({
    observation_stale: ['review'], merge_eligibility: { eligible: false }, review_signal: { evidence_id: latest },
  });
  await review.cycles({ [reviewId]: predecessor, [successor]: intermediate, [latest]: completed });
  await sync(orchestrator, wp, 112, head('a'));
  const loseHost = async () => {
    expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
    await review.answer({}, 1);
    expect((await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(112) })).pr_sync.readiness_reasons).toContain('review_unknown');
    expect(await row(orchestrator, request, wp)).toMatchObject({
      status: 'ready', observation_stale: ['review'], merge_eligibility: { eligible: false },
    });
  };
  const correction = 'rvw_correction';
  const linked = (cycle: object) => review.cycles({ [reviewId]: predecessor, [successor]: intermediate,
    [latest]: { ...completed, superseded_by: { review: correction } }, [correction]: { branch, ...cycle, review: correction } });
  const pending = { status: 'awaiting_reply', comments: { open: 1 } };
  const held = async () => {
    const calls = await review.calls();
    const entry = (await orchestrator.board(request)).work_packages.find((item: any) => item.id === wp);
    expect(entry.merge_eligibility.eligible).toBe(false);
    expect(entry.next_action).not.toBe('merge_pr');
    expect((await row(orchestrator, request, wp)).review_signal).toMatchObject({ evidence_id: correction, comments: { open: 1 } });
    expect(await review.calls()).toEqual(calls);
  };
  await loseHost();
  await linked(pending);
  await orchestrator.reject('dispatch_work_package', { work_package_id: wp, review_mode: 'none' }, 'review_in_progress');
  await held();
  await linked(completed);
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);

  // With a healthy host, no stale marker can stand in for the review check.
  await linked(pending);
  await orchestrator.reject('dispatch_work_package', { work_package_id: wp, review_mode: 'none' }, 'review_in_progress');
  await held();
  expect((await row(orchestrator, request, wp)).merge_eligibility.reason_codes).toContain('review_not_done');
  await linked(completed);
  await factory.tick('sweep');

  await loseHost();
  const receipt = { review: correction, decision: 'CONTINUE', head: head('a') };
  const convergence = { accepted_findings_heads: 3, continue_used: false, exception_used: false, paused_head: receipt.head, recommendations: ['CONTINUE'] };
  await linked({ ...pending, status: 'convergence_pause', convergence });
  expect(await orchestrator.call('approve_review', {
    ...impact, work_package_id: wp, decision: receipt.decision, reason: 'Complete the write in a single transaction.',
  })).toEqual(receipt);
  await held();
  expect(await row(orchestrator, request, wp)).toMatchObject({
    status: 'ready', observation_stale: ['review'], merge_eligibility: { eligible: false },
  });
  await linked({ ...completed, convergence: { ...convergence, continue_used: true, decisions: [receipt] } });
  await sync(orchestrator, wp, 112, head('a'));
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
  await linked({ ...completed, branch: 'feature/another' });
  expect((await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(112) })).pr_sync.readiness_reasons).toContain('review_unknown');
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(false);
});

test('a passed fallback qualifies on first sync without releasing predecessor corrections', async ({ watched: { factory, provider } }) => {
  const owner = await factory.client();
  const request = await owner.request('Retain the original correction');
  const branch = 'feature/' + 'x'.repeat(233);
  const [wp] = await owner.addPackages([contract('Keep the fallback review', { branch_pattern: branch })]);
  const args = { work_package_id: wp, review_mode: 'fast' };
  const id = (await owner.call('dispatch_work_package', args)).work_package.review_id;
  const review = await installReviewSuite(factory.home);
  const fallback = 'rvw_fallback01';
  const passed = { review: fallback, branch, mode: 'deep', status: 'done', done: true, accepted_head: head('a') };
  const original = { review: id, branch, superseded_by: { review: fallback } };
  const counted = { ...original, convergence: { accepted_findings_heads: 1, decisions: [] } };
  provider.set(125, pr(125, head('a'), { headRefName: branch }));
  await review.cycles({ [id]: counted, [fallback]: passed });
  await sync(owner, wp, 125, head('a'));
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(true);
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'none' }, 'review_in_progress');
  await review.cycles({ [id]: original, [fallback]: passed });
  await factory.tick('sweep');
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(false);
  await review.cycles({ [id]: counted, [fallback]: { ...passed, convergence: { accepted_findings_heads: 0, decisions: [] } } });
  await sync(owner, wp, 125, head('a'));
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(true);
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'deep' }, 'review_in_progress');
});

test('a delayed sync or a recreated root cannot replace an open linked review', async ({ watched: { factory, provider } }) => {
  const owner = await factory.client();
  const request = await owner.request('Keep linked findings');
  const branch = 'feature/delivery-123';
  const [wp] = await owner.addPackages([contract('Review a replacement', { branch_pattern: branch })]);
  const args = { work_package_id: wp, review_mode: 'fast' };
  const id = (await owner.call('dispatch_work_package', args)).work_package.review_id;
  const review = await installReviewSuite(factory.home);
  const clean = { review: id, branch, done: true, status: 'done', accepted_head: head('a') };
  provider.set(123, pr(123, head('a')));
  const pause = await review.pause(clean);
  const syncRead = owner.reject('sync_pr', { work_package_id: wp, url: prUrl(123) }, 'review_changed');
  await pause.started;
  try {
    await review.answer({ review: id, branch, status: 'awaiting_reply', comments: { open: 1 } });
    await factory.tick('sweep');
  } finally {
    await pause.release();
  }
  await syncRead;
  await review.cycles({});
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'none' }, 'review_in_progress');
  const leaf = 'rvw_linkedleaf';
  const next = 'rvw_recovered';
  const link = (review: string, target: string) => ({ review, branch, superseded_by: { review: target } });
  await review.cycles({ [id]: link(id, leaf), [leaf]: { review: leaf, branch, status: 'awaiting_reply', comments: { open: 1 } } });
  await factory.tick('sweep');
  expect((await row(owner, request, wp)).review_signal.evidence_id).toBe(leaf);
  await review.cycles({});
  await factory.tick('sweep');
  await review.answer(clean);
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'none' }, 'review_in_progress');
  expect((await sync(owner, wp, 123, head('a'))).work_package.status).toBe('dispatched');
  await review.cycles({ [id]: link(id, leaf), [leaf]: link(leaf, next), [next]: { ...clean, review: next } });
  expect((await sync(owner, wp, 123, head('a'))).work_package.status).toBe('ready');
});

test('an open finding or a counted fix survives replacement PRs and missing review cycles', async ({ watched: { factory, provider } }) => {
  const owner = await factory.client();
  const request = await owner.request('Keep the current review');
  const branch = 'feature/delivery-121';
  const [wp] = await owner.addPackages([contract('Import recordings', { branch_pattern: branch })]);
  const args = { work_package_id: wp, review_mode: 'fast' };
  const id = (await owner.call('dispatch_work_package', args)).work_package.review_id;
  const review = await installReviewSuite(factory.home);
  const started_at = '2026-01-02T01:00:00Z';
  const pending = { review: id, branch, started_at, status: 'awaiting_reply', comments: { open: 1 } };
  await review.answer(pending);
  provider.set(124, pr(124, head('a')));
  // Even a refused first attachment can be the only witness to a finding.
  await owner.reject('sync_pr', { work_package_id: wp, url: prUrl(124) }, 'pr_reference_mismatch');
  await review.cycles({});
  await owner.reject('sync_pr', { work_package_id: wp, url: prUrl(124) }, 'pr_reference_mismatch');
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'deep' }, 'review_in_progress');
  // A clean resolution releases the old cycle. A failed launch of the new one is recoverable.
  await review.answer({ review: id, branch, started_at, status: 'done', done: true, accepted_head: head('a') });
  await owner.reject('sync_pr', { work_package_id: wp, url: prUrl(124) }, 'pr_reference_mismatch');
  await owner.call('dispatch_work_package', { ...args, review_mode: 'deep' });
  await review.cycles({});
  const current = (await owner.call('dispatch_work_package', args)).work_package.review_id;
  expect(current).not.toBe(id);
  // A refused replay can also be the first evidence, before a PR or sweep.
  await review.answer({ ...pending, review: current });
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'none' }, 'review_in_progress');
  await review.cycles({});
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'deep' }, 'review_in_progress');
  provider.set(121, pr(121, head('a')));
  const clean = { review: current, branch, started_at, done: true, status: 'done', accepted_head: head('a') };
  const paused = await review.pause(clean);
  const replay = owner.reject('dispatch_work_package', { ...args, review_mode: 'none' }, 'review_in_progress');
  await paused.started;
  try {
    await review.answer({ ...pending, review: current });
    await factory.tick('sweep');
    expect((await row(owner, request, wp)).review_signal.comments.open).toBe(1);
  } finally {
    await paused.release();
  }
  await replay;
  await review.cycles({});
  provider.set(122, pr(122, head('b')));
  await owner.reject('sync_pr', { work_package_id: wp, url: prUrl(122) }, 'pr_reference_mismatch');
  provider.set(122, pr(122, head('b'), { headRefName: branch }));
  expect((await sync(owner, wp, 122, head('b'))).work_package.status).toBe('dispatched');
  await factory.tick('sweep');
  expect((await row(owner, request, wp)).review_signal.status).toBe('not_started');
  await owner.reject('dispatch_work_package', { ...args, machine: 'elsewhere' }, 'review_in_progress');
  await owner.reject('dispatch_work_package', args, 'review_in_progress');
  await review.answer({ ...clean, started_at: '2026-01-03T01:00:00Z', accepted_head: head('b') });
  expect((await sync(owner, wp, 122, head('b'))).work_package.status).toBe('dispatched');
  await review.answer({ ...pending, review: current, convergence: { accepted_findings_heads: 0, decisions: [] } });
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'deep' }, 'review_in_progress');
  expect((await owner.call('dispatch_work_package', args)).work_package.review_id).toBe(current);
  const counted = { ...clean, accepted_head: head('b'), convergence: { accepted_findings_heads: 1, decisions: [] } };
  await review.answer(counted);
  expect((await sync(owner, wp, 122, head('b'))).work_package.status).toBe('ready');
  await review.cycles({});
  await factory.tick('sweep');
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(false);
  await owner.reject('dispatch_work_package', args, 'review_in_progress');
  await review.answer({ ...clean, accepted_head: head('b') });
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'none' }, 'review_in_progress');
  expect((await sync(owner, wp, 122, head('b'))).work_package.status).toBe('dispatched');
  await factory.tick('sweep');
  await owner.reject('dispatch_work_package', args, 'review_in_progress');
  await review.answer(counted);
  expect((await sync(owner, wp, 122, head('b'))).work_package.status).toBe('ready');

  // A gap in successor history cannot zero the correction count.
  const next = 'rvw_next0001';
  const root = { ...clean, superseded_by: { review: next } };
  await review.cycles({ [current]: root });
  await factory.tick('sweep');
  await review.cycles({ [current]: root, [next]: { ...clean, review: next, accepted_head: head('b') } });
  expect((await sync(owner, wp, 122, head('b'))).pr_sync.readiness_reasons).toContain('review_unknown');
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(false);
  const restored = { [current]: root, [next]: { ...counted, review: next } };
  await review.cycles(restored);
  await sync(owner, wp, 122, head('b'));
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(true);

  // A readable successor with a reduced count also establishes the new path.
  const leaf = 'rvw_next0002';
  const extended = { ...restored, [next]: { ...restored[next], superseded_by: { review: leaf } } };
  await review.cycles({ ...extended, [leaf]: { ...pending, review: leaf, convergence: { accepted_findings_heads: 0, decisions: [] } } });
  expect((await sync(owner, wp, 122, head('b'))).pr_sync.readiness_reasons).toContain('review_unknown');
  await review.cycles(restored);
  await factory.tick('sweep');
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(false);
  await review.cycles({ ...extended, [leaf]: { ...counted, review: leaf } });
  await sync(owner, wp, 122, head('b'));
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(true);
});

test('a review continuation belongs to the owner and only a chief can grant a final blocking fix', async ({ watched: { factory, provider, root } }) => {
  const local = await repository(root, 'review-evidence');
  await githubOrigin(root, local, 'example/service');
  const owner = await factory.client();
  const other = await factory.client();
  const chief = await factory.client('chief', { 'sympp.role': 'chief' });
  const request = await owner.request('Converge on the required fix');
  await owner.call('record_decision', { work_request_id: request, decision: 'Keep writes atomic.', rationale: 'No partial data.', scope_impact: 'Writes.' });
  const branch = 'feature/delivery-117';
  const [dependent, wp] = await owner.addPackages([contract('Rollout'), contract('One fix', { branch_pattern: branch, acceptance_criteria: ['Apply Decision 1.'] })]);
  await owner.call('edit_plan', { ops: [{ op: 'set_dependency', from: dependent, to: wp, blocked_step: 'Rollout', reason: 'the atomic write' }] });
  const overview = async () => (await owner.call('read_work_request', { work_request_id: request })).work_request;
  const args = { work_package_id: wp, review_mode: 'normal', target_repo_root: local.checkout };
  const launch = await owner.call('dispatch_work_package', args);
  const id = launch.work_package.review_id;
  const review = await installReviewSuite(factory.home);
  const initial = { continue_used: false, exception_used: false, accepted_findings_heads: 2 };
  await review.answer({ review: id, branch, status: 'awaiting_reply', convergence: initial });
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'deep' }, 'review_in_progress');
  await review.answer({}, 1);
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'none' }, 'review_in_progress');
  provider.set(117, pr(117, head('c')));
  const first = { decision: 'CONTINUE', review: id, head: head('a') };
  const proceed = { ...impact, work_package_id: wp, decision: first.decision, reason: 'Finish the required atomic write in this patch.' };
  const pause = { review: id, branch, started_at: '2026-01-02T01:00:00Z', status: 'convergence_pause', done: false, next_action: 'caller_decision',
    convergence: { ...initial, accepted_findings_heads: 3, paused_head: first.head, recommendations: ['CONTINUE'] } };
  await review.answer(pause);
  await owner.reject('approve_review', { ...proceed, approved_outcome: ' ' }, 'missing_approved_outcome');
  await other.reject('approve_review', proceed, 'review_owner_required');
  await chief.reject('approve_review', proceed, 'review_owner_required');
  const continued = { ...initial, accepted_findings_heads: 4, continue_used: true, decisions: [first] };
  const passed = { review: id, branch, started_at: pause.started_at, done: true, status: 'done', accepted_head: head('c'),
    convergence: { ...continued, accepted_findings_heads: 3 } };
  // A standalone decision, even on a passing review at the PR head, grants nothing.
  await review.answer(passed);
  expect((await sync(owner, wp, 117, head('c'))).work_package.status).toBe('dispatched');
  await factory.tick('sweep');
  expect(await row(owner, request, wp)).toMatchObject({
    review_signal: { status: 'unauthorized_review_decision', decision: 'CONTINUE', next_action: 'approve_review' }, merge_eligibility: { eligible: false },
  });
  await review.cycles({});
  await factory.tick('sweep');
  const restart = '2026-01-03T01:00:00Z';
  await review.answer({ ...pause, started_at: restart, convergence: { ...pause.convergence, paused_head: head('d') } });
  await owner.reject('approve_review', proceed, 'review_changed');
  await review.answer({ ...passed, started_at: restart });
  await owner.reject('approve_review', proceed, 'review_changed');
  await review.answer(pause);
  expect(await owner.call('approve_review', { ...proceed, consequence: impact.consequence + ' raw_secret_fixture' })).toEqual(first);
  const initialAssignment = await readFile(launch.assignment_file, 'utf8');
  expect(initialAssignment).toContain(impact.consequence + ' [REDACTED]');
  expect(initialAssignment).not.toContain('raw_secret_fixture');
  expect(await owner.call('approve_review', { ...proceed, reason: 'Changed on retry' })).toEqual(first);
  expect(await readFile(launch.assignment_file, 'utf8')).toBe(initialAssignment);
  const leaf = 'rvw_upgrade0001';
  const linked = (value: object) => review.cycles({ [id]: { review: id, branch, superseded_by: { review: leaf } }, [leaf]: { ...value, review: leaf } });
  const last = { decision: 'EXCEPTION', review: leaf, head: head('b'), reason: 'Roll back the partial write on timeout.' };
  const exception = { ...impact, work_package_id: wp, decision: last.decision, reason: last.reason };
  await linked({ ...pause, convergence: { ...continued, paused_head: last.head, recommendations: ['EXCEPTION'] } });
  await factory.tick('sweep');
  expect(await overview()).toMatchObject({ next_action: 'approve_review', next_actor: 'chief' });
  expect((await chief.board(request)).recovery.approve_review).toContain('package');
  const paused = await chief.readPackage(request, wp);
  expect(paused.approved_scope).toBeUndefined();
  expect(paused.selected_decisions).toMatchObject([{ sequence: 1, decision: 'Keep writes atomic.' }]);
  await owner.reject('approve_review', proceed, 'review_changed');
  await owner.reject('approve_review', exception, 'chief_only');
  await chief.reject('approve_review', { ...exception, consequence: ' ' }, 'missing_consequence');
  await chief.reject('approve_review', { ...exception, reason: ' ' }, 'missing_reason');
  await chief.reject('approve_review', { ...exception, reason: 'Remove raw_secret_fixture' }, 'sensitive_reason');
  const { result } = await chief.tool('approve_review', { ...exception, reason: `  ${last.reason}  ` });
  expect(result.structuredContent).toEqual(last);
  expect(result.content[0].text).toContain(last.reason);
  const assignment = await readFile(launch.assignment_file, 'utf8');
  for (const evidence of [impact.approved_outcome, impact.consequence, proceed.reason, last.reason]) expect(assignment).toContain(evidence);
  const retry = await chief.call('approve_review', exception);
  expect(retry).toEqual(last);
  await chief.reject('approve_review', { ...exception, reason: 'Another fix' }, 'review_changed');
  await owner.reject('dispatch_work_package', { ...args, review_mode: 'none' }, 'review_in_progress');
  const used = { ...continued, accepted_findings_heads: 5, exception_used: true, decisions: [first, retry] };
  await linked({ ...pause, next_action: 'split_or_redesign', convergence: used });
  await chief.reject('approve_review', exception, 'review_changed');
  await factory.tick('sweep');
  expect((await row(owner, request, wp)).review_signal.next_action).toBe('split_or_redesign');
  expect(await overview()).toMatchObject({ next_action: 'split_or_redesign', next_actor: owner.address });
  await linked({ ...passed, convergence: { ...used, decisions: [first, { ...last, reason: 'Another fix' }] } });
  expect((await sync(owner, wp, 117, head('c'))).work_package.status).toBe('dispatched');
  await linked({ ...passed, convergence: used });
  await factory.tick('sweep');
  expect((await row(owner, request, wp)).merge_eligibility.eligible).toBe(true);
  expect(await overview()).toMatchObject({ next_action: 'merge_pr', next_actor: owner.address });
  await linked({ ...passed, convergence: { ...used, decisions: [first, { ...last, head: head('d') }] } });
  expect((await sync(owner, wp, 117, head('c'))).work_package.status).toBe('dispatched');
});

test('only the owner can confirm a consumed continuation and a later exception still needs a chief', async ({ watched: { factory, provider } }) => {
  const owner = await factory.client();
  const other = await factory.client();
  const chief = await factory.client('chief', { 'sympp.role': 'chief' });
  const request = await owner.request('Recover existing decisions');
  const [current, legacy] = await owner.addPackages([
    contract('Current review', { branch_pattern: 'feature/delivery-118' }), contract('Legacy review', { branch_pattern: 'feature/delivery-119' }),
  ]);
  const review = await installReviewSuite(factory.home);
  for (const [wp, number, sha] of [[current, 118, head('b')], [legacy, 119, head('c')]] as const) {
    const args = { work_package_id: wp, review_mode: 'normal' };
    const id = (await owner.call('dispatch_work_package', args)).work_package.review_id;
    const confirm = { ...impact, work_package_id: wp, decision: 'CONTINUE', reason: 'Finish the rollback required for atomic writes.' };
    const first = wp === current ? { decision: 'CONTINUE', review: id, head: head('a') } : { decision: 'CONTINUE', reason: 'budget_exhausted' };
    const continued = { continue_used: true, exception_used: false, decisions: [first] };
    const passed = { review: id, status: 'done', done: true, accepted_head: sha, convergence: continued };
    provider.set(number, pr(number, sha));
    if (wp === current) {
      for (const invalid of [{ ...first, head: 'bad' }, { ...first, review: 'rvw_unrelated' }, { decision: 'CONTINUE', reason: 'other' }]) {
        await review.answer({ ...passed, convergence: { ...continued, decisions: [invalid] } });
        await owner.reject('approve_review', confirm, 'review_changed');
      }
    }
    await review.answer(passed);
    const blocked = await sync(owner, wp, number, sha);
    expect(blocked.work_package.status).toBe('dispatched');
    expect(blocked.pr_sync.next_action).toContain('approve_review');
    const board = async () => (await owner.board(request)).work_packages.find((entry: any) => entry.id === wp);
    expect(await board()).toMatchObject({
      next_actor: 'orchestrator', next_action: 'approve_review', review: { decision: 'CONTINUE' }, merge_eligibility: { eligible: false },
    });
    await other.reject('approve_review', confirm, 'review_owner_required');
    await chief.reject('approve_review', confirm, 'review_owner_required');
    const receipt = await owner.call('approve_review', confirm);
    expect(receipt).toMatchObject({ review: id, decision: 'CONTINUE', reason: confirm.reason, actor_id: owner.address, already_consumed: true, next_action: 'sync_pr' });
    expect(receipt.head).toBe(wp === current ? head('a') : undefined);
    await owner.reject('approve_review', { ...confirm, reason: 'Replace prior decision' }, 'review_changed');
    if (wp === current) {
      await factory.tick('sweep');
      expect((await board()).merge_eligibility.eligible).toBe(true);
      continue;
    }
    expect((await sync(owner, wp, number, sha)).work_package.status).toBe('ready');

    const leaf = 'rvw_successor0119';
    const branch = 'feature/delivery-119';
    const linked = (value: object) => review.cycles({ [id]: { review: id, branch, superseded_by: { review: leaf } }, [leaf]: { ...value, review: leaf, branch } });
    const last = { decision: 'EXCEPTION', review: leaf, head: head('d'), reason: 'Recover the missing rollback on timeout.' };
    const exception = { ...impact, work_package_id: wp, decision: last.decision, reason: last.reason };
    const used = { ...continued, exception_used: true, decisions: [first, last] };
    await linked({ ...passed, convergence: used });
    await chief.reject('approve_review', exception, 'review_changed');
    expect((await sync(owner, wp, number, sha)).work_package.status).toBe('dispatched');
    await linked({ status: 'convergence_pause', convergence: { ...continued, paused_head: last.head, recommendations: ['EXCEPTION'] } });
    await sync(owner, wp, number, sha);
    expect(await board()).toMatchObject({ next_actor: 'chief', next_action: 'approve_review' });
    expect(await chief.call('approve_review', exception)).toMatchObject({ head: last.head, decision: last.decision });
    await linked({ ...passed, accepted_head: head('d'), convergence: used });
    expect((await sync(owner, wp, number, sha)).work_package.status).toBe('dispatched');
    await linked({ ...passed, convergence: used });
    expect((await sync(owner, wp, number, sha)).work_package.status).toBe('ready');
  }
});

test('manual closeout refuses wrong head or repository and incomplete merge evidence', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Untrusted delivery evidence');
  const [wp] = await orchestrator.addPackages([contract('Evidence refusal')]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  const handoff = { work_package_id: wp, url: prUrl(102), head_sha: head('a') };
  provider.set(102, pr(102, head('a'), { url: 'https://github.com/example/client/pull/102' }));
  await orchestrator.reject('sync_pr', { ...handoff, url: 'https://github.com/example/client/pull/102' }, 'repository_mismatch');
  provider.set(102, pr(102, head('a')));
  await sync(orchestrator, wp, 102, head('a'));
  provider.set(102, pr(102, head('a'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: null }));
  await orchestrator.reject('sync_pr', { work_package_id: wp }, 'missing_strong_pr_evidence');
  provider.set(102, pr(102, head('b'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('f') } }));
  await orchestrator.reject('sync_pr', handoff, 'provider_head_mismatch');
  expect((await row(orchestrator, request, wp)).delivery).toBeNull();
});

test('typed no-PR closeout resolves blockers and cannot reactivate retired work', async ({ delivery: { factory } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('No code needed');
  const [wp] = await orchestrator.addPackages([contract('Findings')]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  const blocker = { work_package_id: wp, target: unknownRequest('prerequisite'), active: true, summary: 'the audit report', blocked_step: 'Publishing' };
  await orchestrator.call('set_blocker', blocker);
  await orchestrator.reject('close_work_package', { work_package_id: wp, outcome: 'pr_merged' }, 'invalid_outcome');
  await orchestrator.reject('close_work_package', { work_package_id: wp, outcome: 'completed_no_pr' }, 'missing_evidence');
  expect(await blockerActive(orchestrator, wp)).toBe(true);
  await close(orchestrator, wp);
  expect(await blockerActive(orchestrator, wp)).toBe(false);
  await orchestrator.reject('edit_plan', { ops: [{ op: 'update_package', work_package_id: wp, expected_revision: 1, patch: { title: 'Reactivate' } }] }, 'work_package_ended');
  await orchestrator.reject('close_work_package', { work_package_id: wp, outcome: 'skipped' }, 'delivery_outcome_conflict');
  expect((await row(orchestrator, request, wp)).delivery.outcome).toBe('completed_no_pr');
});

test('blocked handoff accepts new PR and head observations without reviving an older candidate', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Replacement PR observation');
  const [wp] = (await orchestrator.addPackages([contract('Changing candidate')]));
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  await orchestrator.call('set_blocker', { work_package_id: wp, target: unknownRequest('scope'), active: true, summary: 'scope confirmation', blocked_step: 'Handoff' });
  provider.set(103, pr(103, head('a')));
  await sync(orchestrator, wp, 103, head('a'));
  provider.set(104, pr(104, head('b')));
  expect((await sync(orchestrator, wp, 104, head('b'))).pr_sync.readiness_reasons).toContain('no_active_blockers');
  await orchestrator.call('set_blocker', { work_package_id: wp, target: unknownRequest('scope'), active: false, summary: 'Scope accepted.' });
  provider.set(103, pr(103, head('a'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('e') } }));
  await orchestrator.reject('sync_pr', { work_package_id: wp, url: prUrl(103) }, 'pr_reference_mismatch');
  expect((await row(orchestrator, request, wp)).delivery).toBeNull();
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
  const hold = { work_package_id: wp, target: unknownRequest('integration-authority'), active: true, summary: 'a final decision', blocked_step: 'Integration' };
  await orchestrator.reject('set_blocker', { ...hold, target: { kind: 'pr', id: 'Example/Service#801' } }, 'blocker_cycle');
  expect((await orchestrator.call('set_blocker', hold)).changed).toBe(true);
  const held = await row(orchestrator, request, wp);
  expect(held.status).toBe('ready');
  expect(held.merge_eligibility.eligible).toBe(false);
  expect(held.merge_eligibility.reason_codes).toContain('active_blocker');
  expect((await row(orchestrator, request, sibling)).merge_eligibility.eligible).toBe(true);
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).metadata).toEqual(metadata);
  const resolution = { work_package_id: wp, target: hold.target, active: false, summary: 'Integration authorized.' };
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(false);
  expect((await orchestrator.call('set_blocker', resolution)).changed).toBe(true);
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(true);
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).metadata).toEqual(metadata);
});

test('the watcher clears merged PR blockers and wakes a busy orchestrator for impossible blockers', async ({ watched: { factory, provider, restart } }) => {
  const orchestrator = await factory.client();
  provider.terminal({ address: orchestrator.terminal!, state: 'live', status: 'working' });
  const request = await orchestrator.request('External prerequisites');
  const [wp] = await orchestrator.addPackages([contract('Dependent work')]);
  const target = (number: number) => ({ kind: 'pr', id: `example/client#${number}` });
  const observe = (number: number, state: 'OPEN' | 'CLOSED' | 'MERGED') => provider.set(number, pr(number, head('a'), {
    url: `https://github.com/example/client/pull/${number}`, state,
  }));
  observe(971, 'OPEN');
  observe(972, 'OPEN');

  const declaration = { work_package_id: wp, target: { kind: 'pr', id: 'Example/Client#971' }, active: true, summary: 'the client API', blocked_step: 'Client build' };
  expect((await orchestrator.call('set_blocker', declaration)).blocker).toMatchObject({ id: 'pr:example/client#971', target: target(971), state: 'waiting', unknown: false });
  await orchestrator.call('set_report', { parking: { targets: [target(971), target(972)], summary: 'the release tag', blocked_step: 'Packaging' } });
  provider.unreadable.add(971);
  await factory.tick('sweep');
  expect(provider.sent).toEqual([]);
  expect(await blockerActive(orchestrator, wp)).toBe(true);
  expect((await orchestrator.board(request)).blockers.find((blocker: any) => blocker.work_package_id === wp))
    .toMatchObject({ state: 'waiting', unknown: true, next_action: 'wait' });

  provider.unreadable.delete(971);
  observe(971, 'MERGED');
  observe(972, 'CLOSED');
  const restored = await restart();
  const reader = await restored.client(orchestrator.terminal);
  await restored.tick('sweep');
  const wake = [
    '--raw', orchestrator.terminal,
    `<sympp> ${request} example/client#972 impossible. Replan.</sympp>`,
  ];
  expect(provider.sent).toEqual([wake]);
  expect(await blockerActive(reader, wp)).toBe(false);
  const read = await reader.call('read_work_request', { work_request_id: request });
  expect(read.work_request.next_action).toBe('replan');
  expect(read.blockers).toMatchObject([{ target: target(972), state: 'impossible' }]);
  expect((await row(reader, request, wp)).blockers).toMatchObject([
    { target: target(971), summary: expect.stringMatching(/Client build.*client API/), state: 'cleared' },
  ]);
  expect((await reader.board(request)).blockers).toMatchObject([
    { target: target(972), summary: expect.stringMatching(/Packaging.*release tag/), state: 'impossible', next_action: 'replan' },
  ]);
  await restored.tick('sweep');
  expect(provider.sent).toEqual([wake]);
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

  // With no owner the request stays silent until an orchestrator claims it.
  const [second] = await reader.addPackages([contract('Second attempt')], { work_request_id: request });
  await restarted.tick('sweep');
  await close(reader, second, 'abandoned', { rationale: 'The second approach did not work.' });
  provider.terminal({ address: orchestrator.terminal!, state: 'finished' });
  await restarted.tick('terminals');
  await restarted.tick('sweep');
  expect((await reader.call('read_work_request', { work_request_id: request })).work_request.owner_status).toBe('No owner');
  expect(provider.sent).toHaveLength(1);
  const successor = await restarted.client();
  await successor.call('set_report', { work_request_id: request, brief: 'I own this closeout.' });
  await restarted.tick('sweep');
  expect(provider.sent.slice(1)).toEqual([unresolved(successor.terminal!)]);
});

test('attached PRs cannot create blocker cycles, including a PR discovered after declaration', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('PR blocker cycles');
  const [first, second, late] = await orchestrator.addPackages([974, 975, 976]
    .map((number) => contract(`Package ${number}`, { branch_pattern: `feature/delivery-${number}` })));
  const declare = (work_package_id: string, number: number) => ({
    work_package_id, target: { kind: 'pr', id: `example/service#${number}` }, active: true, summary: 'the upstream API', blocked_step: 'Integration',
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
  await orchestrator.reject('edit_plan', { ops: [{ op: 'set_dependency', from: second, to: first, reason: 'the upstream API', blocked_step: 'Integration' }] }, 'blocker_cycle');
  expect((await orchestrator.call('set_blocker', declare(late, 976))).blocker.state).toBe('waiting');
  await sync(orchestrator, late, 976, head('c'));
  provider.unreadable.add(976);
  await factory.tick('sweep');
  expect((await row(orchestrator, request, late)).blockers).toMatchObject([{ state: 'waiting', unknown: true }]);
  provider.unreadable.delete(976);
  await factory.tick('sweep');
  expect((await row(orchestrator, request, late)).blockers).toMatchObject([{ state: 'impossible', next_action: 'replan' }]);
});

test('the watcher carries a dispatched package through ready to a recorded merge with no orchestrator call, and a restart replays nothing', async ({ watched: { factory, provider, restart } }) => {
  let orchestrator = await factory.client();
  const request = await orchestrator.request('Watched delivery');
  const [wp] = await orchestrator.addPackages([contract('Watched change', { branch_pattern: 'feature/delivery-901' })]);
  const reviewId = (await orchestrator.call('dispatch_work_package', { work_package_id: wp, review_mode: 'fast' })).work_package.review_id;
  const review = await installReviewSuite(factory.home);
  await review.answer({ review: reviewId, done: true, status: 'done', accepted_head: head('a') });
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
  await review.answer({ review: reviewId, done: false, status: 'running' });
  provider.set(901, pr(901, head('a')));
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).merge_eligibility.eligible).toBe(false);
  await review.answer({ review: reviewId, done: true, status: 'done', accepted_head: head('a'), rounds: 3,
    round_history: [1, 2, 3].map(number => ({ number, lane: 'review', step: 'review', status: 'done',
      outcome: number === 3 ? 'clean' : 'findings', findings: number === 3 ? 0 : 1,
      started_at: '2026-01-01T10:00:00Z', finished_at: '2026-01-01T11:00:00Z' })) });
  await factory.tick('sweep');
  expect(await row(orchestrator, request, wp)).toMatchObject({ status: 'ready', merge_eligibility: { eligible: true } });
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
  const recorded = await progress(orchestrator, wp);
  factory = await restart();
  orchestrator = await factory.client(orchestrator.terminal);
  await factory.tick('sweep');
  expect(await progress(orchestrator, wp)).toEqual(recorded);
  const restored = await row(orchestrator, request, wp);
  expect(restored.delivery).toEqual(delivered.delivery);

  const native = await orchestrator.inspect('/api/v1/sympp/herdr/dashboard');
  const [requestDetail] = native.work_request_details;
  const full = { ...requestDetail, work_packages: [restored] };
  expect(parseBoard(native)).toEqual(parseBoard({ ...native, work_request_details: [full] }));

  // Size the actual wire projection at incident scale without running thousands of dispatches.
  const history = Array.from({ length: 133 }, (_, i) => ({
    ...requestDetail, work_packages: Array(i < 16 ? 21 : 20).fill(requestDetail.work_packages[0]),
  }));
  expect(Buffer.byteLength(JSON.stringify({ ...native, work_request_details: history }))).toBeLessThan(8 * 1024 * 1024);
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

test('the watcher unqualifies a retargeted, closed or elsewhere-merged PR and watches a closed one again only once it is synced', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Watched retargets');
  const [wp, closing] = await orchestrator.addPackages([
    contract('Retargeted change', { branch_pattern: 'feature/delivery-920' }), contract('Closed change', { branch_pattern: 'feature/delivery-921' }),
  ]);
  for (const id of [wp, closing]) await orchestrator.call('dispatch_work_package', { work_package_id: id });
  provider.set(920, pr(920, head('a')));
  provider.set(921, pr(921, head('b')));
  await factory.tick('sweep');
  for (const id of [wp, closing]) expect((await row(orchestrator, request, id)).status).toBe('ready');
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
  const closeoutBoard = (await orchestrator.board(request)).work_packages.find((entry: any) => entry.id === closing);
  expect(closeoutBoard).toMatchObject({ state: 'pr_closed', next_actor: 'orchestrator', next_action: 'close_work_package' });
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
  const hold = (await row(orchestrator, request, wp)).github_hold;
  expect(hold).toEqual({ category: 'github_unavailable', failed_at: expect.any(String), next_sweep_at: null });
  provider.github = 'up';
  const refresh = () => orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(910), head_sha: head('a') });
  expect(await refresh()).toMatchObject({
    next_action: 'wait',
    pr_sync: { status: 'ready', next_action: 'wait', readiness_reasons: ['observation_stale'], github_hold: hold },
  });
  expect(await row(orchestrator, request, wp)).toMatchObject({ github_hold: hold, merge_eligibility: { eligible: false } });
  await factory.tick('sweep');
  expect((await row(orchestrator, request, wp)).github_hold).toBeNull();
  expect(await refresh()).toMatchObject({ next_action: 'ready', pr_sync: { readiness_reasons: [] } });
  expect(((await row(orchestrator, request, other)).delivery?.outcome ?? null)).toBe('pr_merged');
  expect((await row(orchestrator, request, wp)).observation_stale).toEqual([]);
  // The base merged in with the PR's patch unchanged: the review carries to the new head.
  await done('a', 'c', interaction(false));
  provider.set(910, pr(910, head('c')));
  await factory.tick('sweep');
  expect(await status(wp)).toBe('ready');
  expect((await row(orchestrator, request, wp)).review_signal).toMatchObject({ accepted_head: head('c'), reviewed_head: head('a'), status: 'passed' });
  // A base change that touches the PR's paths still needs a targeted check.
  await done('a', 'd', interaction(true));
  provider.set(910, pr(910, head('d')));
  await factory.tick('sweep');
  expect(await status(wp)).toBe('dispatched');
  expect((await row(orchestrator, request, wp)).review_signal).toMatchObject({ accepted_head: head('d'), status: 'inspection_needed' });
  await done('d', 'd');
  await factory.tick('sweep');
  expect(await status(wp)).toBe('ready');
  await review.answer({ traceback: 'Traceback (most recent call last)' } as object, 1);
  await factory.tick('sweep');
  expect(await row(orchestrator, request, wp)).toMatchObject({ status: 'ready', observation_stale: ['review'], merge_eligibility: { eligible: false } });
  // An invalidated review with the matching head and retained done bit cannot authorize merge.
  await done('d', 'd', { status: 'invalidated' });
  await factory.tick('sweep');
  expect(await status(wp)).toBe('dispatched');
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
  // A repository that has never reported checks qualifies a head without CI.
  provider.set(932, pr(932, head('c'), { ...quiet, url: 'https://github.com/example/client/pull/932', baseRefName: 'integration' }));
  const clientSync = await orchestrator.call('sync_pr', { work_package_id: noCi, url: 'https://github.com/example/client/pull/932' });
  expect(clientSync.work_package.status).toBe('ready');
});

test('the watcher follows worker terminals from launch to exit and never treats an unreachable core as finished', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Watched workers');
  const [wp] = await orchestrator.addPackages([contract('Worker change')]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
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
  const notice = (target: string) => ['--raw', target, `<sympp> ${request} No owner. Assign an orchestrator.</sympp>`];

  await claim(orchestrator);
  await factory.tick('terminals');
  provider.terminals.delete(orchestrator.terminal!);
  const core = provider.core;
  provider.core = null;
  await factory.tick('terminals');
  await factory.tick('sweep');
  expect((await read()).owner_status).toBeUndefined();
  expect(provider.sent).toEqual([]);

  // The longer worker closeout lookup can see a partial roster. It cannot
  // confirm the orchestrator's absence when the normal read fails.
  provider.core = core;
  provider.terminalListReplies.push(null, [...provider.terminals.values()]);
  await factory.tick('terminals');
  expect((await read()).owner_status).toBeUndefined();
  expect(provider.sent).toEqual([]);

  await factory.tick('terminals');
  const native = await creator.inspect(`/api/v1/sympp/herdr/work-requests/${request}`);
  expect(native.work_request.owner_status).toBe('No owner');
  expect(provider.sent).toEqual([notice('t20')]);

  const restored = await restart();
  const reader = await restored.client(null);
  await restored.tick('terminals');
  expect((await read(reader)).owner_status).toBe('No owner');
  expect(provider.sent).toEqual([notice('t20')]);

});
