// The Topic, Space and task views, drawn in the web dashboard's visual language: Geist with Geist
// Mono, its step colours, its box strip and its four-step track (Launching, Implementing, Review/CI,
// Ready; checks as a dot), and its orange for what needs the person. Topic and Space draw the same
// view; a space only narrows the tasks. A task is its name and its strip; the person's asks come
// first, decisions to review after them, small work last.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Button } from "gpui-base";
import { shared } from "herdr";
import * as J from "./job.js";
import * as L from "./levels.js";
import * as R from "./rails.js";
import * as St from "./studio.js";
import * as S from "./scope.js";
import * as O from "./overview.js";
import * as M from "./model.js";
import * as P from "./parts.js";
import * as C from "./controls.js";
import { reviewPane } from "./jobview.js";
import { CLEAR, EXPAND, MONO, SANS, icon, tint, signal, micro, mono, ghost } from "./ui.js";
import { CHIEF_SPACES, isChiefSpace } from "./chief.js";

// ---------- Controls ----------

function glyphButton(t, id, glyph, tip, action, { on = false } = {}) {
  return Button.new(id).flex().flex_none().items_center().justify_center().size(26).rounded(6).cursor_pointer()
    .bg(on ? tint(t.foreground, "14") : CLEAR).text_color(on ? t.foreground : t.dim)
    .hover((s) => s.bg(tint(t.foreground, "14")).text_color(t.foreground))
    .focus((s) => s.border(1).border_color(t.accent))
    .accessibility_label(tip).tooltip(tip)
    .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
    .child(svg(icon(glyph)).size(14).flex_none());
}

// ---------- Shared ----------

// The selected row takes the accent, so it never reads as a zebra stripe.
function reach(v, t, el, key, open, label) {
  const on = v.row(key, open);
  return el.cursor_pointer().rounded(6).bg(on ? tint(t.accent, "24") : CLEAR).border(1).border_color(on ? tint(t.accent, "99") : CLEAR)
    .hover((s) => s.bg(on ? tint(t.accent, "2e") : tint(t.foreground, "08")))
    .accessibility_label(label)
    .on_click((_e, cx) => open(cx));
}

// A task's own tab has no level above it, so no way back. A scope with packages at work can fold
// or open every task's rows at once (`fold`: whether all are folded, and the action).
const FOLD = "mods/sympp/fold.svg";
const UNFOLD = "mods/sympp/unfold.svg";
function bar(v, t, title, now, { create = true, back = true, fold = null } = {}) {
  return h_flex().id("lens-bar").flex_none().h(44).px(v.compact ? 8 : 16).gap(4).items_center()
    .bg(tint(t.foreground, "05")).border_b(1).border_color(tint(t.foreground, "12"))
    .when(back, (el) => el.child(glyphButton(t, "lens-back", "chevron-left", "Back (Esc)", (cx) => v.goUp(cx))))
    .child(div().flex_1().min_w(0).pl(back ? 2 : 6).truncate().font_family(SANS).text_size(13.5).font_semibold().text_color(t.foreground).child(title))
    .child(O.status(v, t, now))
    .when(Boolean(fold), (el) => el.child(glyphButton(t, "fold-all", fold.folded ? UNFOLD : FOLD, fold.folded ? "Expand all" : "Collapse all", fold.act)))
    .when(create, (el) => el.child(glyphButton(t, "new-job", "plus", "New task", (cx) => v.openIntake(cx))))
    .when(v.role === "panel", (el) => el.child(glyphButton(t, "open-big", EXPAND, "Open as a tab", (cx) => v.openBig(cx))))
    .when(v.role === "panel", (el) => el.child(glyphButton(t, "pin", v.pin ? "pin-off" : "pin",
      v.pin ? "Follow Herdr's focus again (P)" : "Stay here instead of following focus (P)", (cx) => v.togglePin(cx), { on: v.pin })));
}

function body(v, id, rows, width) {
  return v_flex().id(id).flex_1().min_h(0).overflow_y_scrollbar().mode("hover")
    .child(h_flex().w_full().justify_center()
      .child(v_flex().w_full().max_w(v.compact ? 10000 : width).px(v.compact ? 8 : 20).pt(v.compact ? 10 : 24).pb(28).gap(1)
        .font_family(SANS).children(rows.filter(Boolean))));
}

function empty(t, text) {
  return div().px(10).py(16).text_size(13).text_color(t.muted).child(text);
}

// ---------- Motion ----------

// Herdr animates opacity, size and position natively, but not colour. A mark whose colour changed
// fades its new look in over the old one: the render that notices the change draws the new look
// transparent, the next lets it rise, a third drops the old look underneath. A row new to a list
// rises the same way, in its place; rows never move because they advanced.
const FADE = 200;
const motionOf = (v) => (v.motion ??= { last: new Map(), fading: new Map(), lists: new Map(), pass: 0, wake: false });

