// Pure sympp Lens model: the native hydrated board in, plain view data out. No GPUI, no Herdr imports,
// so every transformation here can be asserted on its own. Semantics follow the standalone board
// (elixir/assets/src/fresh/model.ts, report.tsx, board.tsx); nothing here is a second ledger.

export const BOARD_PATH = "/api/v1/sympp/herdr/dashboard";
export const DASHBOARD_PATH = "/sympp";
// v2 package progress, derived by the factory: a stored status (planned, dispatched, ready, ended)
// and, while dispatched, the step its signals show. One stage key per step.
export const STAGES = ["planned", "launching", "implementing", "review_ci", "ready", "ended"];
export const LIVE_STAGES = ["launching", "implementing", "review_ci", "ready"];
export const STAGE_LABEL = { planned: "Planned", launching: "Launching", implementing: "Implementing", review_ci: "Review/CI", ready: "Ready", ended: "Ended" };
// How a package ended, in words, and what that means for the task: merged and finished count as
// delivered, the rest as dropped.
export const ENDING_LABEL = { pr_merged: "Merged", finished: "Finished", completed_no_pr: "Completed", superseded: "Superseded", abandoned: "Abandoned", skipped: "Skipped" };
export const PHASE_LABEL = { intake: "Intake", planned: "Planned", active: "Active", unresolved: "Unresolved", done: "Done", archived: "Archived" };

const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LONG_REVIEW = 3 * HOUR;
const DORMANT_AFTER = 14 * DAY;
const RANK = { needs_you: 0, on_track: 3, idle: 4, parked: 5, settled: 6 };
const OUTCOMES = { pr_merged: "merged", completed_no_pr: "finished", finished: "finished", superseded: "dropped", abandoned: "dropped", skipped: "dropped" };
// Migrated endings keep the old terminal status they were recorded with.
const LEGACY_ENDINGS = { merged: "pr_merged", closed: "completed_no_pr", abandoned: "abandoned" };
const endingOf = (delivery) => (delivery?.outcome === "legacy" ? LEGACY_ENDINGS[delivery.legacy_status] : OUTCOMES[delivery?.outcome ?? ""] ? delivery.outcome : null) ?? null;
const LIVENESS = new Set(["live", "unknown", "finished"]);

// The factory names a terminal on a named core as "<core>/t8"; Herdr lists the same terminal on its
// own core as "t8". An address on any other machine stays as it is.
export function localAddress(address, coreName) {
  return coreName && typeof address === "string" && address.startsWith(`${coreName}/`) ? address.slice(coreName.length + 1) : address;
}

// Polling: modest, slower in the background and after failures. GPUI fetch has no streaming body.
export const POLL = { live: 15e3, quiet: 60e3, background: 60e3, retry: [15e3, 30e3, 60e3] };

// ---------- Endpoint ----------

export function normalizeEndpoint(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const base = value.trim().replace(/\/+$/, "");
  return /^https?:\/\/(?:\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::[0-9]{1,5})?$/i.test(base) ? base : null;
}

// Archived tasks come summarised; a sympp that doesn't know the option sends them whole.
export function boardUrl(endpoint) {
  return endpoint ? `${endpoint}${BOARD_PATH}?archived=summary` : null;
}

