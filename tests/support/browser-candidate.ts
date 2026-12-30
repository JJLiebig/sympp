import { request as httpRequest, createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { test as base } from '@e2e-dev/web';
import { Factory, type Client } from './factory.js';
import { blood } from './backend.js';
import { Provider } from './delivery.js';

// This fixture runs only on the hosted runner. No transcripts or model are used.
export class BrowserCandidate {
  private server?: Server;
  client!: Client;
  constructor(readonly root: string, readonly factory: Factory, readonly provider: Provider) {}

  async start() {
    this.client = await this.factory.client();
    const endpoint = new URL(await this.factory.endpoint);
    const staticRoot = blood ? resolve(blood, '../../../priv/static') : resolve('priv/static');
    this.server = createServer(async (request, response) => {
      const path = new URL(request.url!, 'http://127.0.0.1:20373').pathname;
      if (path.startsWith('/api/')) {
        // Same-origin product requests use the real cockpit. This mirrors the
        // development proxy's Origin rewriting; it is not origin-denial proof.
        const upstream = httpRequest(new URL(request.url!, endpoint), {
          method: request.method,
          headers: { ...request.headers, host: endpoint.host, origin: endpoint.origin },
        }, (incoming) => {
          response.writeHead(incoming.statusCode!, incoming.headers);
          incoming.pipe(response);
          response.on('close', () => incoming.destroy());
        });
        upstream.on('error', () => { response.writeHead(502); response.end(); });
        request.pipe(upstream);
        return;
      }
      try {
        const file = resolve(staticRoot, path === '/' || path === '/sympp/board' ? 'index.html' : `.${decodeURIComponent(path)}`);
        if (!file.startsWith(`${staticRoot}${sep}`)) { response.writeHead(404); response.end(); return; }
        const content = await readFile(file);
        const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
        response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
        response.end(content);
      } catch { response.writeHead(404); response.end(); }
    });
    this.server.listen(20373, '127.0.0.1');
    await once(this.server, 'listening');
  }

  async stop() {
    if (!this.server) return;
    const closed = once(this.server, 'close');
    this.server.close();
    this.server.closeAllConnections();
    await closed;
  }
}

export const test = base.extend<{ candidate: BrowserCandidate }>({
  candidate: async ({}, use) => {
    if (process.env.CI !== 'true') throw new Error('Live browser candidate fixtures are hosted-only');
    const root = await mkdtemp(join(tmpdir(), 'sympp-browser-'));
    await mkdir('.e2e', { recursive: true });
    const provider = new Provider(join('.e2e', `${basename(root)}-provider.jsonl`));
    let factory: Factory | undefined;
    let candidate: BrowserCandidate | undefined;
    try {
      factory = new Factory(root, await provider.start(root));
      candidate = new BrowserCandidate(root, factory, provider);
      await candidate.start();
      await use(candidate);
    } finally {
      await candidate?.stop();
      await factory?.stop();
      await provider.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
});