// A mark that may change: `draw(value)` draws it for a value; `id` names this drawing of it.
function marked(v, key, value, draw, id) {
  const m = motionOf(v);
  const before = m.last.get(key);
  m.last.set(key, value);
  if (before !== undefined && before !== value) m.fading.set(key, { from: before, to: value, phase: 0 });
  const f = m.fading.get(key);
  if (!f || f.to !== value) {
    m.fading.delete(key);
    return draw(value);
  }
  m.wake = true;
  return div().relative().flex_none().child(draw(f.from))
    .child(div().id(`${id}-${value}`).absolute().top(0).left(0).opacity(f.phase ? 1 : 0)
      .transition("opacity", { duration: FADE, easing: "ease-out" }).child(draw(value)));
}

// A row in a list: one the list didn't have when last drawn fades in. A list's first drawing,
// e.g. on opening a level, shows as it is.
function arriving(v, list, key, el) {
  const m = motionOf(v);
  let known = m.lists.get(list);
  if (!known) m.lists.set(list, known = { pass: m.pass, keys: new Set() });
  const fresh = known.pass !== m.pass && !known.keys.has(key);
  known.keys.add(key);
  const id = `row:${list}:${key}`;
  if (fresh) m.fading.set(id, { from: null, to: true, phase: 0 });
  const f = m.fading.get(id);
  if (!f) return el;
  m.wake = true;
  return el.opacity(f.phase ? 1 : 0).transition("opacity", { duration: 240, easing: "ease-out" });
}

// After a render: how long until the motion's next step, or null when nothing is fading.
export function motionStep(v) {
  const m = v.motion;
  if (!m?.wake || m.pending) return null;
  m.wake = false;
  m.pending = true;
  return [...m.fading.values()].some((f) => !f.phase) ? 16 : FADE + 60;
}

// Raises what was drawn transparent; settles what has risen.
export function advanceMotion(v) {
  const m = v.motion;
  m.pending = false;
  const rising = [...m.fading.values()].some((f) => !f.phase);
  for (const [key, f] of m.fading) {
    if (!f.phase) f.phase = 1;
    else if (!rising) m.fading.delete(key);
  }
}

// One package's box: ended in a muted green; at work in its step's full colour (red while its checks
// fail); launching, with no worker terminal yet, as an outline in Implementing's colour; planned
// hollow. A changed look fades in. Boxes hold still: the running checks dot is what moves.
function box(v, t, pkg, size, id) {
  const look = pkg.stage === "ended" ? "ended" : pkg.stage === "planned" ? "planned" : pkg.failed ? "failed" : pkg.stage;
  return marked(v, `box:${pkg.id}`, look, (k) => drawBox(t, k, size), id);
}

// Each step's colour: the dashboard's build blue for implementing, review violet for Review/CI, merge
// green for ready.
const TONE = { implementing: "build", review_ci: "review", ready: "merge" };
const stageColor = (t, stage) => signal()[TONE[stage]] ?? t.muted;

function drawBox(t, look, size) {
  const c = signal();
  const base = div().size(size).flex_none().rounded(2);
  if (look === "ended") return base.bg(tint(c.merge, "66"));
  if (look === "planned") return base.border(1).border_color(tint(t.foreground, "38"));
  if (look === "failed") return base.bg(c.fail);
  if (look === "launching") return base.border(1.5).border_color(c.build);
  return base.bg(stageColor(t, look));
}

// The PR's checks: a hollow ring before they start, a solid amber dot with a pulsing amber halo while
// they run, green once passed, red when failed. No words; the tooltip names it.
// A package's dot also says, on hover, when its checks last changed.
const CI_TIP = { waiting: "Checks not started", running: "Checks running", passed: "Checks passed", failed: "Checks failed", unknown: "Checks unavailable" };
function ciDot(v, t, key, state, id, since = null) {
  if (!state) return null;
  const tip = since === null || state === "waiting" ? CI_TIP[state] : `${CI_TIP[state]} · ${since}`;
  return h_flex().id(id).w(8).h(8).flex_none().items_center().justify_center().tooltip(tip).accessibility_label(tip)
    .child(marked(v, `ci:${key}`, state, (s) => drawCi(t, s), `${id}-mark`));
}

// The running halo and its dot are drawn concentric on one 14px canvas, and both layers take the same box,
// so they snap to the same pixels and share a centre at every zoom and pulse frame. Boxes of their own
// would round to whole pixels apart.
const HALO = "mods/sympp/ci-halo.svg";
const HALO_DOT = "mods/sympp/ci-dot.svg";

function drawCi(t, state) {
  const c = signal();
  const base = div().size(8).flex_none().rounded(4);
  if (state === "waiting" || state === "unknown") return base.border(1.5).border_color(tint(t.foreground, "55"));
  if (state === "running") {
    const layer = (path) => svg(path).absolute().top(-3).left(-3).size(14).text_color(c.checks);
    return div().relative().size(8).flex_none()
      .child(layer(HALO).loop("opacity", { from: 0, to: 0.9, period: 1600 }))
      .child(layer(HALO_DOT));
  }
  return base.bg(state === "passed" ? c.merge : c.fail);
}

