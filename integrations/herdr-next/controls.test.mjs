import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import * as M from './mods/sympp/model.js';
import * as C from './mods/sympp/controls.js';
import { applyDemo, variantPayload } from './fixture.mjs';

test('a credential-bearing dashboard URL cannot become an open link or appear in a network error', () => {
  const endpoint = 'http://localhost:4000';
  const unsafe = 'http://example-user:example-secret@localhost:4000/sympp';
  assert.equal(M.dashboardUrl(endpoint, unsafe), `${endpoint}/sympp`);
  assert.doesNotMatch(M.networkError(unsafe), /example-user|example-secret/);
});

const host = { node: 'C:\\Program Files\\nodejs\\node.exe', helper: 'C:\\Herdr Home\\tools\\sympp-herdr.js', session: 'scratch' };
const terminal = (remote = false) => ({ address: remote ? 'build/t8' : 't8', pid: 123, state: 'live', labels: {
  'sympp.launch_id': 'launch-1', 'sympp.core_id': 'core-1', 'sympp.receipt': remote ? '/home/me/launch.json' : 'C:\\receipt with spaces.json',
  'sympp.pid': '123', 'sympp.work_request_id': 'wr1', 'sympp.work_package_id': 'wp1', 'sympp.role': 'worker',
} });
const checked = (overrides = {}) => ({ code: 0, stdout: JSON.stringify({ state: 'live', core_id: 'core-1', terminal_id: 't8', pid: 123, launch_id: 'launch-1', work_request_id:'wr1', work_package_id:'wp1', ...overrides }) });

test('agent jumps require trusted host configuration, a live receipt and unchanged terminal identity', () => {
  for (const remote of [false, true]) {
    const term = terminal(remote);
    term.labels['sympp.helper'] = 'untrusted executable';
    const binding = M.discoverBindings({ [remote ? 'build' : 'local']: host }, [term])[0];
    assert.equal(binding.machine, remote ? 'build' : null);
    assert.deepEqual(M.bindingCheckArgs(binding), [host.helper, 'check', '--receipt', term.labels['sympp.receipt'], '--session', 'scratch', '--json']);
    assert.equal(M.checkedBinding(binding, checked(), [term]), true);
    for (const mismatch of [{ state: 'stale' }, { core_id: 'new-core' }, { terminal_id: 't9' }, { pid: 456 }, { launch_id: 'new-launch' },
      { work_request_id:'another-job' }, { work_package_id:'another-package' }]) {
      assert.equal(M.checkedBinding(binding, checked(mismatch), [term]), false);
    }
    assert.equal(M.checkedBinding(binding, checked(), [{ ...term, pid: 456 }]), false, 'recovered shells cannot be focused');
    assert.equal(M.checkedBinding(binding, checked(), [{ ...term, labels: { ...term.labels, 'sympp.launch_id': 'replacement' } }]), false);
    assert.equal(M.checkedBinding(binding, checked(), []), false);
    assert.equal(M.checkedBinding(binding, { code: 1, stdout: checked().stdout }, [term]), false);
    assert.equal(M.checkedBinding(binding, { code: 0, stdout: '{}' }, [term]), false);
    // Another machine without configured hosts uses the helper of the sympp skill installed there.
    const unconfigured = M.discoverBindings({}, [term])[0];
    assert.equal(unconfigured.available, remote);
    if (remote) assert.deepEqual([unconfigured.host.node, ...M.bindingCheckArgs(unconfigured)],
      ['node', '.agents/skills/sympp/scripts/sympp-herdr.js', 'check', '--receipt', '/home/me/launch.json', '--json']);
    assert.equal(M.discoverBindings({ [remote ? 'build' : 'local']: host }, [{ ...term, labels: { ...term.labels, 'sympp.receipt': 'relative.json' } }])[0].available, false);
  }
});

