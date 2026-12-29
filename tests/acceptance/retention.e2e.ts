import { expect } from 'e2e';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, packages } from '../support/authority.js';
import { contract } from '../support/factory.js';
import { ageHistory, archives, detail, requestPath, retention, unstarted } from '../support/retention-history.js';

test('retention archives never-started and done goals without losing history or active work', async ({ processes }) => {
  let factory = processes.factory();
  let client = await factory.client();
  const old = await unstarted(client, 'Unstarted old goal');
  const fresh = await unstarted(client, 'Recent goal');
  const active = await client.request('Actually dispatched');
  await packages(client, ['In flight']);
  const done = await unstarted(client, 'Delivered goal');
  await client.operator(`${requestPath(done)}/complete`, {});
  const entry = (await client.call('record_decision', { work_request_id: old, decision: 'Keep history.', rationale: 'Retention', scope_impact: 'None' })).decision_log_entry.id;
  expect((await client.operator(`${requestPath(old)}/archive`, {})).body.error.code).toBe('not_completed');

  await ageHistory(factory, [
    ...[old, active].map((id) => ({ table: 'sympp_work_requests' as const, id, column: 'inserted_at' as const, days: 31 })),
    { table: 'sympp_work_requests', id: done, column: 'operator_completed_at', days: 4 },
  ]);
  factory = processes.factory();
  client = await factory.client();
  // Recent activity must not restart the creation-age clock.
  await client.call('record_decision', { work_request_id: old, decision: 'Recent note.', rationale: 'Retention', scope_impact: 'None' });
  await retention(client);
  const archived = await archives(client);
  expect(archived.map((row: any) => row.id).sort()).toEqual([old, done].sort());
  expect(archived.find((row: any) => row.id === old)).toMatchObject({ archive_reason: 'never_started', completed_at: null });
  expect((await client.operator(`${requestPath(done)}/restore`, {})).status).toBe(200);
  await retention(client);
  expect((await detail(client, done)).completed_at).toBeTruthy();
  expect((await archives(client)).map((row: any) => row.id)).not.toContain(done);
  expect((await client.operator(`${requestPath(done)}/archive`, {})).status).toBe(200);

  await ageHistory(factory, [old, done].map((id) => ({ table: 'sympp_work_requests', id, column: 'archived_at', days: 90 })));
  factory = processes.factory();
  client = await factory.client();
  await retention(client, 60);
  expect((await client.operator(`${requestPath(done)}/restore`, {})).status).toBe(404);
  expect(await client.readDecision(old, entry)).toMatchObject({ decision: 'Keep history.' });
  expect((await client.operator(`${requestPath(old)}/restore`, {})).status).toBe(200);
  await retention(client);
  expect((await archives(client)).map((row: any) => row.id)).not.toContain(old);
  expect((await detail(client, old)).completed_at).toBeNull();

  await ageHistory(factory, [{ table: 'sympp_work_requests', id: old, column: 'restored_at', days: 31 }]);
  factory = processes.factory();
  client = await factory.client();
  await retention(client);
  expect((await archives(client)).map((row: any) => row.id)).toContain(old);
  expect((await client.operator(`${requestPath(old)}/delete`, {})).status).toBe(200);
  expect((await client.operator(`${requestPath(old)}/restore`, {})).status).toBe(404);
  expect((await detail(client, fresh)).id).toBe(fresh);
  expect((await detail(client, active)).phase).toBe('active');
});

test('a missing checkout holds its own archive without blocking other retention', async ({ processes }) => {
  const env = { SYMPP_REPOS_ROOT: processes.root };
  const factory = processes.factory('retention', { env });
  const client = await factory.client();
  const blocked = await client.request('Needs a checkout');
  const [id] = await client.addPackages([contract('Legacy package')]);
  expect((await client.operator(`${requestPath(blocked)}/complete`, {})).status).toBe(200);
  const expired = await unstarted(await factory.client(), 'Expired archive');
  expect((await client.operator(`${requestPath(expired)}/complete`, {})).status).toBe(200);
  expect((await client.operator(`${requestPath(expired)}/archive`, {})).status).toBe(200);

  await ageHistory(factory, [
    { table: 'sympp_work_requests', id: blocked, column: 'operator_completed_at', days: 4 },
    { table: 'sympp_work_requests', id: expired, column: 'archived_at', days: 31 },
  ]);
  const db = new DatabaseSync(factory.database);
  try {
    db.prepare('UPDATE sympp_work_packages SET worktree_path = ? WHERE id = ?')
      .run(join(processes.root, '.worktrees', 'legacy', 'missing'), id);
  } finally { db.close(); }

  const resumed = await processes.factory('retention', { env }).client();
  await retention(resumed);
  expect((await detail(resumed, blocked)).phase).toBe('done');
  await resumed.reject('read_work_request', { work_request_id: expired }, 'not_found');
});

test('superseded scope stays unresolved if its successor never delivers', async ({ processes }) => {
  const client = await processes.factory().client();
  const request = await client.request('Replace scope');
  const [original] = await packages(client, ['Original scope']);
  const [replacement] = await client.addPackages([contract('Replacement scope')]);
  await client.call('close_work_package', { work_package_id: original, outcome: 'superseded', successor_work_package_id: replacement, rationale: 'Replace the original scope.' });
  expect((await detail(client, request)).phase).toBe('planned');
  await client.call('dispatch_work_package', { work_package_id: replacement });
  await client.call('close_work_package', { work_package_id: replacement, outcome: 'abandoned', rationale: 'The successor was dropped too.' });
  expect(await detail(client, request)).toMatchObject({ phase: 'unresolved', completed_at: null });
});
