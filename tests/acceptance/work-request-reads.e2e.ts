import { expect } from 'e2e';
import { contract, type Client, unknownRequest } from '../support/factory.js';
import { close, head, pr, prUrl, sync, test } from '../support/delivery.js';
import { DatabaseSync } from 'node:sqlite';

const pageLimit = 17_500;

async function read(client: Client, work_request_id: string, view: string, args: object = {}) {
  const response = await client.tool('read_work_request', { work_request_id, view, ...args });
  expect(response.error).toBeUndefined();
  const { structuredContent: payload, content } = response.result;
  expect(content).toHaveLength(1);
  const text: string = content[0].text;
  const json = JSON.stringify(payload);
  // Direct callers and cells printing structuredContent see compact JSON.
  // A cell selecting the text sees TOON. The MCP envelope isn't printed.
  const sizes = { json: json.length, toon: text.length };
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(pageLimit);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(pageLimit);
  return { payload, sizes, text };
}

test('oversize package contracts and live lists continue within the budget', async ({ delivery: { factory } }) => {
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Bounded continuations');
  const goal = 'Ship the scoped change. Trace \u00e9vidence, verify inputs, and keep the worker’s handoff intact.\n'.repeat(350).trim();
  const packages = Array.from({ length: 115 }, (_, i) => ({
    op: 'add_package', key: `service-${i}`, ...contract(`Verify service ${i + 1}`, i === 0 ? { goal } : {}),
  }));
  const edges = packages.slice(1).map(({ key }, i) => ({
    op: 'set_dependency', from: key, to: packages[i].key, reason: 'handoff data', blocked_step: 'Verification',
  }));
  const { applied } = await orchestrator.call('edit_plan', { ops: [...packages, ...edges] });
  const ids: string[] = applied.slice(0, packages.length).map((op: any) => op.work_package_id);
  const args = { work_package_id: ids[0] };
  let page = await read(orchestrator, request, 'package', args);
  expect(page.payload.next_cursor).toBeTruthy();
  const chunks = [page.payload.chunk];
  await orchestrator.reject('read_work_request', { work_request_id: request, view: 'package', work_package_id: ids[1], cursor: page.payload.next_cursor }, 'invalid_cursor');
  for (let i = 0; i < 5 && page.payload.next_cursor; i++) {
    page = await read(orchestrator, request, 'package', { ...args, cursor: page.payload.next_cursor });
    chunks.push(page.payload.chunk);
  }
  expect(page.payload.next_cursor).toBeUndefined();
  expect(JSON.parse(chunks.join('')).work_package).toMatchObject({ id: ids[0], goal, revision: 1 });

  await close(orchestrator, ids[0]);
  const ready = await read(orchestrator, request, 'board');
  expect(ready.payload.delivery_board.work_packages[0]).toMatchObject({ id: ids[1], next_action: 'dispatch_work_package' });
  await orchestrator.call('dispatch_work_package', { work_package_id: ids[1] });

  for (const view of ['overview', 'plan', 'board']) {
    const blockers = [];
    const all = [];
    const links = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const { payload } = await read(orchestrator, request, view, { cursor });
      const rows = (payload.plan ?? payload.delivery_board ?? payload).work_packages;
      all.push(...rows.map((row: any) => row.id));
      links.push(...(payload.plan?.dependencies ?? []));
      blockers.push(...(payload.delivery_board?.blockers ?? []));
      cursor = payload.next_cursor;
      if (i === 0) expect(cursor).toBeTruthy();
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(all).toEqual(ids.slice(1));
    if (view === 'board') expect(blockers.map((b) => [b.work_package_id, b.target.id, b.state]))
      .toEqual(ids.slice(2).map((id, index) => [id, ids[index + 1], 'waiting']));
    if (view === 'plan') expect(links.map((edge: any) => [edge.from, edge.to]).sort())
      .toEqual(ids.slice(1).map((id, index) => [id, ids[index]]).sort());
  }
});