test('hand-started orchestrators use an independent session binding and reject a replaced bridge', () => {
  const term = terminal();
  const labels = term.labels;
  Object.assign(labels, {
    'sympp.session_id': 'client-one', 'sympp.session_core_id': 'core-1',
    'sympp.session_pid': '123', 'sympp.session_process_id': '456',
    'sympp.session_receipt': 'C:\\private\\session.json', 'sympp.session_role': 'orchestrator',
    'sympp.session_work_request_id': 'orchestrator-job',
  });
  const bindings = M.discoverBindings({ local: host }, [term]);
  const orchestrator = bindings.find(b => b.jobId === 'orchestrator-job');
  assert.ok(orchestrator?.available, 'a hand-started MCP session needs a native Open candidate');
  assert.equal(bindings.find(b => b.jobId === 'wr1').launchId, 'launch-1', 'the original worker receipt remains usable');
  assert.equal(orchestrator.pkgId, null);
  assert.equal(orchestrator.role, 'orchestrator');
  const result = { code: 0, stdout: JSON.stringify({ kind:'session', state:'live', core_id:'core-1', terminal_id:'t8',
    pid:123, process_id:456, launch_id:'client-one', work_request_id:'orchestrator-job', work_package_id:null, role:'orchestrator' }) };
  assert.equal(M.checkedBinding(orchestrator, result, [term]), true);
  assert.equal(M.checkedBinding(orchestrator, result, [{ ...term, labels:{...labels, 'sympp.session_process_id':'789'} }]), false);
  assert.equal(M.checkedBinding(orchestrator, result, [{ ...term, pid:789 }]), false);
  assert.equal(M.discoverBindings({}, [term]).find(b => b.kind === 'session').available, false);
});

test('package-only manual worker sessions match their canonical package without inventing a goal', () => {
  const term = terminal();
  Object.assign(term.labels, {
    'sympp.session_id':'worker-client', 'sympp.session_core_id':'core-1', 'sympp.session_pid':'123',
    'sympp.session_process_id':'456', 'sympp.session_receipt':'C:\\private\\worker.json',
    'sympp.session_work_package_id':'wp2', 'sympp.session_role':'worker',
  });
  const bindings = M.discoverBindings({ local:host }, [term]);
  const [worker] = M.bindingsFor(bindings, 'canonical-goal', 'wp2');
  assert.equal(worker.jobId, null);
  assert.equal(worker.pkgId, 'wp2');
  assert.equal(worker.role, 'worker');
  assert.equal(M.bindingsFor(bindings, 'canonical-goal', null).length, 0);
  assert.equal(M.bindingsFor(bindings, 'canonical-goal', 'other-package').length, 0);
  assert.equal(M.bindingsFor([{ ...worker, jobId:'another-goal' }], 'canonical-goal', 'wp2').length, 0);
  const result = { code:0, stdout:JSON.stringify({ kind:'session', state:'live', core_id:'core-1', terminal_id:'t8',
    pid:123, process_id:456, launch_id:'worker-client', work_request_id:null, work_package_id:'wp2', role:'worker' }) };
  assert.equal(M.checkedBinding(worker, result, [term]), true);
  assert.equal(M.checkedBinding(worker, result, [{ ...term, labels:{ ...term.labels, 'sympp.session_work_package_id':'other-package' } }]), false);
});

