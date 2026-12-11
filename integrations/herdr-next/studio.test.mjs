import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from './mods/sympp/studio.js';
test('only an http(s) preview a worker published is shown', () => {
  const url = (value) => S.previewUrlOf({ labels: { 'sympp.preview_url': value } });
  assert.equal(url(' http://localhost:5173/fresh?x=1 '), 'http://localhost:5173/fresh?x=1');
  assert.equal(url('https://preview.example.test'), 'https://preview.example.test');
  for (const value of ['', 'javascript:alert(1)', 'file:///C:/x.html', 'http://', 'http://a b', `https://a.test/${'x'.repeat(2100)}`]) assert.equal(url(value), null, value);
  assert.equal(S.previewUrlOf({ labels: {} }), null, 'no label means no preview yet');
});

test('only preview copies no open studio uses or shows are swept, never another mod', () => {
  const registry = { tb1: { job: 'j', pkg: 'a', dev: 'sympp-dev-a' }, closed: { job: 'j', pkg: 'b', dev: 'sympp-dev-b' } };
  const names = ['sympp', 'sympp-lab', 'desk-tabs', 'sympp-dev-a', 'sympp-dev-b', 'sympp-dev-c', 'sympp-dev-d'];
  assert.deepEqual(S.strayCopies(names, registry, ['tb1'], [{ pane: 'p', tab: 'x', mod: 'sympp-dev-d' }]), ['sympp-dev-b', 'sympp-dev-c']);
});
