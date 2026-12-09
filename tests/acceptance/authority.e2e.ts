import { expect } from 'e2e';
import { DatabaseSync } from 'node:sqlite';
import { parseBoard } from '../../integrations/herdr-next/mods/sympp/model.js';
import { Client, contract, nextTerminal, unknownRequest } from '../support/factory.js';
import { initialize, packages, test, tool } from '../support/authority.js';
import { blockerActive, close, head, installReviewSuite, pr, prUrl, row, test as deliveryTest } from '../support/delivery.js';

test('HTTP initialization and local origin checks prevent ambient requests from writing', async ({ processes }) => {
  const factory = processes.factory();
  const endpoint = await factory.endpoint;
  const fresh = new Client(endpoint, factory.receipt, nextTerminal());
  const uninitialized = await fresh.raw(tool('create_work_request', {}));
  expect(uninitialized.status).toBe(400);
  expect(uninitialized.body.error.data.reason).toBe('missing_session_id');
  expect((await fresh.raw(tool('record_decision', {}))).body.error.data.reason).toBe('missing_session_id');
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize };
  const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
  const concurrent = Array.from({ length: 20 }, () => new Client(endpoint, factory.receipt));
  const initialized = await Promise.all(concurrent.map((client) => client.raw(init)));
  expect(initialized.every((response) => response.status === 200 && response.sessionId)).toBe(true);
  expect(new Set(initialized.map((response) => response.sessionId)).size).toBe(20);
  for (const client of concurrent) expect((await client.rpc('tools/list')).result.tools.length).toBeGreaterThan(0);
  for (const batch of [[init], [init, list]]) {
    expect((await fresh.raw(batch)).body.error.data.reason).toBe('batch_not_supported');
  }
  expect((await fresh.raw({ ...init, params: { protocolVersion: '2025-03-26' } })).body.error.data.reason).toBe('invalid_initialize_params');
  for (const headers of [
    { origin: 'https://example.invalid' }, { origin: 'null' },
    { origin: 'http://127.0.0.1:1' }, { origin: new URL(endpoint).origin.replace('127.0.0.1', 'localhost') },
  ]) {
    const refused = await fresh.raw(init, headers);
    expect(refused.status).toBe(403);
    expect(refused.body.error.data.reason).toBe('origin_not_allowed');
  }
  for (const headers of [
    { host: 'example.invalid' }, { forwarded: 'for=127.0.0.1' },
    { 'x-forwarded-for': '127.0.0.1' }, { 'x-forwarded-host': 'localhost' },
    { 'x-forwarded-proto': 'http' }, { 'x-real-ip': '127.0.0.1' },
  ]) {
    const refused = await fresh.raw(init, headers);
    expect(refused.status).toBe(403);
    expect(refused.body.error.data.reason).toBe('local_only');
  }
  expect((await fresh.raw(init, { origin: new URL(endpoint).origin })).status).toBe(200);
  expect((await fresh.rpc('initialize', initialize)).error.data.reason).toBe('already_initialized');
  expect((await fresh.call('sympp.health')).caller.owns).toEqual([]);
  const unboundResources = await fresh.rpc('resources/list');
  expect(unboundResources.result.resources.map((entry: any) => entry.uri)).toEqual(['sympp://health/version']);
  const id = await fresh.request('Trusted initialization');
  const [nativePackage] = await packages(fresh, ['Native board findings']);
  const nativePath = '/api/v1/sympp/herdr/dashboard';
  const native = new Client(endpoint, factory.receipt);
  const browserBoard = await fresh.inspect('/api/v1/sympp/operator/dashboard/hydrated');
  const nativeBoard = await native.raw(null, {}, 'GET', nativePath);
  expect(nativeBoard.status).toBe(200);
  // The native board adds the person's asks to the browser board's canonical content.
  const shared = nativeBoard.body.work_request_details.map(({ asks: _asks, ...detail }: any) => detail);
  expect(parseBoard({ ...nativeBoard.body, generated_at: browserBoard.generated_at, work_request_details: shared }))
    .toEqual(parseBoard(browserBoard));
  const detail = nativeBoard.body.work_request_details.find((entry: any) => entry.work_request.id === id);
  expect(detail.asks).toEqual([]);
  expect((await fresh.inspect(`/api/v1/sympp/operator/work-requests/${id}`)).work_request.creator).toEqual({ kind: 'agent', name: fresh.address, via: 'mcp' });
  expect(browserBoard.work_request_details.find((entry: any) => entry.work_request.id === id).work_packages.find((entry: any) => entry.id === nativePackage).group).toBeNull();
  expect(detail.work_packages.find((entry: any) => entry.id === nativePackage).board_state.stage).toBe('build');
  for (const headers of [
    { host: 'example.invalid' }, { forwarded: 'for=127.0.0.1' },
    { 'x-forwarded-for': '127.0.0.1' }, { 'x-forwarded-host': 'localhost' },
    { 'x-forwarded-proto': 'http' }, { 'x-real-ip': '127.0.0.1' },
  ]) {
    const denied = await native.raw(null, headers, 'GET', nativePath);
    expect(denied.status).toBe(401);
    expect(denied.body.error.code).toBe('unauthorized');
    expect((await native.raw(null, headers, 'GET', '/api/v1/sympp/herdr/asks/missing/delivery')).status).toBe(401);
  }
  expect((await native.raw({}, {}, 'POST', nativePath)).status).toBe(405);
  expect((await native.raw(undefined, {}, 'GET', '/api/v1/sympp/herdr/asks/missing/delivery')).status).toBe(404);
  expect((await native.raw(undefined, {}, 'GET', '/api/v1/sympp/operator/asks/missing/delivery')).status).toBe(401);
  for (const surface of ['operator', 'herdr']) {
    expect((await native.raw({}, {}, 'POST', `/api/v1/sympp/${surface}/asks/missing/delivery`)).status).toBe(405);
  }
  expect((await native.raw(null, {}, 'GET', '/api/v1/sympp/operator/dashboard/hydrated')).status).toBe(401);
  expect((await native.raw({ title: 'Denied native intake' }, {}, 'POST', '/api/v1/sympp/operator/work-requests')).status).toBe(401);
  const intake = {
    title: 'Native human intake', repo: 'example/native', base_branch: 'beta',
    human_description: 'A human request created without browser metadata.', future_field: true,
  };
  const nativeActions = [
    '/api/v1/sympp/herdr/work-requests',
    '/api/v1/sympp/herdr/asks/missing/answer',
    '/api/v1/sympp/herdr/decisions/missing/feedback',
    '/api/v1/sympp/herdr/cards/missing/dismiss',
    '/api/v1/sympp/herdr/work-packages/missing/finish',
    ...['release', 'complete', 'archive', 'restore', 'delete'].map((action) => `/api/v1/sympp/herdr/work-requests/missing/${action}`),
  ];
  for (const action of nativeActions) {
    for (const headers of [
      { origin: new URL(endpoint).origin }, { origin: 'https://example.invalid' }, { origin: 'null' },
      { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-mode': 'cors' }, { 'sec-fetch-dest': 'empty' },
      { 'sec-fetch-user': '?1' }, { 'sec-fetch-future': '1' }, { host: 'example.invalid' },
      { forwarded: 'for=127.0.0.1' }, { 'x-real-ip': '127.0.0.1' },
      { 'x-forwarded-for': '127.0.0.1' }, { 'x-forwarded-host': 'localhost' },
      { 'x-forwarded-proto': 'http' }, { 'x-forwarded-port': '4000' }, { 'x-forwarded-future': '1' },
      { 'content-type': 'text/plain' }, { 'content-type': 'application/x-www-form-urlencoded' }, { 'content-type': '' },
    ]) expect((await native.raw(intake, headers, 'POST', action)).status).toBe(401);
    for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
      expect((await native.raw(null, { origin: new URL(endpoint).origin }, method, action)).status).toBe(405);
    }
  }
  const unchangedBoard = await native.raw(null, {}, 'GET', nativePath);
  expect(parseBoard({ ...unchangedBoard.body, generated_at: nativeBoard.body.generated_at }))
    .toEqual(parseBoard(nativeBoard.body));
  expect((await native.raw({}, {}, 'POST', nativeActions[0])).status).toBe(422);
  const createdNative = await native.raw(intake, { 'content-type': 'application/json; charset=utf-8' }, 'POST', nativeActions[0]);
  expect(createdNative.status).toBe(201);
  const nativeId = createdNative.body.work_request.work_request.id;
  expect(createdNative.body.refresh).toEqual({ dashboard: true, work_request_id: nativeId });
  const nativeDetail = await native.raw(null, {}, 'GET', `/api/v1/sympp/herdr/work-requests/${nativeId}`);
  expect(nativeDetail.body.work_request.title).toBe(intake.title);
  expect(nativeDetail.body.work_request.phase).toBe('intake');
  expect(nativeDetail.body.work_packages).toEqual([]);
  expect((await native.raw({}, {}, 'POST', `/api/v1/sympp/operator/work-requests/${nativeId}/delete`)).status).toBe(401);
  expect((await fresh.call('read_work_request', { work_request_id: id })).work_packages.map((entry: any) => entry.id)).toEqual([nativePackage]);
  const owned = (await fresh.call('sympp.health')).caller.owns.map((entry: any) => entry.work_request_id);
  expect(owned).toEqual([id]);
  expect((await fresh.rpc('initialize', initialize)).error.data.reason).toBe('already_initialized');
  expect((await fresh.call('sympp.health')).caller.owns.map((entry: any) => entry.work_request_id)).toEqual(owned);
  const omittedHealthArgs = await fresh.rpc('tools/call', { name: 'sympp.health' });
  expect(omittedHealthArgs.result.structuredContent.status).toBe('ok');
  expect(omittedHealthArgs.result.structuredContent.caller.access).toBe('write');
  expect((await fresh.rpc('tools/call', { name: 'sympp.health', arguments: { unexpected: true } })).error.data.code).toBe('invalid_tool_arguments');
  for (const headers of [{ origin: 'https://example.invalid' }, { 'x-forwarded-for': '127.0.0.1' }]) {
    const ambient = { work_request_id: id, decision: 'Denied ambient decision', rationale: 'Ambient', scope_impact: 'None', created_by: 'attacker' };
    expect((await fresh.raw(tool('record_decision', ambient), headers)).status).toBe(403);
  }
  expect((await fresh.call('read_work_request', { work_request_id: id })).decisions).toEqual([]);
  for (const batch of [[], [list], [init, list]]) {
    expect((await fresh.raw(batch)).body.error.data.reason).toBe('batch_not_supported');
  }
  expect((await fresh.raw('not json', {})).body.error.data.reason).toBe('invalid_json');
  expect((await fresh.raw(null, {}, 'GET')).status).toBe(405);
  for (const value of ['missing-session', '__sympp_mcp_current_state__', '\u00ff']) {
    const refused = await fresh.raw(tool('sympp.health'), { 'mcp-session-id': value });
    expect(refused.status).toBe(value === 'missing-session' ? 404 : 400);
    expect(refused.body.error.data.reason).toBe(value === 'missing-session' ? 'unknown_state_key' : 'invalid_session_id');
  }
  for (const payload of [init, list, { jsonrpc: '2.0', method: 'notifications/initialized' }]) {
    const unknown = await fresh.raw(payload, { 'mcp-session-id': 'missing-session' });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.data.reason).toBe('unknown_state_key');
  }
  const notification = await fresh.raw({ jsonrpc: '2.0', method: 'notifications/initialized' });
  expect(notification.status).toBe(202);
  expect(notification.body).toBeNull();
  expect((await fresh.call('read_work_request', { work_request_id: id })).work_request.id).toBe(id);
});

