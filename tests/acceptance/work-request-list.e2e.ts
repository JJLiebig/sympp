import { expect } from 'e2e';
import { DatabaseSync } from 'node:sqlite';
import { contract } from '../support/factory.js';
import { test } from '../support/authority.js';

test('repository-filtered pagination reaches the oldest request without losing tied rows', async ({ processes }) => {
  const factory = processes.factory();
  const repo = 'example/client';
  const rows: string[] = [];
  for (const title of ['Oldest', 'Tied one', 'Tied two', 'Newest']) {
    rows.push(await (await factory.client()).request(title, 'main', repo));
  }
  const foreign = await (await factory.client()).request('Foreign repository');
  await factory.stop();
  const db = new DatabaseSync(factory.database);
  try {
    const update = db.prepare('UPDATE sympp_work_requests SET inserted_at = ? WHERE id = ?');
    for (const [index, id] of [...rows, foreign].entries()) {
      const second = index === 2 ? 1 : index;
      expect(update.run(`2026-01-01T00:00:0${second}.000000Z`, id).changes).toBe(1);
    }
  } finally {
    db.close();
  }
  const reader = await processes.factory('reader', { database: factory.database }).client(null);
  const filter = { repo: `https://github.com/${repo}.git`, limit: 2 };
  const first = await reader.call('list_work_requests', filter);
  expect(first.next_cursor).toEqual(expect.any(String));
  const next = await reader.call('list_work_requests', { ...filter, cursor: first.next_cursor });
  const ordered = [rows[3], ...rows.slice(1, 3).sort().reverse(), rows[0]];
  expect(first.work_requests.map((row: any) => row.id)).toEqual(ordered.slice(0, 2));
  expect(next.work_requests.map((row: any) => row.id)).toEqual(ordered.slice(2));
  expect(next.next_cursor).toBeUndefined();
});

test('active list shows reported progress and only current holds', async ({ processes }) => {
  const factory = processes.factory();
  const owner = await factory.client();
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const work_request_id = await owner.request('Reduce checkout latency');
  const [work_package_id] = await owner.addPackages([contract('Reduce query count')]);
  await owner.call('dispatch_work_package', { work_package_id });
  const active = async () => (await chief.call('list_work_requests', { phase: 'active' })).work_requests[0];
  const initial = await active();
  expect(initial.id).toBe(work_request_id);
  expect(initial.brief).toBeUndefined();
  expect(initial.brief_written_at).toBeUndefined();
  await owner.call('set_report', { brief: 'Queries halved. sk-synthetic-progress-token' });
  const { work_request } = await chief.call('read_work_request', { work_request_id });
  const written = work_request.operator_report.brief.written_at;
  expect(written).toEqual(expect.any(String));
  await chief.call('ask', { work_request_id, question: 'Approve rollout?' });
  await chief.call('set_report', { work_request_id, parking: { hold: 'Wait for sign-off.' } });
  const other = await (await factory.client()).request('Plan follow-up');
  await chief.call('set_report', { work_request_id: other, brief: 'Planning.', parking: { hold: 'Wait for budget.' } });
  const mixed = await chief.call('list_work_requests');
  const inactive = mixed.work_requests.find((row: any) => row.id === other);
  expect(inactive.brief).toBeUndefined();
  expect(inactive.brief_written_at).toBeUndefined();
  expect(inactive.hold).toBeUndefined();
  const { result } = await chief.tool('list_work_requests', { phase: 'active' });
  expect(result.structuredContent.work_requests[0]).toMatchObject({
    id: work_request_id, brief: 'Queries halved. [REDACTED]', brief_written_at: written, open_asks: 1, hold: 'Wait for sign-off.',
  });
  expect(result.content[0].text).toContain('Queries halved.');
  expect(result.content[0].text).toContain('Wait for sign-off.');
  expect(JSON.stringify(result)).not.toContain('sk-synthetic-progress-token');
  await chief.call('set_report', { work_request_id, parking: null });
  const resumed = await active();
  expect(resumed.hold).toBeUndefined();
  expect(resumed.brief_written_at).toBe(written);
});
