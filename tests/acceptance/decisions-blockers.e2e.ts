import { expect } from 'e2e';
import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { blockerActive, test as deliveryTest } from '../support/delivery.js';
import { contract, exportProposal, herdr, test as factoryTest } from '../support/factory.js';
import { age, test } from '../support/herdr-core.js';
import { repository, workPackage } from '../support/worktree-git.js';
import { parseBoard } from '../../integrations/herdr-next/mods/sympp/model.js';
import { answerBody } from '../../integrations/herdr-next/mods/sympp/controls.js';

factoryTest('only the explicit Herdr choice amends the current agreement', async ({ factory }) => {
  const owner = await factory.client();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const scope = 'Round times to the nearest minute. Leave the online report alone.';
  const { result: created } = await chief.tool('create_work_request', {
    title: 'Download times', repo: 'example/service', base_branch: 'main', work_type: 'feature',
    description: 'Fix missing rows in downloads.', constraints: { approved_scope: scope },
  });
  const { work_request, note, next_action } = created.structuredContent;
  const work_request_id = work_request.id;
  const receipt = created.content[0].text;
  expect(receipt.split(note)).toHaveLength(2);
  expect(receipt).toContain('status: created');
  expect(receipt).toContain(`work_request:\n  id: ${work_request_id}`);
  expect(receipt).toContain(next_action);
  expect(receipt).not.toContain(scope);
  const proposal = { work_request_id, ...exportProposal, question: 'Should task-scheduler downloads include time zones?' };
  const { change, ...details } = proposal.scope_change;
  const open = async () => (await chief.call('ask', proposal)).ask;
  const answer = (id: string, params: object) => owner.operator(`/api/v1/sympp/operator/asks/${id}/answer`, params);
  const current = async () => (await owner.call('read_work_request', { work_request_id, view: 'request' })).work_request.approved_scope;
  await owner.reject('ask', proposal, 'chief_only');
  await chief.reject('ask', exportProposal, 'missing_work_request_id');
  for (const evidence of [' ', 'sk-12345678', 'prefixsk-synthetic-progress-token']) {
    await chief.reject('ask', { ...proposal, scope_change: { ...details, change, evidence } }, 'invalid_scope_change');
  }
  const live = await open();
  const stale = await open();
  const approval = { answer_choice: 'approve_change', answer_note: 'Change the online report too.' };
  const prompt = live.decision_prompt;
  const hidden = { ...prompt, options: prompt.options.map((o: any) => ({ ...o, answer: 'Change every report.' })) };
  await chief.reject('ask', { ...proposal, decision_prompt: hidden }, 'invalid_scope_change');
  const { result: asked } = await chief.tool('ask', { work_request_id, question: proposal.question, decision_prompt: hidden });
  const ordinary = asked.structuredContent.ask;
  expect(asked.content[0].text).toContain(`ask_id: ${ordinary.id}`);
  expect(asked.content[0].text).toContain(asked.structuredContent.next_action);
  expect(asked.content[0].text).not.toContain(proposal.question);
  expect(asked.content[0].text).not.toContain('Change every report.');
  expect((await answer(ordinary.id, approval)).status).toBe(200);
  const resolved = await open();
  await chief.call('resolve_ask', { ask_id: resolved.id, to: 'answered', answer: change });
  expect((await answer(resolved.id, approval)).status).toBe(409);
  for (const answer_choice of ['keep', '__custom_redirect__']) {
    expect((await answer((await open()).id, { answer_choice, answer_note: change })).status).toBe(200);
  }
  expect((await answer(live.id, { answer: change, answer_note: change })).status).toBe(422);
  expect(await current()).toBe(scope);

  const board = parseBoard(await owner.inspect('/api/v1/sympp/herdr/dashboard'));
  const ask = board.jobs.flatMap(job => job.asks).find(item => item.id === live.id);
  expect(ask.prompt.details).toBe(Object.values(details).join('\n'));
  expect(ask.prompt.options.some((o: any) => o.recommended)).toBe(false);
  const choice = ask.prompt.options.find((o: any) => o.label === 'Approve only this change');
  expect(choice).toMatchObject({ description: change, answer: change });
  const body = answerBody(ask, choice.id, approval.answer_note);
  expect((await owner.raw(body, {}, 'POST', ask.route)).status).toBe(200);
  expect((await answer(live.id, approval)).status).toBe(409);
  expect((await answer(stale.id, approval)).status).toBe(409);
  expect(await current()).toBe(`${scope}\n${change}`);
});

