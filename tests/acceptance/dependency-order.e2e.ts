import { expect } from 'e2e';
import { contract, type Client, unknownRequest } from '../support/factory.js';
import { blockerActive, close, head, pr, prUrl, row, sync, test } from '../support/delivery.js';

const plan = async (client: Client, request: string) => (await client.call('read_work_request', { work_request_id: request, view: 'plan' })).plan;
const stacking = async (client: Client, request: string, id: string): Promise<string[]> =>
  (await client.board(request)).work_packages.find((entry: any) => entry.id === id).waiting_for ?? [];
const dependency = (from: string, to: string, reason: string, blocked_step: string) => ({ op: 'set_dependency', from, to, reason, blocked_step });
const add = (title: string, key: string, patch: object = {}) => ({ op: 'add_package', key, ...contract(title, patch) });

test('retired prerequisite chains dispatch only after canonical delivery', async ({ delivery: { factory } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Dependency delivery');
  const first = add('Direct prerequisite', 'direct');
  const second = add('Direct dependent', 'next');
  const invalid = await orchestrator.reject('edit_plan', { ops: [first, { ...second, depends_on: ['direct'] }] }, 'invalid_field');
  expect(invalid.next_action).toContain('set_dependency');
  const edge = dependency('next', 'direct', 'the API schema', 'Generating bindings');
  for (const field of ['reason', 'blocked_step']) {
    const failure = await orchestrator.reject('edit_plan', { ops: [first, second, { ...edge, [field]: '  ' }] }, 'invalid_field');
    expect(failure).toMatchObject({ op_index: 2, field });
  }
  expect((await plan(orchestrator, request)).work_packages).toEqual([]);

  const edited = await orchestrator.call('edit_plan', { ops: [
    first, second, add('Replacement attempt', 'successor'), add('Final replacement', 'final'), add('Cancelled scope', 'cancelled'), edge,
  ] });
  const [direct, next, successor, final, cancelled] = edited.applied.map((op: any) => op.work_package_id);
  const delivered = 'wait for delivered closure (merged PR or completed without a PR) of';
  expect((await orchestrator.reject('dispatch_work_package', { work_package_id: next }, 'unmet_work_package_dependencies')).next_action)
    .toBe(`${delivered} ${direct}, then dispatch`);
  await orchestrator.call('edit_plan', { ops: [dependency(next, cancelled, 'locale tables', 'Translation')] });
  // Unstarted scope is skipped, never abandoned; a successor belongs to the same request.
  expect((await orchestrator.reject('close_work_package', { work_package_id: cancelled, outcome: 'abandoned', rationale: 'Dropped.' }, 'ending_not_allowed')).state).toBe('planned');
  await orchestrator.call('close_work_package', { work_package_id: cancelled, outcome: 'skipped' });
  const refusal = await orchestrator.reject('dispatch_work_package', { work_package_id: next }, 'unmet_work_package_dependencies');
  expect(refusal.state).toBe('planned');
  expect(refusal.prerequisite_work_package_ids.sort()).toEqual([direct, cancelled].sort());
  expect(refusal.next_action).toContain(`${cancelled} ended skipped and never delivers: add a successor that delivers it or remove the dependency`);
  expect((await orchestrator.board(request)).blockers.find((blocker: any) => blocker.work_package_id === next && blocker.target?.id === cancelled))
    .toMatchObject({ target: { kind: 'work_package', id: cancelled }, state: 'impossible', next_action: 'replan' });
  await orchestrator.call('edit_plan', { ops: [{ op: 'remove_dependency', from: next, to: cancelled }] });
  // Retiring scope is not completion; only the delivered end of the chain satisfies it.
  await orchestrator.call('set_blocker', { work_package_id: direct, target: unknownRequest('old-attempt'), active: true, summary: 'the draft schema', blocked_step: 'Validation' });
  await close(orchestrator, direct, 'superseded', { successor_work_package_id: successor, rationale: 'A replacement owns the same scope.' });
  expect(await blockerActive(orchestrator, direct)).toBe(false);
  await close(orchestrator, successor, 'superseded', { successor_work_package_id: final, rationale: 'The final attempt owns the same scope.' });
  expect((await orchestrator.reject('dispatch_work_package', { work_package_id: next }, 'unmet_work_package_dependencies')).next_action)
    .toBe(`${delivered} ${final} (successor of ${successor}), then dispatch`);
  expect((await plan(orchestrator, request)).dependencies.find((edge: any) => edge.from === next))
    .toMatchObject({ to: direct, reason: expect.stringMatching(/Generating bindings.*API schema/), outcome: 'superseded', waiting_for: [final], delivered: false });
  await close(orchestrator, final);
  expect((await plan(orchestrator, request)).dependencies.find((edge: any) => edge.from === next))
    .toMatchObject({ to: direct, outcome: 'superseded', delivered: true });
  expect((await orchestrator.call('dispatch_work_package', { work_package_id: next })).work_package.id).toBe(next);
});

test('external closeout retains order violations through reconciliation', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('External merge order');
  const [backend, ui] = await orchestrator.addPackages([contract('Prerequisite'), contract('Dependent')]);
  // Dispatch happened before the orchestrator discovered the dependency.
  const mergeTime = new Date().toISOString();
  await orchestrator.call('dispatch_work_package', { work_package_id: ui });
  await orchestrator.call('edit_plan', { ops: [dependency(ui, backend, 'the API endpoint', 'Live integration')] });
  await orchestrator.call('set_blocker', { work_package_id: ui, target: unknownRequest('merge-order'), active: true, summary: 'a merge decision', blocked_step: 'Release' });
  provider.set(204, pr(204, head('d')));
  expect((await sync(orchestrator, ui, 204, head('d'))).pr_sync.readiness_reasons).toContain('dependency_not_delivered');
  expect((await row(orchestrator, request, ui)).merge_eligibility.eligible).toBe(false);
    provider.set(204, pr(204, head('d'), { state: 'MERGED', mergedAt: mergeTime, mergeCommit: { oid: head('f') } }));
    await orchestrator.call('sync_pr', { work_package_id: ui, url: prUrl(204) });
  expect((await row(orchestrator, request, ui)).delivery?.outcome).toBe('pr_merged');
  const merged = await row(orchestrator, request, ui);
  expect(merged.status).toBe('ended');
  expect(merged.delivery?.outcome).toBe('pr_merged');
  expect(await blockerActive(orchestrator, ui)).toBe(false);
  expect(merged.attention_reason_codes).toContain('delivery_order_violation');
  expect(Date.parse(merged.delivery.pr_merged_at)).toBe(Date.parse(mergeTime));
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.completed_at).toBeNull();
  await close(orchestrator, backend);
  const after = await row(orchestrator, request, ui);
  expect(after.delivery).toEqual(merged.delivery);
  expect(after.merge_eligibility.reason_codes).toContain('delivery_order_violation');
});