test('ownership lets every terminal read any request but refuses writes to another owner and its endpoints', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const own = await orchestrator.request('Owned request', 'beta', 'example/service', [
    { repo: 'example/service', base_branch: 'integration' },
  ]);
  const [ownWp] = await packages(orchestrator, ['Owned package']);
  const malformedAsk = await chief.reject('ask', { work_request_id: own, question: 'Continue implementation?',
    decision_prompt: { tl_dr: 'Private malformed prompt sentinel', details: 'Missing options' },
  }, 'invalid_decision_prompt');
  expect(malformedAsk.message).toBe('must contain 1 to 4 options');
  expect(JSON.stringify(malformedAsk)).not.toContain('Private malformed prompt sentinel');
  expect((await orchestrator.call('read_work_request', { work_request_id: own })).asks).toEqual([]);
  const peer = await factory.client();
  const other = await peer.request('Other request');
  const [otherWp] = await peer.addPackages([contract('Hidden sibling')]);
  const question = (await chief.call('ask', { work_request_id: other, question: 'Which behavior is required?' })).ask;
  const decision = (await peer.call('record_decision', {
    work_request_id: other, decision: 'Keep scope.', rationale: 'Agreed.', scope_impact: 'None',
  })).decision_log_entry.id;
  expect((await orchestrator.call('read_work_request', { work_request_id: other })).work_request.id).toBe(other);
  for (const target of [
    { view: 'package', work_package_id: otherWp },
    { view: 'ask', ask_id: question.id },
    { view: 'decision', decision_id: decision },
  ]) await orchestrator.reject('read_work_request', { work_request_id: own, ...target }, 'not_found');
  for (const [name, args] of [
    ['edit_plan', { work_request_id: other, ops: [{ op: 'add_package', ...contract('Stolen') }] }],
    ['dispatch_work_package', { work_request_id: other, work_package_id: otherWp }],
    ['dispatch_work_package', { work_package_id: otherWp }],
    ['close_work_package', { work_package_id: otherWp, outcome: 'completed_no_pr', evidence: 'Refuse foreign closeout' }],
  ] as const) {
    const refused = await orchestrator.reject(name, args, 'owned_by_other_terminal');
    expect(refused.owner.address).toBe(peer.address);
    expect(refused.next_action).toContain('ask a chief to call release_work_request');
  }
  await orchestrator.reject('sync_pr', { work_request_id: own, work_package_id: otherWp }, 'not_found');
  await orchestrator.reject('dispatch_work_package', { work_request_id: own, work_package_id: 'missing-package' }, 'not_found');
  for (const fields of [{ to: 'answered', answer: 'Stolen' }, { to: 'withdrawn' }]) {
    const denied = await orchestrator.reject('resolve_ask', { ask_id: question.id, ...fields }, 'not_asker_or_owner');
    expect(JSON.stringify(denied)).not.toContain(other);
  }
  // A package of another WorkRequest is unknown to this plan, whichever op names it.
  for (const op of [
    { op: 'update_package', work_package_id: otherWp, expected_revision: 1, patch: { title: 'Stolen' } },
    { op: 'set_dependency', from: ownWp, to: otherWp, reason: 'Foreign endpoint' },
  ]) {
    const refused = await orchestrator.reject('edit_plan', { work_request_id: own, ops: [op] }, 'unknown_work_package');
    expect(refused.work_package_ref).toBe(otherWp);
  }
  const tree = await orchestrator.call('read_work_request', { work_request_id: own, view: 'plan' });
  expect(JSON.stringify(tree)).not.toContain(otherWp);
  const unchanged = await peer.call('read_work_request', { work_request_id: other });
  expect(unchanged.work_request.title).toBe('Other request');
  expect(unchanged.work_packages[0].status).toBe('planned');
  expect(unchanged.asks.map((entry: any) => entry.id)).toContain(question.id);
  await peer.call('dispatch_work_package', { work_package_id: otherWp });

  const takeover = { work_request_id: other, brief: 'Replacement orchestrator takes over' };
  await orchestrator.reject('release_work_request', { work_request_id: other }, 'chief_only');
  await orchestrator.reject('set_report', takeover, 'owned_by_other_terminal');
  expect(await chief.call('release_work_request', { work_request_id: other })).toMatchObject({
    work_request_id: other, released: { address: peer.address, liveness: 'finished' }, finish_reason: 'chief_ownership_released',
  });
  expect((await chief.call('sympp.health')).caller.owns).toEqual([]);
  const unowned = await chief.reject('release_work_request', { work_request_id: ` ${other} `, work_package_id: otherWp }, 'not_owned');
  const releasedRequest = await chief.call('read_work_request', { work_request_id: other });
  expect(unowned.state).toBe(releasedRequest.work_request.phase);
  await orchestrator.call('set_report', takeover);
  expect((await peer.reject('set_report', takeover, 'owned_by_other_terminal')).owner.address).toBe(orchestrator.address);

  const db = new DatabaseSync(factory.database, { readOnly: true });
  try {
    expect(db.prepare("SELECT finish_reason FROM sympp_worked_on WHERE subject_id = ? AND state = 'finished'").get(other))
      .toMatchObject({ finish_reason: 'chief_ownership_released' });
    const audits = db.prepare(`SELECT actor_id, actor_role, actor_source, action, json_extract(tool_metadata, '$.name') AS tool
      FROM sympp_operator_audit_events WHERE target_work_request_id = ?`).all(other);
    expect(audits).toEqual([{
      actor_id: `acceptance-core/${chief.terminal}`, actor_role: 'chief', actor_source: 'mcp',
      action: 'dangerous_override', tool: 'release_work_request',
    }]);
  } finally { db.close(); }

  const secondary = await factory.client();
  await secondary.request('Secondary repository reader', 'integration', 'example/client');
  expect((await secondary.call('read_work_request', { work_request_id: own })).work_request.id).toBe(own);
  const [secondaryWp] = await orchestrator.addPackages([contract('Secondary delivery', { repo: 'example/client', base_branch: 'integration' })]);
  await orchestrator.call('dispatch_work_package', { work_package_id: secondaryWp });
  // Reads see all live packages across repository and base scopes.
  const readerBoard = await secondary.board(own);
  expect(readerBoard.work_packages.map((entry: any) => entry.id)).toContain(ownWp);
  expect(readerBoard.work_packages.map((entry: any) => entry.id)).toContain(secondaryWp);
  await orchestrator.call('edit_plan', { ops: [
    { op: 'update_package', work_package_id: ownWp, expected_revision: 1, patch: { group: 'Primary group' } },
    { op: 'update_package', work_package_id: secondaryWp, expected_revision: 1, patch: { group: 'Visible ancestor / Secondary group' } },
    { op: 'set_dependency', from: ownWp, to: secondaryWp, reason: 'Scoped dependency' },
  ] });
  const planArgs = { work_request_id: own, view: 'plan' };
  const readerPlan = await secondary.call('read_work_request', planArgs);
  expect(readerPlan.plan.work_packages.map((entry: any) => entry.group).sort()).toEqual(['Primary group', 'Visible ancestor / Secondary group']);
  expect(readerPlan).toEqual(await orchestrator.call('read_work_request', planArgs));
  const beforeEdges = readerPlan.plan.dependencies;
  await orchestrator.reject('edit_plan', { ops: [{ op: 'set_dependency', from: ownWp, to: otherWp }] }, 'unknown_work_package');
  expect((await orchestrator.call('read_work_request', planArgs)).plan.dependencies).toEqual(beforeEdges);
  await close(orchestrator, ownWp);
  const closedRow = await row(secondary, own, ownWp);
  expect(closedRow.id).toBe(ownWp);
  expect(closedRow.operational_state.key).toBe('completed_no_pr');
  const sameRepoReader = await factory.client();
  await sameRepoReader.request('Same repository different delivery base', 'integration');
  const [alternateBase] = await orchestrator.addPackages([contract('Alternate delivery base', { base_branch: 'integration' })]);
  await orchestrator.call('dispatch_work_package', { work_package_id: alternateBase });
  const baseBoard = await sameRepoReader.board(own);
  expect(baseBoard.work_packages.map((entry: any) => entry.id)).toContain(alternateBase);
  expect((await sameRepoReader.readPackage(own, ownWp)).status).toBe('ended');
  await sameRepoReader.reject('close_work_package', { work_package_id: ownWp, outcome: 'completed_no_pr', evidence: 'Refuse hidden-base closeout' }, 'owned_by_other_terminal');

  for (const [repo, branch] of [['foreign/service', 'beta'], ['example/service', 'other-branch']]) {
    const outsider = await factory.client();
    const foreign = await outsider.request('Confidential outside scope', branch, repo);
    expect((await orchestrator.call('read_work_request', { work_request_id: foreign })).work_request.id).toBe(foreign);
    const listed = await orchestrator.call('list_work_requests', {});
    expect(listed.work_requests.map((entry: any) => entry.id)).toContain(foreign);
  }
});

