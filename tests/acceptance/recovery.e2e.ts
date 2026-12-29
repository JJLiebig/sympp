import { expect } from 'e2e';
import { realpath } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { Client, herdr, unknownRequest } from '../support/factory.js';
import { initialize, packages, snapshot, test, tool } from '../support/authority.js';
import { test as coreTest } from '../support/herdr-core.js';
import { repository } from '../support/worktree-git.js';

const description = 'Synthetic acceptance request; no external work is executed.';

test('simultaneous first writes give one terminal ownership and apply only its report', async ({ processes }) => {
  const factory = processes.factory();
  const contenders = await Promise.all([factory.client(), factory.client()]);
  const work_request_id = await contenders[0].request('Contended request');
  const briefs = ['First terminal report', 'Second terminal report'];
  for (const contender of contenders) expect((await contender.call('sympp.health')).caller.owns).toEqual([]);

  const results = await Promise.all(contenders.map((contender, index) =>
    contender.tool('set_report', { work_request_id, brief: briefs[index] })));
  expect(results.filter((result) => result.result && !result.result.isError)).toHaveLength(1);
  const winningIndex = results.findIndex((result) => result.result && !result.result.isError);
  const losingIndex = 1 - winningIndex;
  const winner = contenders[winningIndex];
  const loser = contenders[losingIndex];
  expect(results[winningIndex].result.structuredContent).toMatchObject({ work_request_id, applied: { brief: 'set' } });
  expect(results[losingIndex].error?.data).toMatchObject({ code: 'owned_by_other_terminal', owner: { address: winner.address } });
  expect((await winner.call('sympp.health')).caller.owns.map((entry: any) => entry.work_request_id)).toEqual([work_request_id]);
  expect((await loser.call('sympp.health')).caller.owns).toEqual([]);
  expect((await loser.call('read_work_request', { work_request_id })).work_request.operator_report.brief.text).toBe(briefs[winningIndex]);
});

test('a supported disposable offline snapshot denies MCP and dispatch without changing the source ledger', async ({ processes }) => {
  const source = processes.factory();
  const orchestrator = await source.client();
  const request = await orchestrator.request('Offline denial');
  const [wp] = await packages(orchestrator, ['Snapshot work']);
  await source.stop();
  const database = await snapshot(source);
  const offline = processes.factory('offline', { database, offline: true });
  const client = new Client(await offline.endpoint, offline.receipt);
  for (const payload of [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize },
    { ...tool('set_report', { work_request_id: request, brief: 'Must not write' }), params: { name: 'set_report', arguments: { work_request_id: request, brief: 'Must not write' }, _meta: { herdr: herdr('t-offline') } } },
    tool('record_decision', { work_request_id: request, decision: 'Must not write', rationale: 'Offline', scope_impact: 'None', created_by: 'offline' }),
  ]) {
    const refused = await client.raw(payload);
    expect(refused.status).toBe(403);
    expect(refused.body.error.data.reason).toBe('offline_sandbox');
  }
  const restarted = processes.factory();
  const original = await restarted.client(orchestrator.terminal);
  expect((await original.call('read_work_request', { work_request_id: request })).work_packages[0].status).toBe('dispatched');
  expect((await original.call('read_work_request', { work_request_id: request })).decisions).toEqual([]);
});

test('another live ledger refuses an initialized session and its request', async ({ processes }) => {
  const original = processes.factory();
  const orchestrator = await original.client();
  const request = await orchestrator.request('Durable identity');
  const outsider = processes.factory('foreign-ledger');
  const wrongLedger = orchestrator.reconnect(await outsider.endpoint);
  const denied = await wrongLedger.raw(tool('sympp.health'));
  expect(denied.status).toBe(404);
  expect(denied.body.error.data.reason).toBe('unknown_state_key');
  const fresh = await outsider.client();
  expect(await realpath(outsider.database)).not.toBe(await realpath(original.database));
  await fresh.reject('read_work_request', { work_request_id: request }, 'not_found');
});