test('merge guidance follows current conflicts across sweeps and manual sync without reopening qualified work', async ({ watched: { factory, provider } }) => {
  const owner = await factory.client();
  const request = await owner.request('Integrate a change');
  const [wp] = await owner.addPackages([contract('Endpoint', { branch_pattern: 'feature/delivery-804' })]);
  await owner.call('dispatch_work_package', { work_package_id: wp });
  const publish = (mergeable: string, mergeStateStatus: string, sha = head('a')) => provider.set(804, pr(804, sha, { mergeable, mergeStateStatus }));
  const overview = async () => (await read(owner, request, 'overview')).payload.work_request;
  const guidance = async (conflict: boolean) => {
    const calls = () => [provider.graphql.length, provider.rest.length, provider.calls.length];
    const before = calls();
    const next_action = conflict ? 'resolve_merge_conflict' : 'merge_pr';
    expect(await overview()).toMatchObject({ next_action, next_actor: owner.address });
    expect((await owner.board()).work_packages[0]).toMatchObject({
      status: 'ready', next_action, next_actor: 'orchestrator',
      merge_eligibility: { eligible: !conflict, next_action, reason_codes: conflict ? ['merge_conflict'] : [] },
    });
    expect(calls()).toEqual(before);
  };
  publish('MERGEABLE', 'CLEAN');
  await factory.tick('sweep');
  await guidance(false);
  publish('CONFLICTING', 'UNKNOWN');
  await factory.tick('sweep');
  await guidance(true);
  const chief = await factory.client('chief', { 'sympp.role': 'chief' });
  await chief.call('set_report', { work_request_id: request, parking: { hold: 'Wait for sign-off.' } });
  expect((await overview()).next_action).toBe('wait');
  await chief.call('set_report', { work_request_id: request, parking: null });
  publish('MERGEABLE', 'BEHIND');
  await sync(owner, wp, 804, head('a'));
  await guidance(false);
  // The next sweep sees the same conflict as the last sweep, across a manual sync.
  publish('CONFLICTING', 'UNKNOWN');
  await factory.tick('sweep');
  await guidance(true);
  publish('UNKNOWN', 'UNKNOWN');
  await factory.tick('sweep');
  await guidance(false);
  publish('UNKNOWN', 'DIRTY');
  await sync(owner, wp, 804, head('a'));
  await guidance(true);
  await factory.tick('sweep');
  await guidance(true);
  publish('MERGEABLE', 'CLEAN', head('b'));
  await factory.tick('sweep');
  await guidance(false);
  publish('UNKNOWN', 'DIRTY', head('b'));
  await factory.tick('sweep');
  await guidance(true);
  publish('CONFLICTING', 'UNKNOWN', head('b'));
  await sync(owner, wp, 804, head('b'));
  await guidance(true);
});

test('overview distinguishes gated steps from independent work after dispatch', async ({ watched: { factory, provider } }) => {
  const owner = await factory.client();
  const request = await owner.request('Client rollout');
  const [original, api, client, docs, audit, independent] = await owner.addPackages([
    contract('Legacy endpoint'), contract('Endpoint'), contract('Client'), contract('Examples'), contract('Audit'), contract('Cleanup'),
  ]);
  for (const [index, work_package_id] of [client, docs, audit, independent].entries()) {
    await owner.call('dispatch_work_package', { work_package_id });
    provider.terminal({ address: `w${index}`, state: 'live', status: index === 1 ? 'working' : 'idle',
      labels: { 'sympp.role': 'worker', 'sympp.work_package_id': work_package_id } });
  }
  await factory.tick('terminals');
  await owner.call('edit_plan', { ops: [client, docs].map((from) => ({
    op: 'set_dependency', from, to: original, blocked_step: 'Live verification', reason: 'the new endpoint',
  })) });
  await close(owner, original, 'superseded', { successor_work_package_id: api, rationale: 'Use the shared endpoint.' });
  const target = unknownRequest('audit-input');
  await owner.call('set_blocker', { work_package_id: audit, target, active: true, blocked_step: 'Sign-off', summary: 'the audit report' });
  provider.set(803, pr(803, head('c')));
  await sync(owner, client, 803, head('c'));

  const catalog = await owner.rpc('tools/list');
  const reader = catalog.result.tools.find((tool: any) => tool.name === 'read_work_request');
  const views = reader.inputSchema.properties.view.enum;
  const { error } = await owner.tool('read_work_request', { work_request_id: request, view: 'packages' });
  expect(error).toMatchObject({
    code: -32602,
    message: `Invalid params: choose a view from ${views.join(', ')}.`,
    data: {
      code: 'invalid_view', next_action: 'fix_arguments',
      validation_errors: [{ field: 'view', reason: 'invalid_value', allowed_values: views }],
    },
  });

  const overview = async () => (await read(owner, request, 'overview')).payload;
  const before = await overview();
  expect(before.next_cursor).toBeUndefined();
  const wait = { status: 'dispatched', next_actor: 'worker', next_action: 'wait', waiting_for: [api],
    waiting_reason: expect.stringMatching(/Live verification.*new endpoint/) };
  expect(before.work_packages).toMatchObject([
    { id: api, next_action: 'dispatch_work_package' },
    { id: client, ...wait, pr_url: prUrl(803) },
    { id: docs, ...wait },
    { id: audit, waiting_for: [target.id], unknown: true, waiting_reason: expect.stringMatching(/Sign-off.*audit report/) },
    { id: independent, next_action: 'wait' },
  ]);
  expect(before.work_packages[4].waiting_for).toBeUndefined();
  expect((await owner.board()).work_packages.find((entry: any) => entry.id === client).waiting_for).toEqual([api]);

  await close(owner, api);
  await owner.call('set_blocker', { work_package_id: audit, target, active: false, summary: 'Report received.' });
  await sync(owner, client, 803, head('c'));
  const after = await overview();
  expect(after.work_packages[0]).toMatchObject({ id: client, status: 'ready', next_action: 'merge_pr' });
  expect(after.work_packages[1]).toMatchObject({ id: docs, status: 'dispatched', next_action: 'wait' });
  expect(after.work_packages.some((entry: any) => entry.waiting_for || entry.waiting_reason)).toBe(false);
});

