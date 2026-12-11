import { expect } from 'e2e';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join, delimiter } from 'node:path';
import { promisify } from 'node:util';
import { unlink, writeFile } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { contract, test, unknownRequest } from '../support/factory.js';
import { head, pr, prUrl, test as deliveryTest } from '../support/delivery.js';
import { git, repository } from '../support/worktree-git.js';

test('a failed hand-off leaves the package dispatched and the board gives a recovery action', async ({ factory }) => {
  const orchestrator = await factory.client();
  const description = [
    'Deliver a scoped service rollout with separate API, client, storage and operator work.',
    'Each package owns its repository and branch, required checks, review and PR handoff.',
    'Preserve dependency ordering, source attribution, delivery evidence and recovery after restart.',
    'Keep production state and provider credentials outside this disposable acceptance fixture.',
  ].join(' ').repeat(4);
  const created = await orchestrator.call('create_work_request', {
    repo: 'example/service', base_branch: 'beta', title: 'Service rollout payload measurement',
    // A session on an older schema may still send a retired shape; it falls back to the default.
    description, work_type: 'feature', desired_dispatch_shape: 'architect_led_feature_branch',
  });
  const request = created.work_request.id;
  const stored = await orchestrator.call('read_work_request', { work_request_id: request, view: 'request' });
  expect(stored.work_request.desired_dispatch_shape).toBe('orchestrator_led_feature_branch');
  orchestrator.workRequest = request;
  const ids = await orchestrator.addPackages(Array.from({ length: 25 }, (_, index) => contract(`Rollout package ${index + 1}`)));
  await orchestrator.reject('dispatch_work_package', { work_package_id: ids[0], review_mode: 'thorough' }, 'invalid_review_mode');
  await orchestrator.reject('dispatch_work_package', { work_package_id: ids[0], review_mode: undefined }, 'missing_review_mode');
  const dispatch = (await orchestrator.rpc('tools/call', orchestrator.toolParams('dispatch_work_package', { work_package_id: ids[0], review_mode: 'fast' }))).result;
  const board = (await orchestrator.rpc('tools/call', {
    name: 'read_work_request', arguments: { work_request_id: request, view: 'board' },
  })).result;
  expect(dispatch.structuredContent.work_package).toMatchObject({ id: ids[0], status: 'dispatched', review_mode: 'fast' });
  expect(dispatch.structuredContent.work_package.review_id).toMatch(/^rvw_[0-9a-f]{16}$/);
  expect(board.structuredContent.delivery_board.work_packages.length).toBe(25);
  // This fixture repository has no checkout: the package stays dispatched and the hand-off says what to fix.
  expect(dispatch.structuredContent.error.reason).toBe('target_repo_root_required');
  expect(dispatch.structuredContent.error.expected_repo).toBe('example/service');
  expect(dispatch.structuredContent.next_action).toContain('dispatch_work_package again with review_mode fast');
  expect(dispatch.structuredContent.launch_line).toBeUndefined();
  const row = board.structuredContent.delivery_board.work_packages.find((item: any) => item.id === ids[0]);
  expect(row).toMatchObject({ status: 'dispatched', next_action: 'run_launch_line', next_actor: 'orchestrator', review_mode: 'fast' });
  expect(board.structuredContent.delivery_board.recovery.run_launch_line).toContain('dispatch_work_package');
  expect(board.content[0].text).toContain(ids[0]);
  // Baseline from fc486cee using the same dispatch fixture.
  expect(JSON.stringify(dispatch).length).toBeLessThan(23_384 / 2);
});

