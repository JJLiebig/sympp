import { expect } from 'e2e';
import { test } from '../support/browser-candidate.js';
import { contract, exportProposal, unknownRequest } from '../support/factory.js';
import { close, head, pr, prUrl, sync } from '../support/delivery.js';

test('operator sees planned work, checks, merge readiness and delivery on the board', async ({ candidate, app, screen, browser }) => {
  const { client, provider } = candidate;
  const request = await client.request('Browser delivery');
  const [first, second] = await client.addPackages([contract('Service prerequisite'), contract('Dependent findings')]);
  await client.call('edit_plan', { ops: [{ op: 'set_dependency', from: second, to: first, reason: 'service logs', blocked_step: 'Analysis' }] });
  await app.open('/sympp/board');
  const goal = browser.locator(`[data-goal="${request}"]`);
  await screen.getByText('Not started', { exact: false, visible: true }).tap();
  await expect(goal).toBeVisible();

  await client.call('dispatch_work_package', { work_package_id: first });
  await browser.reload();
  await screen.getByRole('button', 'Expanded', { exact: true }).tap();
  await screen.getByRole('button', 'See all 2 packages', { exact: true }).tap();
  await expect(browser.locator(`[data-pkg="${second}"]`)).toContainText('Dependent findings');

  provider.set(401, pr(401, head('a'), {
    statusCheckRollup: [{ name: 'required', status: 'IN_PROGRESS', conclusion: null }], reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED',
  }));
  await client.call('sync_pr', { work_package_id: first, url: prUrl(401), head_sha: head('a') });
  await browser.reload();
  await screen.getByRole('button', 'Expanded', { exact: true }).tap();
  await expect(goal).toContainText('Stage: Checks');
  provider.set(401, pr(401, head('a')));
  await sync(client, first, 401, head('a'));
  await browser.reload();
  await screen.getByRole('button', 'Expanded', { exact: true }).tap();
  await expect(goal).toContainText('Stage: Merge');

  provider.set(401, pr(401, head('a'), { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: { oid: head('f') } }));
  await client.call('sync_pr', { work_package_id: first });
  await client.call('dispatch_work_package', { work_package_id: second });
  await close(client, second);
  await browser.reload();
  await expect(screen.getByRole('heading', 'Landed · last 24 hours', { exact: true })).toBeVisible();
  await expect(goal).toBeVisible();
});