factoryTest('decision numbers resolve older entries only within the requested WorkRequest', async ({ factory }) => {
  const reader = await factory.client();
  const other = await factory.client();
  const first = await reader.request('Regional access');
  const second = await other.request('Billing access');
  const record = async (owner: typeof reader, work_request_id: string, decision: string) =>
    (await owner.call('record_decision', { work_request_id, decision, rationale: 'Agreed.', scope_impact: 'Read only.' })).decision_log_entry;

  const billing = await record(other, second, 'Keep billing access.');
  const entries = [];
  for (let i = 1; i <= 15; i++) entries.push(await record(reader, first, `Keep region ${i}.`));

  expect((await reader.readDecision(first, 'D1')).id).toBe(entries[0].id);
  expect((await reader.readDecision(second, 'D1')).id).toBe(billing.id);
  const canonical = await reader.readDecision(first, entries[11].id);
  expect(canonical).toMatchObject({ id: entries[11].id, sequence: 12, rationale: 'Agreed.', scope_impact: 'Read only.' });
  for (const decision_id of ['D12', '12']) {
    expect(await reader.readDecision(first, decision_id)).toEqual(canonical);
    await reader.reject('read_work_request', { work_request_id: second, view: 'decision', decision_id }, 'not_found');
  }
});

test('the chief can recover an outdated brief without another approval', async ({ core }) => {
  const owner = await core.client();
  const chief = await core.client({ 'sympp.role': 'chief' });
  const repo = await repository(core.root, 'exports');
  const wp = await workPackage(owner, repo.origin, 'export-times');
  const args = { work_package_id: wp, review_mode: 'fast', target_repo_root: repo.checkout };
  const first = await owner.call('dispatch_work_package', args);
  const brief = () => readFile(first.assignment_file, 'utf8');
  const previous = await brief();
  const id = owner.workRequest!;
  const { ask } = await chief.call('ask', { work_request_id: id, ...exportProposal });
  // Temporarily lose the checkout while the original assignment remains readable.
  const checkout = first.worktree.path;
  const moved = join(core.root, 'moved');
  await rename(checkout, moved);
  const result = await owner.operator(`/api/v1/sympp/operator/asks/${ask.id}/answer`, { answer_choice: 'approve_change' });
  expect(result.status).toBe(200);
  expect(await brief()).toBe(previous);
  await expect.poll(async () => (await chief.readAsk(id, ask.id)).assignment_refresh_failed).toEqual([wp]);
  expect(core.host.sends[0].target).toBe(chief.terminal);
  expect(core.host.sends[0].text).toContain(wp);
  expect(core.host.sends[0].text).toContain('dispatch_work_package');
  await rename(moved, checkout);
  const replay = await owner.call('dispatch_work_package', args);
  expect(replay.work_package.review_id).toBe(first.work_package.review_id);
  expect(await brief()).toContain(exportProposal.scope_change.change);
});