// The dashboard's strip: one box per package, all in one flow that wraps anywhere within the width it
// gets. A hairline after a phase's last box marks the next phase; it travels with that box, so a line
// never starts with one.
function strip(v, t, runs, id, size = 10) {
  const boxes = runs.flatMap((run, r) => run.pkgs.map((pkg, i) => {
    const ends = r < runs.length - 1 && i === run.pkgs.length - 1;
    return h_flex().id(`${id}-box-${pkg.id}`).flex_none().gap(3).items_center().tooltip(run.phase ? `${run.phase} · ${pkg.title}` : pkg.title)
      .child(box(v, t, pkg, size, `${id}-box-${pkg.id}`))
      .when(ends, (el) => el.child(div().id(`${id}-phase-${r}`).flex_none().mx(1).w(1).h(size + 2).bg(tint(t.foreground, "26"))));
  }));
  return h_flex().id(id).flex_wrap().gap_x(3).gap_y(4).items_center().min_w(0).children(boxes);
}

// ---------- Topic and Space ----------

// Every task row keeps a slot before its name, so names line up; a task with packages at work has
// its fold chevron there. The chevron folds the rows, the rest of the row opens the task.
const FOLD_SLOT = 14;
const INDENT = FOLD_SLOT + 6;
function foldToggle(v, t, task) {
  const { job } = task;
  if (task.later || !job.moving.length) return div().w(FOLD_SLOT).flex_none();
  const folded = v.folded(job.id);
  const tip = folded ? "Show packages at work" : "Hide packages at work";
  return Button.new(`fold-${job.id}`).flex().flex_none().items_center().justify_center().size(FOLD_SLOT + 4).m(-2).rounded(4).cursor_pointer()
    .text_color(t.dim).hover((s) => s.bg(tint(t.foreground, "14")).text_color(t.foreground))
    .focus((s) => s.border(1).border_color(t.accent))
    .accessibility_label(tip).tooltip(tip)
    .on_click((_e, cx) => { cx.stop_propagation(); v.toggleFold(job.id, cx); })
    .child(svg(icon(folded ? "chevron-right" : "chevron-down")).size(11).flex_none());
}

function taskRow(v, t, task, wide) {
  const { job } = task;
  const quiet = task.later;
  const title = div().min_w(0).flex_shrink(1).truncate().text_size(13.5).font_medium().text_color(quiet ? t.muted : t.foreground).child(job.title);
  const phase = job.phase !== "active" ? P.phaseBadge(t, job.phase, job.id) : null;
  const runs = task.total > 0 && !quiet ? strip(v, t, task.strip, `strip-${job.id}`) : null;
  // The task's checks sit at the row's right edge, wide or narrow, in a slot kept from the start.
  const ci = quiet ? null : ciDot(v, t, job.id, task.ci, `ci-${job.id}`);
  const head = h_flex().flex_1().min_w(0).gap(6).items_center().child(foldToggle(v, t, task))
    .child(h_flex().flex_1().min_w(0).gap(10).items_center().child(title).when(Boolean(phase), (x) => x.child(phase))
      .when(Boolean(job.ownerStatus), (x) => x.child(micro(t, job.ownerStatus, signal().checks))));
  const el = wide
    ? h_flex().id(`task-${job.id}`).flex_none().px(10).py(quiet ? 6 : 11).gap(24).items_center()
      .child(head).when(Boolean(runs), (x) => x.child(h_flex().w(380).flex_none().justify_end().child(runs)))
      .when(Boolean(ci), (x) => x.child(div().ml(-12).flex_none().child(ci)))
    : v_flex().id(`task-${job.id}`).flex_none().px(10).py(quiet ? 6 : 10).gap(8)
      .child(h_flex().gap(10).items_center().child(head).when(Boolean(ci), (x) => x.child(ci)))
      .when(Boolean(runs), (x) => x.child(div().pl(INDENT).child(runs)));
  return reach(v, t, el, `task:${job.id}`, (cx) => v.openJob(job, { pkg: task.asks.find((a) => a.pkgId)?.pkgId ?? null }, cx), job.title);
}