test('operator attention differs from explicit blockers and settings/archive actions persist', async ({ candidate, app, screen, browser }) => {
  const { client } = candidate;
  const chief = await candidate.factory.client(undefined, { 'sympp.role': 'chief' });
  const request = await client.request('Operator choice');
  const [wp] = (await client.addPackages([contract('Bounded findings')]));
  await client.call('dispatch_work_package', { work_package_id: wp });
  const ask = (await chief.call('ask', { work_request_id: request, question: 'Approve the bounded scope?' })).ask.id;
  await app.open('/sympp/board');
  await expect(browser.locator('title')).toHaveText(/^\(1\)\s/);
  await client.call('set_blocker', { work_package_id: wp, target: unknownRequest('schema'), active: true, summary: 'the service schema', blocked_step: 'Validation' });
  await client.call('resolve_ask', { ask_id: ask, to: 'withdrawn' });
  await browser.reload();
  await expect(browser.locator('title')).toHaveText(/^(?!\(\d+\))\S/);
  await expect(browser.locator('button[title="wr_schema (WorkRequest)"]')).toHaveText('Blocked');

  await screen.getByRole('button', 'sympp settings', { exact: true }).tap();
  await screen.getByLabel('Finished goals are archived after', { exact: false }).fill('30');
  await screen.getByRole('button', 'Save', { exact: true }).tap();
  await expect.poll(async () => (await client.inspect('/api/v1/sympp/operator/dashboard/hydrated')).settings.work_request_archive_after_days).toBe(30);
  await browser.reload();
  await screen.getByRole('button', 'sympp settings', { exact: true }).tap();
  await expect(screen.getByLabel('Finished goals are archived after', { exact: false })).toHaveValue('30');
  await screen.getByRole('button', 'sympp settings', { exact: true }).tap();

  await close(client, wp);
  await browser.reload();
  await screen.getByRole('button', 'Actions for Operator choice', { exact: true }).tap();
  await screen.getByRole('menuitem', 'Archive', { exact: true }).tap();
  await screen.getByRole('menuitem', 'Archive?', { exact: true }).tap();
  await expect.poll(async () => (await client.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.archived_at).toBeTruthy();
  await screen.getByText('Archived', { exact: false, visible: true }).tap();
  await screen.getByRole('button', 'Actions for Operator choice', { exact: true }).tap();
  await screen.getByRole('menuitem', 'Restore', { exact: true }).tap();
  await screen.getByRole('menuitem', 'Restore?', { exact: true }).tap();
  await expect.poll(async () => (await client.inspect(`/api/v1/sympp/operator/work-requests/${request}`)).work_request.archived_at).toBeNull();
});

test('the operator can approve just the visible amendment on an unsigned request', async ({ candidate, app, screen }) => {
  const { client, factory } = candidate;
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const work_request_id = await client.request('Download times');
  await chief.call('ask', { work_request_id, ...exportProposal });
  await app.open('/sympp/board');
  const { change } = exportProposal.scope_change;
  await expect(screen.getByText(change, { exact: true })).toBeVisible();
  await screen.getByRole('radio', 'Approve only this change', { exact: false }).tap();
  await screen.getByLabel('Note', { exact: true }).fill('Also change the online report.');
  await screen.getByRole('button', 'Send', { exact: true }).tap();
  await expect.poll(async () => (await client.call('read_work_request', { work_request_id, view: 'request' })).work_request.approved_scope).toBe(change);
});

test('the person answers a question, reviews flagged decisions and releases a goal whose owner stopped answering', async ({ candidate, app, screen, browser }) => {
  const { client, factory } = candidate;
  const chief = await factory.client(undefined, { 'sympp.role': 'chief' });
  const request = await client.request('Board review');
  await client.call('set_report', { brief: 'Preparing the review.' });
  const ask = (await chief.call('ask', { work_request_id: request, question: 'Which scope should ship?', decision_prompt: {
    tl_dr: 'Choose scope', details: 'Keep this delivery bounded.',
    options: [{ id: 'bounded', label: 'Bounded option', answer: 'Ship the bounded option.', recommended: true }, { id: 'wide', label: 'Wide option', answer: 'Ship everything.' }],
  } })).ask.id;
  const recorder = await factory.client();
  const flag = async (decision: string) => (await recorder.call('record_decision', {
    work_request_id: request, decision, rationale: 'Pricing differs by region.', scope_impact: 'None', flag: true,
  })).decision_log_entry.id;
  const feedbackOn = await flag('Use regional prices.');
  await app.open('/sympp/board');
  const answer = () => client.readAsk(request, ask);
  const decision = (id: string) => client.readDecision(request, id);

  // On a phone the question comes first, folded to an Answer button. Its goal opens on a screen of its own,
  // and back returns to the question with what was picked still there.
  const question = browser.locator(`[data-ask="${ask}"]`);
  const goal = browser.locator(`[data-goal="${request}"]`);
  const picked = () => browser.evaluate((css: string) => document.querySelector(`${css} input[type="radio"]:checked`)?.closest('label')?.textContent ?? '', `[data-ask="${ask}"]`);
  await browser.setViewport({ width: 390, height: 640 });
  await expect(question.getByRole('radio', 'Bounded option Recommended', { exact: true })).toHaveCount(0);
  await question.getByRole('button', 'Answer', { exact: true }).tap();
  await question.getByRole('radio', 'Bounded option Recommended', { exact: true }).tap();
  await question.getByRole('button', 'Board review', { exact: true }).tap();
  await expect(goal).toBeVisible();
  await screen.getByRole('button', 'Back', { exact: true }).tap();
  await expect.poll(picked).toContain('Bounded option');
  expect(await browser.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await browser.setViewport({ width: 1440, height: 1000 });

  // A long board draws its rows after the first screen. A row that never is drawn is missing for screen readers.
  await expect(browser.locator('[data-undrawn]')).toHaveCount(0);
  await expect(question.getByText('Recommended', { exact: true })).toBeVisible();
  await screen.getByRole('radio', 'Bounded option Recommended', { exact: true }).tap();
  await screen.getByLabel('Note', { exact: true }).fill('Keep it small.');
  await screen.getByRole('button', 'Send', { exact: true }).tap();
  await expect.poll(async () => (await answer()).state).toBe('answered');
  expect(await answer()).toMatchObject({ answer: 'Ship the bounded option. Keep it small.', answered_by: 'operator' });
  await expect(browser.locator(`[data-ask="${ask}"]`)).toHaveCount(0);

  // The decision author is offline, so the board offers to dismiss the undelivered feedback.
  await screen.getByRole('button', 'Feedback', { exact: true }).tap();
  await screen.getByLabel(`Feedback for ${recorder.address}`, { exact: true }).fill('Prefer one global price.');
  await screen.getByRole('button', 'Send', { exact: true }).tap();
  await expect.poll(async () => (await decision(feedbackOn)).review_state).toBe('feedback');
  expect(await decision(feedbackOn)).toMatchObject({ feedback: 'Prefer one global price.' });
  await screen.getByRole('button', 'Dismiss undelivered feedback', { exact: true }).tap();

  const acked = await flag('Launch in Europe first.');
  await browser.reload();
  await screen.getByRole('button', 'Ack', { exact: true }).tap();
  await expect.poll(async () => (await decision(acked)).review_state).toBe('acknowledged');

  // The goal's owner is not answering here; Release hands the goal to whoever writes next.
  const [wp] = await client.addPackages([contract('Regional pricing')]);
  await client.call('dispatch_work_package', { work_package_id: wp });
  await browser.reload();
  await screen.getByRole('button', 'Release', { exact: true }).tap();
  await screen.getByRole('button', 'Release?', { exact: true }).tap();
  await expect.poll(async () => (await client.call('sympp.health')).caller.owns).toEqual([]);
  await recorder.call('set_report', { work_request_id: request, brief: 'Taken over after Release.' });
});