export function dashboardUrl(endpoint, explicit) {
  const match = typeof explicit === "string" ? explicit.trim().match(/^(https?:\/\/[^/?#\s]+)([/?#][^\s]*)?$/i) : null;
  return match && normalizeEndpoint(match[1]) ? match[0] : endpoint ? `${endpoint}${DASHBOARD_PATH}` : null;
}

// ---------- Fetch state ----------
// `data` is the last good read and survives failures; `error` says why the latest read failed.

export function initialFetch() {
  return { data: null, receivedAt: null, attemptAt: null, error: null, failures: 0 };
}

export function fetchSucceeded(state, data, now) {
  return { data, receivedAt: now, attemptAt: now, error: null, failures: 0 };
}

export function fetchFailed(state, error, now) {
  return { ...state, attemptAt: now, building: false, error, failures: state.failures + 1 };
}

export function fetchBuilding(state, now) {
  return { ...state, attemptAt: now, building: true, error: null, failures: 0 };
}

export function httpError(status) {
  if (status === 401 || status === 403) return `sympp refused this native read (${status}). Check the local sympp connection.`;
  if (status === 404) return "This sympp has no native board route (404). It needs the release with /herdr/dashboard.";
  if (status === 503) return "The sympp ledger is busy (503). Retrying.";
  return `sympp answered ${status}.`;
}

// Why an opened task's own read failed.
export function detailError(status) {
  if (status === 401 || status === 403) return httpError(status);
  return status === 404 ? "sympp no longer has this task." : `sympp answered ${status}. Try again.`;
}

export function networkError(endpoint) {
  const host = (normalizeEndpoint(endpoint) ?? "").replace(/^https?:\/\//i, "");
  return `Can't reach sympp at ${host || "the configured endpoint"}. Check the connection and retry.`;
}

export function nextDelay(state, active) {
  if (state.error) return POLL.retry[Math.min(state.failures - 1, POLL.retry.length - 1)] ?? POLL.retry[0];
  if (!active) return POLL.background;
  return state.data?.jobs.some((job) => job.state === "live" || job.needs.length > 0) ? POLL.live : POLL.quiet;
}

export function fetchDue(state, now, active) {
  if (state.attemptAt === null) return true;
  if (state.building) return now > state.attemptAt;
  return now - state.attemptAt >= nextDelay(state, active);
}

// Shown data is stale once a read failed, or once it is much older than the schedule allows.
export function isStale(state, now) {
  if (!state.data) return false;
  return Boolean(state.error) || now - state.receivedAt > 3 * POLL.quiet;
}

/// ---------- Board ----------

const jobDetails = (payload) => payload.work_request_details.filter((detail) => detail?.work_request?.id);

export function parseBoard(payload, base = null) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.work_request_details)) {
    throw new Error("sympp answered with something other than a board.");
  }
  const now = ms(payload.generated_at) ?? Date.now();
  // Jobs depend only on their detail and the snapshot clock. Match by identity, not position
  // (a pending delete shifts the list) or ID (a pending action can change that same job).
  const cache = base?.board.now === now ? base : null;
  if (cache?.payload === payload) return cache.board;
  const previous = cache && new Map(jobDetails(cache.payload).map((detail, i) => [detail, cache.board.jobs[i]]));
  const jobs = jobDetails(payload).map((detail) => previous?.get(detail) ?? buildJob(detail, now));
  const cards = cache && cache.payload.cards === payload.cards ? cache.board.cards : cardsOf(payload.cards);
  return { now, jobs, cards, offline: typeof payload.runtime?.offline === "boolean" ? payload.runtime.offline : null,
    reposRoot: typeof payload.runtime?.repos_root === "string" && payload.runtime.repos_root ? payload.runtime.repos_root : null };
}

// Current domain chiefs: live terminals labelled sympp.role=chief with a sympp.domain, as Start chief
// labels them. Labels name a candidate, never authority or liveness; the terminal only picks which
// bound session to check.
export function chiefsOf(terminalList) {
  return (terminalList ?? []).filter((t) => t?.state === "live" && typeof t.address === "string" && t.address &&
    t.labels?.["sympp.role"] === "chief" && typeof t.labels["sympp.domain"] === "string" && t.labels["sympp.domain"].trim())
    .map((t) => {
      const domain = t.labels["sympp.domain"].trim();
      return { domain, key: domain.toLowerCase(), repos: [], terminal: t.address, location: null };
    });
}

// The chief domain a request or package was created or dispatched under, if any.
function chiefOf(by) {
  return by?.kind === "chief" && typeof by.domain === "string" && by.domain.trim() ? by.domain.trim() : null;
}

function buildJob(detail, now) {
  const request = detail.work_request;
  const repo = request.repo_display || request.repo || "";
  const repoShort = shortRepo(repo);
  const area = Array.isArray(request.area_path) && request.area_path.length ? request.area_path : areaFor(request, repoShort);
  const packages = (detail.work_packages ?? []).map((slice) => buildPackage(slice, repo, now)).sort((a, b) => a.seq - b.seq);
  // Phases are the first segment of each package's group path, in the order their packages are planned.
  const phases = [...new Set(packages.map((pkg) => pkg.phase).filter(Boolean))];
  const titles = new Map(packages.map((pkg) => [pkg.id, pkg.title]));
  for (const pkg of packages) pkg.after = pkg.unmet.map((id) => titles.get(id) ?? id);

  const report = reportOf(request.operator_report, now);
  const owner = workedOnOf(request.worked_on);
  // Who asked or decided, named as the task's owner when it is that terminal.
  const known = (by) => (by && owner && by.address === owner.address ? { ...by, role: owner.role } : by);
  const asks = asksOf(detail.asks).map((ask) => ({ ...ask, by: known(ask.by), jobId: request.id }));
  const needs = asks.map((ask) => ({ key: ask.key, kind: "ask", label: "Needs you", text: ask.text, since: ask.since, jobId: request.id, pkgId: ask.pkgId, ask }));
  const live = packages.filter((pkg) => LIVE_STAGES.includes(pkg.stage));
  const done = packages.filter((pkg) => pkg.stage === "ended");
  const queued = packages.filter((pkg) => pkg.stage === "planned");
  const createdAt = ms(request.inserted_at) ?? now;
  const phase = PHASE_LABEL[request.phase] ? request.phase : packages.length ? "planned" : "intake";
  const settled = phase === "done" || phase === "archived";
  const job = {
    id: request.id,
    title: request.title || request.id,
    phase,
    repo,
    repoShort,
    repos: [...new Set([repo, ...packages.map((pkg) => pkg.repo)].filter(Boolean))],
    area,
    baseBranch: request.base_branch ?? null,
    offPrimary: offPrimary(request.base_branch, request.default_branch),
    createdAt,
    report,
    blockers: request.blockers ?? [],
    asks,
    needs,
    decisions: decisionsOf(detail.decisions_to_review).map((d) => ({ ...d, by: known(d.by), jobId: request.id })),
    owner,
    ownerStatus: request.owner_status ?? null,
    dispatchedBy: chiefOf(request.dispatched_by),
    packages,
    // Prerequisite → dependent package pairs from the effective execution graph.
    edges: (detail.product_tree?.execution_graph?.effective_edges ?? [])
      .map((edge) => [edge?.prerequisite_work_package_id, edge?.dependent_work_package_id]).filter(([pre, dep]) => pre && dep),
    counts: { live: live.length, queued: queued.length, done: done.length, dropped: done.filter((pkg) => pkg.outcome === "dropped").length, total: packages.length },
    state: settled ? "settled" : live.length > 0 || needs.length > 0 || phase === "unresolved" || request.blockers?.some((blocker) => !blocker.hold) ? "live" : "resting",
    lastMoveAt: Math.max(createdAt, ...packages.map((pkg) => pkg.since ?? 0)),
    deployFailed: deployFailed(request.deployments),
    // The board's own entry when it only summarises this archived task: its packages carry no PR,
    // review or worker until the task is opened (wholeJob).
    summary: detail.archived_summary === true ? detail : null,
    phases,
    moving: movingOf(packages, asks),
  };
  job.verdict = verdictOf(job);
  job.lane = laneOf(job, now);
  job.brief = report.brief ? report.brief.text : draftBrief(job);
  return job;
}

// A summarised task with its packages' signals and dependencies from its own read (`full`). The board
// is read more often, so everything it does say stays: labels, asks, decisions and package states.
export function wholeJob(job, full, now) {
  const idOf = (pkg) => pkg.work_package_id || pkg.id;
  const signals = new Map(full.work_packages.map((pkg) => [idOf(pkg), pkg]));
  return buildJob({ ...job.summary, archived_summary: false, product_tree: full.product_tree,
    work_packages: job.summary.work_packages.map((pkg) => ({ ...signals.get(idOf(pkg)), ...pkg })) }, now);
}

// What must change on the board before an opened archived task is worth reading again.
export function summaryRevision({ summary }) {
  // A review or worker can finish after Complete, with no change to the shelf's package fields.
  return summary.detail_revision ?? JSON.stringify([summary.work_request.archived_at, summary.work_packages]);
}

// The terminal working on a task, package or card, as the factory last observed it: live, not
// answering (unknown) or finished. An address the panel can focus, never proof by itself.
function workedOnOf(owner) {
  if (typeof owner?.address !== "string" || !owner.address.trim()) return null;
  return { address: owner.address.trim(), role: typeof owner.role === "string" ? owner.role : null,
    domain: typeof owner.domain === "string" && owner.domain.trim() ? owner.domain.trim() : null,
    liveness: LIVENESS.has(owner.liveness) ? owner.liveness : "unknown", since: ms(owner.since) };
}

// A terminal named only by its address (who asked, who recorded a decision): its liveness is what
// Herdr itself shows.
function terminalOf(address) {
  return typeof address === "string" && address.trim() ? { address: address.trim(), role: null, liveness: null, since: null } : null;
}

// A route the board hands over: only a plain path on this factory, so an action can only go back to
// where the board came from.
const routeOf = (route) => (typeof route === "string" && /^\/[^/\\]/.test(route) ? route : null);

// Open asks: the only source of Needs you. A task's asks carry their answer route; a card's answer on
// the same native route.
function asksOf(list) {
  if (!Array.isArray(list)) return [];
  return list.map((ask) => ({ ask, text: typeof ask?.text === "string" ? ask.text : ask?.question }))
    .filter(({ ask, text }) => typeof ask.id === "string" && ask.id && typeof text === "string" && text.trim() && (ask.state ?? "open") === "open")
    .map(({ ask, text }) => ({
      key: `ask:${ask.id}`, id: ask.id, text: text.trim(), prompt: promptOf(ask.decision_prompt),
      pkgId: ask.work_package_id ?? null, by: terminalOf(ask.asked_by), since: ms(ask.asked_at),
      route: ask.answer_route === undefined ? `/api/v1/sympp/herdr/asks/${encodeURIComponent(ask.id)}/answer` : routeOf(ask.answer_route),
    }));
}

function promptOf(prompt) {
  if (!prompt || typeof prompt !== "object" || !Array.isArray(prompt.options)) return null;
  const options = prompt.options.filter((o) => o?.id && o.label);
  return options.length ? { ...prompt, options } : null;
}

// Flagged decisions the person reviews, as the board lists them: recorded ones wait for Ack or
// Feedback; feedback that never reached its terminal stays until dismissed. Each action is the route
// the board gives; while the feedback is being typed there is none.
function decisionsOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((d) => d && typeof d.id === "string" && d.id && typeof d.decision === "string" && d.decision.trim())
    .map((d) => ({
      key: `decision:${d.id}`, id: d.id, text: d.decision.trim(), rationale: typeof d.rationale === "string" && d.rationale.trim() ? d.rationale.trim() : null,
      by: terminalOf(d.recorded_by), at: ms(d.created_at), state: d.review_state ?? "recorded",
      feedback: typeof d.feedback === "string" ? d.feedback : null,
      routes: { ack: routeOf(d.ack_route), feedback: routeOf(d.feedback_route), dismiss: routeOf(d.dismiss_route) },
    }))
    .map((d) => ({ ...d, undelivered: d.state === "feedback" && Boolean(d.routes.dismiss), sending: d.state === "feedback" && !d.routes.dismiss }));
}