// A package at work, one low line under its task: its box, its name, its step and who or what it
// waits on; in a very narrow panel the name keeps a few letters and the last column gives way. The model works the line out on each read (model.js movingOf). A click opens the task at
// the package.
function movingRow(v, t, job, { pkg, slot, waits }) {
  const step = pkg.statusLabel ?? (slot === null ? "Planned" : S.LIFECYCLE[slot]);
  const stepTone = pkg.statusLabel ? t.blocked : slot === null ? t.dim : pkg.failed ? signal().fail : signal()[SLOT_TONE[slot]];
  const waitTone = waits?.tone === "you" ? signal().you : waits?.tone === "warn" ? signal().checks : t.dim;
  const el = h_flex().id(`moving-${pkg.id}`).flex_none().h(22).pl(10 + INDENT).pr(10).gap(8).items_center()
    .child(box(v, t, pkg, 7, `moving-box-${pkg.id}`))
    .child(div().flex_1().min_w(48).truncate().text_size(12.5).text_color(t.muted).child(pkg.title))
    .child(blockedStep(v, pkg, mono(11, stepTone).w(STEP_WIDTH).flex_none().child(step), `moving-blocked-${pkg.id}`))
    .child(h_flex().id(`moving-waits-${pkg.id}`).w(64).min_w(0).flex_shrink(1).justify_end()
      .when(Boolean(waits), (el) => el.tooltip(waits.tip)
        .child(div().min_w(0).flex_shrink(1).truncate().font_family(MONO).text_size(11).text_color(waitTone).child(waits.text))));
  return arriving(v, `moving:${job.id}`, pkg.id,
    reach(v, t, el, `moving:${pkg.id}`, (cx) => v.openJob(job, { pkg: pkg.id }, cx), `${pkg.title}, ${step}${waits ? `. ${waits.tip}` : ""}`));
}

// A task as one compact line under its topic on the Factory: its name, its phase when it isn't
// simply active, the Needs-you flag and its strip. A click opens it as the topic does.
export function compactTask(v, t, job, now) {
  const task = S.taskOf(job, now);
  const el = h_flex().id(`ftask-${job.id}`).flex_none().pl(36).pr(10).py(5).gap(10).items_center()
    .child(div().min_w(0).flex_shrink(1).truncate().text_size(12.5).text_color(t.foreground).child(job.title))
    .when(job.phase !== "active", (x) => x.child(P.phaseBadge(t, job.phase, `f-${job.id}`)))
    .when(Boolean(job.ownerStatus), (x) => x.child(micro(t, job.ownerStatus, signal().checks)))
    .child(div().flex_1())
    .when(job.needs.length > 0, (x) => x.child(h_flex().id(`fneeds-${job.id}`).flex_none().gap(5).items_center()
      .child(div().size(6).rounded(3).bg(signal().you)).child(div().text_size(11.5).font_semibold().text_color(signal().you).child("Needs you"))))
    .when(task.total > 0, (x) => x.child(strip(v, t, task.strip, `fstrip-${job.id}`, 8)));
  return reach(v, t, el, `ftask:${job.id}`, (cx) => v.openJob(job, { pkg: task.asks.find((a) => a.pkgId)?.pkgId ?? null }, cx), job.title);
}

// A shelf, closed until asked for, as the dashboard keeps its shelves. Its rows are drawn after the
// header and only while open, since drawing one lets the keys reach it.
function shelf(v, t, key, label, tasks, wide) {
  if (!tasks.length) return [];
  const open = v.expanded.has(key);
  const toggle = reach(v, t, h_flex().id(`later-${key}`).flex_none().mt(14).px(10).py(7).gap(8).items_center(), `later:${key}`,
    (cx) => v.toggleExpanded(key, cx), label)
    .child(svg(icon(open ? "chevron-down" : "chevron-right")).size(11).flex_none().text_color(t.dim))
    .child(micro(t, label, t.dim))
    .child(mono(10.5, t.dim).child(String(tasks.length)));
  return [toggle, ...(open ? tasks.map((task) => taskRow(v, t, task, wide)) : [])];
}

// Small work: one row per card, open ones first, with each card's asks under it.
function cardRows(v, t, cards) {
  if (!cards.length) return [];
  return [
    div().px(10).pt(18).pb(4).child(micro(t, "Small work", t.dim)),
    ...cards.flatMap((card) => [
      arriving(v, "cards", card.id, P.cardRow(v, t, card, ciDot(v, t, card.id, S.ciOf(card), `ci-card-${card.id}`))),
      ...card.asks.map((ask) => div().pl(28).child(P.askBlock(v, t, ask))),
    ]),
  ];
}

function scopeRows(v, t, tasks, cards, key) {
  const wide = !v.compact;
  if (!tasks.length && !cards.length) return [empty(t, "Nothing running here")];
  const current = tasks.filter((task) => !task.later);
  const asking = current.filter((task) => task.asks.length);
  const rest = current.filter((task) => !task.asks.length);
  const group = (task) => arriving(v, `scope:${key}`, task.job.id, v_flex().id(`group-${task.job.id}`).flex_none()
    .child(taskRow(v, t, task, wide))
    .children(v.folded(task.job.id) ? [] : task.job.moving.map((m) => movingRow(v, t, task.job, m)))
    .children(task.asks.map((ask) => div().pl(10).child(P.askBlock(v, t, ask.question))))
    .children(task.decisions.map((d) => div().pl(10).child(P.decisionBlock(v, t, d)))));
  return [
    asking.length ? div().px(10).pb(4).child(micro(t, "Needs you", signal().you)) : null,
    ...asking.map(group),
    asking.length && rest.length ? div().h(14).flex_none() : null,
    ...rest.map(group),
    ...cardRows(v, t, cards),
    ...shelf(v, t, key, "Planned and landed", tasks.filter((task) => task.later && !task.archived), wide),
    ...shelf(v, t, `archived:${key}`, "Archived", tasks.filter((task) => task.archived), wide),
  ];
}