deliveryTest('an owning orchestrator or any chief can complete a WorkRequest', async ({ watched: { factory, provider } }) => {
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const target = { work_request_id: await orchestrator.request('Orchestrator completion authority') };
  await orchestrator.reject('complete_work_request', target, 'work_request_owner_required');
  expect((await orchestrator.call('sympp.health')).caller.owns).toEqual([]);

  const [abandoned] = await packages(orchestrator, ['Abandoned package']);
  await orchestrator.call('close_work_package', { work_package_id: abandoned, outcome: 'abandoned', rationale: 'This scope is no longer required.' });
  const peer = await factory.client();
  const refused = await peer.reject('complete_work_request', { ...target, work_package_id: 'unused' }, 'work_request_owner_required');
  expect(refused.state).toBe('unresolved');
  expect((await orchestrator.call('read_work_request', target)).work_request.phase).toBe('unresolved');
  expect(await orchestrator.call('complete_work_request', target)).toEqual({ ...target, phase: 'done' });
  expect((await orchestrator.call('read_work_request', target)).work_request.phase).toBe('done');

  const chiefTarget = { work_request_id: await orchestrator.request('Chief completion authority') };
  const branch = 'feature/delivery-116';
  const [planned, skipped, inFlight] = await orchestrator.addPackages([
    contract('Planned package'), contract('Skip this package'), contract('Dispatched package', { branch_pattern: branch }),
  ]);
  const { work_package: { review_id: reviewId } } = await orchestrator.call('dispatch_work_package', { work_package_id: inFlight, review_mode: 'fast' });
  const review = await installReviewSuite(factory.home);
  await review.answer({ review: reviewId, branch, done: false, status: 'created', next_action: 'continue' });
  provider.set(116, pr(116, head('a')));
  await orchestrator.call('sync_pr', { work_package_id: inFlight, url: prUrl(116) });
  await factory.tick('sweep');
  expect((await row(orchestrator, chiefTarget.work_request_id, inFlight)).review_signal.next_action).toBe('continue');
  await orchestrator.call('edit_plan', { ops: [{ op: 'set_dependency', from: planned, to: skipped }] });
  expect(await chief.call('close_work_package', { work_package_id: skipped, outcome: 'skipped' })).toMatchObject({
    work_package_delivery: { outcome: 'skipped' }, note: expect.stringContaining('without taking ownership'),
  });
  expect((await orchestrator.call('sympp.health')).caller.owns.map((entry: any) => entry.work_request_id)).toContain(chiefTarget.work_request_id);
  expect((await orchestrator.board(chiefTarget.work_request_id)).blockers).toEqual(expect.arrayContaining([
    expect.objectContaining({ work_package_id: planned, next_action: 'replan' }),
  ]));
  expect(await chief.call('complete_work_request', chiefTarget)).toEqual({ ...chiefTarget, phase: 'done' });
  const done = await orchestrator.call('read_work_request', chiefTarget);
  expect(done).toMatchObject({ work_request: { phase: 'done' }, work_packages: [], ended: { skipped: 2, abandoned: 1 } });
  const { delivery_board: board } = await orchestrator.call('read_work_request', { ...chiefTarget, view: 'board' });
  expect(board).toMatchObject({ work_packages: [], blockers: [], recovery: {} });
  expect((await row(orchestrator, chiefTarget.work_request_id, planned)).delivery).toMatchObject({ outcome: 'skipped' });
  const stopped = await row(orchestrator, chiefTarget.work_request_id, inFlight);
  expect(stopped.activity_signal.next_action).toBeUndefined();
  expect(stopped.review_signal.next_action).toBeUndefined();
  const inFlightEnding = { outcome: 'abandoned', rationale: `WorkRequest completed by ${chief.address}.` };
  const { work_package_delivery: abandonedDelivery } = await chief.call('close_work_package', { work_package_id: inFlight, ...inFlightEnding });
  expect(abandonedDelivery).toMatchObject({ outcome: 'abandoned', recorded_by: chief.address });
  const correction = { work_package_id: planned, outcome: 'completed_no_pr', evidence: 'The operator accepted the external delivery.' };
  await chief.reject('close_work_package', { work_package_id: planned, outcome: correction.outcome }, 'missing_evidence');
  const { work_package_delivery: corrected } = await chief.call('close_work_package', correction);
  expect(corrected).toMatchObject({ outcome: 'completed_no_pr', recorded_by: chief.address });
  expect((await chief.call('close_work_package', correction)).work_package_delivery).toEqual(corrected);
  await chief.reject('close_work_package', { ...correction, work_package_id: inFlight }, 'delivery_outcome_conflict');
  expect((await orchestrator.call('read_work_request', chiefTarget)).ended).toEqual({ skipped: 1, completed_no_pr: 1, abandoned: 1 });
});

