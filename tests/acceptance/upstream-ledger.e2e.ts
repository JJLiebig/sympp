import { existsSync } from 'node:fs';
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'e2e';
import { Client } from '../support/factory.js';
import { test } from '../support/upstream-runtime.js';

async function connect(endpoint: string) {
  const client = new Client(`${endpoint}/mcp`);
  await client.rpc('initialize', {
    protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'upstream-acceptance', version: '1' },
  });
  return client;
}

test('a session initialized before the default ledger exists can open it and read the board', async ({ upstream }) => {
  await upstream.start();
  const client = await connect(upstream.endpoint);
  await client.rpc('tools/list');
  expect((await client.call('sympp.health')).ledger.reachable).toBe(false);
  expect((await upstream.request('/mcp/readiness')).body.ledger.reachable).toBe(false);
  const ledger = join(upstream.root, 'home', '.agents', 'splusplus', 'symphony_plus_plus.sqlite3');
  expect(existsSync(ledger)).toBe(false);

  expect((await client.call('list_work_requests')).work_requests).toEqual([]);
  expect(existsSync(ledger)).toBe(true);
  expect((await client.call('sympp.health')).ledger.reachable).toBe(true);
  expect((await upstream.request('/api/v1/sympp/herdr/dashboard')).body.work_request_details).toEqual([]);
});

test('a blocked ledger directory reports storage errors and the same session can retry', async ({ upstream }) => {
  await upstream.start();
  const client = await connect(upstream.endpoint);
  // The candidate uses its working directory as TMPDIR, covering both fallbacks.
  const home = join(upstream.root, 'home', '.agents');
  await writeFile(home, 'blocked');
  await writeFile(join(upstream.root, '.agents'), 'blocked');

  expect(await upstream.request('/api/v1/sympp/herdr/dashboard')).toMatchObject({
    status: 503, body: { error: { code: 'storage_failed' } },
  });
  const call = { jsonrpc: '2.0', id: 17, method: 'tools/call', params: client.toolParams('list_work_requests', {}) };
  expect(await client.raw(call)).toMatchObject({
    status: 503, body: { id: 17, error: { data: { reason: 'ledger_unavailable' } } },
  });

  await unlink(home);
  expect((await client.call('list_work_requests')).work_requests).toEqual([]);
});

test('a fallback session cannot cross to the home ledger when it becomes available', async ({ upstream }) => {
  await upstream.start();
  const home = join(upstream.root, 'home', '.agents');
  await symlink(join(upstream.root, 'unmounted'), home, 'dir');
  const fallback = await connect(upstream.endpoint);
  expect((await fallback.call('list_work_requests')).work_requests).toEqual([]);

  await unlink(home);
  // A writable-looking parent alone does not prove that mkdir will succeed.
  const reconnected = await connect(upstream.endpoint);
  expect((await reconnected.call('sympp.health')).ledger.reachable).toBe(true);
  const directory = join(home, 'splusplus');
  await mkdir(directory, { recursive: true });
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: fallback.toolParams('list_work_requests', {}) };
  expect(await fallback.raw(call)).toMatchObject({
    status: 404, body: { error: { data: { reason: 'unknown_state_key' } } },
  });
  expect(existsSync(join(directory, 'symphony_plus_plus.sqlite3'))).toBe(false);
  const current = await connect(upstream.endpoint);
  expect((await current.call('list_work_requests')).work_requests).toEqual([]);
});