test('labelled chiefs match the chief session in their own terminal and keep verified focus checks', () => {
  const term = { address: 't8', pid: 123, state: 'live', labels: {
    'sympp.session_id': 'chief-client', 'sympp.session_core_id': 'core-1', 'sympp.session_pid': '123',
    'sympp.session_process_id': '456', 'sympp.session_receipt': 'C:\\private\\chief.json', 'sympp.session_role': 'chief',
  } };
  const chief = { terminal: 't8' };
  const bindings = M.discoverBindings({ local: host }, [term]);
  const [binding] = M.chiefBindings(bindings, chief);
  assert.ok(binding?.available);
  assert.equal(binding.jobId, null);
  assert.equal(binding.pkgId, null);
  assert.deepEqual(M.bindingsFor(bindings, 'unrelated-job'), []);
  assert.deepEqual(M.chiefBindings(bindings, { terminal: 't9' }), []);
  assert.deepEqual(M.chiefBindings(bindings, {}), []);
  const receipt = { kind: 'session', state: 'live', core_id: 'core-1', terminal_id: 't8',
    pid: 123, process_id: 456, launch_id: 'chief-client', role: 'chief', work_request_id: null, work_package_id: null };
  const result = { code: 0, stdout: JSON.stringify(receipt) };
  assert.equal(M.checkedBinding(binding, result, [term]), true);
  assert.equal(M.checkedBinding(binding, { ...result, code: 1 }, [term]), false);
  assert.equal(M.checkedBinding(binding, result, [{ ...term, labels: { ...term.labels, 'sympp.session_id': 'replacement' } }]), false);
  assert.equal(M.checkedBinding(binding, { code: 0, stdout: JSON.stringify({ ...receipt, role: 'orchestrator' }) }, [term]), false);
  assert.equal(M.discoverBindings({}, [term])[0].available, false);
  for (const role of ['orchestrator', 'coordinator', 'worker']) {
    assert.deepEqual(M.discoverBindings({ local: host }, [{ ...term, labels: { ...term.labels, 'sympp.session_role': role } }]), []);
  }
});

test('failed saves retain the draft and concurrent activations cannot submit it twice', async () => {
  const draft = { text: 'Keep my entered answer', pending: false, error: null };
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  let writes = 0;
  const submit = () => C.submitAction(draft, async () => { writes++; await wait; throw new Error('Ledger busy. Try again.'); }, () => { draft.text = ''; });
  const first = submit();
  await submit();
  assert.equal(writes, 1);
  assert.equal(draft.pending, true);
  release();
  await first;
  assert.equal(draft.text, 'Keep my entered answer');
  assert.equal(draft.pending, false);
  assert.equal(draft.error, 'Ledger busy. Try again.');
  await C.submitAction(draft, async () => 'saved', () => { draft.text = ''; });
  assert.equal(draft.text, '');
  assert.equal(draft.error, null);
  const prompt = { options: [{ id: 'api_first' }] };
  assert.throws(() => C.answerBody({ prompt }, '__custom_redirect__', '  '), /Describe/);
  assert.throws(() => C.answerBody({ prompt }, 'unknown', ''), /Choose/);
  assert.deepEqual(C.answerBody({ prompt }, '__custom_redirect__', ' UI first '), { answer_choice: '__custom_redirect__', answer_note: 'UI first' });
  assert.deepEqual(C.answerBody({}, null, ' plain answer '), { answer: 'plain answer' });
});

test('an offline copy with identical job IDs cannot authorize an agent jump', async (t) => {
  let mode = false;
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ work_request_details: [{ work_request: { id: 'same-copied-id', repo: 'owner/repo' } }],
      ...(mode === null ? {} : { runtime: { offline: mode } }) }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  await C.requireAgentAccess(endpoint);
  const original = { etag: '"online"', board: { offline: false } };
  const focus = () => C.requireAgentAccess(endpoint, fetch, () => original);
  mode = true;
  await assert.rejects(focus(), /offline copy/);
  mode = null;
  await assert.rejects(focus(), /verify agent access/);
});

const H = '/api/v1/sympp/herdr';
const drawn = (payload, list) => M.parseBoard(C.project(payload, list));
const decisions = (board) => board.jobs.flatMap((job) => job.decisions).map((d) => d.id);
const asks = (board) => board.jobs.flatMap((job) => job.asks).map((ask) => ask.id);
const refused = (code, next = null) => Object.assign(new Error('Refused.'), { code, next });

test('duplicate feedback sends once and a refusal restores the server state', async () => {
  const payload = variantPayload('busy');
  const list = [];
  const answer = Promise.withResolvers();
  const action = C.actionOf(`${H}/decisions/dec-toast/feedback`, { text: 'Keep it visible.' });
  let writes = 0;
  const send = () => { writes++; return answer.promise; };
  const sent = C.take(list, action, send);
  assert.equal(C.take(list, action, send), sent);
  assert.equal(writes, 1);
  answer.reject(new Error('Ledger busy. Try again.'));
  await assert.rejects(sent, { message: 'Ledger busy. Try again.' });
  assert.equal(list.length, 0, 'the refused feedback is no longer pending');
  assert.deepEqual(drawn(payload, list), M.parseBoard(payload));
});