test('choices refuse invalid input, commit attributed decisions once and survive uncertain delivery and package closeout', async ({ core }) => {
  let owner = await core.client();
  const id = await owner.request('Ship "EU" &\n<US>');
  await owner.call('set_report', { brief: 'Reviewing the scope.' });
  const chief = await core.client({ 'sympp.role': 'chief' });
  await owner.reject('ask', { work_request_id: id, question: 'Expand scope?' }, 'chief_only');
  const prompt = { tl_dr: 'Choose scope', details: 'Pricing differs by region.',
    options: [{ id: 'bounded', label: 'Bounded', answer: 'Ship the bounded option.', recommended: true }] };
  await chief.reject('ask', { work_request_id: id, question: 'Which scope?', decision_prompt: {
    ...prompt, options: [...prompt.options, { id: 'wide', label: 'Wide', answer: 'Expand scope.', recommended: true }],
  } }, 'invalid_decision_prompt');
  const ask = (await chief.call('ask', { work_request_id: id, question: 'Which scope?', decision_prompt: prompt })).ask.id;
  const answer = { ask_id: ask, to: 'answered', answer: 'Ship the bounded option.',
    decision: { decision: 'Bounded scope', rationale: '', scope_impact: 'No expansion.' } };
  await owner.reject('resolve_ask', answer, 'invalid_decision');
  expect(await owner.readAsk(id, ask)).toMatchObject({ state: 'open' });
  expect((await owner.call('read_work_request', { work_request_id: id })).decisions).toEqual([]);
  answer.decision.rationale = 'It meets the agreed need.';
  const committed = await owner.call('resolve_ask', answer);
  const repeated = await owner.call('resolve_ask', { ...answer, answer: 'Change the answer.' });
  expect(repeated.ask).toEqual(committed.ask);
  expect(repeated.decision_log_entry).toBeUndefined();
  expect(await owner.readAsk(id, ask)).toMatchObject({ state: 'answered', answer: answer.answer, answered_by: owner.address });
  expect(await owner.readDecision(id, committed.decision_log_entry.id)).toMatchObject({
    ...answer.decision, source_id: ask, source_type: 'orchestrator', created_by: owner.address,
  });
  expect((await owner.call('read_work_request', { work_request_id: id })).decisions).toHaveLength(1);

  const live = (await chief.call('ask', { work_request_id: id, question: 'Ship <EU> & US?', decision_prompt: prompt })).ask.id;
  const path = `/api/v1/sympp/operator/asks/${live}/answer`;
  for (const invalid of [{ answer_choice: 'unknown' }, { answer_choice: '__custom_redirect__' }, { answer: 'Stale autofilled answer.' }]) {
    expect((await owner.operator(path, invalid)).status).toBe(422);
    expect((await owner.raw(invalid, {}, 'POST', path.replace('/operator/', '/herdr/'))).status).toBe(422);
    const current = await owner.readAsk(id, live);
    expect(current.state).toBe('open');
    expect(current.answer).toBeUndefined();
  }
  let release!: () => void;
  core.host.hold = new Promise((resolve) => { release = resolve; });
  try {
    const input = { answer_choice: 'bounded', answer_note: 'Keep </sympp> as text.', answer: 'Stale autofilled answer.' };
    const accepted = await owner.operator(path, input);
    expect(accepted.body.delivery).toEqual({ state: 'pending' });
    await expect.poll(() => core.host.sends.length).toBe(1);
    expect(await owner.readAsk(id, live)).toMatchObject({ answer: 'Ship the bounded option. Keep </sympp> as text.', answered_by: 'operator' });
    expect((await owner.operator(path, { answer_choice: '__custom_redirect__', answer_note: 'Replace it.' })).status).toBe(409);
    expect(core.host.sends[0]).toMatchObject({ target: chief.terminal, submit: true, text: expect.stringContaining('Ship &lt;EU&gt; &amp; US?') });
    expect(core.host.sends[0].text).toContain('title="Ship &quot;EU&quot; &amp;&#10;&lt;US&gt;"');
    expect(core.host.sends[0].text).toContain('Keep &lt;/sympp&gt; as text.');
  } finally {
    release();
    core.host.hold = undefined;
  }
  await expect.poll(async () => (await owner.readAsk(id, live)).delivery.state).toBe('delivered');
  expect(core.host.sends).toHaveLength(1);

  // Even the same terminal address on another core must not receive the answer.
  const remote = await chief.rpc('tools/call', { name: 'ask', arguments: { work_request_id: id, question: 'Remote?', decision_prompt: { ...prompt, custom_redirect_label: 'Choose another path' } },
    _meta: { herdr: { ...herdr(chief.terminal!, { 'sympp.role': 'chief' }), core_id: 'other-core', core_name: 'elsewhere' } } });
  const remoteId = remote.result.structuredContent.ask.id;
  expect((await owner.operator(`/api/v1/sympp/operator/asks/${remoteId}/answer`, { answer_choice: '__custom_redirect__', answer_note: 'Use a smaller path.' })).status).toBe(200);
  expect(await owner.readAsk(id, remoteId)).toMatchObject({ answer: 'Use a smaller path.', answered_by: 'operator' });
  await expect.poll(async () => (await owner.readAsk(id, remoteId)).delivery).toEqual({ state: 'not_delivered', reason: 'terminal_unreachable' });
  expect(core.host.sends).toHaveLength(1);

  const [wp, sibling] = await owner.addPackages([contract('Retired scope'), contract('Keep scope')]);
  const onPackage = (await chief.call('ask', { work_request_id: id, work_package_id: wp, question: 'Still needed?' })).ask.id;
  const onSibling = (await chief.call('ask', { work_request_id: id, work_package_id: sibling, question: 'Keep this?' })).ask.id;
  await owner.call('close_work_package', { work_package_id: wp, outcome: 'skipped' });
  expect(await owner.readAsk(id, onPackage)).toMatchObject({ state: 'withdrawn', answered_by: 'subject_ended' });
  expect((await owner.readAsk(id, onSibling)).state).toBe('open');
  await chief.reject('ask', { work_request_id: id, work_package_id: wp, question: 'Too late?' }, 'work_package_ended');

  const args = { work_request_id: id, decision: 'Keep <EU> & US.', rationale: 'Why', scope_impact: 'None', flag: true };
  const decision = 'e\u0301'.repeat(160);
  const rationale = 'é'.repeat(240);
  for (const [fields, limits] of [
    [{ decision: decision + 'x' }, 'decision to 160 characters'],
    [{ rationale: rationale + 'x' }, 'rationale to 240 characters'],
    [{ decision: decision + 'x', rationale: rationale + 'x' }, 'decision to 160 characters and rationale to 240 characters'],
  ] as const) {
    const { error } = await owner.tool('record_decision', { ...args, ...fields });
    const message = `Shorten ${limits} or fewer.`;
    expect(error).toMatchObject({ code: -32602, message: `Invalid params: ${message}`,
      data: { code: 'flagged_decision_too_long', message, next_action: 'fix_arguments' } });
  }
  await owner.call('record_decision', { ...args, decision, rationale });
  await owner.call('record_decision', { ...args, decision: decision + 'x', rationale: rationale + 'x', flag: false });
  const flagged = (await owner.call('record_decision', args)).decision_log_entry.id;
  const review = async () => (await owner.inspect('/api/v1/sympp/herdr/dashboard')).work_request_details
    .find((detail: any) => detail.work_request.id === id).decisions_to_review.find((entry: any) => entry.id === flagged);
  const feedback = 'Use <EU> & the "US" option.';
  core.host.hold = new Promise((resolve) => { release = resolve; });
  try {
    const pending = owner.raw({ text: feedback }, {}, 'POST', (await review()).feedback_route).catch(() => null);
    await expect.poll(() => core.host.sends.length).toBe(2);
    expect(core.host.sends[1]).toMatchObject({ target: owner.terminal, submit: true, text: expect.stringContaining('Decision: Keep &lt;EU&gt; &amp; US.') });
    expect(core.host.sends[1].text).toContain('Feedback: Use &lt;EU&gt; &amp; the "US" option.');
    const sending = await review();
    expect(sending.undelivered_reason).toBe('delivering');
    expect((await owner.operator(`/api/v1/sympp/operator/decisions/${flagged}/dismiss`, {})).status).toBe(409);
    await core.restart({ crash: true, stopped: (database) => age(database, 'sympp_work_request_decision_logs', flagged, 'reviewed_at', 120) });
    release();
    await pending;
  } finally {
    release();
    core.host.hold = undefined;
  }
  owner = await core.factory.client(owner.terminal);
  const interrupted = await review();
  expect(interrupted).toMatchObject({ feedback, undelivered_reason: 'delivery_interrupted' });
  const replay = await owner.operator(`/api/v1/sympp/operator/decisions/${flagged}/feedback`, { text: 'Replace it.' });
  expect(replay.status).toBe(409);
  expect((await owner.raw({}, {}, 'POST', interrupted.dismiss_route)).status).toBe(200);
  expect(await owner.readDecision(id, flagged)).toMatchObject({ review_state: 'feedback', feedback });
  expect(core.host.sends).toHaveLength(2);
});