test('skipping every planned package leaves the goal unfinished in persisted and visible state', async ({ factory }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Skipped scope');
  const ids = await orchestrator.addPackages([contract('Retired first scope'), contract('Retired second scope')]);
  for (const work_package_id of ids) await orchestrator.call('close_work_package', { work_package_id, outcome: 'skipped' });
  const detail = (await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request;
  expect(detail.phase).toBe('unresolved');
  expect(detail.completed_at).toBeNull();
  const hydrated = await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated');
  expect(hydrated.work_request_details.find((detail: any) => detail.work_request.id === request).work_request.completed_at).toBeNull();
});

test('a clarified request becomes a revised plan and a dispatched package', async ({ factory }) => {
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const id = await orchestrator.request('Clarified planning');
  const ask = (await chief.call('ask', { work_request_id: id, question: 'Which behavior should ship?' })).ask;
  expect((await orchestrator.call('read_work_request', { work_request_id: id })).work_request.phase).toBe('intake');
  // An open ask never holds back planning.
  const [wp] = await orchestrator.addPackages([contract('Agreed scope')]);
  expect((await orchestrator.call('read_work_request', { work_request_id: id })).work_request.phase).toBe('planned');
  await orchestrator.call('resolve_ask', { ask_id: ask.id, to: 'answered', answer: 'Ship the agreed behavior.' });
  const revision = (await orchestrator.readPackage(id, wp)).revision;
  const update = (title: string) => ({ ops: [{ op: 'update_package', work_package_id: wp, expected_revision: revision, patch: { title } }] });
  const updated = await orchestrator.call('edit_plan', update('Refined agreed scope'));
  expect(updated.applied[0].revision).toBe(revision + 1);
  const stale = await orchestrator.reject('edit_plan', update('Lost update'), 'revision_conflict');
  expect(stale.current_revision).toBe(revision + 1);
  expect(stale.op_index).toBe(0);
  expect((await orchestrator.call('read_work_request', { work_request_id: id })).work_packages[0].title).toBe('Refined agreed scope');

  const dispatched = await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  expect(dispatched.work_package).toMatchObject({ id: wp, status: 'dispatched', review_mode: 'none', review_id: null });
  expect(await orchestrator.readPackage(id, wp)).toMatchObject({ status: 'dispatched', revision: revision + 1 });
});

test('invalid batches are atomic and secondary delivery preserves repository and branch boundaries', async ({ factory }) => {
  const orchestrator = await factory.client();
  const id = await orchestrator.request('Repository scope', 'main');
  const secondary = contract('Secondary implementation', { repo: 'example/client', base_branch: 'integration' });
  const invalid = { ...secondary };
  delete invalid.base_branch;
  const add = (...contracts: object[]) => ({ ops: contracts.map((item) => ({ op: 'add_package', ...item })) });
  const scope = await orchestrator.reject('edit_plan', add(contract('Valid prefix'), invalid), 'invalid_work_package');
  expect(scope.op_index).toBe(1);
  expect(JSON.stringify(scope)).toContain('base_branch');
  for (const required of ['title', 'goal', 'acceptance_criteria']) {
    const incomplete: Record<string, unknown> = contract('One omitted requirement');
    delete incomplete[required];
    const refused = await orchestrator.reject('edit_plan', add(contract('Valid prefix'), incomplete), 'incomplete_contract');
    expect(refused.missing).toEqual([required]);
    expect((await orchestrator.call('read_work_request', { work_request_id: id })).work_packages).toEqual([]);
  }
  for (const patch of [{ title: '' }, { goal: ' ' }, { acceptance_criteria: [null] }, { validation_steps: 'run checks' }, { stop_conditions: {} }]) {
    await orchestrator.reject('edit_plan', add(contract('Invalid contract', patch)), 'incomplete_contract');
  }
  expect((await orchestrator.call('read_work_request', { work_request_id: id })).work_packages).toEqual([]);
  const normalized = contract('Canonical primary scope', { base_branch: ' refs/remotes/origin/main ' });
  const [wp, primary] = await orchestrator.addPackages([secondary, normalized]);
  expect(await orchestrator.readPackage(id, wp)).toMatchObject({ repo: 'example/client', base_branch: 'integration' });
  // Each package's worktree comes from its own repository.
  expect((await orchestrator.call('dispatch_work_package', { work_package_id: wp })).error.expected_repo).toBe('example/client');
  expect((await orchestrator.readPackage(id, primary)).base_branch).toBe('main');
  expect((await orchestrator.call('dispatch_work_package', { work_package_id: primary })).error.expected_repo).toBe('example/service');
});

test('group paths organize scope while the effective dependency graph prevents premature or cyclic dispatch', async ({ factory }) => {
  const orchestrator = await factory.client();
  const id = await orchestrator.request('Grouped plan');
  const add = (title: string, key: string, patch: object = {}) => ({ op: 'add_package', key, ...contract(title, patch) });
  const edited = await orchestrator.call('edit_plan', { ops: [
    add('Documentation', 'docs', { group: 'Capability / Prerequisites' }),
    add('API', 'api', { group: 'Capability/Prerequisites/Nested', depends_on: ['docs'] }),
    add('Peer API', 'peer', { group: 'Capability / Prerequisites / Nested', depends_on: ['docs'] }),
    add('Client', 'client', { group: 'Consumers' }),
    add('Independent', 'independent'),
  ] });
  const [documentation, api, peerApi, client, independent] = edited.applied.map((op: any) => op.work_package_id);
  const readPlan = async () => (await orchestrator.call('read_work_request', { work_request_id: id, view: 'plan' })).plan;
  const initialPlan = await readPlan();
  const planned = Object.fromEntries(initialPlan.work_packages.map((wp: any) => [wp.id, wp]));
  expect(planned[api].group).toBe('Capability / Prerequisites / Nested');
  expect(planned[documentation].group).toBe('Capability / Prerequisites');
  expect(planned[independent].group).toBeNull();

  expect(initialPlan.dependencies.map((edge: any) => [edge.to, edge.from]).sort())
    .toEqual([[documentation, api], [documentation, peerApi]].sort());
  for (const childPackage of [api, peerApi]) {
    const blocked = await orchestrator.reject('dispatch_work_package', { work_package_id: childPackage }, 'unmet_work_package_dependencies');
    expect(blocked.prerequisite_work_package_ids).toEqual([documentation]);
  }
  expect((await orchestrator.call('dispatch_work_package', { work_package_id: documentation })).work_package.id).toBe(documentation);
  const relinked = await orchestrator.call('edit_plan', { ops: [
    { op: 'set_dependency', from: client, to: api, reason: 'The consumer requires its API.' },
    { op: 'set_dependency', from: client, to: peerApi },
  ] });
  expect(relinked.applied).toEqual([
    { op: 'set_dependency', from: client, to: api },
    { op: 'set_dependency', from: client, to: peerApi },
  ]);
  const unmet = await orchestrator.reject('dispatch_work_package', { work_package_id: client }, 'unmet_work_package_dependencies');
  expect([...unmet.prerequisite_work_package_ids].sort()).toEqual([api, peerApi].sort());
  const self = await orchestrator.reject('edit_plan', { ops: [{ op: 'set_dependency', from: client, to: client }] }, 'self_dependency');
  expect(self.op_index).toBe(0);
  expect((await orchestrator.call('dispatch_work_package', { work_package_id: independent })).work_package.id).toBe(independent);

  await orchestrator.call('edit_plan', { ops: [{ op: 'set_dependency', from: api, to: client, reason: 'A contradictory planning intent must prevent execution.' }] });
  await orchestrator.reject('dispatch_work_package', { work_package_id: api }, 'execution_graph_cycle');
  await orchestrator.call('edit_plan', { ops: [{ op: 'remove_dependency', from: api, to: client }] });
  await orchestrator.reject('edit_plan', { ops: [{ op: 'remove_dependency', from: api, to: client }] }, 'dependency_not_found');

  // One failing op rolls back the ops before it.
  const rolledBack = await orchestrator.reject('edit_plan', { ops: [
    { op: 'update_package', work_package_id: client, expected_revision: 1, patch: { group: null } },
    { op: 'remove_dependency', from: client, to: independent },
  ] }, 'dependency_not_found');
  expect(rolledBack.op_index).toBe(1);
  expect((await readPlan()).work_packages.find((wp: any) => wp.id === client).group).toBe('Consumers');

  const changed = await orchestrator.call('edit_plan', { ops: [
    { op: 'update_package', work_package_id: client, expected_revision: 1, patch: { group: null } },
    { op: 'remove_dependency', from: client, to: api },
    { op: 'remove_dependency', from: client, to: peerApi },
  ] });
  expect(changed.applied).toEqual([
    { op: 'update_package', work_package_id: client, revision: 2 },
    { op: 'remove_dependency', from: client, to: api },
    { op: 'remove_dependency', from: client, to: peerApi },
  ]);
  const plan = await readPlan();
  expect(plan.work_packages.find((wp: any) => wp.id === client)).toMatchObject({ group: null, revision: 2 });
  expect(plan.dependencies.map((dependency: any) => [dependency.from, dependency.to]).sort()).toEqual([[api, documentation], [peerApi, documentation]].sort());
  await orchestrator.reject('edit_plan', { ops: [
    { op: 'update_package', work_package_id: client, expected_revision: 1, patch: { title: 'Stale edit' } },
  ] }, 'revision_conflict');
  expect((await orchestrator.call('dispatch_work_package', { work_package_id: client })).work_package.id).toBe(client);
});

test('package endings follow their allowed statuses, replay idempotently and clear only the ended package\'s blockers', async ({ factory }) => {
  const orchestrator = await factory.client();
  const id = await orchestrator.request('Ending rules');
  const [planned, dispatched, sibling, skipped] = await orchestrator.addPackages(['Planned scope', 'Dispatched scope', 'Sibling scope', 'Retired scope'].map((title) => contract(title)));
  for (const work_package_id of [dispatched, sibling]) await orchestrator.call('dispatch_work_package', { work_package_id });
  const { error } = await orchestrator.tool('close_work_package', { work_package_id: planned, outcome: 'abandoned', rationale: 'No longer needed.' });
  expect(error).toMatchObject({
    code: -32009,
    message: 'Precondition Failed: package is planned and cannot close as abandoned; allowed outcomes: skipped, completed_no_pr, superseded',
    data: { code: 'ending_not_allowed', state: 'planned', outcome: 'abandoned', allowed_outcomes: ['skipped', 'completed_no_pr', 'superseded'] },
  });
  expect((await orchestrator.reject('close_work_package', { work_package_id: dispatched, outcome: 'skipped' }, 'ending_not_allowed')).state).toBe('dispatched');
  expect((await orchestrator.call('close_work_package', { work_package_id: skipped, outcome: 'skipped' })).work_package_delivery.outcome).toBe('skipped');
  for (const [work_package_id, blocker_id] of [[dispatched, 'ended-blocker'], [sibling, 'sibling-blocker']]) {
    await orchestrator.call('set_blocker', { work_package_id, target: unknownRequest(blocker_id), active: true, summary: `Blocked by ${blocker_id}` });
  }
  expect((await orchestrator.board(id)).work_packages.find((entry: any) => entry.id === sibling).next_action).toBe('run_launch_line');
  const ending = { work_package_id: dispatched, outcome: 'abandoned', rationale: 'Rehomed.' };
  const first = await orchestrator.call('close_work_package', ending);
  expect(first.work_package.status).toBe('ended');
  expect((await orchestrator.call('close_work_package', ending)).work_package_delivery.id).toBe(first.work_package_delivery.id);
  const conflict = await orchestrator.reject('close_work_package', { work_package_id: dispatched, outcome: 'completed_no_pr', evidence: 'Done.' }, 'delivery_outcome_conflict');
  expect(conflict).toMatchObject({ state: 'ended', outcome: 'abandoned', next_action: 'none' });
  const blockers = async (wp: string) => (await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).blockers.filter((entry: any) => entry.active).map((entry: any) => entry.id);
  expect(await blockers(dispatched)).toEqual([]);
  expect(await blockers(sibling)).toEqual(['work_request:wr_sibling-blocker']);
  expect((await orchestrator.call('read_work_request', { work_request_id: id })).work_packages.find((wp: any) => wp.id === planned).status).toBe('planned');
});

test('plan edits normalize groups, version moves, update dependency reasons and keep secrets out of every response', async ({ factory }) => {
  const orchestrator = await factory.client();
  const id = await orchestrator.request('Plan edit details');
  const added = await orchestrator.tool('edit_plan', { ops: [
    { op: 'add_package', key: 'api', ...contract('Billing API', { group: 'Backend/ Billing' }) },
    { op: 'add_package', key: 'ui', ...contract('Billing page', { group: 'Frontend', depends_on: ['api'] }) },
    { op: 'add_package', ...contract('Token ghp_editplansecretvalue12345', { group: 'Ops / ghp_editplansecretvalue12345' }) },
  ] });
  expect(JSON.stringify(added)).not.toContain('ghp_editplansecretvalue12345');
  const [api, ui, operations] = added.result.structuredContent.applied.map((op: any) => op.work_package_id);
  expect(added.result.structuredContent).toEqual({ applied: [
    { op: 'add_package', key: 'api', work_package_id: api, revision: 1 },
    { op: 'add_package', key: 'ui', work_package_id: ui, revision: 1 },
    { op: 'add_package', work_package_id: operations, revision: 1 },
  ] });
  expect(added.result.content[0].text).toContain(api);
  const readPlan = async () => (await orchestrator.call('read_work_request', { work_request_id: id, view: 'plan' })).plan;
  expect((await readPlan()).work_packages.find((wp: any) => wp.id === api)).toMatchObject({ group: 'Backend / Billing', status: 'planned', revision: 1 });
  const invalid = await orchestrator.reject('edit_plan', { ops: [{ op: 'update_package', work_package_id: api, expected_revision: 1, patch: { group: 'Backend // Billing' } }] }, 'invalid_work_package');
  expect(invalid.validation_errors.map((error: any) => error.field)).toEqual(['group']);
  // A failing op names its index, the package state and how to retry; nothing before it persists.
  const failed = await orchestrator.reject('edit_plan', { ops: [
    { op: 'add_package', key: 'new', ...contract('New package') },
    { op: 'set_dependency', from: api, to: 'new' },
    { op: 'update_package', work_package_id: api, expected_revision: 7, patch: { title: 'Too late' } },
  ] }, 'revision_conflict');
  expect(failed).toMatchObject({ op_index: 2, op: 'update_package', state: 'planned', current_revision: 1 });
  expect(failed.next_action).toContain('expected_revision 1');
  expect((await readPlan()).work_packages).toHaveLength(3);
  // A group move alone is a new plan revision.
  const before = (await readPlan()).revision;
  await orchestrator.call('edit_plan', { ops: [{ op: 'update_package', work_package_id: api, expected_revision: 1, patch: { group: 'Platform' } }] });
  expect((await readPlan()).revision).toBe(before + 1);
  await orchestrator.call('edit_plan', { ops: [{ op: 'set_dependency', from: ui, to: api, reason: 'Needs the API.' }] });
  expect((await readPlan()).dependencies).toEqual([expect.objectContaining({ from: ui, to: api, reason: 'Needs the API.' })]);
  expect((await orchestrator.reject('edit_plan', { ops: [{ op: 'set_dependency', from: ui, to: 'nope' }] }, 'unknown_work_package')).work_package_ref).toBe('nope');
});

deliveryTest('a ready package\'s contract is frozen', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  await orchestrator.request('Frozen contract');
  const [wp] = await orchestrator.addPackages([contract('Ready scope', { branch_pattern: 'feature/delivery-501' })]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  provider.set(501, pr(501, head('a')));
  expect((await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(501), head_sha: head('a') })).work_package.status).toBe('ready');
  const frozen = await orchestrator.reject('edit_plan', { ops: [{ op: 'update_package', work_package_id: wp, expected_revision: 1, patch: { title: 'Changed' } }] }, 'contract_frozen');
  expect(frozen).toMatchObject({ op_index: 0, state: 'ready' });
  expect(frozen.next_action).toContain('superseded');
});