test('the watcher holds a PR stacked on another package\'s unmerged work until that PR merges, and never unqualifies on an unreadable sibling', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Watched stacking');
  const [fix, feature, later, retired] = await orchestrator.addPackages(['CI fix', 'Feature', 'Later sibling', 'Retired attempt']
    .map((title, index) => contract(title, { branch_pattern: `feature/delivery-${311 + index}` })));
  for (const wp of [fix, feature, later, retired]) await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  const status = async (wp: string) => (await row(orchestrator, request, wp)).status;
  const open = (number: number, sha: string, commits: string[], patch: object = {}) =>
    provider.set(number, pr(number, sha, { commits: commits.map((oid) => ({ oid })), ...patch }));
  // A retired package's PR may stay open with commits its successor reuses: it never counts.
  await close(orchestrator, retired, 'superseded', { successor_work_package_id: later, rationale: 'The later sibling owns this scope.' });
  open(314, head('9'), [head('9')]);
  open(311, head('a'), [head('a')]);
  open(312, head('b'), [head('9'), head('b')]);
  await factory.tick('sweep');
  expect(await status(fix)).toBe('ready');
  expect(await status(feature)).toBe('ready');
  // An unreadable sibling PR defers the check: a ready package stays ready.
  provider.unreadable.add(311);
  await factory.tick('sweep');
  expect(await status(feature)).toBe('ready');
  expect((await row(orchestrator, request, feature)).observation_stale).toEqual(['stacking']);
  provider.unreadable.delete(311);
  // The feature branch merged the unmerged CI fix: its ready PR unqualifies.
  open(312, head('c'), [head('9'), head('b'), head('a'), head('c')]);
  await factory.tick('sweep');
  const stacked = await row(orchestrator, request, feature);
  expect(stacked.status).toBe('dispatched');
  expect(await stacking(orchestrator, request, feature)).toEqual([fix]);
  const correctiveAction = `remove ${fix}'s unmerged commits, or wait for its PR to merge`;
  expect(stacked.activity_signal.next_action).toBe(correctiveAction);
  // Of two PRs sharing unmerged work that neither fully contains, the later one holds.
  open(313, head('d'), [head('a'), head('d')]);
  await factory.tick('sweep');
  expect((await stacking(orchestrator, request, later)).sort()).toEqual([fix, feature].sort());
  // Squash-merged: the fix's commits no longer belong to an open PR.
  open(311, head('a'), [head('a')], { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('e') } });
  await factory.tick('sweep');
  expect((await row(orchestrator, request, fix)).delivery?.outcome).toBe('pr_merged');
  expect(await status(feature)).toBe('ready');
  expect((await stacking(orchestrator, request, feature))).toEqual([]);
  expect((await stacking(orchestrator, request, later))).toEqual([feature]);
});

