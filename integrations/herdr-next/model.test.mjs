import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBoard, REVIEW_SLOT, lifecycleSlot, waitsOn } from './mods/sympp/model.js';

test('conversation statuses project as findings and show the board’s next actor', () => {
  for (const [status, actor] of [
    ['awaiting_reply', 'worker'], ['awaiting_reply', 'orchestrator'],
    ['deadlock', 'orchestrator'], ['convergence_pause', 'orchestrator'],
  ]) {
    const board = parseBoard({
      work_request_details: [{
        work_request: { id: 'wr-review', phase: 'active' },
        work_packages: [{
          id: 'wp-review', status: 'dispatched', progress: 'review_ci',
          pr_signal: { status: 'open', number: 42 },
          review_signal: { mode: 'fast', status },
          activity_signal: { next_actor: actor },
        }],
      }],
    });
    const [pkg] = board.jobs[0].packages;
    assert.equal(pkg.review.state, 'findings', status);
    assert.equal(lifecycleSlot(pkg), REVIEW_SLOT, status);
    assert.equal(waitsOn(pkg, false).text, actor, status);
  }
});
