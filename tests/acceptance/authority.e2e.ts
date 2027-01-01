import { expect } from 'e2e';
import { DatabaseSync } from 'node:sqlite';
import { Client, contract, unknownRequest } from '../support/factory.js';
import { packages, test, tool } from '../support/authority.js';
import { test as deliveryTest } from '../support/delivery.js';

test('ownership lets every terminal read any request but refuses writes to another owner and its endpoints', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const own = (await orchestrator.call('create_work_request', {
    title: 'Owned request', repo: 'example/service', base_branch: 'beta', work_type: 'feature',
    description: 'Do not disclose Bearer synthetic-request-credential.',
  })).work_request.id;
  orchestrator.workRequest = own;
  const [ownWp] = await packages(orchestrator, ['Owned package']);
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
    { op: 'set_dependency', from: ownWp, to: otherWp, reason: 'Foreign endpoint', blocked_step: 'Client generation' },
  ]) {
    const refused = await orchestrator.reject('edit_plan', { work_request_id: own, ops: [op] }, 'unknown_work_package');
    expect(refused.work_package_ref).toBe(otherWp);
  }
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
  await secondary.request('Reader in another repository', 'integration', 'example/client');
  const [secondaryWp] = await orchestrator.addPackages([contract('Secondary delivery', { repo: 'example/client', base_branch: 'integration' })]);
  const readerPlan = await secondary.call('read_work_request', { work_request_id: own, view: 'plan' });
  expect(readerPlan.plan.work_packages.map((entry: any) => entry.id).sort()).toEqual([ownWp, secondaryWp].sort());
  expect((await secondary.call('sympp.health')).caller.owns).toEqual([]);

  const outside = await factory.client(null);
  const publicRequest = (await outside.tool('read_work_request', { work_request_id: own, view: 'request' })).result;
  expect(publicRequest.structuredContent.work_request).toMatchObject({
    id: own, human_description: expect.stringContaining('[REDACTED]'),
  });
  expect(JSON.stringify(publicRequest)).not.toContain('synthetic-request-credential');
  await outside.reject('set_report', { work_request_id: own, brief: 'Outside' }, 'read_only_outside_herdr');
  await outside.reject('create_work_request', {
    title: 'Outside goal', description: 'Must remain unwritten.', repo: 'example/service', base_branch: 'beta', work_type: 'feature',
  }, 'read_only_outside_herdr');

  const reconnect = await factory.client(orchestrator.terminal);
  expect((await reconnect.call('sympp.health')).caller.owns.map((entry: any) => entry.work_request_id)).toContain(other);
  await reconnect.call('set_report', { ...takeover, brief: 'Same terminal, new session' });
  await factory.stop();
  const restarted = processes.factory();
  const stale = await reconnect.reconnect(await restarted.endpoint).raw(tool('sympp.health'));
  expect(stale.status).toBe(404);
  expect(stale.body.error.data.reason).toBe('unknown_state_key');
  const resumed = await restarted.client(orchestrator.terminal);
  expect((await resumed.call('sympp.health')).caller.owns.map((entry: any) => entry.work_request_id)).toContain(other);
  await (await restarted.client(peer.terminal)).reject('set_report', takeover, 'owned_by_other_terminal');
  await resumed.call('set_report', { ...takeover, brief: 'Stored owner after restart' });
});

