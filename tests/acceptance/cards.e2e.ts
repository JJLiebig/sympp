import { expect } from 'e2e';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Client } from '../support/factory.js';
import { head, installReviewSuite, pr, test, type Provider, type Terminal } from '../support/delivery.js';
import { githubCheckout as checkout } from '../support/worktree-git.js';

// Read native cards.
async function cards(client: Client) {
  const native = (await client.inspect('/api/v1/sympp/herdr/dashboard')).cards;
  return Object.fromEntries(native.map((card: any) => [card.title, card]));
}

// The Observer's two ticks: herdr-core first, then GitHub, Review Suite and cards.
async function observe(factory: { tick: (name: 'sweep' | 'terminals') => Promise<void> }) {
  await factory.tick('terminals');
  await factory.tick('sweep');
}

const live = (provider: Provider, terminal: Terminal) => provider.terminal({ ...terminal, state: 'live' });
const branchPr = (number: number, sha: string, branch: string, patch: object = {}) =>
  pr(number, sha, { headRefName: branch, baseRefName: 'main', ...patch });

test('a card appears on the next sweep after an interrupted Git lookup', async ({ watched: { factory, provider, root } }) => {
  const parent = await factory.client();
  await parent.request('Card parent');
  await parent.call('set_report', { brief: 'Watching the checkout.' });
  await mkdir(join(root, 'checkouts'));
  const child = await checkout(root, 'child', 'feature/retry');
  live(provider, { address: 'c1', cwd: child.dir, parent: parent.terminal!, title: 'New branch' });

  // Interrupt the provider immediately so the test never waits for a timeout.
  const git = join(root, 'provider-bin', 'git');
  await writeFile(git, '#!/bin/sh\nkill -TERM "$$"\n', { mode: 0o755 });
  await observe(factory);
  expect(await cards(parent)).toEqual({});
  await unlink(git);
  await observe(factory);
  expect((await cards(parent))['New branch']).toMatchObject({ state: 'working', branch: 'feature/retry', base_branch: 'main' });
});

test('a terminal working for an orchestrator or chief gets a card that follows its branch, PR, review and merge; workers never do', async ({ watched: { factory, provider, root } }) => {
  const orchestrator = await factory.client();
  await orchestrator.request('Card parent');
  await orchestrator.call('set_report', { brief: 'Working on the card parent request.' });
  await mkdir(join(root, 'checkouts'));
  const child = await checkout(root, 'child', 'feature/card-1');
  live(provider, { address: 'c1', cwd: child.dir, parent: orchestrator.terminal!, title: 'Dark theme' });
  live(provider, { address: 'w1', cwd: (await checkout(root, 'worker', 'feature/worker')).dir, parent: orchestrator.terminal!, title: 'Worker',
    labels: { 'sympp.role': 'worker', 'sympp.work_package_id': 'wp_elsewhere' } });
  // The sweep should finish even while individual terminal reads cannot reply.
  const blockedGet = provider.holdTerminalGets().then((address) => {
    throw new Error(`Observer blocked on hc get for terminal ${address}`);
  });
  const sweep = () => Promise.race([observe(factory), blockedGet]);
  await sweep();
  let board = await cards(orchestrator);
  expect(Object.keys(board).sort()).toEqual(['Dark theme']);
  expect(board['Dark theme']).toMatchObject({ state: 'working', repository: 'example/service', base_branch: 'main', branch: 'feature/card-1' });
  expect(board['Dark theme'].worked_on).toMatchObject({ address: 'acceptance/c1', role: 'card' });
  // The branch's PR opens: review and CI.
  provider.set(950, branchPr(950, head('a'), 'feature/card-1'));
  live(provider, { address: 'c1', labels: { 'sympp.review_id': 'rvw_card000000001' } });
  const review = await installReviewSuite(factory.home);
  await review.answer({ review: 'rvw_card000000001', done: true, status: 'done', reviewed_head: head('a'), accepted_head: head('a'), progress: '1/1' });
  await sweep();
  board = await cards(orchestrator);
  expect(board['Dark theme']).toMatchObject({ state: 'review_ci', pr: { number: 950, state: 'open', head_sha: head('a') } });
  expect(board['Dark theme'].review).toMatchObject({ id: 'rvw_card000000001', state: 'done' });
  // A new review cycle never shows the previous cycle's result.
  live(provider, { address: 'c1', labels: { 'sympp.review_id': 'rvw_card000000002' } });
  await review.answer({ error: 'unknown review cycle id: rvw_card000000002', status: 'usage_error' }, 2);
  await sweep();
  expect((await cards(orchestrator))['Dark theme'].review).toMatchObject({ id: 'rvw_card000000002', state: 'pending' });

  provider.set(950, branchPr(950, head('a'), 'feature/card-1', { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('f') } }));
  await sweep();
  board = await cards(orchestrator);
  expect(board['Dark theme'].state).toBe('merged');
  expect(board['Dark theme'].ended_at).toBeTruthy();
  // An ended card's branch isn't taken for new work while its terminal stays on it.
  await sweep();
  expect((await cards(orchestrator))['Dark theme'].state).toBe('merged');

  await child.switch('feature/card-2');
  await sweep();
  expect((await cards(orchestrator))['Dark theme']).toMatchObject({ state: 'working', branch: 'feature/card-2' });
});

