import { expect, it } from "vitest";

import { demoLedger } from "./mock";
import { buildBoard, viewAt } from "./model";
import { same } from "./steady";

// A row is drawn again only when this finds a difference, so one it misses leaves the board showing old work.
it("a reread that changed nothing redraws no goal, and one changed fact redraws its goal", () => {
  const now = Date.now();
  const read = (at: number, change?: (ledger: ReturnType<typeof demoLedger>) => void) => {
    const ledger = demoLedger(now);
    change?.(ledger);
    return viewAt({ ...buildBoard(ledger.hydrated, {}).board }, at);
  };
  const before = read(now);
  const redrawn = (after: typeof before) => after.filter((view, index) => !same(before[index], view)).map((view) => view.goal.id);
  expect(redrawn(read(now + 60_000))).toEqual([]);

  const target = demoLedger(now).hydrated.work_request_details!.find((detail) => detail.work_packages?.some((pkg) => pkg.worker_terminal?.preview_url))!;
  const changed = read(now, ({ hydrated }) => {
    const pkg = hydrated.work_request_details!.flatMap((detail) => detail.work_packages ?? []).find((entry) => entry.worker_terminal?.preview_url)!;
    pkg.worker_terminal!.preview_url = "https://demo-host:3000/other";
  });
  expect(redrawn(changed)).toEqual([target.work_request!.id]);
});

it("a field that is gone differs from one that is empty, and a list from an object", () => {
  expect(same({ pr: undefined, title: "a" }, { ci: undefined, title: "a" })).toBe(false);
  expect(same([], {})).toBe(false);
});
