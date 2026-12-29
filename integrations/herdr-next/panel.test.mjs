import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardPayload, NOW } from './fixture.mjs';
import { withCurrentLanes } from './mods/sympp/model.js';

// Run the view's real init, timer and read paths without the native renderer.
const hostModules = {
  'gpui-kit': 'export class View {} export const div = null, svg = null, image = null;',
  'gpui-base': `
    export const v_flex = null, h_flex = null, Button = null, Input = null, Textarea = null, TextareaState = null;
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
    export const spaces = () => [], panes = () => host.panes ?? [], terminals = () => host.terminals ?? [];
    export const exec = (...args) => host.exec(...args);
    export const window = () => ({ active: true });
    export const hc = async () => ({ stdout: '{}' });
    export const props = null, theme = null, focused = null, notify = null, run = (...args) => host.run(...args),
      watchFolder = null, closeOverlay = null, openOverlay = null, knownAgents = null,
      machines = null, home = null, readTextFile = null, layout = null, settings = null;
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
  sweep() {}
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
    focus_handle: () => ({ focus() {} }),
    spawn: (task) => tasks.push(call(task, view)),
    notify() {},
  };
  view.init(props, cx);
  return { view, cx, async finish() {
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