deliveryTest('ask resolution clears only its dependent blocker and only a chief can impose an operator hold', async ({ watched: { factory } }) => {
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const owner = await factory.client();
  const id = await owner.request('Decision versus blocker');
  const [affected, sibling] = await owner.addPackages([contract('Affected work'), contract('Sibling work')]);
  for (const work_package_id of [affected, sibling]) await owner.call('dispatch_work_package', { work_package_id });
  const ask = (await chief.call('ask', { work_request_id: id, work_package_id: affected, question: 'Change scope?' })).ask.id;
  const other = (await chief.call('ask', { work_request_id: id, work_package_id: sibling, question: 'Keep scope?' })).ask.id;
  for (const [work_package_id, targetId] of [[affected, ask], [sibling, other]]) {
    await owner.call('set_blocker', { work_package_id, target: { kind: 'ask', id: targetId }, active: true, summary: 'scope confirmation', blocked_step: 'Delivery' });
  }
  await owner.call('resolve_ask', { ask_id: ask, to: 'answered', answer: 'Keep scope.' });
  await factory.tick('sweep');
  expect(await blockerActive(owner, affected)).toBe(false);
  expect(await blockerActive(owner, sibling)).toBe(true);
  await owner.reject('set_report', { parking: { hold: 'The operator paused this goal.' } }, 'hold_requires_chief');
});