deliveryTest('completion repairs open packages on a historical done request', async ({ delivery: { factory, restart } }) => {
  const client = await factory.client();
  const work_request_id = await client.request('Historical completion');
  const [wp] = await client.addPackages([contract('Historical leftover')]);
  await factory.stop();
  // Prior versions set the completion timestamp while leaving the package open.
  const db = new DatabaseSync(factory.database);
  try {
    db.prepare("UPDATE sympp_work_requests SET operator_completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(work_request_id);
  } finally { db.close(); }
  const recovered = await restart();
  const chief = await recovered.client(undefined, { 'sympp.role': 'chief' });
  expect((await chief.readPackage(work_request_id, wp)).status).toBe('planned');
  const args = { work_request_id };
  expect((await chief.call('read_work_request', args)).work_request.phase).toBe('done');
  for (const _attempt of [1, 2]) {
    expect(await chief.call('complete_work_request', args)).toEqual({ ...args, phase: 'done' });
    expect((await chief.call('read_work_request', args)).ended).toEqual({ skipped: 1 });
  }
});

test('chief completion can archive or delete and audits the chosen action', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const work_request_id = await orchestrator.request('Stale work to archive');
  const [wp] = await packages(orchestrator, ['Stale dispatched package']);
  const archive = { work_request_id, then: 'archive' };
  const refused = await orchestrator.tool('complete_work_request', archive);
  expect(refused.error).toMatchObject({ message: expect.stringContaining('Only chiefs'), data: { code: 'chief_only' } });
  expect((await orchestrator.readPackage(work_request_id, wp)).status).toBe('dispatched');
  expect(await chief.call('complete_work_request', archive)).toEqual({ work_request_id, phase: 'archived' });
  expect((await chief.call('read_work_request', { work_request_id })).ended).toEqual({ abandoned: 1 });
  const restored = await chief.operator(`/api/v1/sympp/operator/work-requests/${work_request_id}/restore`, {});
  expect(restored.body.work_request.phase).toBe('done');

  const deleted = await orchestrator.request('Stale work to delete');
  await orchestrator.addPackages([contract('Unstarted package')]);
  expect(await chief.call('complete_work_request', { work_request_id: deleted, then: 'delete' }))
    .toEqual({ work_request_id: deleted, phase: 'deleted' });
  expect((await chief.tool('read_work_request', { work_request_id: deleted })).error.data.code).toBe('not_found');

  const db = new DatabaseSync(factory.database, { readOnly: true });
  try {
    const audits = db.prepare("SELECT target_id, actor_role, action, tool_metadata FROM sympp_operator_audit_events WHERE actor_source = 'mcp' ORDER BY created_at").all();
    expect(audits.map((entry) => [entry.target_id, entry.actor_role, entry.action, JSON.parse(String(entry.tool_metadata))])).toEqual([
      [work_request_id, 'chief', 'dangerous_delete', { name: 'complete_work_request', then: 'archive' }],
      [deleted, 'chief', 'dangerous_delete', { name: 'complete_work_request', then: 'delete' }],
    ]);
  } finally { db.close(); }
});

test('read views give a terminal that owns another request the same live plan and ended counts as the owner', async ({ processes }) => {
  const factory = processes.factory();
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Plan projection authority');
  const reader = await factory.client();
  await reader.request('Secondary plan reader', 'integration', 'example/client');
  await reader.call('set_report', { brief: 'Owns another request.' });
  const views = ['overview', 'plan', 'board'];
  const read = async (client: Client, view: string) => client.call('read_work_request', { work_request_id: request, view });
  for (const client of [orchestrator, reader]) expect((await read(client, 'plan')).plan.work_packages).toEqual([]);
  const secondary = { repo: 'example/client', base_branch: 'integration' };
  const add = (title: string, key: string, patch: object = {}) => ({ op: 'add_package', key, ...contract(title, patch) });
  const edited = await orchestrator.call('edit_plan', { ops: [
    add('Primary contract', 'primary', { group: 'Primary root / Primary package group' }),
    add('Primary ancestor membership', 'ancestor', { group: 'Secondary ancestor' }),
    add('Primary mixed membership', 'mixed', { group: 'Mixed membership', depends_on: ['primary'] }),
    add('Primary terminal contract', 'primaryTerminal', { group: 'Primary root / Primary package group', kind: 'docs' }),
    add('Secondary terminal contract', 'terminal', { ...secondary, group: 'Secondary ancestor / Secondary package group', kind: 'docs' }),
    add('Secondary planned contract', 'planned', { ...secondary, group: 'Secondary ancestor / Secondary package group', depends_on: ['terminal', 'primary'] }),
    add('Secondary mixed contract', 'mixedMember', { ...secondary, group: 'Mixed membership', depends_on: ['planned'] }),
    add('Secondary root contract', 'root', secondary),
  ] });
  const ids = Object.fromEntries(edited.applied.map((op: any) => [op.key, op.work_package_id]));
  const assertComplete = async (terminalStatus: string) => {
    for (const view of views) expect(await read(reader, view)).toEqual(await read(orchestrator, view));
    const { plan, ended } = await read(reader, 'plan');
    const terminal = [ids.terminal, ids.primaryTerminal];
    const live = Object.values(ids).filter((id) => terminalStatus === 'planned' || !terminal.includes(id));
    expect(plan.work_packages.map((entry: any) => entry.id).sort()).toEqual(live.sort());
    expect(ended).toEqual(terminalStatus === 'planned' ? {} : { completed_no_pr: 2 });
    for (const id of terminal) expect((await reader.readPackage(request, id as string)).status).toBe(terminalStatus);
    expect(plan.work_packages.find((entry: any) => entry.id === ids.root).group).toBeNull();
    expect(plan.dependencies).toHaveLength(4);
  };
  await assertComplete('planned');
  for (const wp of [ids.primaryTerminal, ids.terminal]) {
    await orchestrator.call('dispatch_work_package', { work_package_id: wp });
    await close(orchestrator, wp);
  }
  await assertComplete('ended');
});