// ---------- Drill-in ----------

// The lifecycle in fixed slots, as on the web board: the stages behind plain, the current one bold
// in its colour (red while its checks fail), the ones ahead dim. Narrow, only the current stage
// shows, in the same place on every row. The Review slot names its mode on hover.
const SLOT_TONE = ["build", "build", "checks", "review", "merge"];
const SLOT_WIDTH = 46;
// A moving row's step also says Blocked or Closed, one letter longer than any lifecycle step.
const STEP_WIDTH = 54;
function lifecycle(t, pkg, wide) {
  const now = S.lifecycleSlot(pkg);
  const mode = pkg.review.mode && pkg.review.mode !== "none" ? (pkg.review.mode === "base" ? "normal" : pkg.review.mode) : null;
  return h_flex().flex_none().children(S.LIFECYCLE.map((label, i) => {
    if (!wide && i !== now) return null;
    const color = i < now ? t.muted : i === now ? (pkg.failed ? signal().fail : signal()[SLOT_TONE[i]]) : t.dim;
    const slot = mono(11, color).w(SLOT_WIDTH).when(i === now, (el) => el.font_semibold()).child(label);
    return i === S.REVIEW_SLOT && mode ? slot.id(`slot-review-${pkg.id}`).tooltip(`${mode} review`) : slot;
  }).filter(Boolean));
}

// The Blocked label: hover lists what the package waits on, a click opens the first of them.
function blockedStep(v, pkg, el, id) {
  const blocked = pkg.statusLabel === "Blocked" ? M.blockedOn(pkg.blockers) : null;
  if (!blocked) return el;
  return el.id(id).tooltip(blocked.lines.join("\n"))
    .when(Boolean(blocked.target), (x) => x.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); v.openBlocker(blocked.target, cx); }));
}

// Blocked and closed packages use the blocked colour. Under review, colour reflects the review state.
function statusTone(t, pkg) {
  if (pkg.statusLabel) return t.blocked;
  if (S.lifecycleSlot(pkg) !== S.REVIEW_SLOT) return t.dim;
  const state = pkg.review.state;
  return state === "running" ? signal().review : state === "findings" ? signal().checks : state === "done" ? tint(signal().merge, "cc") : t.dim;
}

// The fixed columns of a package's progress: its lifecycle, one right-aligned status, the PR. An
// ended package says how it ended instead; a planned one what it waits on.
function progress(v, t, pkg, now, wide) {
  const ended = pkg.stage === "ended";
  const planned = pkg.stage === "planned";
  const live = !ended && !planned;
  const label = ended ? M.ENDING_LABEL[pkg.ending] : pkg.statusLabel ?? (pkg.after.length ? `After ${pkg.after.join(", ")}` : "Planned");
  const tone = ended ? (pkg.outcome === "dropped" ? t.dim : tint(signal().merge, "cc")) : pkg.statusLabel ? t.blocked : t.dim;
  const pr = pkg.pr.number ? Button.new(`pr-step-${pkg.id}`).flex_none().cursor_pointer().font_family(MONO).text_size(11).text_color(t.muted).underline()
    .hover((s) => s.text_color(t.foreground)).tooltip(`Open ${pkg.pr.repo && pkg.pr.repo !== pkg.repo ? pkg.pr.repo : "PR"} #${pkg.pr.number}`)
    .on_click((_e, cx) => { cx.stop_propagation(); if (pkg.pr.url) cx.open_url(pkg.pr.url); })
    .child(pkg.finishable ? `${M.shortRepo(pkg.pr.repo)}#${pkg.pr.number}` : `#${pkg.pr.number}`) : null;
  return h_flex().flex_1().min_w(0).gap(6).items_center()
    .when(live, (el) => el.child(lifecycle(t, pkg, wide))
      .child(h_flex().w(118).flex_none().justify_end().child(blockedStep(v, pkg, mono(11, statusTone(t, pkg)).child(S.lifecycleStatus(pkg, now)), `blocked-${pkg.id}`))))
    .when(!live, (el) => el.child(blockedStep(v, pkg, mono(11, tone).font_semibold().when(ended, (x) => x.w(78)).when(planned, (x) => x.min_w(0).truncate()).child(label), `blocked-${pkg.id}`)))
    .child(div().flex_1())
    .when(Boolean(pr), (el) => el.child(pr));
}

