import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBoard, REVIEW_SLOT, lifecycleSlot, waitsOn } from './mods/sympp/model.js';

const project = (slice) => parseBoard({
  work_request_details: [{
    work_request: { id: 'wr-review', phase: 'active', repo: 'owner/repo' },
    work_packages: [{ id: 'wp-review', status: 'dispatched', progress: 'review_ci', ...slice }],
  }],
}).jobs[0].packages[0];

test('conversation statuses project as findings and show the board’s next actor', () => {
  for (const [status, actor] of [
    ['awaiting_reply', 'worker'], ['awaiting_reply', 'orchestrator'],
    ['deadlock', 'orchestrator'], ['convergence_pause', 'orchestrator'],
  ]) {
    const pkg = project({
      pr_signal: { status: 'open', number: 42 },
      review_signal: { mode: 'fast', status },
      activity_signal: { waiting_reason: status, next_actor: actor },
    });
    assert.equal(pkg.review.state, 'findings', status);
    assert.equal(lifecycleSlot(pkg), REVIEW_SLOT, status);
    assert.equal(waitsOn(pkg, false).text, actor, status);
  }
});

test('a worker-owned reply beats launching and external merge labels', () => {
  for (const slice of [
    { progress: 'launching', pr_signal: { status: 'none' } },
    { pr_signal: { status: 'open', number: 42, repository: 'external/repo' } },
  ]) {
    const pkg = project({
      ...slice,
      review_signal: { mode: 'fast', status: 'awaiting_reply' },
      activity_signal: { waiting_reason: 'awaiting_reply', next_actor: 'worker', next_action: 'reply_to_review' },
    });
    assert.equal(waitsOn(pkg, false).text, 'worker');
  }
});

test('a stale conversation observation does not assign a review reply', () => {
  const pkg = project({
    pr_signal: { status: 'open', number: 42, checks: { status: 'passing' } },
    review_signal: { mode: 'fast', status: 'deadlock' },
    observation_stale: ['review'],
    activity_signal: { next_actor: 'worker', next_action: 'wait' },
  });
  assert.equal(pkg.review.state, 'findings');
  assert.equal(waitsOn(pkg, false).text, 'review');
});