test('package documents stay redacted and blocker history is attributed to the owning terminal', async ({ processes }) => {
  const factory = processes.factory();
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Package planning and history');
  const reviewValues = ['synthetic-review-credential', 'synthetic-review-access', 'synthetic-review-verifier'];
  const [wp, sibling] = await orchestrator.addPackages([
    contract('Plan owner', { review: { type: 'review-suite', args: {
      mode: 'fast', credential: reviewValues[0], access_key: reviewValues[1], grant_verifier: reviewValues[2],
    } } }), contract('Other plan'),
  ]);
  for (const work_package_id of [wp, sibling]) await orchestrator.call('dispatch_work_package', { work_package_id });
  const own = (args: object) => ({ work_package_id: wp, ...args });
  const progressBefore = (await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).progress;
  for (const [args, reason] of [
    [{ target: unknownRequest('no-summary'), active: true }, 'missing_summary'],
    [{ target: unknownRequest('not-boolean'), active: 'yes', summary: 'Invalid state' }, 'invalid_active'],
    [{ target: unknownRequest('forged'), active: true, summary: 'Cannot forge audit identity', id: 'caller-progress-id', created_at: '2000-01-01T00:00:00Z', actor_id: 'forged-worker' }, 'unexpected_argument'],
  ] as const) await orchestrator.reject('set_blocker', own(args), reason);
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).progress).toEqual(progressBefore);
  const redacted = await orchestrator.tool('set_blocker', own({ target: unknownRequest('redacted'), active: true, summary: 'Recorded blocker sk-synthetic-progress-token' }));
  expect(redacted.result.structuredContent.blocker.summary).toContain('[REDACTED]');
  const history = (await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).progress;
  const audit = history.find((entry: any) => entry.summary === redacted.result.structuredContent.blocker.summary);
  expect(Date.parse(audit.created_at)).toBeGreaterThan(Date.parse('2026-01-01T00:00:00Z'));
  // Blocker history is attributed to the terminal that wrote it.
  expect(audit.actor.id).toBe(orchestrator.address);
  expect(history.some((entry: any) => entry.summary === 'Cannot forge audit identity')).toBe(false);
  // The package view is readable by every trusted caller and stays redacted.
  const reader = await factory.client(null);
  const packageView = await reader.tool('read_work_request', { work_request_id: request, view: 'package', work_package_id: wp });
  for (const text of [packageView.result.content[0].text, JSON.stringify(packageView.result.structuredContent)]) {
    for (const secret of ['sk-synthetic-progress-token', ...reviewValues]) expect(text).not.toContain(secret);
  }
  expect(redacted.result.content[0].text).not.toContain('sk-synthetic-progress-token');
  // Another terminal cannot change this request's blockers.
  const peer = await factory.client();
  await peer.reject('set_blocker', own({ target: unknownRequest('foreign'), active: true, summary: 'Refused' }), 'owned_by_other_terminal');
});

deliveryTest('orchestrator CI observations reach the native dashboard with stable per-head change times', async ({ delivery: { factory, provider } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('CI reporting');
  const [wp] = await orchestrator.addPackages([contract('CI reporting', { kind: 'mcp', branch_pattern: 'feature/authority' })]);
  await orchestrator.call('dispatch_work_package', { work_package_id: wp });
  const signal = async () => {
    const dashboard = await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated');
    const detail = dashboard.work_request_details.find((item: any) => item.work_request.id === request);
    return detail.work_packages.find((item: any) => item.id === wp).pr_signal;
  };
  let previous: any;
  for (const [index, status] of ['pending', 'passing', 'pending', 'failing', 'pending', 'passing'].entries()) {
    const checks = status === 'pending'
      ? [{ status: 'IN_PROGRESS', conclusion: null }]
      : [{ status: 'COMPLETED', conclusion: status === 'passing' ? 'SUCCESS' : 'FAILURE' }];
    provider.set(303, pr(303, head('a'), { headRefName: 'feature/authority', statusCheckRollup: checks }));
    await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(303) });
    const current = await signal();
    expect(current.checks.status).toBe(status);
    expect(Number.isFinite(Date.parse(current.checks.changed_at))).toBe(true);
    if (previous) {
      expect(current.checks.changed_at).not.toBe(previous.checks.changed_at);
      expect(current.head_changed_at).toBe(previous.head_changed_at);
    }
    await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(303) });
    expect((await signal()).checks).toEqual(current.checks);
    previous = current;
  }
  // A review push starts a new CI run even when its status stays passing.
  provider.set(303, pr(303, head('b'), { headRefName: 'feature/authority' }));
  await orchestrator.call('sync_pr', { work_package_id: wp, url: prUrl(303) });
  const pushed = await signal();
  expect(pushed.head_sha).toBe(head('b'));
  expect(pushed.checks.status).toBe('passing');
  expect(pushed.checks.changed_at).not.toBe(previous.checks.changed_at);
  expect(pushed.head_changed_at).not.toBe(previous.head_changed_at);
});

test('operator reports keep server times and partial edits and only the owner writes them', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Truthful operator reports');
  const [wp] = await packages(orchestrator, ['Report boundary']);
  const question = (await chief.call('ask', { work_request_id: request, question: 'Which release should include this?' })).ask;
  const read = async () => (await orchestrator.call('read_work_request', { work_request_id: request })).work_request.operator_report;
  const peer = await factory.client();
  await peer.reject('set_report', { work_request_id: request, brief: 'Forged brief' }, 'owned_by_other_terminal');
  await (await factory.client(null)).reject('set_report', { work_request_id: request, brief: 'Forged brief' }, 'read_only_outside_herdr');
  expect(await read()).toBeFalsy();
  const stored = async () => (await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated'))
    .work_request_details.find((entry: any) => entry.work_request.id === request).work_request.operator_report;
  const reportReceipt = (await orchestrator.tool('set_report', { brief: 'x'.repeat(4000) })).result;
  expect(reportReceipt.structuredContent).toEqual({ work_request_id: request, applied: { brief: 'set' } });
  expect(reportReceipt.content[0].text).toContain('brief: set');
  expect((await read()).brief.text).toBe('x'.repeat(317) + '…');
  expect((await stored()).brief.text).toHaveLength(4000);
  await orchestrator.reject('set_report', { brief: 'x'.repeat(4001) }, 'invalid_operator_report_brief');
  await orchestrator.reject('set_report', { brief: 'Forged time', written_at: '2000-01-01T00:00:00Z' }, 'unexpected_argument');
  expect((await stored()).brief.text).toHaveLength(4000);
  const started = Date.now();
  const target = { kind: 'ask', id: question.id };
  const parking = { targets: [target] };
  await orchestrator.call('set_report', { brief: 'Core work is ready.', eta: 'After review', parking });
  const first = await read();
  expect(first.brief.text).toBe('Core work is ready.');
  expect(Date.parse(first.brief.written_at)).toBeGreaterThanOrEqual(started - 1000);
  expect(first.parking.parked_at).toBe(first.brief.written_at);
  expect(first.parking.resumed_at).toBeNull();
  await orchestrator.call('set_report', { eta: 'Friday' });
  const edited = await read();
  expect(edited.brief).toEqual(first.brief);
  expect(edited.parking).toEqual(first.parking);
  expect(edited.eta.text).toBe('Friday');
  const cleared = await orchestrator.call('set_report', { eta: null, parking: null });
  expect(cleared).toEqual({ work_request_id: request, applied: { eta: 'cleared', parking: 'cleared' } });
  const resumed = await read();
  expect(resumed.eta).toBeUndefined();
  expect(resumed.brief).toEqual(first.brief);
  expect(Date.parse(resumed.parking.resumed_at)).toBeGreaterThanOrEqual(Date.parse(first.parking.parked_at));
  await orchestrator.call('set_report', { parking });
  const reparked = await read();
  expect(reparked.parking.resumed_at).toBeNull();
  const dashboard = await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated');
  const detail = dashboard.work_request_details.find((entry: any) => entry.work_request.id === request);
  expect(detail.work_request.operator_report).toEqual({ ...reparked, parking: { ...reparked.parking, targets: [{ ...target, state: 'waiting' }] } });
  expect(detail.work_request.worked_on.address).toBe(orchestrator.address);
  const unchanged = await orchestrator.call('read_work_request', { work_request_id: request });
  expect(unchanged.work_request.phase).toBe('active');
  expect(unchanged.asks.map((entry: any) => entry.id)).toContain(question.id);
  expect((await row(orchestrator, request, wp)).attention_reason_codes).not.toContain('active_blocker');
});