// Behind a click on a package: its review and its studio.
function pkgActions(v, t, job, pkg, ctx) {
  const ui = typeof v.openStudio === "function" && St.uiPackage(pkg, ctx.terminals, (address) => v.local(address));
  const list = [
    R.roundsOf(pkg).length ? ghost(t, `review-${pkg.id}`, "Review", (cx) => (v.review?.pkgId === pkg.id ? v.closeReview(cx) : v.openReview(job.id, pkg.id, null, cx)), { glyph: "message-circle", strong: v.review?.pkgId === pkg.id }) : null,
    ui ? ghost(t, `studio-${pkg.id}`, "Studio", (cx) => v.openStudio(job, pkg, cx), { glyph: "monitor" }) : null,
  ].filter(Boolean);
  const action = list.length ? h_flex().gap(2).flex_wrap().children(list) : null;
  if (!action && ctx.review?.id !== pkg.id) return null;
  return v_flex().pl(26).pr(8).pb(10).pt(2).gap(8)
    .when(Boolean(action), (el) => el.child(action))
    .when(ctx.review?.id === pkg.id, (el) => el.child(reviewPane(v, t, pkg, ctx, true)));
}

// A package: its box, its name (an orange dot while an ask waits on the person), its checks, the
// terminal working on it and Finish when only Finish can end it; then its progress columns, beside
// the name when wide and under it when narrow. Columns keep their widths so rows line up. Selected,
// it takes the accent rather than a deeper grey, so it stands apart from the zebra rows.
function pkgRow(v, t, job, e, ctx, wide, odd, indent = 0) {
  const { pkg } = e;
  const on = v.pkgSel === pkg.id;
  const focused = on && v.keys.is_focused();
  const quiet = pkg.stage === "ended" || pkg.stage === "planned";
  const status = pkg.statusLabel ?? (pkg.stage === "ended" ? M.ENDING_LABEL[pkg.ending] : quiet ? M.STAGE_LABEL[pkg.stage] : S.LIFECYCLE[S.lifecycleSlot(pkg)]);
  const name = h_flex().flex_1().min_w(0).gap(8).items_center()
    .child(div().min_w(0).flex_shrink(1).truncate().text_size(13).text_color(quiet ? t.muted : t.foreground).child(pkg.title))
    .when(e.needsYou, (el) => el.child(div().size(6).flex_none().rounded(3).bg(signal().you).tooltip("Waits on you")));
  const lead = h_flex().id(`lead-${pkg.id}`).w(10).flex_none().justify_center().child(box(v, t, pkg, 8, `lead-${pkg.id}`));
  const ci = h_flex().w(8).flex_none().child(ciDot(v, t, pkg.id, S.ciOf(pkg), `ci-${pkg.id}`, M.ago(pkg.pr.checksAt, ctx.now)) ?? div());
  const owner = h_flex().w(wide ? 150 : 118).flex_none().justify_end()
    .child(P.ownerChip(v, t, pkg.owner, `pkg-${pkg.id}`) ?? div());
  const finish = pkg.finishable ? P.confirmButton(v, t, `finish-${pkg.id}`, "Finish", "Finish it?", `finish:${pkg.id}`,
    (cx) => v.operate(`finish:${pkg.id}`, `${C.OPERATOR}/work-packages/${encodeURIComponent(pkg.id)}/finish`, {}, cx)) : null;
  const finishError = v.ops[`finish:${pkg.id}`]?.error;
  const columns = progress(v, t, pkg, ctx.now, wide);
  // A nested group indents only the name, so every column keeps its place.
  const named = h_flex().flex_1().min_w(0).gap(10).items_center().pl(indent).child(lead).child(name);
  const content = wide
    ? h_flex().flex_1().min_w(0).gap(10).items_center().child(h_flex().w(280).flex_none().child(named)).child(columns).child(ci).child(owner)
      .child(h_flex().w(64).flex_none().justify_end().child(finish ?? div()))
    : v_flex().flex_1().min_w(0).gap(4)
      .child(h_flex().gap(10).items_center().child(named).child(ci).when(Boolean(finish), (x) => x.child(finish)).child(owner))
      .child(h_flex().gap(10).items_center().child(div().w(10).flex_none()).child(columns));
  const lit = v.glowing === `pkg:${pkg.id}`;
  const row = h_flex().id(`pkg-${pkg.id}`).flex_none().px(10).py(wide ? 6 : 7).items_center().cursor_pointer().rounded(5)
    .bg(lit ? tint(t.accent, "40") : on ? tint(t.accent, "24") : odd ? tint(t.foreground, "07") : CLEAR).border(1).border_color(on ? tint(t.accent, focused ? "cc" : "80") : CLEAR)
    .hover((s) => s.bg(on ? tint(t.accent, "2e") : tint(t.foreground, "10")))
    .accessibility_label(`${pkg.title}, ${status}${e.needsYou ? ", waits on you" : ""}`)
    .on_click((_e, cx) => v.selectPackage(on ? null : pkg.id, cx))
    .child(content);
  const actions = on ? pkgActions(v, t, job, pkg, ctx) : null;
  const shown = arriving(v, `job:${job.id}`, pkg.id, row);
  return [shown, finishError ? div().ml(36).pb(4).text_size(11.5).text_color(signal().fail).child(finishError) : null, actions].filter(Boolean);
}

