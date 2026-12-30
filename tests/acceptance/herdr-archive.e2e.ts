import { expect } from 'e2e';
import { test } from '../support/delivery.js';
import { contract } from '../support/factory.js';
import { githubCheckout } from '../support/worktree-git.js';

test('Herdr can open and restore an archived summary while current work keeps its full detail', async ({ watched: { factory, provider, root } }) => {
  const owner = await factory.client();
  const archived = await owner.request('Previous rollout');
  const packages = await owner.addPackages([contract('Retired step'), contract('Release notes')]);
  await owner.call('close_work_package', { work_package_id: packages[0], outcome: 'skipped' });
  const decision = await owner.call('record_decision', {
    work_request_id: archived, decision: 'Keep the notes', rationale: 'Audit', scope_impact: 'None', flag: true,
  });
  const path = `/api/v1/sympp/herdr/work-requests/${archived}`;
  const act = async (action: string) => expect((await owner.raw({}, {}, 'POST', `${path}/${action}`)).status).toBe(200);
  await act('complete');
  await act('archive');

  const live = await owner.request('Current rollout');
  await owner.addPackages([contract('Deploy')]);
  const chief = await factory.client('chief', { 'sympp.role': 'chief' });
  const { ask } = await chief.call('ask', { work_request_id: live, question: 'Which region first?' });
  const { dir } = await githubCheckout(root, 'rollout', 'feature/rollout');
  provider.terminal({ address: 'child', cwd: dir, parent: owner.terminal!, title: 'Check regions', state: 'live' });
  await factory.tick('terminals');
  await factory.tick('sweep');

  const endpoint = await factory.endpoint;
  const summary = '?archived=summary';
  const read = (query: string, tag?: string) => fetch(new URL('/api/v1/sympp/herdr/dashboard' + query, endpoint), {
    headers: tag ? { 'if-none-match': tag } : {},
  });
  const board = async (query: string, tag?: string) => {
    const response = await read(query, tag);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.etag).toBeTruthy();
    expect(body.etag).toBe(response.headers.get('etag'));
    return body;
  };
  const full = await board('');
  const compact = await board(summary, full.etag);
  expect(compact.etag).not.toBe(full.etag);
  expect((await board('', compact.etag)).etag).toBe(full.etag);
  for (const [query, tag] of [['', full.etag], ['?archived=other', full.etag], [summary, compact.etag]]) {
    const unchanged = await read(query, tag);
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe('');
  }

  expect(full.cards).toMatchObject([{ title: 'Check regions' }]);
  expect(compact.cards).toEqual(full.cards);
  expect(compact.runtime).toEqual(full.runtime);
  const find = (board: any, id: string) => board.work_request_details.find((row: any) => row.work_request.id === id);
  const previous = find(full, archived);
  const revision = find(compact, archived).detail_revision;
  expect(revision).toBeTruthy();
  expect(previous.product_tree.execution_graph).toBeTruthy();
  expect(previous.decisions_to_review).toEqual([]);
  expect(find(compact, live).asks).toMatchObject([{ id: ask.id }]);
  const fields = ['id', 'title', 'repo', 'repo_display', 'sequence', 'group', 'status', 'dispatched_at', 'inserted_at', 'delivery'];
  expect(compact.work_request_details).toEqual(full.work_request_details.map((row: any) => row !== previous ? row : {
    work_request: row.work_request, asks: row.asks, decisions_to_review: row.decisions_to_review,
    archived_summary: true, detail_revision: revision,
    work_packages: row.work_packages.map((pkg: any) =>
      Object.fromEntries(Object.entries(pkg).filter(([key, value]) => fields.includes(key) && value != null))),
  }));

  const detail = await owner.inspect(path);
  expect(detail.product_tree.execution_graph).toBeTruthy();
  expect(detail.work_packages.map((pkg: any) => pkg.id)).toEqual(packages);
  await owner.request('Unrelated work');
  expect(find(await board(summary, compact.etag), archived).detail_revision).toBe(revision);
  await act('restore');
  const restored = await board(summary, compact.etag);
  expect(find(restored, archived).product_tree.execution_graph).toBeTruthy();
  expect(find(restored, archived).decisions_to_review).toMatchObject([{ id: decision.decision_log_entry.id }]);
  expect(restored.work_request_details).toEqual((await board('', full.etag)).work_request_details);
});
