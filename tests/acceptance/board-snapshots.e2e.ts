import { expect } from 'e2e';
import { test } from '../support/factory.js';

test('the browser can switch board encodings, revalidate and see new work', async ({ factory }) => {
  const writer = await factory.client();
  await writer.request('Original request');
  const { origin } = new URL(await factory.endpoint);
  const read = (suffix: string, coding: string, tag?: string) =>
    fetch(`${origin}/api/v1/sympp/operator/dashboard${suffix}`, {
      headers: { origin, 'accept-encoding': coding, ...(tag ? { 'if-none-match': tag } : {}) },
    });

  for (const suffix of ['', '/deferred', '/hydrated', '?surface=archived']) {
    const compressed = await read(suffix, 'gzip, deflate');
    expect(compressed.status).toBe(200);
    expect(compressed.headers.get('content-encoding')).toBe('gzip');
    expect(compressed.headers.get('vary')).toMatch(/accept-encoding/i);
    const tag = compressed.headers.get('etag')!;
    expect(tag).toMatch(/^W\//);
    const plain = await read(suffix, 'gzip;q=0, deflate, *');
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(plain.headers.get('etag')).toBe(tag);
    // Fetch decodes the compressed bytes automatically.
    expect(await compressed.text()).toBe(await plain.text());

    const unchanged = await read(suffix, 'identity', tag);
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get('vary')).toMatch(/accept-encoding/i);
    expect(unchanged.headers.get('etag')).toBe(tag);
    expect(await unchanged.text()).toBe('');
  }

  const first = await read('/hydrated', 'gzip;q=0.5, identity');
  expect(first.headers.get('content-encoding')).toBeNull();
  expect(await first.text()).toContain('Original request');
  const tag = first.headers.get('etag')!;
  expect((await read('/hydrated', 'gzip', tag.slice(2))).status).toBe(304);
  expect((await read('/hydrated', '*;q=0')).status).toBe(406);

  await writer.request('Later request');
  const changed = await read('/hydrated', '*', tag);
  expect(changed.status).toBe(200);
  expect(changed.headers.get('content-encoding')).toBe('gzip');
  expect(changed.headers.get('etag')).not.toBe(tag);
  expect(await changed.text()).toContain('Later request');
});