test('a reachable merge base cannot clear a comparison with additional common history', async ({ watched: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Two merge bases');
  const [older, later] = await orchestrator.addPackages([contract('Long import', { branch_pattern: 'feature/delivery-551' }),
    contract('Feature', { branch_pattern: 'feature/delivery-552' })]);
  for (const wp of [older, later]) await orchestrator.call('dispatch_work_package', { work_package_id: wp });

  const [root, merged, unmerged, feature, join] = ['0', '1', '2', '3', '4'].map(head);
  provider.baseTips.set('example/service/beta', merged);
  for (const [sha, parents] of [[root, []], [merged, [root]], [unmerged, [root]], [feature, [merged, unmerged]], [join, [unmerged, merged]]] as const) {
    provider.commitParents.set(sha, [...parents]);
  }
  const incoming = [unmerged, join];
  for (let index = 0; index < 249; index++) {
    const sha = (60000 + index).toString(16).padStart(40, 'e');
    provider.commitParents.set(sha, [incoming.at(-1)!]);
    incoming.push(sha);
  }
  provider.set(551, pr(551, incoming.at(-1)!, { commits: incoming.map((oid) => ({ oid })) }));
  provider.set(552, pr(552, feature, { commits: [unmerged, feature].map((oid) => ({ oid })) }));
  await factory.tick('sweep');
  // The compare endpoint returns `merged`, but both heads also contain `unmerged`.
  const observed = await row(orchestrator, request, later);
  expect(observed.status).toBe('dispatched');
  expect(observed.observation_stale).toEqual(['stacking']);
});

test('a long PR on an older target can be stacked on a newer PR targeting another branch', async ({ watched: { factory, provider } }) => {
  const release = await factory.client();
  const releaseRequest = await release.request('Release backport', 'release');
  const [backport] = await release.addPackages([contract('Long backport', { branch_pattern: 'feature/delivery-581' })]);
  const main = await factory.client();
  const mainRequest = await main.request('Main feature');
  const [feature] = await main.addPackages([contract('Main feature', { branch_pattern: 'feature/delivery-582' })]);
  await release.call('dispatch_work_package', { work_package_id: backport });
  await main.call('dispatch_work_package', { work_package_id: feature });

  const [root, beta, featureHead] = ['0', '1', '2'].map(head);
  provider.baseTips.set('example/service/beta', beta);
  provider.baseTips.set('example/service/release', root);
  provider.commitParents.set(root, []);
  provider.commitParents.set(beta, [root]);
  provider.commitParents.set(featureHead, [beta]);
  const commits = [beta, featureHead];
  for (let index = 0; index < 249; index++) {
    const sha = (70000 + index).toString(16).padStart(40, 'f');
    provider.commitParents.set(sha, [commits.at(-1)!]);
    commits.push(sha);
  }
  const backportHead = commits.at(-1)!;
  provider.set(581, pr(581, backportHead, { baseRefName: 'release', commits: commits.map((oid) => ({ oid })) }));
  provider.set(582, pr(582, featureHead, { baseRefOid: beta }));

  await factory.tick('sweep');
  expect((await row(main, mainRequest, feature)).status).toBe('ready');
  expect((await stacking(release, releaseRequest, backport))).toEqual([feature]);
  provider.set(582, pr(582, backportHead, { baseRefOid: beta, commits: commits.slice(1).map((oid) => ({ oid })) }));
  await factory.tick('sweep');
  expect((await row(main, mainRequest, feature)).status).toBe('ready');
  expect(await stacking(release, releaseRequest, backport)).toEqual([feature]);
});
