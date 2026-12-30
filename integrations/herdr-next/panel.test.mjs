import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardPayload, NOW, summarised } from './fixture.mjs';
import { withCurrentLanes } from './mods/sympp/model.js';

// Run the view's real init, timer, read and draw paths without the native renderer: an element only
// records its id, children and click.
const element = `const element = (id) => {
  const node = { id, children: [], click: null };
  const chain = new Proxy(node, { get: (_, key) => (key === 'node' ? node : (...args) => {
    if (key === 'when') { if (args[0]) args[1](chain); }
    else if (key === 'child' || key === 'children') node.children.push(...args.flat());
    else if (key === 'on_click') node.click = args[0];
    else if (key === 'id') node.id = args[0];
    return chain;
  }) });
  return chain;
};`;
const hostModules = {
  'gpui-kit': `${element} export class View {} export const div = () => element(), svg = div, image = div;`,
  'gpui-base': `${element}
    export const v_flex = () => element(), h_flex = v_flex, Button = { new: element }, Input = Button, Textarea = Button, TextareaState = null;
    export const InputState = { new: () => ({ on() {}, focus() {} }) };
  `,
  herdr: `
    const values = new Map();
    let homePath;
    export const shared = (key) => values.get(key) ?? null;
    export const setShared = (key, value) => values.set(key, value);
    export const setAppHome = (path) => { homePath = path; };
    export const appHome = () => homePath;
    let host = {};
    export const useHost = (next) => { host = next; };
    export const spaces = () => host.spaces ?? [], panes = () => host.panes ?? [], terminals = () => host.terminals ?? [];
    export const exec = (...args) => host.exec(...args);
    export const window = () => ({ active: true });
    export const hc = async () => ({ stdout: '{}' });
    export const theme = () => ({}), focused = () => host.focused ?? null, settings = () => null;
    export const props = null, notify = null, run = (...args) => host.run(...args),
      closeOverlay = null, openOverlay = null, knownAgents = null,
      machines = null, home = null, readTextFile = null, layout = null;
  `,
};
const hooks = registerHooks({
  resolve(name, context, next) {
    if (!Object.hasOwn(hostModules, name)) return next(name, context);
    return { url: `data:text/javascript,${encodeURIComponent(hostModules[name])}`, shortCircuit: true };
  },
});
const { default: Lens } = await import('./mods/sympp/main.js');
const { setAppHome, useHost, shared, setShared } = await import('herdr');
hooks.deregister();

class BoardView extends Lens {
  input() {
    let value = '';
    return { value: () => value, set_value: (next) => { value = next; } };
  }
  holdLease(...args) { if (this.enableLeases) super.holdLease(...args); }
}

let hostOwner = null;
function open(props, { leases = false } = {}) {
  const tasks = [];
  const view = new BoardView();
  view.enableLeases = leases;
  function call(task, owner) {
    const previous = hostOwner;
    hostOwner = owner;
    try { return task(cx); }
    finally { hostOwner = previous; }
  }
  const cx = {
    timer: { every() {}, after(_delay, task, options) {
      const owner = options?.owner === null ? null : view;
      tasks.push(Promise.resolve().then(() => owner?.closed ? undefined : call(task, owner)));
    } },
    focus_handle: () => ({ focus() {}, is_focused: () => false }),
    spawn: (task) => tasks.push(call(task, view)),
    notify() {},
  };
  view.init(props, cx);
  view.width = 400;
  // What the view draws now: its text, and a click on one of its controls.
  const draw = () => {
    const text = [], controls = new Map();
    const visit = (child) => {
      if (typeof child === 'string') text.push(child);
      if (!child?.node) return;
      controls.set(child.node.id, child.node.click);
      child.node.children.forEach(visit);
    };
    visit(view.render(cx));
    return { text: text.join('\n'), click: (id) => controls.get(id)({}, { ...cx, stop_propagation() {} }), has: (id) => controls.has(id), ids: [...controls.keys()] };
  };
  return { view, cx, draw, async finish() {
    while (tasks.length) await Promise.all(tasks.splice(0));
  } };
}

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
const response = (url) => ({ ok: true, status: 200, url, json: async () => boardPayload() });
const jobTitle = (view) => view.net.data?.jobs.find((job) => job.id === 'wr-pr')?.title;
const openAsk = (view) => view.net.data?.jobs.find((job) => job.id === 'wr-pr')?.asks.some((ask) => ask.id === 'q1');
const answerPath = '/api/v1/sympp/herdr/asks/q1/answer';