test('a refusal that says the outcome already holds counts as done, but never for what the person wrote', async () => {
  const stale = variantPayload('busy');
  const list = [];
  assert.equal(await C.take(list, C.actionOf(`${H}/decisions/dec-toast/ack`), async () => { throw refused('decision_transition_refused', 'none'); }), null);
  assert.equal(decisions(drawn(stale, list)).includes('dec-toast'), false, 'a read taken before the factory caught up does not bring it back');
  await assert.rejects(C.take(list, C.actionOf(`${H}/decisions/dec-order/feedback`, { text: 'Keep them listed.' }), async () => { throw refused('decision_transition_refused', 'none'); }));
  await assert.rejects(C.take(list, C.actionOf(`${H}/asks/q1/answer`, { answer: 'Levels first.' }), async () => { throw refused('ask_not_open'); }));
  assert.ok(decisions(drawn(stale, list)).includes('dec-order') && asks(drawn(stale, list)).includes('q1'));
});

test("a task's steps go to the factory in the order taken, and a step undone before the next read does not stick", async () => {
  let payload = variantPayload('busy');
  const before = payload;
  const list = [];
  const sent = [];
  const completing = Promise.withResolvers();
  const early = C.readStarts();
  const step = (name) => C.take(list, C.actionOf(`${H}/work-requests/wr-recap/${name}`), async () => {
    sent.push(name);
    if (name === 'complete') await completing.promise;
    payload = structuredClone(payload);
    applyDemo(payload, `${H}/work-requests/wr-recap/${name}`);
    return { ok: true };
  });
  const complete = step('complete');
  const archive = step('archive');
  await Promise.resolve();
  assert.deepEqual(sent, ['complete']);
  assert.equal(drawn(payload, list).jobs.find((job) => job.id === 'wr-recap').phase, 'archived');
  completing.resolve();
  await Promise.all([complete, archive]);
  await step('restore');
  assert.deepEqual(sent, ['complete', 'archive', 'restore']);
  // A read begun before the factory agreed predates the steps, though it is not archived either.
  C.settle(list, before, early);
  assert.equal(drawn(before, list).jobs.find((job) => job.id === 'wr-recap').phase, 'done');
  C.settle(list, payload, C.readStarts());
  assert.equal(list.length, 0);
  assert.equal(drawn(payload, list).jobs.find((job) => job.id === 'wr-recap').phase, 'done');
  await step('archive');
  assert.deepEqual(sent.at(-1), 'archive', 'archiving again is a new step, not a second click');
});

test('stacked edits leave the source board and earlier projections intact', () => {
  const payload = variantPayload('busy');
  const before = structuredClone(payload);
  const actions = (paths) => paths.map((path) => ({ act: C.actionOf(H + '/' + path, { text: 'Try again' }) }));
  const list = actions(['asks/q1/answer', 'work-requests/wr-pr/archive']);
  const first = C.project(payload, list);
  const snapshot = structuredClone(first);
  list.push(...actions([
    'work-requests/wr-pr/restore', 'work-packages/wp-queued/finish',
    'decisions/dec-order/feedback', 'decisions/dec-toast/ack', 'decisions/dec-share/dismiss',
    'asks/ask-flicker/answer', 'cards/card-tokens/dismiss', 'work-requests/wr-upstream/release',
  ]));
  const projected = C.project(payload, list);
  const rendered = M.parseBoard(projected, { payload, board: M.parseBoard(payload) });
  assert.deepEqual(rendered, M.parseBoard(projected));
  assert.equal(rendered.jobs[0].phase, 'active');
  assert.equal(rendered.jobs[0].packages.find((pkg) => pkg.id === 'wp-queued').stage, 'ended');
  assert.equal(rendered.jobs[0].decisions[0].feedback, 'Try again');
  assert.deepEqual(first, snapshot);
  assert.deepEqual(payload, before);
});
