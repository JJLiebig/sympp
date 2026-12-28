// Browser journeys mount the built UI through a proxy. Also verify that the
// unpacked server itself can supply that board without a checkout or tooling.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const root = resolve(process.argv[2]);
const home = await mkdtemp(join(tmpdir(), 'sympp-release-'));
try {
  const server = spawn(join(root, 'blood/bin/sympp'), ['start'], {
    cwd: home, stdio: ['ignore', 'pipe', 'inherit'], timeout: 30000, killSignal: 'SIGKILL',
    env: {
      HOME: home, PATH: '', SYMPP_DATABASE: join(home, 'fresh.sqlite3'),
      SYMPP_LOGS_ROOT: join(home, 'logs'), SYMPP_BACKEND_PORT: '0', SYMPP_OPEN_DASHBOARD: '0',
      SYMPP_RUNTIME_ARTIFACT: '1', SYMPP_RUNTIME_ARTIFACT_ACKNOWLEDGED: '1',
    },
  });
  const exited = once(server, 'exit');
  try {
    const lines = createInterface({ input: server.stdout });
    const { value } = await lines[Symbol.asyncIterator]().next();
    const origin = /^sympp API bridge: (http:\/\/127\.0\.0\.1:\d+)$/.exec(value)?.[1];
    assert.ok(origin, 'Packaged service did not report its listener');
    const ready = await (await fetch(origin + '/mcp/readiness')).json();
    assert.equal(ready.status, 'ok');
    assert.equal(ready.source.revision, process.env.ACCEPTANCE_CHECKOUT_SHA);
    assert.equal(ready.dashboard.ready, true);
    const html = await (await fetch(origin + '/sympp/board')).text();
    assert.match(html, /window\.SYMPP_DASHBOARD_CONFIG/);
    const paths = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(match => match[1]);
    assert.ok(paths.some(path => path.endsWith('.js')), 'Board has no JavaScript entry');
    for (const path of paths) {
      const response = await fetch(origin + path);
      assert.equal(response.status, 200, path);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(bytes.equals(await readFile(join(root, 'elixir/priv/static', path))), path);
    }
  } finally {
    server.kill('SIGTERM');
    const [code] = await exited;
    assert.equal(code, 0, 'Unclean packaged service exit');
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