test('failed calls are counted durably by tool and reason, never with their arguments', async ({ processes }) => {
  const factory = processes.factory();
  const client = await factory.client();
  const secret = 'Bearer synthetic-diagnostic-secret';
  const denied = await client.raw(tool('set_blocker', { nested: { authorization: secret }, [secret]: secret }));
  expect(denied.body.error.data).toMatchObject({ code: 'read_only_outside_herdr', state: null });
  expect(typeof denied.body.error.data.message).toBe('string');
  expect(typeof denied.body.error.data.next_action).toBe('string');
  expect(JSON.stringify(denied.body)).not.toContain('synthetic-diagnostic-secret');
  expect((await client.raw(tool(`missing-${secret}`, {}))).body.error.data.code).toBe('method_not_found');
  const summary = await client.call('summarize_failed_mcp_calls');
  expect(summary.total).toBe(2);
  expect(summary.failures.map(({ tool: name, reason, layer, count }: any) => ({ tool: name, reason, layer, count }))
    .sort((a: any, b: any) => a.tool.localeCompare(b.tool))).toEqual([
    { tool: 'set_blocker', reason: 'read_only_outside_herdr', layer: 'tool', count: 1 },
    { tool: 'unknown', reason: 'method_not_found', layer: 'tool', count: 1 },
  ]);
  expect(JSON.stringify(summary)).not.toContain('synthetic-diagnostic-secret');
  expect((await client.call('summarize_failed_mcp_calls', { tool: 'set_blocker' })).total).toBe(1);
});

test('STDIO protocol errors and batches cannot smuggle identity across requests', async ({ processes }) => {
  const factory = processes.factory();
  const orchestrator = await factory.client();
  const request = await orchestrator.request('Batch authority');
  const [first] = await packages(orchestrator, ['First batch package']);
  const candidate = processes.stdio('protocol', { database: factory.database });
  expect((await candidate.rawRequest('tools/list')).error.data.reason).toBe('server_not_initialized');
  expect((await candidate.rawRequest('initialize')).error.data.reason).toBe('missing_protocol_version');
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize };
  expect((await candidate.rawPayload([init], null)).error.data.reason).toBe('initialize_must_be_standalone');
  await candidate.request('initialize', initialize);
  expect((await candidate.rawRequest('initialize', initialize)).error.data.reason).toBe('already_initialized');
  const batchTool = (id: number, name: string, args: object = {}, meta?: object) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
  const owner = { herdr: herdr(orchestrator.terminal!) };
  const blocker = (key: string) => ({ work_package_id: first, target: unknownRequest(key), active: true, summary: key, blocked_step: 'Import' });
  // Each request carries its own identity: a batch cannot lend one request's terminal to another.
  const denied = await candidate.rawPayload([
    [{ jsonrpc: '2.0', id: 920, method: 'tools/list' }],
    batchTool(921, 'set_blocker', blocker('batch-before')),
    batchTool(922, 'set_blocker', blocker('batch-other'), { herdr: herdr('t-batch-other') }),
    batchTool(923, 'set_blocker', blocker('batch-owner'), owner),
    batchTool(924, 'set_blocker', blocker('batch-after')),
    batchTool(925, 'read_work_request', { work_request_id: 'foreign' }),
  ]);
  expect(denied[0].error.data.reason).toBe('request_must_be_object');
  expect(denied[1].error.data.code).toBe('read_only_outside_herdr');
  expect(denied[2].error.data.code).toBe('owned_by_other_terminal');
  expect(denied[3].result.structuredContent.blocker.summary).toContain('batch-owner');
  expect(denied[4].error.data.code).toBe('read_only_outside_herdr');
  expect(denied[5].error.data.code).toBe('not_found');
  const summaries = (await orchestrator.inspect(`/api/v1/sympp/operator/work-packages/${first}`)).progress.map((entry: any) => entry.summary).join(' ');
  expect(summaries).toContain('batch-owner');
  for (const key of ['batch-before', 'batch-other', 'batch-after']) expect(summaries).not.toContain(key);
  // A following response is the barrier: blank/CRLF lines and notifications
  // must neither emit replies nor stop processing the stream.
  const before = candidate.protocolLineCount;
  candidate.process.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }) + '\n');
  candidate.process.stdin.write('\r\n' + JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/cancelled' }]) + '\r\n');
  await candidate.request('tools/list');
  expect(candidate.protocolLineCount).toBe(before + 1);
});