// Small work outside any task: one card per eligible terminal with a branch or PR. Dismissed cards
// leave the panel.
const CARD_STATES = new Set(["working", "review_ci", "merged", "done"]);
// Review Suite's reading of a review: running, findings, done, or unknown when its host can't be read.
const REVIEW_STATE = { in_progress: "running", passed: "done", failed: "findings", inspection_needed: "findings", awaiting_reply: "findings", deadlock: "findings", convergence_pause: "findings", fast_cap: "findings" };
// A card's review: done only when the backend says it covers the current PR head; a pass on an older
// head is still pending.
function cardReview(review) {
  if (!review) return null;
  if (review.state === "done" || review.state === "unknown") return review.state;
  return review.status === "passed" ? null : REVIEW_STATE[review.status] ?? null;
}

function cardsOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((c) => typeof c?.id === "string" && c.id && CARD_STATES.has(c.state)).map((c) => {
    const id = c.id;
    const asks = asksOf(c.asks).map((ask) => ({ ...ask, cardId: id }));
    const repo = c.repository ?? null;
    const pr = c.pr ?? {};
    const review = c.review ?? null;
    return {
      id, task: typeof c.title === "string" && c.title.trim() ? c.title.trim() : c.branch ?? id, repo, repos: repo ? [repo] : [], branch: c.branch ?? null,
      owner: workedOnOf(c.worked_on), state: c.state, since: ms(c.since),
      pr: prOf({ status: pr.state, number: pr.number, url: pr.url, repository: pr.repository, checks: pr.ci }),
      review: { mode: null, state: cardReview(review), round: 1 },
      ci: null,
      asks, needs: asks.map((ask) => ({ key: ask.key, kind: "ask", label: "Needs you", text: ask.text, since: ask.since, cardId: id, pkgId: null, ask })),
    };
  });
}