test('views share cached reads and coalesce refreshes even when the polling panel closes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const day = 24 * 60 * 60 * 1000;
  const nearBoundary = (days) => new Date(NOW - days * day + 60_000).toISOString();
  const payload = { ...boardPayload(), etag: '"first"' };
  payload.work_request_details.push(
    { work_request: { id: 'landed', phase: 'done', inserted_at: nearBoundary(1) } },
    { work_request: { id: 'resting', phase: 'planned', inserted_at: nearBoundary(14) }, work_packages: [
      { id: 'finished', status: 'ended', delivery: { outcome: 'finished', recorded_at: nearBoundary(14) } },
    ] },
  );
  const gets = [], leases = [];
  let parses = 0, next = payload, hold = null;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/client-lease')) {
      leases.push(JSON.parse(options.body).action);
      return response(url);
    }
    const owner = hostOwner;
    const tag = options.headers['If-None-Match'];
    gets.push(tag);
    const snapshot = next;
    if (hold) {
      const pending = hold;
      hold = null;
      pending.started.resolve();
      await pending.release.promise;
      if (owner?.closed) throw new Error('Herdr dropped the fetch owned by the closed view');
    }
    if (tag === snapshot.etag) return { ok: false, status: 304, url, json: async () => { parses++; throw new Error('304 has no JSON'); } };
    return { ...response(url), json: async () => { parses++; return snapshot; } };
  });
  const endpoint = 'http://127.0.0.1:4006';
  const panel = open({ endpoint, role: 'panel' }, { leases: true });
  await panel.finish();
  const tab = open({ endpoint, job: 'wr-pr' }, { leases: true });
  assert.equal(tab.view.net.data, panel.view.net.data, 'a new tab opens on the cached board');
  await tab.finish();
  const board = tab.view.net.data;
  assert.equal(panel.view.net.data, board);
  const lane = (id) => withCurrentLanes(tab.view.net.data, Date.now()).jobs.find((job) => job.id === id).lane;
  assert.equal(lane('landed'), 'landed');
  assert.equal(lane('resting'), 'moving');

  t.mock.timers.tick(60_000);
  panel.view.tick(panel.cx);
  tab.view.tick(tab.cx);
  await Promise.all([panel.finish(), tab.finish()]);
  assert.deepEqual(gets, [undefined, '"first"']);
  assert.equal(parses, 1);
  assert.equal(tab.view.net.data, board, 'the parsed board survives a successful 304');
  assert.equal(tab.view.net.error, null);
  assert.equal(tab.view.net.receivedAt, NOW + 60_000);
  assert.equal(lane('landed'), 'settled');
  assert.equal(lane('resting'), 'dormant');
  assert.deepEqual(leases, ['attach', 'attach', 'heartbeat', 'heartbeat']);

  const poll = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  hold = poll;
  t.mock.timers.tick(15_000);
  panel.view.tick(panel.cx);
  await poll.started.promise;
  next = structuredClone(payload);
  next.etag = '"second"';
  next.work_request_details[0].work_request.title = 'Changed by the factory';
  panel.view.retry(panel.cx);
  tab.view.retry(tab.cx);
  await panel.view.close();
  poll.release.resolve();
  await Promise.all([panel.finish(), tab.finish()]);
  assert.deepEqual(gets, [undefined, '"first"', '"first"', '"first"']);
  assert.equal(parses, 2);
  assert.equal(jobTitle(tab.view), 'Changed by the factory');
  assert.equal(panel.view.net.data, board, 'the closed panel never applies the late result');
  assert.deepEqual(leases, ['attach', 'attach', 'heartbeat', 'heartbeat', 'detach']);
});

test('a post-write read bypasses the older in-flight read and a 304 keeps an unconfirmed answer hidden', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const initial = { ...boardPayload(), etag: '"unanswered"' };
  const oldRead = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const tags = [];
  let staleParses = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') return { ...response(url), json: async () => ({}) };
    tags.push(options.headers['If-None-Match']);
    if (tags.length === 1) return { ...response(url), json: async () => initial };
    if (tags.length === 2) {
      oldRead.started.resolve();
      await oldRead.release.promise;
      return { ...response(url), json: async () => { staleParses++; return initial; } };
    }
    if (tags.length === 3) return { ok: false, status: 304, url };
    if (tags.length === 4) return { ok: true, status: 202, url };
    const confirmed = structuredClone(initial);
    confirmed.etag = '"answered"';
    confirmed.work_request_details[0].asks = [];
    return { ...response(url), json: async () => confirmed };
  });
  const endpoint = 'http://127.0.0.1:4007';
  const panel = open({ endpoint, role: 'panel' });
  const tab = open({ endpoint, job: 'wr-pr' });
  await Promise.all([panel.finish(), tab.finish()]);
  assert.equal(openAsk(panel.view), true);
  panel.view.retry(panel.cx);
  await oldRead.started.promise;
  await panel.view.send(answerPath, { answer: 'Ready' }, panel.cx);
  assert.equal(openAsk(panel.view), false);
  panel.view.retry(panel.cx);
  tab.view.tick(tab.cx);
  await tab.finish();

  assert.deepEqual(tags, [undefined, '"unanswered"', '"unanswered"']);
  assert.equal(openAsk(tab.view), true, 'the 304 confirms the old server state');
  assert.equal(openAsk(panel.view), false, 'the panel keeps its unconfirmed action');
  assert.equal(panel.view.taken.length, 1);
  oldRead.release.resolve();
  await panel.finish();
  assert.equal(staleParses, 0, 'the pre-write response is ineligible even though it finished last');

  const readSince = panel.view.readSince;
  panel.view.retry(panel.cx);
  await panel.finish();
  assert.equal(panel.view.readSince, readSince, 'a building reply does not confirm post-write freshness');
  assert.equal(panel.view.taken.length, 1);
  assert.equal(openAsk(panel.view), false);

  t.mock.timers.tick(1_000);
  panel.view.tick(panel.cx);
  await panel.finish();
  tab.view.tick(tab.cx);
  await tab.finish();
  assert.equal(tags.length, 5, 'the pending view retries and the tab adopts the completed read');
  assert.equal(openAsk(tab.view), false);
  assert.equal(panel.view.taken.length, 0, 'the changed response confirmed the answer');
});