test('HTTP client leases preserve local request boundaries and a clean detach ends that terminal\'s ownership', async ({ processes }) => {
  const factory = processes.factory();
  const endpoint = await factory.endpoint;
  const client = new Client(endpoint, factory.receipt);
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize };
  expect((await client.raw(tool('sympp.health'))).body.error.data.reason).toBe('missing_session_id');
  expect((await client.raw([init])).body.error.data.reason).toBe('batch_not_supported');
  for (const [headers, reason] of [[{ origin: 'https://example.invalid' }, 'origin_not_allowed'], [{ 'x-forwarded-for': '127.0.0.1' }, 'local_only']] as const) {
    const refused = await client.raw(init, headers);
    expect(refused.status).toBe(403);
    expect(refused.body.error.data.reason).toBe(reason);
  }
  const initialized = await client.raw(init, { origin: new URL(endpoint).origin });
  expect(initialized.status).toBe(200);
  expect(initialized.sessionId).toBeTruthy();
  expect((await client.rpc('initialize', initialize)).error.data.reason).toBe('already_initialized');
  expect((await client.raw(tool('sympp.health'), { 'mcp-session-id': '__sympp_mcp_current_state__' })).body.error.data.reason).toBe('invalid_session_id');
  const notification = await client.raw({ jsonrpc: '2.0', method: 'notifications/initialized' });
  expect(notification.status).toBe(202);
  expect(notification.body).toBeNull();
  // A bridge names its Herdr terminal; this factory's core cannot see that terminal,
  // so a clean detach ends its ownership while a lapsed heartbeat never would.
  const owner = await factory.client();
  const request = await owner.request('Detached owner');
  await owner.call('set_report', { brief: 'Owned during detach' });
  const terminal = { core_id: 'acceptance-core', terminal_id: owner.terminal };
  const leaseFor = async (action: string) => (await client.raw({ client_id: 'owner-bridge', action, terminal }, {}, 'POST', '/mcp/client-lease')).status;
  expect(await leaseFor('attach')).toBe(200);
  const refusedDetach = await client.raw({ client_id: 'owner-bridge', action: 'detach', terminal }, {
    origin: 'https://example.invalid',
  }, 'POST', '/mcp/client-lease');
  expect(refusedDetach.status).toBe(403);
  expect(refusedDetach.body.error.data.reason).toBe('origin_not_allowed');
  expect(await leaseFor('heartbeat')).toBe(200);
  // A second bridge in the same terminal (another agent session) keeps it attached.
  const second = await client.raw({ client_id: 'owner-second-bridge', action: 'attach', terminal }, {}, 'POST', '/mcp/client-lease');
  expect(second.status).toBe(200);
  const successor = await factory.client();
  await successor.reject('set_report', { work_request_id: request, brief: 'Too early' }, 'owned_by_other_terminal');
  expect(await leaseFor('detach')).toBe(200);
  await successor.reject('set_report', { work_request_id: request, brief: 'Still too early' }, 'owned_by_other_terminal');
  expect((await client.raw({ client_id: 'owner-second-bridge', action: 'detach', terminal }, {}, 'POST', '/mcp/client-lease')).status).toBe(200);
  await successor.call('set_report', { work_request_id: request, brief: 'Taken after a clean detach' });
  await owner.reject('set_report', { work_request_id: request, brief: 'Gone' }, 'owned_by_other_terminal');
});

