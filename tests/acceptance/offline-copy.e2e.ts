import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'e2e';
import { parseBoard } from '../../integrations/herdr-next/mods/sympp/model.js';
import { blood } from '../support/backend.js';
import { Client, contract } from '../support/factory.js';
import { test } from '../support/offline-copy.js';
import { requestPath } from '../support/retention-history.js';

// A separate required hosted job selects this journey; no platform skips count as proof.
if (process.env.SYMPP_OFFLINE_ACCEPTANCE === '1') {
  test('an online candidate can be copied and refreshed only explicitly into an offline viewer', async ({ copy }) => {
    const source = copy.start('online-home');
    const orchestrator = await source.client();
    const request = await orchestrator.request('Synthetic online snapshot');
    const [wp] = (await orchestrator.addPackages([contract('Persisted snapshot package')]));
    const before = await orchestrator.readPackage(request, wp);
    const sourceBoard = await orchestrator.raw(null, {}, 'GET', '/api/v1/sympp/herdr/dashboard');
    expect(sourceBoard.status).toBe(200);
    expect(sourceBoard.body.runtime).toEqual({ offline: false, repos_root: null });
    const sourceBytes = await readFile(source.database);
    const walBytes = await readFile(source.database + '-wal');
    expect((await copy.snapshot(source)).code).toBe(0);
    expect((await readFile(source.database)).equals(sourceBytes)).toBe(true);
    expect((await readFile(source.database + '-wal')).equals(walBytes)).toBe(true);
    expect((await copy.command(['verify', copy.database])).code).toBe(0);
    expect((await copy.command(['verify', source.database, '--live'])).code).toBe(0);
    expect((await copy.command(['verify', copy.database, '--live'])).code).toBe(1);
    const initialCopy = await readFile(copy.database);
    const refused = await copy.snapshot(source);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('already exists');
    expect((await readFile(copy.database)).equals(initialCopy)).toBe(true);

    const offline = copy.start('viewer-profile', true);
    const viewer = new Client(await offline.endpoint, offline.receipt);
    const busy = await copy.snapshot(source, true);
    expect(busy.code).toBe(1);
    expect(busy.stderr).toContain('stopped, marked snapshot');
    const browserBoard = await viewer.inspect('/api/v1/sympp/operator/dashboard/hydrated');
    const nativeBoard = await viewer.raw(null, {}, 'GET', '/api/v1/sympp/herdr/dashboard');
    expect(nativeBoard.status).toBe(200);
    expect(nativeBoard.body.runtime).toEqual({ offline: true, repos_root: null });
    // The native board adds the person's asks to the browser board's canonical content.
    const shared = nativeBoard.body.work_request_details.map(({ asks: _asks, ...detail }: any) => detail);
    expect(parseBoard({ ...nativeBoard.body, generated_at: browserBoard.generated_at, work_request_details: shared }))
      .toEqual(parseBoard(browserBoard));
    const copiedRequest = nativeBoard.body.work_request_details.find((entry: any) => entry.work_request.id === request);
    expect(copiedRequest.work_request.worked_on).toMatchObject({ address: orchestrator.address, liveness: 'unknown' });
    expect(copiedRequest.work_packages.map((entry: any) => entry.id)).toContain(wp);
    const hydrated = JSON.stringify(browserBoard);
    expect(hydrated).toContain('Synthetic online snapshot');
    expect(hydrated).toContain('Persisted snapshot package');
    for (const route of ['/mcp', '/mcp/client-lease']) {
      expect((await viewer.raw({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, {}, 'POST', route)).status).toBe(403);
    }
    for (const action of ['complete', 'archive', 'delete']) {
      expect((await viewer.operator(`${requestPath(request)}/${action}`, {})).status).toBe(200);
    }
    const edited = await viewer.inspect('/api/v1/sympp/operator/dashboard/hydrated');
    expect(JSON.stringify(edited)).not.toContain('Synthetic online snapshot');
    expect(await orchestrator.readPackage(request, wp)).toEqual(before);
    if (blood) {
      const exited = once(offline.process, 'exit');
      offline.process.kill('SIGINT');
      await exited;
    } else {
      await offline.stop();
    }

    await orchestrator.call('record_decision', { work_request_id: request, decision: 'Only the explicit refresh sees this', rationale: 'Offline copy', scope_impact: 'None', created_by: 'acceptance' });
    await source.stop();
    // Leave the retention data migration pending on the disposable source.
    const previous = new DatabaseSync(source.database);
    try {
      previous.exec(`
        INSERT OR REPLACE INTO sympp_operator_settings (id, work_request_archive_after_days, inserted_at, updated_at)
        VALUES ('local_operator', 14, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        DELETE FROM schema_migrations WHERE version = 20261013120000;
      `);
    } finally { previous.close(); }
    const original = await readFile(source.database);
    expect((await copy.snapshot(source, true)).code).toBe(0);
    expect((await readFile(source.database)).equals(original)).toBe(true);
    const refreshed = new DatabaseSync(copy.database, { readOnly: true });
    try {
      expect(refreshed.prepare("SELECT work_request_archive_after_days FROM sympp_operator_settings WHERE id = 'local_operator'").get())
        .toMatchObject({ work_request_archive_after_days: 3 });
      expect(refreshed.prepare('SELECT decision FROM sympp_work_request_decision_logs WHERE work_request_id = ?').all(request)
        .map(row => row.decision)).toContain('Only the explicit refresh sees this');
    } finally { refreshed.close(); }
    expect((await readdir(copy.home)).some(name => name.startsWith('.offline-snapshot-'))).toBe(false);
    expect(existsSync(copy.commands)).toBe(false);
  });
}