test('creating a job sends its intake and reads the saved job back through the same connection', async (t) => {
  const created = 'wr-created';
  const fields = { title: 'New job', repo: 'owner/web', base_branch: 'main', human_description: 'Test the change' };
  const calls = [];
  let saved = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([options.method ?? 'GET', new URL(url).pathname]);
    if (options.method === 'POST') {
      const payload = JSON.parse(options.body);
      for (const [key, value] of Object.entries(fields)) assert.equal(payload[key], value);
      saved = true;
      return { ...response(url), json: async () => ({ work_request: { work_request: { id: created } } }) };
    }
    const payload = boardPayload();
    if (saved) payload.work_request_details.push({ work_request: { id: created, ...fields } });
    return { ...response(url), json: async () => payload };
  });
  const panel = open({ endpoint: 'http://127.0.0.1:4015', role: 'panel' });
  await panel.finish();
  for (const [key, value] of Object.entries(fields)) panel.view.draft[key].set_value(value);
  panel.view.createRequest(panel.cx);
  await panel.finish();

  assert.deepEqual(calls, [
    ['GET', '/api/v1/sympp/herdr/dashboard'],
    ['POST', '/api/v1/sympp/herdr/work-requests'],
    ['GET', '/api/v1/sympp/herdr/dashboard'],
  ]);
  assert.equal(panel.view.creation.error, null);
  assert.equal(panel.view.path.job, created);
  assert.ok(panel.view.net.data.jobs.some((job) => job.id === created));
});

test('a board over the Herdr response limit keeps its validator without starting the factory', async (t) => {
  const tags = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    tags.push(options.headers['If-None-Match']);
    if (tags.length === 2) throw new Error(`response body from ${url}?private=value exceeded the 8388608 byte limit`);
    return { ...response(url), json: async () => ({ ...boardPayload(), etag: '"stable"' }) };
  });
  const panel = open({ endpoint: 'http://127.0.0.1:4026', role: 'panel' });
  const start = t.mock.method(panel.view, 'startServer', () => {});
  await panel.finish();
  panel.view.retry(panel.cx);
  await panel.finish();
  assert.match(panel.view.net.error, /too large for Herdr/);
  assert.doesNotMatch(panel.view.net.error, /127\.0\.0\.1|private/);
  assert.equal(start.mock.callCount(), 0);
  panel.view.retry(panel.cx);
  await panel.finish();
  assert.deepEqual(tags, [undefined, '"stable"', '"stable"']);
  assert.equal(panel.view.net.error, null);
});

test('remote recovery revalidates the retained board and waits for confirmation through a cold build', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const home = await mkdtemp(join(tmpdir(), 'sympp-panel-recovery-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  setAppHome(home);
  const endpoint = 'https://factory.invalid';
  await writeFile(join(home, 'sympp-remote.json'), JSON.stringify({ endpoint, token: 'sample' }));
  const payload = { ...boardPayload(), etag: '"stable"' };
  const tags = [], leases = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith("/client-lease")) {
      leases.push(JSON.parse(options.body).action);
      return response(url);
    }
    const tag = options.headers['If-None-Match'];
    tags.push(tag);
    if (tags.length === 2) throw new Error('offline');
    if (tags.length === 3) return { ok: true, status: 202, url };
    if (tag === payload.etag) return { ok: false, status: 304, url };
    return { ...response(url), json: async () => structuredClone(payload) };
  });
  const panel = open({ endpoint, role: 'panel', remote: true }, { leases: true });
  await panel.finish();
  const { data, receivedAt } = panel.view.net;
  const since = panel.view.readSince;
  async function refresh() {
    t.mock.timers.tick(60_000);
    panel.view.retry(panel.cx);
    await panel.finish();
  }
  await refresh();
  assert.ok(panel.view.net.error);
  await refresh();
  assert.equal(panel.view.net.building, true);
  assert.equal(panel.view.readSince, since);
  assert.equal(panel.view.net.receivedAt, receivedAt);
  assert.deepEqual(leases, ['attach']);
  await refresh();
  assert.deepEqual(tags, [undefined, payload.etag, payload.etag, payload.etag]);
  assert.equal(panel.view.net.data, data);
  assert.equal(panel.view.net.receivedAt, Date.now());
  assert.ok(panel.view.readSince > since);
  assert.deepEqual(leases, ['attach', 'heartbeat']);
});

function focusHost(t) {
  const address = 'jj/t5';
  const actions = [], tags = [];
  useHost({ terminals: [{ address, state: 'live' }], panes: [{ terminal: address, pane: 5 }],
    run: (...args) => actions.push(args) });
  t.after(() => useHost({}));
  const payload = { ...boardPayload(), etag: '"online"' };
  return { address, actions, tags, payload };
}

test('a pending poll during focus still allows a full online check', async (t) => {
  const { address, actions, tags, payload } = focusHost(t);
  const hold = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const tag = options.headers['If-None-Match'];
    tags.push(tag);
    if (tags.length === 2) await hold.promise;
    if (tag) return { url, status: 202, ok: true, json: async () => ({ status: 'building' }) };
    return { ...response(url), json: async () => payload };
  });
  const panel = open({ endpoint: 'http://127.0.0.1:4025', role: 'panel' });
  await panel.finish();
  panel.view.focusTerminal(address, panel.cx);
  const click = panel.finish();
  panel.view.retry(panel.cx);
  await panel.finish();
  assert.equal(panel.view.net.building, true);
  hold.resolve();
  await click;
  assert.deepEqual(tags, [undefined, payload.etag, payload.etag, undefined]);
  assert.deepEqual(actions, [['pane.focus', { pane: 5 }]]);
});