test('a clean last detach releases ownership when a competing ledger writer finishes after the reply', async ({ processes }) => {
  const factory = processes.factory();
  const owner = await factory.client();
  const successor = await factory.client();
  const work_request_id = await owner.request('Busy detach');
  const terminal = { core_id: 'acceptance-core', terminal_id: owner.terminal };
  const lease = (action: string) => owner.raw({ client_id: 'busy-bridge', action, terminal }, {}, 'POST', '/mcp/client-lease');
  expect((await lease('attach')).status).toBe(200);
  await owner.call('set_report', { brief: 'Owned before exit' });
  await successor.reject('set_report', { work_request_id, brief: 'Too early' }, 'owned_by_other_terminal');

  const writer = new DatabaseSync(factory.database);
  try {
    writer.exec('BEGIN IMMEDIATE');
    const detached = await lease('detach');
    expect(detached.status).toBe(200);
    expect(detached.body.active_client_count).toBe(0);
  } finally {
    writer.close();
  }

  await expect.poll(async () => (await owner.call('sympp.health')).caller.owns).toEqual([]);
  await successor.call('set_report', { work_request_id, brief: 'Taken after exit' });
});


coreTest('ownership follows the factory core: a live owner keeps its request and a successor takes over only once the core reports it finished', async ({ core }) => {
  const owner = await core.client({}, { status: 'idle' });
  const { checkout } = await repository(core.root, 'service');
  const request = await owner.request('Liveness handover', 'beta', checkout);
  await owner.call('set_report', { brief: 'Owned before handover' });
  const successor = await core.client();
  const early = await successor.reject('set_report', { work_request_id: request, brief: 'Too early' }, 'owned_by_other_terminal');
  expect(early.owner).toMatchObject({ address: owner.address, status_state: 'idle' });
  // A clean bridge detach does not end ownership while the core still sees the terminal live.
  const leases = new Client(await core.factory.endpoint, core.factory.receipt);
  const lease = (action: string) => leases.raw({ client_id: 'owner-bridge', action, terminal: { core_id: core.host.id, terminal_id: owner.terminal } }, {}, 'POST', '/mcp/client-lease');
  expect((await lease('attach')).status).toBe(200);
  expect((await lease('detach')).status).toBe(200);
  await successor.reject('set_report', { work_request_id: request, brief: 'Still too early' }, 'owned_by_other_terminal');
  // A terminal the core reports finished cannot write as itself.
  const ghost = await core.client({}, { state: 'finished' });
  await ghost.reject('set_report', { work_request_id: request, brief: 'Ghost' }, 'terminal_not_live');
  // The first owner-gated write takes ownership even when the write itself is invalid.
  const handed = (await owner.call('create_work_request', {
    repo: 'example/service', base_branch: 'beta', title: 'Handed off', description, work_type: 'feature',
  }));
  expect(handed.next_action).toContain('orchestrator');
  const taker = await core.client();
  await taker.reject('set_report', { work_request_id: handed.work_request.id, parking: { reason: '  ' } }, 'invalid_operator_report_parking');
  expect((await successor.reject('set_report', { work_request_id: handed.work_request.id, brief: 'Mine?' }, 'owned_by_other_terminal')).owner.address).toBe(taker.address);
  expect((await taker.call('sympp.health')).caller).toMatchObject({ access: 'write', terminal: taker.address, owns: [{ work_request_id: handed.work_request.id }] });

  // The owner's terminal finishes; after a restart the factory confirms it with its core and hands over.
  core.host.terminals.get(owner.terminal!)!.state = 'finished';
  await core.restart();
  const resumed = await core.factory.client(successor.terminal);
  const lookup = await resumed.rpc('tools/call', {
    name: 'read_work_request', arguments: { work_request_id: request, view: 'request' },
    _meta: { herdr: herdr(successor.terminal!), 'herdr/launch': true },
  });
  expect(lookup.result._meta['herdr/launch'].cwd).toBe(await realpath(checkout));
  await resumed.call('set_report', { work_request_id: request, brief: 'Taken over from a finished owner' });
  expect((await resumed.call('sympp.health')).caller.owns.map((entry: any) => entry.work_request_id)).toEqual([request]);
  // The handed-off request's live owner keeps it across the restart.
  await (await core.factory.client(successor.terminal)).reject('set_report', { work_request_id: handed.work_request.id, brief: 'Not after restart' }, 'owned_by_other_terminal');
});