test('asks and decisions preserve provenance and redact their responses', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Redacted ask authority');
  await orchestrator.call('set_report', { brief: 'Reviewing the questions.' });
  const asked = await chief.call('ask', { work_request_id: request, question: 'Avoid Bearer raw_secret_synthetic',
    decision_prompt: { tl_dr: 'Choose scope', details: 'A bounded decision is required.',
      options: [{ id: 'continue', label: 'Continue', answer: 'Proceed with the bounded scope.' }],
    },
  });
  const first = asked.ask.id;
  expect(asked.ask.asked_by).toBe(chief.address);
  expect(JSON.stringify(asked)).not.toContain('raw_secret_synthetic');
  await orchestrator.reject('resolve_ask', { ask_id: first, to: 'closed' }, 'invalid_to');
  await orchestrator.reject('resolve_ask', { ask_id: first, to: 'answered' }, 'missing_answer');
  const answered = await orchestrator.call('resolve_ask', { ask_id: first, to: 'answered', answer: 'Use https://example.invalid/evidence?sig=raw_secret_synthetic' });
  expect(answered.ask.state).toBe('answered');
  expect(answered.ask.answered_by).toBe(orchestrator.address);
  expect(JSON.stringify(answered)).not.toContain('raw_secret_synthetic');
  const closing = (await chief.call('ask', { work_request_id: request, question: 'Can the obsolete alternative be dropped?' })).ask.id;
  expect((await orchestrator.call('resolve_ask', { ask_id: closing, to: 'withdrawn' })).ask.state).toBe('withdrawn');
  const deciding = (await chief.call('ask', { work_request_id: request, question: 'Keep this scope bounded?' })).ask.id;
  const combined = await orchestrator.call('resolve_ask', { ask_id: deciding, to: 'answered', answer: 'Keep the bounded scope.',
    decision: { decision: 'Keep the bounded scope.', rationale: 'Adjacent work has another owner.', scope_impact: 'No scope expansion.' },
  });
  expect(combined.ask.state).toBe('answered');
  expect(combined.decision_log_entry.source_id).toBe(deciding);
  const ids: string[] = [combined.decision_log_entry.id];
  const overrideAuthor = 'synthetic-orchestrator-override';
  for (const [source, by] of [['implicit', undefined], ['override', overrideAuthor]] as const) {
    // source_type comes from a session on an older schema: it is ignored, not refused.
    const result = await orchestrator.call('record_decision', { work_request_id: request, source_id: source, source_type: 'architect',
      decision: 'Exclude raw_secret_synthetic from the decision', rationale: 'Keep the scope bounded.', scope_impact: 'No scope expansion.',
      ...(by ? { created_by: by } : {}),
    });
    expect(JSON.stringify(result)).not.toContain('raw_secret_synthetic');
    ids.push(result.decision_log_entry.id);
  }
  expect((await orchestrator.readDecision(request, ids[1])).source_type).toBe('orchestrator');
  const persisted = await orchestrator.call('read_work_request', { work_request_id: request });
  expect(persisted.work_request.phase).toBe('intake');
  const asks = await Promise.all([first, deciding, closing].map((id) => orchestrator.readAsk(request, id)));
  expect(asks.map((entry) => entry.state)).toEqual(['answered', 'answered', 'withdrawn']);
  expect(persisted.decisions.map((entry: any) => entry.id).sort()).toEqual([...ids].sort());
  const recorded = await Promise.all(ids.slice(1).map((id) => orchestrator.readDecision(request, id)));
  expect(recorded.map((entry) => entry.created_by)).toEqual([orchestrator.address, overrideAuthor]);
  expect(JSON.stringify({ persisted, asks, recorded })).not.toContain('raw_secret_synthetic');
});

