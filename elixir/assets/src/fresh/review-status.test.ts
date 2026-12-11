import { expect, it } from "vitest";

import { buildBoard } from "./model";

it.each(["awaiting_reply", "deadlock", "convergence_pause", "fast_cap"])("shows %s as requiring review attention", (status) => {
  const { board } = buildBoard({
    work_request_details: [{
      work_request: { id: "wr-review", phase: "active" },
      work_packages: [{ id: "wp-review", status: "dispatched", review_signal: { mode: "fast", status } }],
    }],
    cards: [{ id: "card-review", state: "review_ci", review: { state: "pending", status } }],
  }, {});

  expect(board.goals[0]?.pkgs[0]?.review?.state).toBe("findings");
  expect(board.cards[0]?.review?.state).toBe("findings");
});
