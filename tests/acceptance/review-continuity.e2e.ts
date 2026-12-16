import { expect } from 'e2e';
import { contract } from '../support/factory.js';
import { head, installReviewSuite, pr, sync, test } from '../support/delivery.js';
import { githubOrigin, repository } from '../support/worktree-git.js';

const ownership = 'Reject recordings owned by someone else.';
const full = { goal: 'Import recordings', acceptance_criteria: [
  ownership, ...Array.from({ length: 14 }, (_, i) => `Preserve recording field ${i + 1}.`),
] };
const pending = (review: string) => ({ review, status: 'awaiting_reply', comments: { open: 1 } });
const edit = (work_package_id: string, patch: object, expected_revision = 1) =>
  ({ ops: [{ op: 'update_package', work_package_id, expected_revision, patch }] });

test('a renamed copy cannot start before sync or take over a prior contract after an edit', async ({ delivery: { factory, provider, root } }) => {
  const owner = await factory.client();
  await owner.request('Import recordings safely');
  const review = await installReviewSuite(factory.home);
  const [source, copy, other, draft] = await owner.addPackages([
    contract('Import', { ...full, branch_pattern: 'feature/delivery-210' }),
    contract('New PR', { goal: full.goal, repo: 'https://github.com/example/service.git', base_branch: 'main',
      validation_steps: ['Reproduce the timeout.'], acceptance_criteria: ['A', ...full.acceptance_criteria.toReversed(), 'B', 'C'] }),
    contract('Independent export'), contract('Another draft'),
  ]);
  const checkout = await repository(root, 'recordings');
  await githubOrigin(root, checkout, 'example/service');
  const args = { work_package_id: source, review_mode: 'fast', target_repo_root: checkout.checkout };
  const started = await owner.call('dispatch_work_package', args);
  const id = started.work_package.review_id;
  await owner.call('dispatch_work_package', { work_package_id: other });
  await owner.call('edit_plan', edit(draft, full));
  for (const review_mode of ['none', 'fast']) {
    const refusal = await owner.reject('dispatch_work_package', { work_package_id: copy, review_mode }, 'review_in_progress');
    expect(refusal.next_action).toContain(source);
  }
  await owner.reject('edit_plan', edit(other, full), 'review_in_progress');
  expect(await review.calls()).toEqual([]);
  await review.answer(pending(id));
  provider.set(210, pr(210, head('a')));
  provider.set(211, pr(211, head('b'), { headRefName: 'feature/delivery-210' }));
  for (const [number, sha] of [[210, 'a'], [211, 'b']] as const) {
    expect((await sync(owner, source, number, head(sha))).work_package.status).toBe('dispatched');
  }
  const resumed = await owner.call('dispatch_work_package', args);
  expect(resumed.work_package.review_id).toBe(id);
  expect(resumed.worktree.path).toBe(started.worktree.path);
  await owner.call('edit_plan', edit(source, { goal: 'Recover incomplete imports' }));
  await owner.reject('dispatch_work_package', { work_package_id: copy }, 'review_in_progress');
  await owner.reject('edit_plan', edit(other, full), 'review_in_progress');
});

test('concurrent dispatch has one winner and a smaller independent slice cannot block its replay', async ({ delivery: { factory } }) => {
  const owner = await factory.client();
  const request = await owner.request('Concurrent recording imports');
  const [smaller, a, b, separate] = await owner.addPackages([
    contract('Independent checks', { ...full, acceptance_criteria: [ownership] }),
    contract('First', full), contract('Second', full),
    contract('Other service', { ...full, repo: 'other/service', base_branch: 'main' }),
  ]);
  const args = (work_package_id: string) => ({ work_package_id, review_mode: 'fast' });
  const results = await Promise.all([a, b].map(id => owner.tool('dispatch_work_package', args(id))));
  const index = results.findIndex(result => result.result);
  expect(index).toBeGreaterThanOrEqual(0);
  expect(results[1 - index].error.data.code).toBe('review_in_progress');
  expect((await owner.readPackage(request, [a, b][1 - index])).status).toBe('planned');
  for (const id of [smaller, separate]) await owner.call('dispatch_work_package', args(id));
  await owner.reject('move_work_request', {
    work_request_id: request, repo: 'other/service', rationale: 'Consolidate implementation in one repository.',
  }, 'review_in_progress');
  await owner.call('move_work_request', {
    work_request_id: request, repo: 'another/service', rationale: 'Move the independent slices together.',
  });
  const winner = [a, b][index];
  await owner.call('edit_plan', edit(winner, { goal: 'Recover incomplete imports' }, 2));
  await owner.call('edit_plan', edit(winner, { goal: full.goal }, 3));
  await owner.call('move_work_request', {
    work_request_id: request, repo: 'example/service', rationale: 'Return both slices to the original repository.',
  });
  await owner.call('edit_plan', edit(winner, { acceptance_criteria: [...full.acceptance_criteria, 'Keep the recording title.'] }, 5));
  await owner.reject('edit_plan', edit(winner, { acceptance_criteria: [ownership] }, 6), 'review_in_progress');
  const movePair = (repo: string) => ({ ops: [...edit(winner, { repo }, 6).ops, ...edit(smaller, { repo }, 3).ops] });
  await owner.reject('edit_plan', movePair('other/service'), 'review_in_progress');
  await owner.call('edit_plan', movePair('fresh/service'));
  const replay = await owner.call('dispatch_work_package', args([a, b][index]));
  expect(replay.work_package.review_id).toBe(results[index].result.structuredContent.work_package.review_id);
});