function prOf(pr) {
  const repo = pr.repository ?? (typeof pr.url === "string" ? pr.url.match(/github\.com\/([^/]+\/[^/]+)\/pull\//i)?.[1] : null) ?? null;
  return { status: pr.status ?? null, number: pr.number ?? null, url: pr.url ?? null, repo, checks: pr.checks?.status ?? null, checksAt: ms(pr.checks?.changed_at) };
}

// The worker terminal the factory saw on a package: live while its core lists it running, finished
// once it ended, else not answering.
function workerOf(terminal) {
  if (typeof terminal?.address !== "string" || !terminal.address.trim()) return null;
  const liveness = terminal.state === "finished" ? "finished" : terminal.state === "live" && terminal.status !== "unknown" ? "live" : "unknown";
  return { address: terminal.address.trim(), role: "worker", liveness, since: null };
}

// Review Suite counts rounds from zero before the first; older signals carry no count.
function roundOf(review) {
  return Number.isSafeInteger(Number(review.round)) && review.round !== null && review.round !== undefined && review.round !== "" ? Number(review.round) : 1;
}

// The factory's derived progress of a dispatched package. A worker that exited without a PR stays
// in Implementing; its finished terminal says the rest.
const PROGRESS = { launching: "launching", implementing: "implementing", worker_exited: "implementing", review_ci: "review_ci" };
const repoKey = (repo) => String(repo).toLowerCase().replace(/\.git$/, "").split(/[\\/:]/).filter(Boolean).slice(-2).join("/");

function buildPackage(slice, jobRepo) {
  const pr = prOf(slice.pr_signal ?? {});
  const review = slice.review_signal ?? {};
  const ending = slice.status === "ended" || slice.delivery?.outcome ? endingOf(slice.delivery) ?? "abandoned" : null;
  const stage = ending ? "ended" : slice.status === "ready" ? "ready"
    : slice.status === "dispatched" ? PROGRESS[slice.progress] ?? "launching" : "planned";
  const statusLabel = ending ? null : pr.status === "closed" ? "Closed"
    : slice.operational_state?.key === "blocked" ? "Blocked" : null;
  const since = stage === "ended" ? ms(slice.delivery?.recorded_at) : stage === "planned" ? null : ms(slice.board_state?.entered_at) ?? ms(slice.dispatched_at);
  const repo = slice.repo_display || slice.repo || jobRepo || null;
  const group = typeof slice.group === "string" ? slice.group.split("/").map((part) => part.trim()).filter(Boolean) : [];
  return {
    id: slice.work_package_id || slice.id,
    title: slice.title || slice.id,
    repo,
    seq: slice.sequence ?? 0,
    // The orchestrator's group path ("Backend / Ledger"): its first segment is the package's phase.
    group,
    phase: group[0] ?? null,
    stage,
    statusLabel,
    blockers: slice.blockers ?? [],
    ending,
    outcome: ending ? OUTCOMES[ending] : null,
    since: since ?? ms(slice.inserted_at),
    untimed: since === null,
    createdAt: ms(slice.inserted_at),
    dispatchedAt: ms(slice.dispatched_at),
    dispatchedBy: chiefOf(slice.dispatched_by),
    doneAt: stage === "ended" ? since : null,
    failed: pr.checks === "failing",
    // Whether the package's repository runs CI at all; null while the board doesn't say.
    ci: typeof slice.repo_signal?.has_ci === "boolean" ? slice.repo_signal.has_ci : null,
    round: roundOf(review),
    pr,
    // An open PR into a repository this factory doesn't merge into: only Finish ends it.
    finishable: LIVE_STAGES.includes(stage) && pr.status === "open" && Boolean(pr.repo && repo) && repoKey(pr.repo) !== repoKey(repo),
    owner: workerOf(slice.worker_terminal),
    review: {
      type: review.type ?? null,
      mode: review.mode ?? null,
      // Review Suite's reading for the current head: running, findings or done.
      state: REVIEW_STATE[review.status] ?? null,
      round: roundOf(review),
      status: review.status ?? null,
      nextActor: slice.activity_signal?.waiting_reason === review.status ? slice.activity_signal?.next_actor ?? null : null,
      providerStatus: review.provider_status ?? null,
      nextAction: review.next_action ?? null,
      step: review.step ?? null,
      current: review.current ?? null,
      total: review.total ?? null,
      steps: Array.isArray(review.steps) ? review.steps.filter((s) => s?.name).map((s) => ({ name: s.name, state: s.state ?? null })) : null,
      observation: review.observation_state ?? null,
      observedAt: ms(review.observed_at),
      startedAt: ms(review.started_at),
      roundStartedAt: ms(review.round_started_at),
      history: (Array.isArray(review.round_history) ? review.round_history : []).map((h) => ({
        n: Number(h?.number), lane: h?.lane ?? null, step: h?.step ?? null, status: h?.status ?? null,
        startedAt: ms(h?.started_at), finishedAt: ms(h?.finished_at),
        outcome: h?.outcome ?? null, findings: Number.isSafeInteger(h?.findings) ? h.findings : null,
      })).filter((h) => Number.isSafeInteger(h.n) && h.n > 0),
    },
    unmet: slice.dependency_signal?.unmet_work_package_ids ?? [],
    after: [],
  };
}

// ---------- Package progress ----------

// The PR's checks as one live signal, apart from the step line: "waiting" before they start, then
// "running", "passed" or "failed"; "unknown" when the PR's checks can't be read. Checks the PR
// reports always show. `has_ci` comes from the local checkout's workflows, so it only decides whether
// a repository keeps an empty slot before then. Works for packages and cards alike.
const CHECKS = { pending: "running", passing: "passed", failing: "failed", unavailable: "unknown" };
const REPORTED = new Set(["running", "passed", "failed"]);
export function ciOf(item) {
  if (item.stage === "ended" || item.state === "merged" || item.state === "done") return null;
  const state = CHECKS[item.pr.checks] ?? "waiting";
  return REPORTED.has(state) || item.ci === true ? state : null;
}

// A live package's way from build to merge, as the web board draws it: Build until a PR opens;
// Review/CI is Review once a review runs and Checks before it; Ready is Merge.
export const LIFECYCLE = ["Build", "PR", "Checks", "Review", "Merge"];
export const REVIEW_SLOT = 3;
export function lifecycleSlot(pkg) {
  if (pkg.stage === "ready") return 4;
  if (pkg.stage === "review_ci") return pkg.review.mode && pkg.review.mode !== "none" && pkg.review.state ? REVIEW_SLOT : 2;
  return pkg.pr.number ? 1 : 0;
}

// A package at work: live, or not yet ended with an ask on it.
export const isActive = (pkg, needsYou) => LIVE_STAGES.includes(pkg.stage) || (pkg.stage !== "ended" && needsYou);

// Who or what a package at work waits on, in a word: the person while an ask names it; the worker
// while it builds, fixes failing checks or answers review findings; else the step itself. A PR into
// another repository waits on that repository. tone: "you", "warn" (its worker is gone or silent)
// or "dim".
const wait = (text, tip, tone = "dim") => ({ text, tip, tone });
const WORKER = { live: wait("worker", "Waits on its worker"), unknown: wait("no answer", "Its worker isn't answering", "warn"),
  finished: wait("exited", "Its worker exited", "warn") };
// What a blocked package waits on: one short line per blocker that hasn't cleared, and the first of
// them that can be opened. A PR target is `owner/name#number`.
export function blockedOn(blockers) {
  const open = (Array.isArray(blockers) ? blockers : []).filter((blocker) => blocker?.state !== "cleared");
  if (!open.length) return null;
  const target = open.find((blocker) => blocker.target?.kind && blocker.target?.id)?.target ?? null;
  const [repo, number] = target?.kind === "pr" ? target.id.split("#") : [];
  return { lines: open.map(blockerLine), target: target && (repo ? { ...target, url: `https://github.com/${repo}/pull/${number}` } : target) };
}

const HOLD_TEXT = 80;
function blockerLine(blocker) {
  const target = blocker.target;
  const summary = typeof blocker.summary === "string" ? blocker.summary.trim() : "";
  const clipped = summary.length > HOLD_TEXT ? `${summary.slice(0, HOLD_TEXT - 1).trimEnd()}…` : summary;
  const what = blocker.hold || !target ? (clipped ? `hold: ${clipped}` : "hold")
    : target.kind === "pr" ? `PR ${target.id.split("/").pop()}`
    : target.kind === "work_package" ? `${target.id} (package)`
    : target.kind === "work_request" ? `${target.id} (WorkRequest)`
    : `ask ${target.id}`;
  return blocker.state === "impossible" ? `impossible: ${what}, replan` : what;
}

export function waitsOn(pkg, needsYou) {
  if (needsYou) return wait("you", "Waits on you", "you");
  if (pkg.statusLabel) return null;
  // Only an actual conversation action assigns a wait; cached review statuses can outlive it.
  const conversation = ["awaiting_reply", "deadlock", "convergence_pause", "fast_cap"].includes(pkg.review.status);
  if (conversation && pkg.review.nextActor === "orchestrator") return wait("orchestrator", "Waits on its orchestrator");
  if (conversation && pkg.review.nextActor === "worker") return WORKER.live;
  if (pkg.stage === "launching") return wait("starting", "Its worker is starting");
  if (pkg.finishable) return wait(shortRepo(pkg.pr.repo), `Waiting for ${pkg.pr.repo} to merge this`);
  if (pkg.stage === "ready") return wait("merge", "Ready to merge");
  if (pkg.stage === "review_ci" && !pkg.failed && (pkg.review.state !== "findings" || conversation)) {
    if (pkg.review.state === "running") return wait("review", "Waits on its review");
    if (pkg.pr.checks === "unavailable") return wait("checks", "Its checks can't be read", "warn");
    const ci = ciOf(pkg);
    if (ci === "running" || ci === "waiting") return wait("checks", "Waits on its checks");
    return pkg.review.state === "done" ? wait("merge", "Reviewed, ready to merge") : wait("review", "Waits on a review");
  }
  return WORKER[pkg.owner?.liveness ?? "live"];
}

// A task's packages at work, in planned order, each with its lifecycle slot (null while planned)
// and what it waits on. Worked out once per read so a scope draws them without deriving anything.
function movingOf(packages, asks) {
  return packages.map((pkg) => ({ pkg, needsYou: asks.some((ask) => ask.pkgId === pkg.id) }))
    .filter(({ pkg, needsYou }) => isActive(pkg, needsYou))
    .map(({ pkg, needsYou }) => ({ pkg, slot: pkg.stage === "planned" ? null : lifecycleSlot(pkg), waits: waitsOn(pkg, needsYou) }));
}

function reportOf(report, now) {
  const note = (text, at) => (text ? { text, at: ms(at) ?? now } : null);
  const parking = report?.parking && !report.parking.resumed_at ? report.parking : null;
  return {
    brief: note(report?.brief?.text, report?.brief?.written_at),
    eta: note(report?.eta?.text, report?.eta?.written_at),
    parked: note(parking?.hold ?? parking?.reason, parking?.parked_at),
  };
}

function deployFailed(deployments) {
  return Object.values(deployments ?? {}).some((repo) => repo?.dev?.status === "failed" || repo?.prod?.status === "failed");
}

// A review in its third round or past three hours is a road bump. Its time runs from the recorded
// review start, else from when the package reached Review/CI.
export function reviewBumps(pkg, now) {
  if (pkg.stage !== "review_ci") return [];
  const from = pkg.review.startedAt ?? pkg.review.roundStartedAt ?? (pkg.untimed ? null : pkg.since);
  return [
    pkg.round >= 3 ? { kind: "rounds", text: `Review is on round ${pkg.round}` } : null,
    from !== null && now - from > LONG_REVIEW ? { kind: "long", text: `In review for ${span(now - from)}` } : null,
  ].filter(Boolean);
}

function verdictOf(job) {
  if (job.needs.length > 0) return "needs_you";
  if (job.report.parked) return "parked";
  if (job.state === "settled") return "settled";
  return job.counts.live === 0 ? "idle" : "on_track";
}

function laneOf(job, now) {
  if (job.phase === "archived") return "archived";
  if (job.report.parked && job.needs.length === 0 && job.state !== "settled") return "parked";
  if (job.needs.length > 0 || job.state === "live") return "moving";
  if (job.state === "settled") return job.deployFailed ? "moving" : now - job.lastMoveAt < DAY ? "landed" : "settled";
  if (job.counts.done === 0) return "backlog";
  return now - job.lastMoveAt < DORMANT_AFTER ? "moving" : "dormant";
}

// A freshly drawn board ages on the view's clock even when the parsed response is reused.
export function withCurrentLanes(board, now) {
  let jobs = null;
  for (const [index, job] of board.jobs.entries()) {
    const lane = laneOf(job, now);
    if (lane === job.lane) continue;
    jobs ??= board.jobs.slice();
    jobs[index] = { ...job, lane };
  }
  return jobs ? { ...board, jobs } : board;
}

function draftBrief(job) {
  const { live, queued, done, total } = job.counts;
  if (job.needs.length > 0) return `Waiting on you: ${job.needs[0].text}`;
  if (job.report.parked) return `Parked: ${job.report.parked.text}`;
  if (job.phase === "unresolved") return "Every package has ended, but not all of them landed.";
  if (job.state === "settled") {
    if (job.counts.dropped) return `${total - job.counts.dropped} of ${total} packages finished; ${job.counts.dropped} dropped.`;
    return total ? `All ${total} packages have landed.` : "Closed.";
  }
  if (total === 0) return "Not sliced into packages yet.";
  if (live === 0) return `Between packages: ${done} of ${total} landed, ${queued} up next.`;
  return `${live} of ${total} packages moving. ${done} landed.`;
}

// ---------- Board view ----------

// Lanes in reading order. Needs-you items are pulled out separately; their jobs still sit in "moving".
export function lanesOf(jobs) {
  const lanes = { moving: [], parked: [], backlog: [], landed: [], dormant: [], settled: [], archived: [] };
  for (const job of jobs) lanes[job.lane].push(job);
  lanes.moving.sort((a, b) => RANK[a.verdict] - RANK[b.verdict] || b.lastMoveAt - a.lastMoveAt);
  for (const key of ["parked", "backlog", "landed", "dormant", "settled", "archived"]) lanes[key].sort((a, b) => b.lastMoveAt - a.lastMoveAt);
  return lanes;
}

// How many tasks and cards need the person, and how many packages move.
export function verdictCounts(jobs, cards = []) {
  const counts = { needs: 0, moving: 0, planned: 0 };
  for (const item of [...jobs, ...cards]) {
    if (item.needs.length > 0) counts.needs += 1;
    counts.moving += item.counts?.live ?? 0;
    if (item.lane === "backlog") counts.planned += 1;
  }
  return counts;
}

// ---------- Terminal bindings ----------

// Another machine's agents are checked by the helper of the sympp skill setup installed there, with
// that machine's node. Its commands start in its home, on its core session.
export const INSTALLED_HELPER = { node: "node", helper: ".agents/skills/sympp/scripts/sympp-herdr.js" };

// Labels identify candidates, never proof. Only trusted host configuration, or the installed helper on
// another machine, chooses executable paths.
export function discoverBindings(hosts, terminalList) {
  return (terminalList ?? []).flatMap((terminal) => ["launch", "session"].flatMap(kind => {
    const labels = terminal.labels ?? {};
    const prefix = kind === "session" ? "sympp.session_" : "sympp.";
    const identityKey = kind === "session" ? "sympp.session_id" : "sympp.launch_id";
    const jobId = labels[`${prefix}work_request_id`] || null;
    const pkgId = labels[`${prefix}work_package_id`] || null;
    const role = labels[`${prefix}role`] || "agent";
    if (!labels[identityKey] || (!jobId && (kind !== "session" || (!pkgId && role !== "chief")))) return [];
    const address = terminal.address;
    if (typeof address !== "string" || !address) return [];
    const split = address.indexOf("/");
    const machine = split < 0 ? null : address.slice(0, split);
    const terminalId = split < 0 ? address : address.slice(split + 1);
    const host = hosts?.[machine ?? "local"] ?? (machine ? INSTALLED_HELPER : null);
    const pid = Number(labels[`${prefix}pid`]);
    const processId = kind === "session" ? Number(labels[`${prefix}process_id`]) : null;
    const receipt = labels[`${prefix}receipt`];
    const identity = typeof labels[`${prefix}core_id`] === "string" && Number.isSafeInteger(pid) && pid > 0 && pid === terminal.pid
      && (kind !== "session" || (Number.isSafeInteger(processId) && processId > 0));
    const absoluteReceipt = typeof receipt === "string" && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(receipt);
    const configured = typeof host?.node === "string" && Boolean(host.node) && typeof host?.helper === "string" && Boolean(host.helper);
    return [{
      kind, processId, jobId, pkgId,
      role, address, terminalId, machine,
      provider: { codex: "Codex", claude: "Claude", opencode: "OpenCode" }[labels["sympp.provider"]] || "Agent",
      status: typeof terminal.status === "string" ? terminal.status : terminal.status?.state ?? null,
      launchId: labels[identityKey], coreId: labels[`${prefix}core_id`], pid, receipt,
      host: configured ? host : null,
      available: configured && identity && absoluteReceipt && terminal.state === "live",
      unavailable: !configured ? "Agent helper unavailable" : "Agent is no longer running",
    }];
  }));
}

export function bindingsFor(bindings, jobId, pkgId) {
  return bindings.filter(b => b.pkgId === (pkgId ?? null) &&
    (b.jobId === jobId || (b.kind === "session" && b.jobId === null && b.pkgId !== null)))
    .filter((b, index, matches) => matches.findIndex(other => other.address === b.address && other.role === b.role) === index);
}

// A chief has no job of its own: its bindings are the chief sessions bound in its own terminal. They
// still need the helper check before anything says Live.
export function chiefBindings(bindings, chief) {
  if (!chief?.terminal) return [];
  return bindings.filter((b) => b.kind === "session" && b.role === "chief" && b.address === chief.terminal)
    .filter((b, index, matches) => matches.findIndex((other) => other.address === b.address) === index);
}

export function bindingCheckArgs(binding) {
  return [binding.host.helper, "check", "--receipt", binding.receipt,
    ...(binding.host.session ? ["--session", binding.host.session] : []), "--json"];
}

export function agentDestination(binding, paneList, spaceList) {
  const pane = paneList.find(p => p.terminal === binding.address);
  if (pane) return { pane: pane.pane };
  const sameMachine = space => (space.machine ?? null) === binding.machine;
  const space = spaceList.find(space => space.active && sameMachine(space)) || spaceList.find(sameMachine);
  if (!space) throw new Error("Open a space on the agent's machine, then try again.");
  return { space: space.id, alongside: space.active === true };
}

// Recheck after the asynchronous helper call: the terminal may have been replaced meanwhile.
export function checkedBinding(binding, result, terminalList) {
  if (!binding.available || result?.code !== 0) return false;
  let receipt;
  try { receipt = JSON.parse(result.stdout); } catch { return false; }
  if (binding.kind === "session" && (receipt.kind !== "session" || receipt.process_id !== binding.processId || receipt.role !== binding.role)) return false;
  if (receipt.state !== "live" || receipt.core_id !== binding.coreId || receipt.terminal_id !== binding.terminalId ||
      receipt.pid !== binding.pid || receipt.launch_id !== binding.launchId ||
      receipt.work_request_id !== binding.jobId || (receipt.work_package_id ?? null) !== binding.pkgId) return false;
  const current = discoverBindings({ [binding.machine ?? "local"]: binding.host }, terminalList)
    .find(b => b.address === binding.address && b.kind === binding.kind);
  return Boolean(current?.available && current.coreId === binding.coreId && current.launchId === binding.launchId &&
    current.pid === binding.pid && current.processId === binding.processId && current.role === binding.role &&
    current.receipt === binding.receipt && current.jobId === binding.jobId && current.pkgId === binding.pkgId);
}

export function span(value) {
  const minutes = Math.max(0, Math.round(value / MINUTE));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${String(minutes % 60).padStart(2, "0")}m` : `${Math.round(hours / 24)}d`;
}

export function ago(at, now) {
  if (at === null || at === undefined) return null;
  const text = span(now - at);
  return text === "now" ? "just now" : `${text} ago`;
}

function sentence(code) {
  const text = String(code).replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Without the operator's area, a GitHub repository is filed under its owner, as the board files it. A display
// name can be a bare repository name, so the remote is read first; local paths and bare names have no owner.
const GITHUB_SLUG = /^(?:https?:\/\/github\.com\/|git@github\.com:)?([a-z\d](?:[a-z\d-]*[a-z\d])?)\/([\w.-]+?)(?:\.git)?\/?$/i;

function areaFor(request, repoShort) {
  for (const name of [request.repo_remote, request.repo_display, request.repo]) {
    const slug = typeof name === "string" ? GITHUB_SLUG.exec(name.trim()) : null;
    if (slug) return [slug[1], slug[2]];
  }
  return ["Unfiled", repoShort || "Unknown"];
}

export function shortRepo(repo) {
  return String(repo).replace(/[\\/]+$/, "").replace(/\.git$/i, "").split(/[\\/:]/).filter(Boolean).pop() ?? "";
}

function offPrimary(base, defaultBranch) {
  if (!base) return false;
  return defaultBranch ? base !== defaultBranch : !/^(main|master)$/.test(base);
}

function ms(value) {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? time : null;
}