test('unknown inputs never end a card, a finished terminal without a PR does, and the operator answers and dismisses cards', async ({ watched: { factory, provider, root } }) => {
  const orchestrator = await factory.client();
  await orchestrator.request('Card parent');
  await orchestrator.call('set_report', { brief: 'Working on the card parent request.' });
  await mkdir(join(root, 'checkouts'));
  // Before it works on a branch, a terminal has no card to ask on.
  const early = await factory.client('a1', { 'sympp.role': 'chief' });
  await early.reject('ask', { question: 'Before any branch?' }, 'no_open_card');
  const asking = await checkout(root, 'asking', 'feature/asking');
  live(provider, { address: 'a1', cwd: asking.dir, parent: orchestrator.terminal!, title: 'Asking' });
  live(provider, { address: 'f1', cwd: (await checkout(root, 'finishing', 'feature/finishing')).dir, parent: orchestrator.terminal!, title: 'Finishing' });
  await observe(factory);
  expect((await cards(orchestrator))['Asking'].state).toBe('working');

  // GitHub or herdr-core can't be read: cards only show it, even for a terminal that finished.
  provider.terminal({ address: 'f1', state: 'finished' });
  provider.github = 'down';
  await observe(factory);
  let board = await cards(orchestrator);
  expect(board['Asking']).toMatchObject({ state: 'working', stale: ['github'] });
  expect(board['Finishing']).toMatchObject({ state: 'working', stale: ['github'] });
  provider.github = 'up';
  provider.core = null;
  await observe(factory);
  expect((await cards(orchestrator))['Asking'].state).toBe('working');
  provider.core = { id: 'acceptance-core', name: 'acceptance' };

  // Once GitHub confirms the finished terminal's branch has no PR, its card is done.
  await observe(factory);
  board = await cards(orchestrator);
  expect(board['Finishing'].state).toBe('done');
  expect(board['Asking'].state).toBe('working');

  // The operator's answer is submitted to the asking terminal.
  const ask = (await early.call('ask', { question: 'Ship the dark theme?' })).ask;
  expect((await cards(orchestrator))['Asking'].asks).toMatchObject([{ id: ask.id, card_id: board['Asking'].id }]);
  await early.reject('resolve_ask', { ask_id: ask.id, to: 'answered', answer: 'Yes',
    decision: { decision: 'Yes', rationale: 'Asked', scope_impact: 'None' } }, 'decision_needs_work_request');
  const answered = await orchestrator.operator(`/api/v1/sympp/operator/asks/${ask.id}/answer`, { answer: 'Yes, ship it.' });
  expect(answered.status).toBe(200);
  expect(answered.body.card_id).toBe(ask.card_id);
  expect(answered.body.delivery.state).toBe('pending');
  await expect.poll(async () => (await orchestrator.inspect(answered.body.delivery_route)).delivery)
    .toEqual({ state: 'delivered', to: early.address });
  expect(provider.sent).toContain(['--raw', 'a1', [
    `<sympp from="operator" ask="${ask.id}">`,
    'Question: Ship the dark theme?',
    'Answer: Yes, ship it.',
    'Status: Already answered and resolved. No resolve_ask is needed.',
    '</sympp>',
  ].join('\n')]);
  // Dismissing from Herdr withdraws open asks; dismissing again changes nothing.
  const pending = (await early.call('ask', { question: 'Still needed?' })).ask;
  const dismiss = `/api/v1/sympp/herdr/cards/${board['Asking'].id}/dismiss`;
  const dismissed = await early.raw({}, {}, 'POST', dismiss);
  expect(dismissed.status).toBe(200);
  expect(dismissed.body).toMatchObject({ ok: true, card_id: board['Asking'].id, state: 'dismissed' });
  expect((await orchestrator.raw(undefined, {}, 'GET', answered.body.delivery_route.replace('/operator/', '/herdr/'))).body.delivery.state).toBe('delivered');
  expect((await orchestrator.operator(`/api/v1/sympp/operator/cards/${board['Asking'].id}/dismiss`, {})).body.state).toBe('dismissed');
  expect((await orchestrator.operator('/api/v1/sympp/operator/cards/card_missing/dismiss', {})).status).toBe(404);
  // Its open ask was withdrawn, so it can no longer be answered.
  expect((await orchestrator.operator(`/api/v1/sympp/operator/asks/${pending.id}/answer`, { answer: 'Too late.' })).status).toBe(409);
  await early.reject('ask', { question: 'After dismissal?' }, 'no_open_card');
  board = await cards(orchestrator);
  expect(board['Asking']).toMatchObject({ state: 'dismissed', asks: [] });
  // A dismissed card opens again when its terminal starts another branch.
  await asking.switch('feature/asking-2');
  await observe(factory);
  expect((await cards(orchestrator))['Asking']).toMatchObject({ state: 'working', branch: 'feature/asking-2' });
});
