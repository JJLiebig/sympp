import { expect } from 'e2e';
import { DatabaseSync } from 'node:sqlite';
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