test('focus checks the authenticated online board on every click and stops on denial or changed credentials', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'sympp-focus-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  setAppHome(home);
  const endpoint = 'https://focus.invalid';
  const configure = (token) => writeFile(join(home, 'sympp-remote.json'), JSON.stringify({ endpoint, token }));
  await configure('sample');
  const { address, actions, tags, payload } = focusHost(t);
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    tags.push(options.headers['If-None-Match']);
    if (options.headers.Authorization !== 'Bearer sample') throw new Error('unexpected credentials');
    if (!status) throw new Error('offline');
    if (status === 200) return { ...response(url), json: async () => payload };
    return { url, status, ok: false, json: async () => ({}) };
  });
  const panel = open({ endpoint, role: 'panel', remote: true });
  await panel.finish();
  async function focus() {
    panel.view.focusTerminal(address, panel.cx);
    await panel.finish();
  }
  status = 304;
  await focus();
  assert.deepEqual(tags, [undefined, payload.etag]);
  assert.deepEqual(actions, [['pane.focus', { pane: 5 }]]);
  status = 403;
  await focus();
  status = 0;
  panel.view.retry(panel.cx);
  await panel.finish();
  status = 304;
  await focus();
  assert.equal(tags.at(-1), undefined, 'a disconnected board cannot authorize focus with a 304');
  await configure('replacement');
  await focus();
  assert.equal(tags.length, 5, 'changed credentials stop the request');
  assert.equal(actions.length, 1);
});

test('credential rotation starts a separate read and a refusal invalidates the authenticated board', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'sympp-panel-remote-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  setAppHome(home);
  const endpoint = 'http://127.0.0.1:4008';
  const config = join(home, 'sympp-remote.json');
  const configure = (token, origin = endpoint) => writeFile(config, JSON.stringify({ endpoint: origin, token }));
  const reads = [];
  let refused = false;
  const oldRead = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, undefined, 'the action using replaced credentials never reaches the server');
    const credential = options.headers.Authorization === 'Bearer sample-first' ? 'first'
      : options.headers.Authorization === 'Bearer sample-second' ? 'second' : 'local';
    reads.push([credential, options.headers['If-None-Match']]);
    if (credential === 'first' && reads.length === 3) {
      oldRead.started.resolve();
      await oldRead.release.promise;
    }
    if (refused && credential === 'second') return { ok: false, status: 401, url };
    const payload = { ...boardPayload(), etag: `"${credential}"` };
    payload.work_request_details[0].work_request.title = credential;
    payload.runtime.repos_root = `/fixture/${credential}`;
    return { ...response(url), json: async () => payload };
  });
  await open({ endpoint }).finish();
  await configure('sample-first');
  const panel = open({ endpoint, role: 'panel', remote: true });
  await panel.finish();
  assert.equal(jobTitle(panel.view), 'first');
  const chief = open({ role: 'chief', topic: 'fixture', fresh: true });
  await chief.finish();
  assert.equal(await chief.view.chief.factoryRoot(), '/fixture/first');
  panel.view.retry(panel.cx);
  await oldRead.started.promise;

  await configure('sample-second');
  await assert.rejects(panel.view.send(answerPath, { answer: 'Ready' }, panel.cx), /Refresh the board/);
  assert.equal(await chief.view.chief.factoryRoot(), null);
  const tab = open({ endpoint, job: 'wr-pr', remote: true });
  await tab.finish();
  assert.equal(jobTitle(tab.view), 'second');
  assert.equal(await chief.view.chief.factoryRoot(), '/fixture/second');
  oldRead.release.resolve();
  await panel.finish();
  assert.deepEqual(reads, [['local', undefined], ['first', undefined], ['first', '"first"'], ['second', undefined]]);

  refused = true;
  tab.view.retry(tab.cx);
  await tab.finish();
  assert.match(tab.view.net.error, /401/);
  assert.equal(tab.view.net.data, null);
  refused = false;
  const reopened = open({ endpoint, job: 'wr-pr', remote: true });
  assert.equal(reopened.view.net.data, null);
  await reopened.finish();
  assert.deepEqual(reads.slice(-2), [['second', '"second"'], ['second', undefined]]);

  await configure('sample-second', 'http://127.0.0.1:4009');
  const calls = reads.length;
  reopened.view.retry(reopened.cx);
  await reopened.finish();
  assert.match(reopened.view.net.error, /server changed/);
  assert.equal(reopened.view.net.data, null);
  assert.equal(reads.length, calls, 'credentials never follow an endpoint change');
});

test('a runtime origin switch clears the old board before the next GET', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sympp-panel-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = join(dir, 'runtime.json');
  const endpoint = 'http://127.0.0.1:4011';
  const moved = 'http://127.0.0.1:4012';
  const record = (url) => writeFile(runtime, JSON.stringify({ backend: { url } }));
  await record(endpoint);
  let tab, boardAtSwitch;
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const origin = new URL(url).origin;
    reads.push([origin, options.headers['If-None-Match']]);
    if (origin === moved) boardAtSwitch = tab.view.net.data;
    return { ...response(url), json: async () => ({ ...boardPayload(), etag: '"origin-board"' }) };
  });
  const props = { endpoint, role: 'panel', hosts: { local: { runtime } } };
  const panel = open(props);
  await panel.finish();
  await panel.view.close();
  tab = open({ job: 'wr-pr' });
  await tab.finish();
  assert.equal(tab.view.endpoint, endpoint);
  assert.ok(tab.view.net.data);

  await record(moved);
  tab.view.retry(tab.cx);
  await tab.finish();
  assert.equal(tab.view.endpoint, moved);
  assert.equal(boardAtSwitch, null, 'the previous board is cleared before reading the new origin');
  assert.deepEqual(reads, [[endpoint, undefined], [moved, undefined]]);
  const reopened = open(props);
  assert.equal(reopened.view.net.data, null, 'the old origin cannot supply controls during runtime resolution');
  await reopened.finish();
  assert.equal(reopened.view.endpoint, moved);
});