// The packages at work under their group paths: a phase label per first segment, its nested groups
// indented under it, ungrouped work last without a label.
function grouped(v, t, job, entries, ctx, wide) {
  const rows = [];
  let i = 0;
  const walk = (node) => {
    if (node.name) {
      const top = node.depth === 0;
      rows.push(div().id(`group-${job.id}-${node.depth}-${node.name}`).flex_none().pl(10 + node.depth * 14).pt(top ? 12 : 6).pb(3)
        .child(top ? micro(t, node.name, t.muted) : div().text_size(11.5).font_medium().text_color(t.dim).child(node.name)));
    }
    for (const e of node.items) rows.push(...pkgRow(v, t, job, e, ctx, wide, (i++) % 2 === 0, node.name ? Math.min(node.depth, 2) * 14 : 0));
    for (const child of node.children) walk(child);
  };
  for (const node of S.groupTree(entries)) walk(node);
  return rows;
}

// Ended and planned packages fold into one mark each: a label and their boxes, opened on request.
// The keys reach a fold like a package row, and Enter opens it.
function fold(v, t, job, label, parts, ctx, wide) {
  if (!parts.length) return [];
  const key = `${label}:${job.id}`;
  const open = v.expanded.has(key);
  const on = v.pkgSel === `fold:${key}` && v.keys.is_focused();
  const toggle = h_flex().id(`fold-${key}`).flex_none().mt(6).px(10).py(7).gap(10).items_center().cursor_pointer().rounded(6)
    .border(1).border_color(on ? tint(t.accent, "80") : CLEAR).hover((s) => s.bg(tint(t.foreground, "08")))
    .accessibility_label(label).on_click((_e, cx) => v.toggleExpanded(key, cx))
    .child(svg(icon(open ? "chevron-down" : "chevron-right")).size(11).flex_none().text_color(t.dim))
    .child(micro(t, label, t.dim))
    .child(strip(v, t, [{ pkgs: parts.map((e) => e.pkg) }], `fold-strip-${key}`, 8));
  return [toggle, ...(open ? parts.flatMap((e, i) => pkgRow(v, t, job, e, ctx, wide, i % 2 === 0)) : [])];
}

// The task's head: its phase, the terminal working on it, and the person's calls on it. An
// unresolved task names the packages that didn't land.
function taskHead(v, t, job, task, partial) {
  const dropped = job.packages.filter((pkg) => pkg.outcome === "dropped");
  return v_flex().id("task-head").flex_none().px(10).pb(12).gap(10).when(v.glowing === `job:${job.id}`, (el) => el.rounded(6).bg(tint(t.accent, "40")))
    .child(h_flex().gap(12).items_center().flex_wrap()
      .child(P.phaseBadge(t, job.phase, job.id))
      .child(P.ownerChip(v, t, job.owner, `job-${job.id}`, { path: `/work-requests/${encodeURIComponent(job.id)}` }) ?? div())
      .when(Boolean(job.ownerStatus), (x) => x.child(micro(t, job.ownerStatus, signal().checks)))
      .child(div().flex_1())
      .child(P.phaseActions(v, t, job)))
    .when(task.total > 0 && !partial, (el) => el.child(strip(v, t, task.strip, `strip-${job.id}`, 11)))
    .when(job.phase === "unresolved" && dropped.length > 0, (el) => el.child(v_flex().id("unresolved").gap(2)
      .children(dropped.map((pkg) => h_flex().gap(8).items_center()
        .child(div().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(pkg.title))
        .child(mono(11, pkg.ending === "abandoned" ? signal().fail : t.dim).child(M.ENDING_LABEL[pkg.ending].toLowerCase()))))));
}

// An opened archived task's packages on their way, or why they didn't come. The rest of the task
// stays usable meanwhile.
function detailRow(v, t, job, { partial, error }) {
  if (!error) return partial ? empty(t, "Loading packages…") : null;
  return h_flex().id(`detail-${job.id}`).flex_none().px(10).py(10).gap(10).items_center()
    .child(div().flex_1().min_w(0).text_size(12.5).text_color(signal().fail).child(`Couldn't ${partial ? "load" : "refresh"} the packages. ${error}`))
    .child(ghost(t, `retry-detail-${job.id}`, "Retry", (cx) => v.retry(cx), { strong: true }));
}

