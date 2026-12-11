import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBoard, REVIEW_SLOT, lifecycleSlot } from './mods/sympp/model.js';

test('conversation statuses project as findings in the review stage', () => {
  for (const status of ['awaiting_reply', 'deadlock', 'convergence_pause']) {
    const board = parseBoard({
      work_request_details: [{
        work_request: { id: 'wr-review', phase: 'active' },
        work_packages: [{
          id: 'wp-review', status: 'dispatched', progress: 'review_ci',
          pr_signal: { status: 'open', number: 42 },
          review_signal: { mode: 'fast', status },
        }],
      }],
    });
    const [pkg] = board.jobs[0].packages;
    assert.equal(pkg.review.state, 'findings', status);
    assert.equal(lifecycleSlot(pkg), REVIEW_SLOT, status);
  }
});