test('a changed runtime process at the same origin gets a cold read while an old response is still pending', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sympp-panel-reconnect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = join(dir, 'runtime.json');
  const endpoint = 'http://127.0.0.1:4013';
  const record = (pid) => writeFile(runtime, JSON.stringify({ backend: { url: endpoint, pid } }));
  await record(100);
  const oldRead = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const gets = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    gets.push(options.headers['If-None-Match']);
    const title = gets.length < 3 ? 'First factory' : 'Replacement factory';
    if (gets.length === 2) {
      oldRead.started.resolve();
      await oldRead.release.promise;
    }
    const payload = { ...boardPayload(), etag: '"previous"' };
    payload.work_request_details[0].work_request.title = title;
    return { ...response(url), json: async () => payload };
  });
  const panel = open({ endpoint, role: 'panel', hosts: { local: { runtime } } });
  await panel.finish();
  panel.view.retry(panel.cx);
  await oldRead.started.promise;

  await record(101);
  const tab = open({ endpoint, job: 'wr-pr', hosts: { local: { runtime } } });
  await tab.finish();
  oldRead.release.resolve();
  await panel.finish();
  assert.deepEqual(gets, [undefined, '"previous"', undefined]);
  assert.equal(jobTitle(tab.view), 'Replacement factory');
  const reopened = open({ endpoint, job: 'wr-pr' });
  await reopened.finish();
  assert.equal(jobTitle(reopened.view), 'Replacement factory');
  assert.equal(gets.length, 3, 'the late read cannot warm the replacement factory');
});

test('a failed refresh retains the board in the current view and the next one', async (t) => {
  let available = true;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (!available) throw new Error('offline');
    return response(url);
  });
  const props = { role: 'panel', endpoint: 'http://127.0.0.1:4003' };
  const first = open(props);
  await first.finish();
  const board = first.view.net.data;

  available = false;
  first.view.retry(first.cx);
  await first.finish();
  assert.ok(first.view.net.error);
  assert.equal(first.view.net.data, board);
  assert.equal(open(props).view.net.data, board);

  const path = '/api/v1/sympp/herdr/asks/q1/answer';
  const answer = { answer: 'Ready' };
  await assert.rejects(first.view.send(path, answer, first.cx));
  const afterFailure = open(props);
  await afterFailure.finish();
  assert.equal(afterFailure.view.net.data, board, 'a failed write and refresh preserve the shared read');
  await assert.rejects(afterFailure.view.send(path, answer, afterFailure.cx), /Refresh the board/);

  available = true;
  const write = first.view.send(path, answer, first.cx);
  const whilePending = open(props);
  assert.equal(whilePending.view.net.data, board);
  assert.equal(whilePending.view.reading, false);
  await assert.rejects(whilePending.view.send(path, answer, whilePending.cx), /Refresh the board/);
  await write;
  await first.view.close();
  whilePending.view.tick(whilePending.cx);
  assert.equal(whilePending.view.reading, true);
  await whilePending.finish();
  assert.equal(whilePending.view.needsControlRead(), false);
});

// ---------- Archived tasks ----------

const archivedPath = (id) => `/api/v1/sympp/herdr/work-requests/${id}`;
const openPackage = (id, number) => ({ id, title: `Package ${id}`, repo: 'owner/web', sequence: 1, status: 'dispatched', progress: 'review_ci', inserted_at: new Date(NOW).toISOString(),
  pr_signal: { status: 'open', number, repository: 'owner/web', url: `https://github.com/owner/web/pull/${number}` } });
function archivedBoard() {
  const payload = boardPayload();
  for (const [id, number] of [['wr-old', 71], ['wr-older', 72]]) payload.work_request_details.push({
    work_request: { id, title: `Archived ${id}`, repo: 'owner/web', phase: 'archived', archived_at: new Date(NOW).toISOString(), inserted_at: new Date(NOW).toISOString() },
    decisions_to_review: [{ id: `d-${id}`, decision: `Keep ${id}`, review_state: 'recorded', ack_route: `/api/v1/sympp/herdr/decisions/d-${id}/ack` }],
    work_packages: [openPackage(`p-${id}`, number)],
  });
  return payload;
}
// A factory serving the summarised board and, for an opened task, its own read. `hold` keeps the next
// detail response back; `detailStatus` refuses it.
function factory(t, { full = false } = {}) {
  const state = { payload: archivedBoard(), details: [], boards: [], posts: [], hold: null, detailStatus: 200 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, search } = new URL(url);
    if (options.method === 'POST') {
      state.posts.push(pathname);
      const restored = state.payload.work_request_details.find((d) => pathname === `${archivedPath(d.work_request.id)}/restore`);
      if (restored) Object.assign(restored.work_request, { phase: 'active', archived_at: null });
      for (const detail of state.payload.work_request_details) detail.decisions_to_review = detail.decisions_to_review?.filter((d) => d.ack_route !== pathname);
      return { ...response(url), json: async () => ({ ok: true }) };
    }
    if (pathname.endsWith('/dashboard')) {
      state.boards.push(search);
      const tag = JSON.stringify(state.payload).length.toString();
      if (options.headers['If-None-Match'] === tag) return { ok: false, status: 304, url };
      const board = structuredClone({ ...state.payload, etag: tag });
      return { ...response(url), json: async () => (full ? board : summarised(board)) };
    }
    state.details.push([pathname, options.headers.Authorization]);
    const { hold, detailStatus } = state;
    state.hold = null;
    const detail = structuredClone(state.payload.work_request_details.find((d) => archivedPath(d.work_request.id) === pathname));
    if (hold) { hold.started.resolve(); await hold.release.promise; }
    // This read words the task and its decisions its own way; the board's stay.
    return { ...response(url), ok: detailStatus === 200, status: detailStatus,
      json: async () => ({ ...detail, work_request: { id: 'other', title: 'Other wording' }, decisions_to_review: undefined, decisions: [] }) };
  });
  return state;
}
const gate = () => ({ started: Promise.withResolvers(), release: Promise.withResolvers() });