deliveryTest('typed blockers refuse cycles through request and successor dependencies', async ({ delivery: { factory } }) => {
  const owner = await factory.client();
  const peer = await factory.client();
  const request = await owner.request('Product delivery');
  const other = await peer.request('Prerequisite delivery');
  const [original, dependent, replacement] = await owner.addPackages([contract('Prerequisite'), contract('Dependent'), contract('Replacement')]);
  const [foreign] = await peer.addPackages([contract('Shared prerequisite')]);
  const declare = (work_package_id: string, kind: string, id: string) => ({ work_package_id, target: { kind, id }, active: true, summary: 'the shared schema', blocked_step: 'Client build' });
  await owner.call('set_blocker', declare(dependent, 'work_package', original));
  await owner.reject('set_blocker', declare(original, 'work_package', dependent), 'blocker_cycle');
  const parking = (id: string) => ({ targets: [{ kind: 'work_request', id }], summary: 'the shared schema', blocked_step: 'Integration' });
  await owner.call('set_report', { parking: parking(other) });
  await peer.reject('set_blocker', declare(foreign, 'work_request', request), 'blocker_cycle');
  await peer.reject('set_report', { parking: parking(request) }, 'blocker_cycle');
  await owner.call('close_work_package', { work_package_id: original, outcome: 'superseded', successor_work_package_id: replacement, rationale: 'The replacement covers the same acceptance.' });
  await owner.reject('set_blocker', declare(replacement, 'work_package', original), 'blocker_cycle');
});