test('the owner and chief see the costliest sole prerequisite across the whole request', async ({ delivery: { factory, provider, restart } }) => {
  const author = await factory.client();
  const id = await author.request('Downstream waits');
  const [delivered, original] = await author.addPackages([contract('Already delivered'), contract('Retired interface')]);
  await close(author, original, 'superseded', { successor_work_package_id: delivered, rationale: 'Use the shared base interface.' });
  await close(author, delivered);
  const [api, other, ...clients] = await author.addPackages([
    contract('API', { branch_pattern: 'feature/delivery-801' }),
    contract('Other'),
    ...Array.from({ length: 9 }, (_, i) => contract(`Client ${i}`)),
  ]);
  const depend = (from: string, to: string, reason: string) => ({ op: 'set_dependency', from, to, reason, blocked_step: 'Generate client bindings' });
  await author.call('edit_plan', { ops: [
    ...clients.slice(0, 7).map((client) => depend(client, api, 'API schema')),
    ...clients.slice(4).map((client) => depend(client, other, 'Shared type definitions')),
    depend(clients[0], delivered, 'Base interface'),
    depend(clients[2], original, 'Original interface'),
  ] });
  for (const work_package_id of [api, other]) await author.call('dispatch_work_package', { work_package_id });
  provider.set(801, pr(801, head('a')));
  await sync(author, api, 801, head('a'));
  expect((await read(author, id, 'overview')).payload.note).toBeUndefined();

  // Two older waits cost six task-hours. Seven packages depend on the API,
  // but only four could start if it delivered. Age only the stopped candidate.
  await factory.stop();
  const db = new DatabaseSync(factory.database);
  try {
    db.exec(`UPDATE sympp_work_packages SET inserted_at = datetime('now', '-4 hours');
      UPDATE sympp_work_package_deliveries SET recorded_at = datetime('now', '-4 hours');
      UPDATE sympp_product_tree_dependency_edges SET updated_at = datetime('now', '-4 hours');`);
    db.prepare("UPDATE sympp_work_packages SET dispatched_at = datetime('now', '-2 hours') WHERE id = ?").run(api);
    db.prepare("UPDATE sympp_work_packages SET dispatched_at = datetime('now', '-3 hours') WHERE id = ?").run(other);
  } finally { db.close(); }
  const recovered = await restart();
  const owner = await recovered.client(author.terminal);
  owner.workRequest = id;
  const chief = await recovered.client(undefined, { 'sympp.role': 'chief' });
  await owner.call('set_report', { brief: 'Still progressing.' });
  await owner.call('dispatch_work_package', { work_package_id: api, review_mode: 'fast' });
  provider.set(801, pr(801, head('b')));
  await sync(owner, api, 801, head('b'));
  await owner.addPackages([contract('Unrelated work')]);
  await owner.call('edit_plan', { ops: [
    { op: 'update_package', work_package_id: clients[1], expected_revision: 1, patch: { group: 'Clients' } },
    { op: 'remove_dependency', from: clients[0], to: delivered },
    depend(clients[3], api, 'Updated description of the same API schema'),
  ] });
  await chief.call('ask', { work_request_id: id, question: 'Which update cadence do you prefer?' });
  const { payload, text } = await read(owner, id, 'overview');
  expect(payload.note).toContain(api);
  expect(payload.note).toContain('4 planned packages');
  expect(payload.note).toContain('8 estimated task-hours');
  expect(text).toContain(payload.note);
  expect(payload.work_packages[0].id).toBe(api);
  const board = await read(chief, id, 'board');
  expect(board.payload.note).toBe(payload.note);
  expect(board.text).toContain(payload.note);
  expect(board.payload.delivery_board.work_packages[0].head_sha).toBe(head('b'));
  expect((await read(await recovered.client(), id, 'overview')).payload.note).toBeUndefined();
  expect((await read(owner, id, 'plan')).payload.note).toBeUndefined();

  // Removing the other prerequisite does not backdate the newly unblocked wait.
  await owner.call('edit_plan', { ops: [{ op: 'remove_dependency', from: clients[4], to: other }] });
  expect((await read(owner, id, 'overview')).payload.note).toContain('8 estimated task-hours');
  provider.set(801, pr(801, head('b'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('c') } }));
  await sync(owner, api, 801, head('b'));
  const next = await read(owner, id, 'overview');
  expect(next.payload.note).toContain(other);
  expect(next.payload.note).toContain('6 estimated task-hours');
  await chief.call('set_report', { work_request_id: id, parking: { hold: 'Wait for sign-off.' } });
  expect((await read(owner, id, 'board')).payload.note).toBeUndefined();
  await chief.call('set_report', { work_request_id: id, parking: null });
  expect((await read(chief, id, 'overview')).payload.note).toBeUndefined();
});