test('chief writes and overrides preserve orchestrator ownership', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const work_request_id = await orchestrator.request('Chief override authority');
  const args = { work_request_id };
  await orchestrator.reject('complete_work_request', args, 'work_request_owner_required');
  expect(await chief.call('set_report', { ...args, brief: 'Ready for an orchestrator' }))
    .toMatchObject({ note: expect.stringContaining('without taking ownership') });
  expect((await chief.call('sympp.health')).caller.owns).toEqual([]);

  const [planned] = await orchestrator.addPackages([contract('Planned'), contract('Other planned')]);
  await (await factory.client()).reject('complete_work_request', args, 'work_request_owner_required');
  const closed = await chief.call('close_work_package', { work_package_id: planned, outcome: 'skipped' });
  expect(closed).toMatchObject({ work_package_delivery: { outcome: 'skipped', recorded_by: chief.address } });
  expect((await orchestrator.call('sympp.health')).caller.owns.map((entry: any) => entry.work_request_id)).toContain(work_request_id);
  expect(await chief.call('complete_work_request', args)).toEqual({ ...args, phase: 'done' });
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
    [{ target: unknownRequest('no-summary'), active: true, blocked_step: 'Final sync' }, 'missing_summary'],
    [{ target: unknownRequest('no-step'), active: true, summary: 'Client API', blocked_step: '  ' }, 'missing_blocked_step'],
    [{ target: unknownRequest('not-boolean'), active: 'yes', summary: 'Invalid state' }, 'invalid_active'],
    [{ target: unknownRequest('forged'), active: true, summary: 'Cannot forge audit identity', blocked_step: 'Audit', id: 'caller-progress-id', created_at: '2000-01-01T00:00:00Z', actor_id: 'forged-worker' }, 'unexpected_argument'],
  ] as const) {
    const { error } = await orchestrator.tool('set_blocker', own(args));
    expect(error).toMatchObject({ code: -32602, message: 'Invalid params', data: { code: reason } });
  }
  const declaration = own({ active: true, summary: 'Recorded blocker sk-synthetic-progress-token', blocked_step: 'Audit' });
  const shape = /\btarget\b.*\bkind\b.*\bid\b.*clear.*active: false.*same target.*without a target.*blocker_id/;
  for (const [target, hint] of [
    [undefined, shape],
    [{ kind: 'work_request' }, shape],
    [{ kind: 'private-kind', id: 'private-id' }, /ask.*work_request.*work_package.*pr.*target\.kind/],
    [{ kind: 'pr', id: 'https://github.com/private-id/repo/pull/1' }, /owner\/repo#number.*target\.id/],
    [{ kind: 'ask', id: 'private-id/1' }, /target\.id.*ASCII letters.*digits/],
    [{ kind: 'work_package', id: 'x'.repeat(241) }, /target\.id.*240 bytes/],
  ] as const) {
    const args = { ...declaration, target };
    const { error } = await orchestrator.tool('set_blocker', args);
    expect(error.message).toBe(`Invalid params: ${error.data.message}`);
    expect(error.message).not.toMatch(/sk-synthetic-progress-token|private-|xxx/);
    expect(error).toMatchObject({ code: -32602, data: {
      code: 'invalid_blocker_target', next_action: 'fix_arguments',
      message: expect.stringMatching(hint),
    } });
  }
  expect((await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).progress).toEqual(progressBefore);
  const redacted = await orchestrator.tool('set_blocker', { ...declaration, target: unknownRequest('redacted') });
  expect(redacted.result.structuredContent.blocker.summary).toContain('[REDACTED]');
  const history = (await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${wp}`)).progress;
  const audit = history.find((entry: any) => entry.summary === redacted.result.structuredContent.blocker.summary);
  expect(Date.parse(audit.created_at)).toBeGreaterThan(Date.parse('2026-01-01T00:00:00Z'));
  // Blocker history is attributed to the terminal that wrote it.
  expect(audit.actor.id).toBe(orchestrator.address);
  expect(history.some((entry: any) => entry.summary.includes('Cannot forge audit identity'))).toBe(false);
  // The package view is readable by every trusted caller and stays redacted.
  const reader = await factory.client(null);
  const packageView = await reader.tool('read_work_request', { work_request_id: request, view: 'package', work_package_id: wp });
  for (const text of [packageView.result.content[0].text, JSON.stringify(packageView.result.structuredContent)]) {
    for (const secret of ['sk-synthetic-progress-token', ...reviewValues]) expect(text).not.toContain(secret);
  }
  expect(redacted.result.content[0].text).not.toContain('sk-synthetic-progress-token');
  const cleared = await orchestrator.call('set_blocker', own({ active: false, blocker_id: redacted.result.structuredContent.blocker.id, summary: 'Audit complete' }));
  expect(cleared.blocker.active).toBe(false);
  // Another terminal cannot change this request's blockers.
  const peer = await factory.client();
  await peer.reject('set_blocker', own({ target: unknownRequest('foreign'), active: true, summary: 'Refused', blocked_step: 'Audit' }), 'owned_by_other_terminal');
});

test('asks and decisions preserve provenance and redact their responses', async ({ processes }) => {
  const factory = processes.factory();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Redacted ask authority');
  await orchestrator.call('set_report', { brief: 'Reviewing the questions.' });
  const asked = await chief.call('ask', { work_request_id: request, question: 'Avoid Bearer raw_secret_synthetic',
    decision_prompt: { tl_dr: 'Choose scope', details: 'See https://example.invalid/evidence?page=2',
      options: [{ id: 'continue', label: 'Continue', answer: 'Proceed with the bounded scope.' }],
    },
  });
  const first = asked.ask.id;
  expect(asked.ask.asked_by).toBe(chief.address);
  expect(JSON.stringify(asked)).not.toContain('raw_secret_synthetic');
  // The board hides text with any URL query, even without a recognizable token.
  const shown = await orchestrator.inspect(`/api/v1/sympp/operator/work-requests/${request}`);
  expect(shown.asks[0].decision_prompt.details).toBe('[REDACTED]');
  const parking = { targets: [{ kind: 'ask', id: first }], summary: 'the scope decision' };
  await orchestrator.reject('set_report', { parking }, 'invalid_operator_report_parking');
  await orchestrator.call('set_report', { parking: { ...parking, blocked_step: 'Planning' } });
  const readReport = async () => (await orchestrator.inspect('/api/v1/sympp/operator/dashboard/hydrated'))
    .work_request_details.find((detail: any) => detail.work_request.id === request).work_request.operator_report;
  const before = await readReport();
  expect(before.parking.targets).toEqual([expect.objectContaining({ kind: 'ask', id: first })]);
  await orchestrator.call('set_report', { eta: 'After the scope decision' });
  expect(await readReport()).toMatchObject({
    brief: before.brief, parking: before.parking, eta: { text: 'After the scope decision' },
  });
  await orchestrator.reject('resolve_ask', { ask_id: first, to: 'closed' }, 'invalid_to');
  await orchestrator.reject('resolve_ask', { ask_id: first, to: 'answered' }, 'missing_answer');
  const answered = await orchestrator.call('resolve_ask', { ask_id: first, to: 'answered', answer: 'Use https://example.invalid/evidence?sig=raw_secret_synthetic' });
  expect(answered.ask.state).toBe('answered');
  expect(answered.ask.answered_by).toBe(orchestrator.address);
  expect(JSON.stringify(answered)).not.toContain('raw_secret_synthetic');
  const other = await factory.client();
  const flagged = await other.call('record_decision', { work_request_id: request, flag: true,
    decision: 'Use sk-synthetic-note-decision', rationale: 'Keep the scope bounded.', scope_impact: 'None',
  });
  expect(await orchestrator.readDecision(request, flagged.decision_log_entry.id))
    .toMatchObject({ created_by: other.address, decision: 'Use [REDACTED]' });
  expect((await other.call('sympp.health')).caller.owns).toEqual([]);
  const feedback = await orchestrator.operator(`/api/v1/sympp/operator/decisions/${flagged.decision_log_entry.id}/feedback`, {
    text: 'Prefer sk-synthetic-feedback-0123456789abcdef the bounded option.',
  });
  expect(feedback.status).toBe(200);
  expect(await other.readDecision(request, flagged.decision_log_entry.id))
    .toMatchObject({ review_state: 'feedback', feedback: 'Prefer [REDACTED] the bounded option.' });
});

test('native destructive actions require local authority, are repeat-safe and audited', async ({ processes }) => {
  const factory = processes.factory();
  const orchestrator = await factory.client();
  const native = new Client(await factory.endpoint, factory.receipt);
  const act = (path: string, headers: Record<string, string> = {}) =>
    native.raw({}, headers, 'POST', `/api/v1/sympp/herdr/${path}`);
  const request = await orchestrator.request('Native operator actions');
  const [wp] = await packages(orchestrator, ['Native finish']);
  const finish = `work-packages/${wp}/finish`;
  const remove = `work-requests/${request}/delete`;

  await orchestrator.reject('close_work_package', { work_package_id: wp, outcome: 'finished' }, 'invalid_outcome');
  expect((await native.raw({}, {}, 'POST', `/api/v1/sympp/operator/${remove}`)).status).toBe(401);
  expect((await act(finish, { origin: new URL(await factory.endpoint).origin })).status).toBe(401);
  expect((await act(remove, { 'x-forwarded-for': '127.0.0.1' })).status).toBe(401);
  expect((await act(remove, { 'sec-fetch-site': 'same-origin' })).status).toBe(401);
  expect((await act(remove, { 'content-type': 'text/plain' })).status).toBe(401);
  expect((await orchestrator.readPackage(request, wp)).status).toBe('dispatched');

  expect((await act(finish)).body).toMatchObject({ ok: true, work_package_id: wp, status: 'ended' });
  expect((await act(finish)).status).toBe(200);
  expect((await act(remove)).body).toMatchObject({ ok: true, work_request: { id: request } });
  expect((await act(remove)).status).toBe(404);
  await orchestrator.reject('read_work_request', { work_request_id: request }, 'not_found');

  const db = new DatabaseSync(factory.database, { readOnly: true });
  try {
    const audits = db.prepare(`SELECT action, actor_source, json_extract(request_metadata, '$.path') AS path
      FROM sympp_operator_audit_events WHERE actor_source = 'local_operator'`).all();
    expect(audits).toEqual(expect.arrayContaining([
      { action: 'dangerous_override', actor_source: 'local_operator', path: `/api/v1/sympp/herdr/${finish}` },
      { action: 'dangerous_delete', actor_source: 'local_operator', path: `/api/v1/sympp/herdr/${remove}` },
    ]));
  } finally { db.close(); }
});