// The task's head, its asks and decisions, then the packages at work under their groups in planned
// order, with ended and planned work folded below. Packages never move when they advance.
function jobRows(v, t, job, ctx) {
  const task = S.taskOf(job, ctx.now);
  const wide = !v.compact;
  const { partial } = ctx.detail;
  const parts = partial ? { active: [], landed: [], queued: [] } : S.packageParts(task);
  const folded = (label, list) => (list.length ? [`fold:${label}:${job.id}`, ...(v.expanded.has(`${label}:${job.id}`) ? list.map((e) => e.pkg.id) : [])] : []);
  const order = [];
  const visit = (node) => { order.push(...node.items.map((e) => e.pkg.id)); node.children.forEach(visit); };
  S.groupTree(parts.active).forEach(visit);
  v.rowOrder = [...order, ...folded("Landed", parts.landed), ...folded("Up next", parts.queued)];
  if (v.pkgSel && !partial && !v.rowOrder.includes(v.pkgSel)) v.pkgSel = null;
  return [
    taskHead(v, t, job, task, partial),
    task.asks.length ? div().px(10).pb(4).child(micro(t, "Needs you", signal().you)) : null,
    ...task.asks.map((ask) => div().pl(10).rounded(6).when(v.glowing === `ask:${ask.question.id}`, (el) => el.bg(tint(t.accent, "40"))).child(P.askBlock(v, t, ask.question))),
    task.decisions.length ? div().px(10).pt(4).pb(4).child(micro(t, "Decisions to review", t.dim)) : null,
    ...task.decisions.map((d) => div().pl(10).child(P.decisionBlock(v, t, d))),
    detailRow(v, t, job, ctx.detail),
    !task.total && !partial ? empty(t, "Not sliced into packages yet") : null,
    ...grouped(v, t, job, parts.active, ctx, wide),
    ...fold(v, t, job, "Landed", parts.landed, ctx, wide),
    ...fold(v, t, job, "Up next", parts.queued, ctx, wide),
  ];
}

// ---------- Levels ----------

// One task, as the panel's drill-in or as the task's own tab (`tab`: no way back, no new task).
export function taskLevel(v, t, job, ctx) {
  motionOf(v).pass += 1;
  const review = v.review?.jobId === job.id ? job.packages.find((pkg) => pkg.id === v.review.pkgId) ?? null : null;
  if (!review) v.review = null;
  v.shown = { jobId: job.id, bindings: J.jobBindings(job, ctx.bindings) };
  v.agentWatch = { key: job.id, bindings: v.shown.bindings };
  v.currentJob = job;
  const jctx = { ...ctx, offline: ctx.board.offline === true, review };
  return [bar(v, t, job.title, ctx.now, { create: false, back: !ctx.tab }), body(v, "lens-job", jobRows(v, t, job, jctx), 1100)];
}

// The topic's spaces as the dashboard's area filters: All, then each space with a repository, one
// per repository; a Space is its topic with one of them chosen. Chief spaces are left out.
function filters(v, t, path, desk) {
  const topic = desk.find((x) => x.id === path.topic);
  const made = shared(CHIEF_SPACES);
  const seen = new Set();
  const spaces = (topic?.spaces ?? []).filter((s) => {
    const repo = L.spaceRepo(s);
    if (!repo || seen.has(repo) || (topic.kind === "topic" && isChiefSpace(s, topic, made))) return false;
    seen.add(repo);
    return true;
  });
  if (!spaces.length) return null;
  const pill = (id, label, on, go) => Button.new(id).flex().flex_none().items_center().h(22).px(8).rounded(5).cursor_pointer()
    .font_family(SANS).text_size(12).bg(on ? tint(t.foreground, "14") : CLEAR).text_color(on ? t.foreground : t.muted)
    .hover((s) => s.text_color(t.foreground)).focus((s) => s.border(1).border_color(t.accent))
    .accessibility_label(label).on_click((_e, cx) => { cx.stop_propagation(); go(cx); }).child(label);
  return h_flex().id("space-filters").flex_none().px(v.compact ? 12 : 20).pt(10).gap(2).flex_wrap()
    .child(pill("filter-all", "All", !path.space, (cx) => v.openTopic(topic.id, cx)))
    .children(spaces.map((s) => pill(`filter-${s.id}`, [s.name || L.spaceRepo(s), s.machine].filter(Boolean).join(" · "), path.space === s.id, (cx) => v.openSpace(s.id, topic.id, cx))));
}

// A Topic or Space: the tasks touching it, then its small work. ctx: { board, desk, path, bindings, terminals, now }.
export function scopeLevel(v, t, ctx) {
  const { board, desk, path, now } = ctx;
  motionOf(v).pass += 1;
  const title = S.scopeTitle(path, desk);
  if (v.intake) return [bar(v, t, title, now), O.intakeForm(v, t)];
  const tasks = S.scopeTasks(path, desk, board.jobs, v.place, now);
  const cards = S.scopeCards(path, desk, board.cards, v.place);
  const moving = tasks.filter((task) => !task.later && task.job.moving.length);
  const folded = moving.length > 0 && moving.every((task) => v.folded(task.job.id));
  const fold = moving.length ? { folded, act: (cx) => v.foldAll(!folded, cx) } : null;
  return [bar(v, t, title, now, { fold }), filters(v, t, path, desk), body(v, "lens-scope", scopeRows(v, t, tasks, cards, `${path.topic}:${path.space ?? ""}`), 820)];
}
