// Drawing thousands of rows takes seconds, and only a few are on screen. So a long list comes up with its rows marked
// `data-undrawn` (fresh.css), and right after they are all drawn for good, a slice at a time so the page keeps
// answering. That has to reach every row: one that stays undrawn is missing for a screen reader.
const ROWS = "[data-undrawn]";
// Every slice makes the browser lay out the whole page again, so many small ones would take far longer in all.
const BATCH = 64;
const SLICE_MS = 80;
// What can take the screen somewhere else. Focus is dispatched after its scroll, and a frame before the scroll event.
const MOVED = ["scroll", "focusin"];
let waiting = false;
let away = false;

export const drawn = (row: HTMLElement) => row.removeAttribute("data-undrawn");

// Before a jump: where a row is depends on the real height of all the rows above it.
export function drawAll() {
  document.querySelectorAll<HTMLElement>(ROWS).forEach(drawn);
}

// A row has come onto the page. Well down the page all are drawn at once: a new view opens where the last one was
// scrolled to, which likely heights would put at other rows.
export function arrived(row: HTMLElement) {
  if (away) drawn(row);
  else drawWhenIdle();
}

export function drawWhenIdle() {
  if (waiting) return;
  waiting = true;
  for (const moved of MOVED) window.addEventListener(moved, onMoved);
  window.addEventListener("keydown", onKey);
  if ("requestIdleCallback" in window) window.requestIdleCallback(draw, { timeout: 50 });
  else setTimeout(draw, 16);
}

function draw() {
  waiting = false;
  // The entrance holds the page still (entrance.tsx), and has it out of reach of input and screen readers alike.
  const rows = document.getElementById("root")?.inert ? [] : [...document.querySelectorAll<HTMLElement>(ROWS)];
  const start = performance.now();
  let next = 0;
  while (next < rows.length && performance.now() - start < SLICE_MS) {
    holding(() => rows.slice(next, next + BATCH).forEach(drawn));
    // Laid out here, so the time it takes counts.
    void document.body.offsetHeight;
    next += BATCH;
  }
  if (next < rows.length) drawWhenIdle();
}

// Rows above the screen change height as they are drawn; what is on screen stays where it is. The browser's own
// anchoring does not do this for rows it had left undrawn, and is off meanwhile so the two cannot add up.
function holding(change: () => void) {
  const kept = window.scrollY > 0 ? inSight() : null;
  if (!kept) return change();
  const { style } = document.documentElement;
  const { top } = kept.getBoundingClientRect();
  style.overflowAnchor = "none";
  change();
  const moved = kept.getBoundingClientRect().top - top;
  if (moved) window.scrollBy({ top: moved, behavior: "instant" });
  style.overflowAnchor = "";
}

// What the operator is looking at: the control in use, unless it is in the header, which never moves, or else a row
// around the middle of the screen.
function inSight() {
  const active = document.activeElement;
  if (active?.closest("main") && onScreen(active)) return active;
  const rows = [0.5, 0.25, 0.75].map((share) => document.elementFromPoint(window.innerWidth / 2, window.innerHeight * share)?.closest("[data-goal], li"));
  return rows.find(Boolean) ?? null;
}

function onScreen(node: Element) {
  const { bottom, top } = node.getBoundingClientRect();
  return bottom > 0 && top < window.innerHeight;
}

// The page has just gone somewhere by likely heights, with the wheel, a scrollbar or the focus. The browser would draw
// the rows around the screen next, moving what is on it, so they are drawn now, with that kept in place.
function onMoved() {
  away = window.scrollY > window.innerHeight;
  if (!waiting) return;
  const near = (row: HTMLElement) => {
    const { bottom, top } = row.getBoundingClientRect();
    return bottom > -2 * window.innerHeight && top < 3 * window.innerHeight;
  };
  const rows = [...document.querySelectorAll<HTMLElement>(ROWS)].filter(near);
  if (rows.length > 0) holding(() => rows.forEach(drawn));
}

// The end of the page is only there once every row has its real height.
function onKey({ key, metaKey }: KeyboardEvent) {
  if (waiting && (key === "End" || (metaKey && key === "ArrowDown"))) drawAll();
}
