import { expect } from 'e2e';
import { contract, type Client } from '../support/factory.js';
import { test } from '../support/delivery.js';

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

  for (const view of ['overview', 'plan', 'board']) {
    const all = [];
    const links = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const { payload } = await read(orchestrator, request, view, { cursor });
      const rows = (payload.plan ?? payload.delivery_board ?? payload).work_packages;
      all.push(...rows.map((row: any) => row.id));
      links.push(...(payload.plan?.dependencies ?? []));
      cursor = payload.next_cursor;
      if (i === 0) expect(cursor).toBeTruthy();
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(all).toEqual(ids);
    if (view === 'plan') expect(links.map((edge: any) => [edge.from, edge.to]).sort())
      .toEqual(ids.slice(1).map((id, index) => [id, ids[index]]).sort());
  }
});