test('an older factory sends archived tasks whole and opening one reads nothing more', async (t) => {
  const served = factory(t, { full: true });
  const tab = open({ endpoint: 'http://127.0.0.1:4021', job: 'wr-old' });
  await tab.finish();
  assert.match(tab.draw().text, /#71/);
  await tab.finish();
  assert.deepEqual(served.boards, ['?archived=summary']);
  assert.deepEqual(served.details, []);
});

test('opening an archived task reads its packages once and again only when that task changes', async (t) => {
  const served = factory(t);
  const panel = open({ endpoint: 'http://127.0.0.1:4022', role: 'panel' });
  await panel.finish();
  panel.draw();
  await panel.finish();
  assert.deepEqual(served.details, [], 'the board alone reads no archived task');

  panel.view.openJob({ id: 'wr-old' }, { pkg: 'p-wr-old' }, panel.cx);
  const loading = panel.draw();
  assert.match(loading.text, /Archived wr-old[\s\S]*Restore[\s\S]*Keep wr-old[\s\S]*Loading packages/);
  assert.doesNotMatch(loading.text, /Package p-wr-old/, 'no guessed package state while loading');
  await panel.finish();
  const drawn = panel.draw();
  assert.match(drawn.text, /Archived wr-old[\s\S]*Keep wr-old[\s\S]*Package p-wr-old[\s\S]*#71/);
  assert.doesNotMatch(drawn.text, /Loading|Other wording/);
  assert.equal(panel.view.pkgSel, 'p-wr-old', 'a link to a package keeps it selected');

  const poll = async () => {
    panel.view.net = { ...panel.view.net, attemptAt: null };
    panel.view.connection.latest.receivedAt = 0;
    panel.view.tick(panel.cx);
    await panel.finish();
    panel.draw();
    await panel.finish();
  };
  await poll();
  served.payload.work_request_details[0].work_request.title = 'Changed live task';
  await poll();
  assert.equal(jobTitle(panel.view), 'Changed live task');
  assert.equal(served.boards.length, 3);
  assert.equal(served.details.length, 1, 'redraws, a 304 and a change elsewhere keep what was read');

  const own = served.payload.work_request_details.find((d) => d.work_request.id === 'wr-old');
  Object.assign(own.work_packages[0], { status: 'ended', delivery: { outcome: 'pr_merged', recorded_at: new Date(NOW).toISOString() } });
  await poll();
  assert.deepEqual(served.details.map(([path]) => path), [archivedPath('wr-old'), archivedPath('wr-old')]);

  // Back on the shelf the task is let go, so its next opening reads the signals the board leaves out.
  own.work_packages[0].pr_signal.number = 73;
  const left = served.hold = gate();
  panel.view.goUp(panel.cx);
  panel.draw();
  panel.view.openJob({ id: 'wr-old' }, {}, panel.cx);
  assert.match(panel.draw().text, /Loading packages/);
  await left.started.promise;
  own.work_packages[0].pr_signal.number = 74;
  panel.view.goUp(panel.cx);
  panel.view.openJob({ id: 'wr-old' }, {}, panel.cx);
  panel.view.toggleExpanded('Landed:wr-old', panel.cx);
  panel.draw();
  left.release.resolve();
  await panel.finish();
  const returned = panel.draw().text;
  assert.match(returned, /#74/);
  assert.doesNotMatch(returned, /#7[13]/, 'the read left behind never lands');
  assert.equal(served.details.length, 4);
});

test('an open archive picks up a review that finished after Complete without a package status change', async (t) => {
  const served = factory(t);
  const row = served.payload.work_request_details.find((d) => d.work_request.id === 'wr-old');
  row.detail_revision = 'first';
  const pkg = row.work_packages[0];
  Object.assign(pkg, { status: 'ended', progress: 'ended', delivery: { outcome: 'abandoned' },
    review_signal: { type: 'review-suite', status: 'in_progress' } });
  const tab = open({ endpoint: 'http://127.0.0.1:4027', job: 'wr-old' });
  await tab.finish();
  tab.draw();
  await tab.finish();
  tab.draw();
  assert.equal(tab.view.currentJob.packages[0].review.status, 'in_progress');
  pkg.review_signal.status = 'failed';
  row.detail_revision = 'second';
  tab.view.net = { ...tab.view.net, attemptAt: null };
  tab.view.connection.latest.receivedAt = 0;
  tab.view.tick(tab.cx);
  await tab.finish();
  tab.draw();
  await tab.finish();
  tab.draw();
  assert.equal(tab.view.currentJob.packages[0].review.status, 'failed');
  assert.equal(served.details.length, 2);
});

test('the keys follow the rows on screen and never open a task on a closed shelf', async (t) => {
  const served = factory(t);
  const panel = open({ endpoint: 'http://127.0.0.1:4025', role: 'panel' });
  await panel.finish();
  panel.view.keys = { is_focused: () => true, focus() {} };
  const press = (key) => { panel.view.onKey({ key }, { ...panel.cx, stop_propagation() {} }); return panel.draw(); };
  // Every row the keys reach from the top, against the same rows in drawn order.
  const reached = (drawn) => {
    panel.view.cursor = null;
    const keys = [];
    for (let row = null; ; row = panel.view.cursor) {
      press('down');
      if (panel.view.cursor === row) break;
      keys.push(panel.view.cursor);
    }
    const ids = keys.map((key) => key.replace(':', '-'));
    assert.deepEqual(ids, drawn.ids.filter((id) => ids.includes(id)));
    return keys;
  };
  panel.view.openTopic('nowhere', panel.cx);
  const shelves = ['later:nowhere:', 'later:archived:nowhere:'];
  const closed = reached(panel.draw());
  assert.deepEqual(closed.slice(-2), shelves);
  assert.ok(!closed.includes('task:wr-shaping') && !closed.includes('task:wr-old'));

  // Enter on the last row opens the shelf, not a task behind it.
  assert.ok(press('enter').has('task-wr-old'));
  assert.equal(panel.view.path.job, null);
  assert.deepEqual(reached(panel.draw()).slice(-4), [...shelves, 'task:wr-old', 'task:wr-older']);
  panel.view.toggleExpanded('nowhere:', panel.cx);
  assert.deepEqual(reached(panel.draw()).slice(-5), [shelves[0], 'task:wr-shaping', shelves[1], 'task:wr-old', 'task:wr-older']);
  await panel.finish();
  assert.deepEqual(served.details, [], 'moving through the shelves reads no archived task');
});

test('a late archived response never lands on another task, after a write, on a restored task or with replaced credentials', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'sympp-panel-archived-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  setAppHome(home);
  const endpoint = 'http://127.0.0.1:4023';
  const configure = (token) => writeFile(join(home, 'sympp-remote.json'), JSON.stringify({ endpoint, token }));
  await configure('sample-first');
  const served = factory(t);
  const panel = open({ endpoint, role: 'panel', remote: true });
  await panel.finish();
  const openHeld = async (id) => {
    const held = served.hold = gate();
    panel.view.openJob({ id }, {}, panel.cx);
    panel.draw();
    await held.started.promise;
    return held;
  };

  const first = await openHeld('wr-old');
  panel.view.openJob({ id: 'wr-older' }, {}, panel.cx);
  panel.draw();
  first.release.resolve();
  await panel.finish();
  const other = panel.draw().text;
  assert.match(other, /#72/);
  assert.doesNotMatch(other, /#71/);

  const rotated = await openHeld('wr-old');
  await configure('sample-second');
  panel.view.retry(panel.cx);
  while (panel.view.reading) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(panel.view.detail, null, 'the replaced credentials take their task details with them');
  rotated.release.resolve();
  await panel.finish();
  assert.equal(panel.view.detail, null);
  panel.draw();
  await panel.finish();
  assert.match(panel.draw().text, /#71/);
  assert.deepEqual(served.details.map(([, authorization]) => authorization),
    ['Bearer sample-first', 'Bearer sample-first', 'Bearer sample-first', 'Bearer sample-second']);

  // The view redraws throughout, as it does on every notify.
  const settled = async (posts) => {
    while (served.posts.length < posts || panel.view.reading || panel.view.taken.length) {
      panel.draw();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const overtaken = await openHeld('wr-older');
  await panel.view.send('/api/v1/sympp/herdr/decisions/d-wr-older/ack', {}, panel.cx);
  overtaken.release.resolve();
  await panel.finish();
  assert.match(panel.draw().text, /Loading packages/, 'a read the write overtook is not shown');
  await panel.finish();
  assert.match(panel.draw().text, /#72/);
  assert.equal(served.details.length, 6);

  const restored = await openHeld('wr-old');
  panel.draw().click('restore-wr-old');
  await settled(2);
  restored.release.resolve();
  await panel.finish();
  const live = panel.draw();
  assert.match(live.text, /#71/, 'the restored task draws from the board');
  assert.ok(live.has('complete-wr-old') && !live.has('restore-wr-old'));
  assert.equal(panel.view.detail, null);
  assert.equal(served.details.length, 7, 'a restored task is not read again');
});

test('a failed archived read says so, waits for Retry and leaves Restore usable', async (t) => {
  const served = factory(t);
  served.detailStatus = 503;
  const tab = open({ endpoint: 'http://127.0.0.1:4024', job: 'wr-old' });
  await tab.finish();
  tab.draw();
  await tab.finish();
  for (let i = 0; i < 3; i++) { tab.draw(); await tab.finish(); }
  const failed = tab.draw();
  assert.match(failed.text, /Couldn't load the packages\. sympp answered 503/);
  assert.ok(failed.has('restore-wr-old'));
  assert.equal(served.details.length, 1, 'redrawing does not repeat the failed read');

  // The board already says a studio's package ended, so its studio needs no other read.
  const studio = open({ endpoint: 'http://127.0.0.1:4024', studio: { job: 'wr-old', pkg: 'p-wr-old' } });
  await studio.finish();
  assert.match(studio.draw().text, /Opening the studio/);
  await studio.finish();
  assert.equal(served.details.length, 1);

  served.detailStatus = 200;
  failed.click('retry-detail-wr-old');
  assert.match(tab.draw().text, /Loading packages/);
  await tab.finish();
  const loaded = tab.draw().text;
  assert.match(loaded, /#71/);
  assert.doesNotMatch(loaded, /Couldn't/);
});

test('a studio places its local worker and opens its published web preview without running anything from its folder', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => response(url));
  t.after(() => { useHost({}); setShared('sympp.studios', null); setShared('workspace.tab_marks', null); });
  const commands = [], executed = [], opened = [];
  const worker = { address: 't8', state: 'live', cwd: '/work/web', foreground: { cwd: '/work/web' }, labels: {} };
  const host = {
    focused: { tab: 'tab-ui' },
    spaces: [{ id: 's-web', name: 'web', folder: '/work/web', tabs: [{ id: 'tab-ui', named: true }] }],
    panes: [{ tab: 'tab-ui', pane: 1, mod: 'sympp' }],
    terminals: [worker],
    run: (...command) => commands.push(command),
    async exec(...args) { executed.push(args); return { code: 0, stdout: '', stderr: '' }; },
  };
  useHost(host);
  const studio = open({ endpoint: 'http://127.0.0.1:4025', hosts: { local: { node: 'node', helper: 'sympp-herdr.js' } }, studio: { job: 'wr-pr', pkg: 'wp-build' } });
  studio.view.coreName = 'box';
  studio.cx.open_url = (url) => opened.push(url);
  await studio.finish();

  assert.match(studio.draw().text, /Stage board\nWorker · Live\nThe agent hasn't published a preview yet/);
  await studio.finish();
  assert.deepEqual(commands.splice(0), [['pane.focus', { pane: 1 }], ['terminal.keep', { terminal: 't8', place: 'right' }]]);

  host.panes = [...host.panes, { tab: 'tab-ui', pane: 2, terminal: 't8' }];
  studio.draw();
  await studio.finish();
  assert.deepEqual(commands.splice(0), [['pane.focus', { pane: 1 }], ['pane.swap', { direction: 'right' }], ['pane.focus', { pane: 2 }]]);

  worker.labels['sympp.preview_url'] = 'https://preview.example.test/panel';
  const card = studio.draw();
  assert.match(card.text, /https:\/\/preview\.example\.test\/panel/);
  assert.deepEqual(opened, [], 'the preview waits for the person');
  card.click('studio-open');
  assert.deepEqual(opened, ['https://preview.example.test/panel']);
  studio.view.retry(studio.cx);
  await studio.finish();
  assert.deepEqual([commands, executed], [[], []]);
});

test("the panel keeps a Claude chief's process-file conversation only for that process", async (t) => {
  const launched = '11111111-1111-4111-8111-111111111111';
  const current = '22222222-2222-4222-8222-222222222222';
  const chief = { address: 'jj/t5', state: 'live', program: { key: 'claude', agent: true },
    foreground: { pid: 40, cwd: '/work', argv: ['claude', '--resume', launched] } };
  const reads = [];
  const topic = 'kraken';
  const sessions = 'sympp.chief.sessions';
  const record = () => shared(sessions)[topic];
  setShared('desk.topics', { groups: [{ id: topic, name: 'Kraken' }] });
  setShared(sessions, { [topic]: { terminal: 'jj/t5', agent: 'claude', session: launched, cwd: '/work', pid: 40 } });
  t.after(() => {
    useHost({});
    setShared(sessions, null);
    setShared('desk.topics', null);
  });
  useHost({ terminals: [chief], async exec(command, args, options) {
    reads.push([command, args.at(-1), options.on]);
    return { code: 0, stdout: JSON.stringify({ pid: 40, sessionId: current }) };
  } });
  const view = new BoardView();
  view.role = 'panel';
  view.net = { data: null };
  const now = Date.now();
  view.shareChiefs(now);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(record().session, current);
  view.shareChiefs(now);
  assert.equal(record().session, current, 'another snapshot still has the old launch arguments');

  chief.foreground = { ...chief.foreground, pid: 41, argv: ['claude'] };
  view.shareChiefs(now);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(record().pid, 41);
  assert.equal(record().session, null, 'the replacement inherits neither the saved session nor the stale file');
  assert.deepEqual(reads, [['sh', 'sessions/40.json', 'jj'], ['sh', 'sessions/41.json', 'jj']]);
});

test('projecting a pending delete reuses the right jobs and a refusal restores the shared board', async (t) => {
  const payload = boardPayload();
  const post = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url, options) => options.method === 'POST'
    ? post.promise : { ...response(url), json: async () => payload });
  const panel = open({ endpoint: 'http://127.0.0.1:40173', role: 'panel' });
  await panel.finish();
  const before = panel.view.net.data;
  const deleting = panel.view.send('/api/v1/sympp/herdr/work-requests/wr-pr/delete', {}, panel.cx);
  assert.equal(panel.view.net.data.jobs[0], before.jobs[1]);
  assert.equal(before.jobs[0].id, 'wr-pr');
  post.resolve({ ok: false, status: 409, json: async () => ({ error: { message: 'Still open.' } }) });
  await assert.rejects(deleting);
  assert.equal(panel.view.net.data, before);
  assert.deepEqual(payload, boardPayload());
});