test('an atomic edit protects only published contracts and refuses conflicting final edits', async ({ delivery: { factory } }) => {
  const owner = await factory.client();
  await owner.request('Import customer data');
  const csv = { goal: 'Import contacts', acceptance_criteria: ['Read CSV'] };
  const products = { goal: 'Import products' };
  const [source, independent, copy] = await owner.addPackages([
    contract('Contact importer', csv), contract('Product importer', { ...csv, ...products }), contract('Prior work', csv),
  ]);
  const start = (work_package_id: string) => owner.call('dispatch_work_package', { work_package_id });
  await start(source);
  await owner.call('edit_plan', { ops: [
    ...edit(source, products).ops, ...edit(source, { acceptance_criteria: ['Read JSON'] }, 2).ops,
  ] });
  await start(independent);
  await owner.reject('dispatch_work_package', { work_package_id: copy }, 'review_in_progress');
  await owner.reject('edit_plan', { ops: [
    ...edit(source, full, 3).ops, ...edit(independent, full).ops,
  ] }, 'review_in_progress');
  await owner.reject('edit_plan', { ops: [
    ...edit(source, full, 3).ops, ...edit(independent, { acceptance_criteria: ['Read JSON'] }).ops,
  ] }, 'review_in_progress');
});

test('case and spaces within literal format tokens distinguish independent work', async ({ delivery: { factory } }) => {
  const owner = await factory.client();
  await owner.request('Format recording timestamps');
  const packages = await owner.addPackages(['%m', '%M', '%m %M', '%m  %M', ' %m '].map((token, i) =>
    contract(`Format ${i}`, { goal: 'Format recording timestamps', acceptance_criteria: [token] })));
  const args = (work_package_id: string) => ({ work_package_id, review_mode: 'fast' });
  for (const id of packages.slice(0, 4)) await owner.call('dispatch_work_package', args(id));
  await owner.reject('dispatch_work_package', args(packages[4]), 'review_in_progress');
});

test('checkout origins and equivalent remotes protect the same active review', async ({ delivery: { factory, root } }) => {
  const owner = await factory.client();
  const checkout = await repository(root, 'imported');
  await githubOrigin(root, checkout, 'example/service');
  await owner.request('Import a local project', 'beta', checkout.checkout);
  const remote = (repo: string) => contract('Remote', { ...full, repo, base_branch: 'beta' });
  const [local, slug, hosted, explicit] = await owner.addPackages([
    contract('Imported', full), remote('example/service'),
    remote('https://git.example.org/team/app.git'), remote('https://git.example.org:443/team/app.git'),
  ]);
  await owner.call('dispatch_work_package', { work_package_id: local, review_mode: 'fast' });
  await githubOrigin(root, checkout, 'example/moved');
  await owner.reject('dispatch_work_package', { work_package_id: slug }, 'review_in_progress');
  await owner.call('edit_plan', edit(local, { goal: 'Restore archived imports' }));
  await owner.reject('dispatch_work_package', { work_package_id: slug }, 'review_in_progress');
  await owner.call('dispatch_work_package', { work_package_id: hosted });
  await owner.reject('dispatch_work_package', { work_package_id: explicit }, 'review_in_progress');
});