deliveryTest('the launch assignment opens with what the request builds and where the package sits, and replays unchanged', async ({ watched: { root, factory, provider } }) => {
  const repo = await repository(root, 'assignment');
  const orchestrator = await factory.client();
  const created = await orchestrator.call('create_work_request', {
    repo: repo.origin, base_branch: 'beta', title: 'Improve WorkRequest intake', work_type: 'feature',
    description: 'Operators file requests in one place.\n\nThe intake form keeps drafts.',
    constraints: { rollout: 'Keep existing drafts intact', deployment: { production: false } },
  });
  orchestrator.workRequest = created.work_request.id;
  const [reviewed, unreviewed] = await orchestrator.addPackages(['feat/reviewed', 'feat/unreviewed'].map((branch) =>
    contract(`Hand off ${branch}`, { goal: "Preserve the operator's $draft and `quoted` input.\nKeep each field.", group: 'Backend / Intake ghp_assignmentgroupsecret12345', branch_pattern: branch,
      ...(branch === 'feat/unreviewed' ? { product_description: 'Operators submit revised requests.\n\nKeep all saved drafts.' } : {}) })));
  const args = { work_package_id: reviewed, review_mode: 'fast', target_repo_root: repo.checkout, machine: 'factory' };
  const launched = await orchestrator.call('dispatch_work_package', args);
  const assignment = await readFile(launched.assignment_file, 'utf8');
  const building = assignment.match(/^# WorkPackage [^\n]+\n\n(.+?)\n\nYou are the worker/s)![1];
  expect(building).toMatch(/^## What we're building\n\n\*\*Improve WorkRequest intake\.\*\* Operators file requests in one place\.\n\nThis package is in Backend \/ Intake \S+\.$/);
  expect(assignment).not.toContain('ghp_assignmentgroupsecret12345');
  expect(assignment).toContain('never start it again while it runs');
  expect(assignment).toContain('Hand off feat/reviewed');
  expect(assignment).toContain('input.\\nKeep each field.');
  // Capture the real shell's argv without starting a worker or review provider.
  for (const name of ['hc', 'review.py']) {
    await writeFile(join(root, name), '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  }
  const run = async (command: string) => JSON.parse((await promisify(execFile)('sh', ['-c', command], {
    env: { PATH: `${root}${delimiter}${process.env.PATH}` },
  })).stdout) as string[];
  const remoteArgs = await run(launched.launch_line);
  expect(remoteArgs.slice(0, 4)).toEqual(['run', '--bg', '--on', 'factory']);
  expect(remoteArgs).toContain(`sympp.work_package_id=${reviewed}`);
  const reviewCommand = assignment.match(/```sh\n([\s\S]*?)\n\s*```/)![1];
  const reviewArgs = await run(reviewCommand);
  const literalContract = assignment.match(/```toon\n([\s\S]*?)\n```/)![1];
  expect(literalContract).toContain('parent_work_request:\n  constraints:\n    deployment:\n      production: false\n    rollout: Keep existing drafts intact');
  expect(reviewArgs).toEqual(['--id', launched.work_package.review_id, '--mode', 'fast', '--cd', launched.worktree.path,
    `--review-brief=${literalContract}`]);
  expect(launched.replay).toBe(false);
  expect(launched.next_action).not.toContain('re-read assignment_file');
  // Request edits retain ownership, preserve omitted fields and appear on the next handoff.
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const peer = await factory.client();
  const requestId = orchestrator.workRequest;
  const title = 'Clarified WorkRequest intake';
  const description = 'Operators submit revised requests.\n\nKeep all saved drafts.';
  const editRequest = (patch: object) => ({ work_request_id: requestId, ops: [{ op: 'update_request', ...patch }] });
  await peer.reject('edit_plan', editRequest({ title }), 'owned_by_other_terminal');
  expect((await chief.call('edit_plan', editRequest({ description }))).applied).toEqual([
    { op: 'update_request', work_request_id: requestId },
  ]);
  expect((await orchestrator.call('read_work_request', { work_request_id: requestId, view: 'request' })).work_request)
    .toMatchObject({ title: 'Improve WorkRequest intake', human_description: description });
  await orchestrator.call('edit_plan', editRequest({ title }));
  const invalid = await orchestrator.reject('edit_plan', { ops: [
    { op: 'update_request', description: 'This edit must roll back.' },
    { op: 'update_request', title: '' },
  ] }, 'invalid_work_request');
  expect(invalid.op_index).toBe(1);
  expect((await orchestrator.call('read_work_request', { work_request_id: requestId, view: 'request' })).work_request)
    .toMatchObject({ title, human_description: description });
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${requestId}`)).work_request)
    .toMatchObject({ title, human_description: description });
  expect((await chief.call('sympp.health')).caller.owns).toEqual([]);

  // A contract edit while dispatched does not move the recorded worktree off its branch.
  await orchestrator.call('edit_plan', { ops: [{ op: 'update_package', work_package_id: reviewed, expected_revision: 1, patch: { branch_pattern: 'feat/renamed' } }] });
  // Hold the real dispatch just before assignment publication while the chief edits again.
  let reached = Promise.withResolvers<void>();
  let resume = Promise.withResolvers<void>();
  let held = false;
  const gate = createServer(async (_request, response) => {
    if (!held) {
      held = true;
      reached.resolve();
      await resume.promise;
    }
    response.end();
  });
  gate.listen(0, '127.0.0.1');
  await once(gate, 'listening');
  const gitPath = (await promisify(execFile)('which', ['git'])).stdout.trim();
  const gitWrapper = join(root, 'provider-bin', 'git');
  const gateUrl = `http://127.0.0.1:${(gate.address() as { port: number }).port}`;
  await writeFile(gitWrapper, `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
(async () => {
  if (args.includes('--absolute-git-dir')) await fetch(${JSON.stringify(gateUrl)});
  process.exit(spawnSync(${JSON.stringify(gitPath)}, args, { stdio: 'inherit' }).status ?? 1);
})().catch(error => { console.error(error); process.exit(1); });
`, { mode: 0o755 });
  const replayWhile = async (change: () => Promise<unknown>) => {
    reached = Promise.withResolvers<void>();
    resume = Promise.withResolvers<void>();
    held = false;
    const replaying = orchestrator.call('dispatch_work_package', args);
    try {
      await Promise.race([reached.promise, replaying.then(() => { throw new Error('Dispatch did not reach the publication gate'); })]);
      await change();
      resume.resolve();
      return await replaying;
    } finally {
      resume.resolve();
      await replaying.catch(() => {});
    }
  };
  const latestDescription = 'Operators confirm revised requests.\n\nKeep all saved drafts.';
  let replay;
  let replayedAssignment: string;
  try {
    replay = await replayWhile(() => chief.call('edit_plan', editRequest({ description: latestDescription })));
    replayedAssignment = await readFile(replay.assignment_file, 'utf8');
    // A superseding dispatch must not let the older launch publish under the new review ID.
    let replacement: any;
    const superseded = await replayWhile(async () => {
      replacement = await chief.call('dispatch_work_package', { ...args, review_mode: 'normal' });
    });
    expect(superseded.error.reason).toBe('stale_contract_revision');
    expect(superseded.launch_line).toBeUndefined();
    expect(replacement.launch_line).toContain(`sympp.review_id=${replacement.work_package.review_id}`);
    expect(await readFile(replacement.assignment_file, 'utf8')).toContain(`--id ${replacement.work_package.review_id}`);
  } finally {
    gate.close();
    await unlink(gitWrapper);
  }
  expect([replay.replay, replay.worktree.path, replay.worktree.branch, replay.launch_line]).toEqual([true, launched.worktree.path, 'feat/reviewed', launched.launch_line]);
  expect(await git(root, launched.worktree.path, 'branch', '--show-current')).toBe('feat/reviewed');
  expect(replay.next_action).toContain('message it to re-read assignment_file; do not launch another');
  expect(replay.next_action).toContain('Otherwise: Run launch_line');
  expect(replayedAssignment).toContain('**Clarified WorkRequest intake.** Operators confirm revised requests.');
  expect(replayedAssignment).not.toContain('Operators file requests in one place.');
  expect(replayedAssignment).not.toContain('Operators submit revised requests.');
  expect(replayedAssignment).not.toContain('This edit must roll back.');
  // A host-local command retains the selected agent and labels without a remote self-hop.
  const none = await orchestrator.call('dispatch_work_package', { work_package_id: unreviewed, review_mode: 'none', agent: 'claude', target_repo_root: repo.checkout });
  expect(none.worktree.machine).toBe(provider.core!.name);
  expect(none.work_package.review_id).toBeNull();
  expect(none.launch_line).not.toContain('sympp.review_id');
  expect(none.launch_line).toContain('-- claude "Read ');
  expect(none.next_action).toContain('trust prompt');
  const plain = await readFile(none.assignment_file, 'utf8');
  const localArgs = await run(none.launch_line);
  expect(localArgs.slice(0, 3)).toEqual(['run', '--bg', '--cwd']);
  expect(localArgs).not.toContain('--on');
  expect(localArgs.slice(-3)).toEqual(['--', 'claude', `Read ${none.assignment_file}`]);
  expect(plain).not.toContain('review.py');
  expect(plain).toContain('**Clarified WorkRequest intake.** Operators confirm revised requests.');
  expect(plain).toContain('Operators submit revised requests.');
  const progress = (await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${reviewed}`)).progress;
  expect(JSON.stringify(progress)).not.toContain(repo.checkout);
});