test('any Herdr terminal flags a decision, redacted, and the operator reviews it over HTTP', async ({ processes }) => {
  const factory = processes.factory();
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Decision feedback');
  const decisionArgs = { work_request_id: request, decision: 'Use sk-synthetic-note-decision',
    rationale: 'Context sk-synthetic-note-rationale', scope_impact: 'Bounded sk-synthetic-note-scope' };
  // A terminal that does not own the WorkRequest may still flag a decision.
  const other = await factory.client();
  const flaggedResult = (await other.tool('record_decision', { ...decisionArgs, flag: true })).result;
  const flagged = flaggedResult.structuredContent;
  expect(flagged).toEqual({ decision_log_entry: { id: expect.any(String), sequence: 1, flagged: true, review_state: 'recorded' } });
  expect(flaggedResult.content[0].text).toContain(flagged.decision_log_entry.id);
  const observer = await factory.client();
  const plain = await observer.call('record_decision', {
    ...decisionArgs, source_id: 'ghp_syntheticdecision', created_by: 'operator sk-synthetic-decision-author',
  });
  expect(plain).toEqual({ decision_log_entry: { id: expect.any(String), sequence: 2, flagged: false } });
  await observer.reject('record_decision', { ...decisionArgs, work_request_id: 'missing-request' }, 'not_found');
  await (await factory.client(null)).reject('record_decision', { ...decisionArgs, flag: true }, 'read_only_outside_herdr');
  // Decisions never take ownership.
  expect((await observer.call('sympp.health')).caller.owns).toEqual([]);
  const stored = await orchestrator.readDecision(request, flagged.decision_log_entry.id);
  expect(stored).toMatchObject({ created_by: other.address, decision: 'Use [REDACTED]', rationale: 'Context [REDACTED]', scope_impact: 'Bounded [REDACTED]' });
  expect(JSON.stringify(stored)).not.toContain('sk-synthetic');
  expect(await orchestrator.readDecision(request, plain.decision_log_entry.id))
    .toMatchObject({ source_id: '[REDACTED]', created_by: 'operator [REDACTED]' });

  // The board lists the flagged decision; plain decisions are not reviewed.
  const toReview = async () => (await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated'))
    .work_request_details.find((detail: any) => detail.work_request.id === request).decisions_to_review;
  expect((await toReview()).map((entry: any) => entry.id)).toEqual([flagged.decision_log_entry.id]);
  const decisionPath = (id: string, action: string) => `/api/v1/sympp/operator/decisions/${id}/${action}`;
  const ackable = await other.call('record_decision', { ...decisionArgs, flag: true });
  const origin = new URL(await factory.endpoint).origin;
  const nativeRead = (etag?: string) => fetch(`${origin}/api/v1/sympp/herdr/dashboard`, {
    headers: { accept: 'application/json', ...(etag ? { 'if-none-match': etag } : {}) },
  });
  const warm = await nativeRead();
  expect(warm.status).toBe(200);
  const { etag } = await warm.json();
  expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
  expect(etag).toBe(warm.headers.get('etag'));
  const unchanged = await nativeRead(etag);
  expect(unchanged.status).toBe(304);
  expect(await unchanged.text()).toBe('');
  const stop = new AbortController();
  const events = await fetch(`${origin}/api/v1/sympp/operator/dashboard/events`, { headers: { origin }, signal: stop.signal });
  expect(events.status).toBe(200);
  expect(events.headers.get('x-accel-buffering')).toBe('no');
  const reader = events.body!.getReader();
  expect((await orchestrator.operator(decisionPath(ackable.decision_log_entry.id, 'ack'), {})).status).toBe(200);
  let event = '';
  while (!event.includes('event: dashboard_changed')) event += new TextDecoder().decode((await reader.read()).value);
  const tick = JSON.parse(event.split('data: ')[1].split('\n')[0]);
  expect(tick.schema_version).toBe(1);
  expect(tick.version).toBeGreaterThan(0);
  stop.abort();
  const fresh = await nativeRead(etag);
  expect(fresh.status).toBe(200);
  const freshBoard = await fresh.json();
  expect(freshBoard.etag).toBe(fresh.headers.get('etag'));
  expect(freshBoard.etag).not.toBe(etag);
  const decisions = freshBoard.work_request_details.find((detail: any) => detail.work_request.id === request).decisions_to_review;
  expect(decisions.map((entry: any) => entry.id)).toEqual([flagged.decision_log_entry.id]);
  expect((await toReview()).map((entry: any) => entry.id)).toEqual([flagged.decision_log_entry.id]);

  const refused = await orchestrator.operator(decisionPath(plain.decision_log_entry.id, 'ack'), {});
  expect(refused.status).toBe(409);
  expect(refused.body.error).toMatchObject({ state: 'not_flagged' });
  expect((await orchestrator.operator(decisionPath(flagged.decision_log_entry.id, 'feedback'), { text: ' ' })).status).toBe(422);
  const feedback = await orchestrator.operator(decisionPath(flagged.decision_log_entry.id, 'feedback'), { text: 'Prefer sk-synthetic-feedback-0123456789abcdef the bounded option.' });
  expect(feedback.status).toBe(200);
  expect(feedback.body.review_state).toBe('feedback');
  // The synthetic recording terminal isn't on the factory's own herdr-core, so the feedback stays on the decision, marked undelivered.
  expect(feedback.body.delivery).toEqual({ state: 'pending' });
  await expect.poll(async () => (await toReview())[0]?.undelivered_reason).toBe('terminal_unreachable');
  const [undelivered] = await toReview();
  expect(undelivered).toMatchObject({ review_state: 'feedback', feedback: 'Prefer [REDACTED] the bounded option.', undelivered_reason: 'terminal_unreachable', next_action: 'dismiss' });
  const again = await orchestrator.operator(decisionPath(flagged.decision_log_entry.id, 'ack'), {});
  expect(again.status).toBe(409);
  expect(again.body.error).toMatchObject({ state: 'feedback', next_action: 'dismiss' });
  expect((await orchestrator.raw({}, {}, 'POST', decisionPath(flagged.decision_log_entry.id, 'dismiss').replace('/operator/', '/herdr/'))).status).toBe(200);
  expect(await toReview()).toEqual([]);
  expect(await other.readDecision(request, flagged.decision_log_entry.id))
    .toMatchObject({ review_state: 'feedback', feedback: 'Prefer [REDACTED] the bounded option.' });
});

test('orchestrator descendant planning stays owned through terminal closeout and request archive', async ({ processes }) => {
  const factory = processes.factory();
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Orchestrator descendant evidence');
  const [wp] = await orchestrator.addPackages([contract('Secondary planning', { repo: 'example/client', base_branch: 'integration' })]);
  const blocker = (await orchestrator.call('set_blocker', { work_package_id: wp, target: unknownRequest('scoped'), active: true, summary: 'Scoped evidence' })).blocker;
  const detail = await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`);
  expect(detail.blockers[0].id).toBe(blocker.id);
  expect(detail.progress[0].summary).toBe('Scoped evidence');
  const foreign = await factory.client();
  const foreignRequest = await foreign.request('Other planning owner');
  const [otherWp] = await packages(foreign, ['Private foreign plan']);
  // Reads by explicit id are free for trusted callers; writes need the owner.
  expect((await orchestrator.readPackage(foreignRequest, otherWp)).title).toBe('Private foreign plan');
  await orchestrator.reject('set_blocker', { work_package_id: otherWp, target: unknownRequest('foreign'), active: true, summary: 'Foreign' }, 'owned_by_other_terminal');
  await close(orchestrator, wp);
  // Ending the package cleared its blocker; an ended package takes no new one.
  await orchestrator.reject('set_blocker', { work_package_id: wp, target: unknownRequest('late'), active: true, summary: 'Must not persist' }, 'work_package_ended');
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).blockers.map((entry: any) => [entry.id, entry.active])).toEqual([[blocker.id, false]]);
  expect((await orchestrator.operator(`/api/v1/sympp/operator/work-requests/${request}/archive`, {})).status).toBe(200);
  // Archiving ends ownership; the archived request's evidence stays readable by id and refuses writes.
  expect((await orchestrator.call('sympp.health')).caller.owns).toEqual([]);
  expect((await orchestrator.call('read_work_request', { work_request_id: request, view: 'package', work_package_id: wp })).work_package.id).toBe(wp);
  await orchestrator.reject('edit_plan', { work_request_id: request, ops: [{ op: 'add_package', ...contract('Archived scope') }] }, 'work_request_archived');
  expect((await orchestrator.reject('set_blocker', { work_package_id: wp, target: unknownRequest('scoped'), active: false }, 'work_request_archived')).next_action).toBe('restore');
});


test('the native board\'s operator actions finish, release, complete, archive, restore and delete, each refused when it does not apply and audited', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const native = new Client(await factory.endpoint, factory.receipt);
  const act = async (path: string) => native.raw({}, {}, 'POST', `/api/v1/sympp/herdr/${path}`);
  const nativeBoard = () => native.raw(null, {}, 'GET', '/api/v1/sympp/herdr/dashboard');
  const request = await orchestrator.request('Native operator actions');
  const [dispatched] = await packages(orchestrator, ['Native finish']);
  const [planned] = await orchestrator.addPackages([contract('Native planned')]);
  await orchestrator.reject('close_work_package', { work_package_id: dispatched, outcome: 'finished' }, 'invalid_outcome');
  expect((await orchestrator.readPackage(request, dispatched)).status).toBe('dispatched');
  const finished = await act(`work-packages/${dispatched}/finish`);
  expect(finished.body).toMatchObject({ ok: true, work_package_id: dispatched, status: 'ended' });
  expect((await act(`work-packages/${dispatched}/finish`)).status).toBe(200);
  expect((await orchestrator.readPackage(request, dispatched)).status).toBe('ended');
  expect((await row(orchestrator, request, dispatched)).delivery.outcome).toBe('finished');
  const plannedRefusal = await act(`work-packages/${planned}/finish`);
  expect([plannedRefusal.status, plannedRefusal.body.error.code]).toEqual([422, 'ending_not_allowed']);
  // Operators archive only delivered packages that no request still owns.
  const [active] = await packages(orchestrator, ['Native active']);
  const packageArchive = (wp: string) => orchestrator.operator(`/api/v1/sympp/operator/work-packages/${wp}/archive`, {});
  expect((await packageArchive(active)).body.error.code).toBe('not_delivered');
  expect((await packageArchive(dispatched)).body.error.code).toBe('work_request_package');
  const [noPr] = await packages(orchestrator, ['Native no PR']);
  const closeArgs = { work_package_id: noPr, outcome: 'completed_no_pr', evidence: 'Closed without a PR.' };
  await orchestrator.call('close_work_package', closeArgs);
  const ended = await orchestrator.operator(`/api/v1/sympp/operator/work-packages/${noPr}/finish`, {});
  expect([ended.status, ended.body.error.code]).toEqual([409, 'already_ended']);
  // Clearing a blocker leaves delivery state alone and works again after it is raised again.
  for (const _ of [1, 2]) {
    const { blocker } = await orchestrator.call('set_blocker', { work_package_id: active, target: unknownRequest('review-scope'), active: true, summary: 'Reviewer asked for an out-of-scope change.' });
    expect((await orchestrator.operator(`/api/v1/sympp/operator/work-packages/${active}/blockers/${encodeURIComponent(blocker.id)}/clear`, {})).status).toBe(200);
    expect(await blockerActive(orchestrator, active)).toBe(false);
  }
  // Agents clear by the listed id too, which holds without a target need.
  const { blocker: held } = await orchestrator.call('set_blocker', { work_package_id: active, target: unknownRequest('review-scope'), active: true, summary: 'Reviewer asked for an out-of-scope change.' });
  await orchestrator.call('set_blocker', { work_package_id: active, blocker_id: held.id, active: false });
  expect(await blockerActive(orchestrator, active)).toBe(false);
  expect((await row(orchestrator, request, active)).status).toBe('dispatched');

  const released = await act(`work-requests/${request}/release`);
  expect(released.body).toMatchObject({ work_request_id: request, released: { address: orchestrator.address } });
  expect((await orchestrator.call('sympp.health')).caller.owns).toEqual([]);
  expect((await act(`work-requests/${request}/release`)).body.error.code).toBe('not_owned');

  const intake = await orchestrator.request('Native intake stays');
  expect((await act(`work-requests/${intake}/archive`)).body.error.code).toBe('not_completed');
  const ask = (await chief.call('ask', { work_request_id: request, question: 'Still open at completion?' })).ask.id;
  const completed = await act(`work-requests/${request}/complete`);
  expect(completed.body.work_request.phase).toBe('done');
  expect(completed.body.refresh).toEqual({ dashboard: false, work_request_id: request });
  const done = await orchestrator.call('read_work_request', { work_request_id: request });
  expect((await orchestrator.readAsk(request, ask)).state).toBe('withdrawn');
  expect(done.ended).toMatchObject({ skipped: 1, abandoned: 1 });
  expect((await act(`work-requests/${request}/archive`)).body.work_request.phase).toBe('archived');
  expect((await chief.reject('close_work_package', closeArgs, 'work_request_archived')).next_action).toBe('restore');
  const archived = await orchestrator.call('read_work_request', { work_request_id: request, view: 'board' });
  expect(archived.work_request).toMatchObject({ phase: 'archived', next_action: 'restore' });
  expect(archived.delivery_board.work_packages).toEqual([]);
  // The browser board drops an archived request and the packages only it links.
  const browser = await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated');
  expect(browser.work_request_details.map((detail: any) => detail.work_request.id)).not.toContain(request);
  for (const wp of [dispatched, planned, active, noPr]) expect(browser.linked_work_package_ids ?? []).not.toContain(wp);
  const shelf = await nativeBoard();
  const shelved = shelf.body.work_request_details.find((detail: any) => detail.work_request.id === request);
  expect(shelved.work_request.phase).toBe('archived');
  expect(Number.isFinite(Date.parse(shelved.work_request.archived_at))).toBe(true);
  expect(shelved.work_packages.map((wp: any) => wp.id).sort()).toEqual([dispatched, planned, active, noPr].sort());
  expect(shelf.body.work_request_details.find((detail: any) => detail.work_request.id === intake).work_request.phase).toBe('intake');
  // Exercise an archived history commit from outside the factory VM after the shelf was read.
  const updatedProgress = 'Recorded after the archive was read.';
  const writer = new DatabaseSync(factory.database);
  try {
    const change = writer.prepare(`UPDATE sympp_progress_events SET summary = ?
      WHERE id = (SELECT id FROM sympp_progress_events WHERE work_package_id = ? ORDER BY sequence DESC LIMIT 1)`).run(updatedProgress, active);
    expect(change.changes).toBe(1);
  } finally { writer.close(); }
  const refreshedShelf = await nativeBoard();
  const refreshedRequest = refreshedShelf.body.work_request_details.find((detail: any) => detail.work_request.id === request);
  expect(refreshedRequest.work_packages.find((wp: any) => wp.id === active).activity_signal.last_update).toBe(updatedProgress);
  const archivedComplete = await act(`work-requests/${request}/complete`);
  expect([archivedComplete.status, archivedComplete.body.error.code, archivedComplete.body.error.next_action]).toEqual([409, 'work_request_archived', 'restore']);
  const restored = await act(`work-requests/${request}/restore`);
  expect(restored.body.work_request.archived_at).toBeNull();
  const restoredBoard = await nativeBoard();
  expect(restoredBoard.body.work_request_details.filter((detail: any) => detail.work_request.id === request)
    .map((detail: any) => detail.work_request.phase)).toEqual(['done']);
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.phase).toBe('done');
  expect((await act('work-requests/missing-request/restore')).status).toBe(404);
  expect((await act(`work-requests/${request}/delete`)).body).toMatchObject({ ok: true, work_request: { id: request } });
  expect((await orchestrator.tool('read_work_request', { work_request_id: request })).error.data.code).toBe('not_found');
  expect((await act('work-requests/missing-request/delete')).status).toBe(404);

  const db = new DatabaseSync(factory.database, { readOnly: true });
  try {
    const audits = db.prepare('SELECT action, actor_source, request_metadata, tool_metadata FROM sympp_operator_audit_events').all()
      .map((audit: any) => JSON.stringify([JSON.parse(audit.request_metadata).path, audit.action, JSON.parse(audit.tool_metadata).name, audit.actor_source]));
    for (const [path, action, tool] of [
      [`work-packages/${dispatched}/finish`, 'dangerous_override', 'operator_finish_work_package'],
      [`work-requests/${request}/release`, 'dangerous_override', 'operator_release_work_request'],
      [`work-requests/${request}/complete`, 'dangerous_override', 'operator_complete_work_request'],
      [`work-requests/${request}/archive`, 'dangerous_delete', 'operator_archive_work_request'],
      [`work-requests/${request}/restore`, 'dangerous_override', 'operator_restore_work_request'],
      [`work-requests/${request}/delete`, 'dangerous_delete', 'operator_delete_work_request'],
    ]) expect(audits).toContain(JSON.stringify([`/api/v1/sympp/herdr/${path}`, action, tool, 'local_operator']));
  } finally { db.close(); }
});

test('reads list every request, redact what they return, put open asks first and never write', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const created = await orchestrator.call('create_work_request', { repo: 'example/service', base_branch: 'beta', title: 'Read WorkRequests',
    description: 'Use Bearer raw-secret-value for validation', work_type: 'feature' });
  const id = created.work_request.id;
  orchestrator.workRequest = id;
  await (await factory.client()).request('Another request', 'beta', 'example/other');
  const [plannedWp, otherPlannedWp, skippedWp] = await orchestrator.addPackages(['Planned', 'Also planned', 'Skipped'].map((title) => contract(title)));
  await orchestrator.call('close_work_package', { work_package_id: skippedWp, outcome: 'skipped' });
  const ask = async (question: string) => (await chief.call('ask', { work_request_id: id, question })).ask.id;
  const open = await ask('Still open?');
  const withdrawn = await ask('Withdrawn?');
  await orchestrator.call('resolve_ask', { ask_id: withdrawn, to: 'withdrawn' });
  const answered = await ask('Answered?');
  await orchestrator.call('resolve_ask', { ask_id: answered, to: 'answered', answer: 'Bearer raw-secret-value' });
  const decision = (await orchestrator.call('record_decision', { work_request_id: id, decision: 'Use https://example.test/path?sig=raw-secret-value', rationale: 'Why', scope_impact: 'None' })).decision_log_entry.id;
  const reader = await factory.client(null);
  const before = (await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${plannedWp}`)).progress;
  const listed = await reader.call('list_work_requests', { phase: 'planned' });
  expect(listed.filters).toEqual({ phase: 'planned' });
  expect(listed.total_count).toBe(1);
  expect(listed.work_requests).toEqual([expect.objectContaining({ id, title: 'Read WorkRequests', repo: 'example/service', phase: 'planned', open_asks: 1 })]);
  const read = await reader.tool('read_work_request', { work_request_id: id });
  expect(JSON.stringify(read)).not.toContain('raw-secret-value');
  const payload = read.result.structuredContent;
  expect(payload.asks).toEqual([{ id: open, question: 'Still open?' }]);
  expect(payload.work_packages.map((entry: any) => entry.id)).toEqual([plannedWp, otherPlannedWp]);
  expect(payload.ended).toEqual({ skipped: 1 });
  const documents = await Promise.all([
    reader.tool('read_work_request', { work_request_id: id, view: 'request' }),
    reader.tool('read_work_request', { work_request_id: id, view: 'ask', ask_id: answered }),
    reader.tool('read_work_request', { work_request_id: id, view: 'decision', decision_id: decision }),
  ]);
  for (const document of documents) expect(JSON.stringify(document.result)).not.toContain('raw-secret-value');
  expect(documents[0].result.structuredContent.work_request.human_description).toContain('[REDACTED]');
  expect(documents[1].result.structuredContent.ask).toMatchObject({ state: 'answered', answer: '[REDACTED]' });
  expect(documents[2].result.structuredContent.decision.decision).toContain('[REDACTED]');
  expect((await reader.readAsk(id, withdrawn)).state).toBe('withdrawn');
  expect((await reader.tool('read_work_request', { work_request_id: 'missing-request' })).error.data.code).toBe('not_found');
  expect((await reader.reject('list_work_requests', { base_branch: 'other' }, 'unexpected_argument')).arguments).toEqual(['base_branch']);
  await reader.reject('list_work_requests', { phase: 'merged' }, 'invalid_phase');
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${plannedWp}`)).progress).toEqual(before);
});
