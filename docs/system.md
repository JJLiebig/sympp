# Current System

sympp is a local planning and orchestration cockpit. Humans see product
progress while agents receive bounded assignments from the same ledger.
Delivery tracking usually begins after a human and agent have agreed on a
sufficiently concrete goal. Workers given ordinary tasks can operate without a
backend when persistent planning is not requested.

This guide describes implemented behavior. The approved beta direction is in
[Factory workflow](design/factory-workflow.md).

## Work Model

| Entity | Purpose |
|---|---|
| WorkRequest | Product goal, repository, base branch, constraints, asks, decisions, plan, and delivery state. |
| WorkPackage | Canonical bounded assignment from orchestrator planning through worker execution and delivery. |
| Card | One Herdr terminal's own work outside a WorkPackage (branch, PR, CI, review, asks), observed by the factory with no agent setup. |

A WorkPackage owns its goal, file scope, delivery repository/base, acceptance
criteria, optional validation/stop/review context, optional group path,
worktree, branch, PR, progress, readiness, blockers, and terminal
delivery evidence.
Dispatch activates that record; it does not create a second execution record.

A package's group is a text path such as `Backend / Billing`; the boards nest a
path under its first segment. Groups have no records of their own, and simple
WorkRequests leave packages ungrouped. Dependencies between packages form one
effective graph for cycle detection, unmet prerequisites, and dispatch
readiness. Visual card order and grouping do not create dependencies. The
orchestrator changes the plan with one atomic `edit_plan` call per change and reads
it with `read_work_request` views.

A WorkRequest's phase is derived on read from its packages and their endings,
while explicit completion and archive state are stored. The phase uses the
first match among `archived` (archived by the operator or retention), `done`
(explicitly marked done),
`intake` (no packages), `active` (a package is dispatched or ready), `planned`
(a package is still planned, even beside ended ones), `unresolved` (every
package ended, but every one was skipped or one does not resolve the goal) and
`done` (every package that was not skipped resolves the goal). Finished,
merged and no-PR endings resolve a goal; abandoned work does not, unless
delivered successors replace it. Superseded work requires every successor from
both its immutable delivery pointer and same-request `superseded_by`/`recut_as`
lineage to resolve; missing or cyclic successors leave the goal unresolved.
Open questions never change the phase. Writes to an archived WorkRequest are
refused until the operator restores it; nothing restores it implicitly.

A terminal gets a card when it is a child of a chief or orchestrator terminal, or
is labelled `sympp.card=1`, and works on a branch other than its base or has a
PR; dispatched workers (`sympp.role=worker`) never do. The factory's Observer
reads the terminal from its herdr-core, the branch from `git` in the terminal's
directory, and the PR, CI and Review Suite state (by the terminal's
`sympp.review_id` label) in the same sweep that watches packages. A card is
`working`, then `review_ci` once a PR is open, and ends `merged`, `done` (PR
closed, or terminal finished without a PR) or `dismissed` by the operator.
Unknown inputs never end a card. Cards create no WorkRequest, WorkPackage, or
dispatch. All ledger operations use MCP. The packaged
[agent skills](../packages/sympp/skills/) own operating procedures.

## Review And Delivery Authority

The owning orchestrator can set a goal brief, free-text ETA and request-wide wait
targets with `set_report`. The dashboard and `read_work_request` expose the
report with server-written times. A chief can record an explicit hold.
Use `parking: null` to clear the wait or hold and record when it ended.

A WorkRequest can carry an optional `default_review_mode`, set at creation with
`create_work_request` and updated later by the owning orchestrator or any chief
with `set_report` (`default_review_mode: null` clears it).

Asks are the only "Needs you". Only a chief opens one with `ask` on a
WorkRequest, optionally naming a package and a decision prompt. An ask is
`open` until it is `answered` or `withdrawn`. Both boards show open asks as
Needs you. The operator answers in the Herdr panel or through the operator HTTP
route. The board answer resolves the ask, then the factory submits a `<sympp>`
message with the full question and answer to the asking terminal. Only terminals
the factory's own herdr-core sees live receive it. The answer stays on the ask.
An ask on a package is withdrawn when the package ends. Archiving or completing
a WorkRequest withdraws its open asks.
Asks never block planning, dispatch or a phase.

A chief or orchestrator that makes an in-scope product call itself records it with
`record_decision(flag: true)`; any Herdr terminal may. The decision starts
`recorded` and waits on the board. The operator acknowledges it or sends
feedback over HTTP. The factory submits the full decision and feedback as a
`<sympp>` message to the recording terminal through the same delivery as
answers. Feedback that can't be delivered stays on the decision, marked
undelivered with its reason, until the operator dismisses the marker.

A declared review requirement identifies a provider and optional arguments,
such as `review-suite` with its selected mode. It can also name another plugin
or a human process. Results remain with the provider and worker handoff;
sympp does not require a duplicate review-completion record.

The worker procedure owns required checks and review convergence. MCP readiness
checks ledger prerequisites and current provider-backed PR metadata; a ready
state alone is not proof that every test or review requirement passed. See the
[worker procedure](../packages/sympp/skills/symphony-worker/SKILL.md)
for the authoritative handoff.

GitHub owns commits, PRs, checks, and merge state. sympp records the delivery
outcome so its completion projection is auditable and idempotent.

## Runtime Shape

```text
Codex MCP client
  -> installed plugin bridge
  -> local HTTP MCP endpoint
  -> sympp Elixir runtime
  -> local SQLite ledger
```

The first installed client starts the backend when necessary; later clients
attach to the same singleton. The launcher prefers loopback port `19998`, then
higher available ports. MCP and the packaged dashboard share that endpoint;
the runtime file records both URLs. Port `19999` belongs to source/Vite
development. See [Runtime](runtime.md) for lifecycle and installation details.

## System Boundaries

| Layer | Owns |
|---|---|
| Ledger | Requests, packages, questions, decisions, dependencies, ownership, progress, and delivery evidence. |
| MCP | Discovery, reads, owner-gated mutations, dispatch, readiness, and recovery. |
| Dashboard | Human projection of ledger, GitHub state, and runtime activity. |
| Plugin packages | Installation, launchers, and authoritative agent procedures. |
| GitHub | Branches, commits, PRs, checks, reviews, and merge truth. |

Workers receive a complete assignment, run native checks/review, and return a
normal PR or evidence handoff. The orchestrator owns dispatch, readiness, blockers,
and delivery reconciliation from the Herdr terminal that owns the WorkRequest;
workers make no sympp calls. The server derives repository, base branch and
worktree context from the ledger and validates supplied context against it.
Tool discovery is not authorization: writes still check terminal identity,
WorkRequest ownership and lifecycle state. See [Security](security.md).

`SPEC.md` and the non-sympp parts of `elixir/` describe upstream Symphony:
tracker polling, workspace management, Codex app-server execution, and runtime
observability. sympp adds its local ledger, MCP orchestration, plugin
runtime, dashboard, and GitHub delivery workflow alongside that behavior.

`ToolCatalog` and MCP handlers own live schemas and behavior.
[`mcp_contract.json`](../elixir/priv/symphony_plus_plus/mcp_contract.json) exports
the artifact fingerprint and complete tool-name sets for non-Elixir release
smoke tests. A runtime test keeps those names aligned with `ToolCatalog`; the
artifact does not duplicate schemas. The fingerprint covers protocol, inputs,
constraints, access and ownership. Tool and schema help can change without
changing compatibility. Start a fresh session to see updated help.

Every chief, orchestrator or card terminal is served the same tools, one schema
each; worker terminals get none. A refused tool call's `error.data` carries
`code`, `message`, `state` (the actual WorkPackage status, WorkRequest phase or
ask state, or `null` when the call names nothing that exists) and
`next_action`. Protocol and session errors keep their `reason`. Failed tool calls
are counted per day, tool, reason and layer in the ledger, without arguments;
`summarize_failed_mcp_calls` reads the counts.

### Delivered dependencies and stacked commits

A dependency is met only by delivered work: a prerequisite that ended
`pr_merged` or `completed_no_pr`, or a `superseded` or `skipped` one whose
same-WorkRequest successors all delivered. `finished` never satisfies a
dependent. `dispatch_work_package` refuses a package with an unmet
dependency; the refusal's `next_action` names each package it waits for,
including successors. Independent packages dispatch at once.

Every branch starts from its package's base and its PR targets it. A PR can't
qualify while it carries commits of another active package's open PR in the
same repository (`stacked_on_unmerged_work`): its next action is to remove that
package's unmerged commits or wait for its PR to merge. Commits reachable from the base never count; ended packages and a
package's own earlier PRs are left out. When two PRs share commits, the one
holding all of the other's commits and more is the stacked one; otherwise the
later-opened PR is. For short PRs, Sympp checks complete commit lists for shared
unmerged commits. When a commit list is incomplete or too long, Sympp runs
GitHub ancestry comparisons using the exact PR heads and current target branch
commits. When the available evidence cannot resolve a pair, qualification waits
for the affected PRs (`stale: stacking`). A sibling PR the Observer hasn't attached
yet is checked on its next sweep. The check matches exact commit IDs, so a
cherry-pick with a new commit ID is a different commit.

A ready-for-merge package can acquire a new integration blocker without changing
its readiness or reviewed evidence. The orchestrator declares the target with
`set_blocker`, following the
[orchestrator blocker procedure](../packages/sympp/skills/symphony-orchestrator/SKILL.md#report).
An active blocker makes the delivery board's `merge_eligibility.eligible` false.
The Observer checks for delivery, a closed PR or a withdrawn ask. An unavailable
lookup keeps the blocker waiting. Package targets use existing plan dependencies.
Workers route human decisions through the orchestrator or chief.

Before merging, the orchestrator checks the delivery board's `merge_eligibility`
and native checks/review. External merges are recorded truthfully even when out
of order; the board flags `delivery_order_violation` for remediation, including
after the prerequisite eventually delivers.

`dispatch_work_package` takes a `review_mode` (`fast`, `normal`, `deep` or
`none`) or falls back to the WorkRequest's `default_review_mode`; an explicit
`review_mode` wins, and the call fails if neither is set. Dispatch prepares the
package's factory worktree, writes the worker's assignment file under that
worktree's git dir, mints a Review Suite id (none for mode `none`) and returns a
ready `hc run` launch line labelled `sympp.role=worker`. The assignment file
shows the package's effective review mode and applicable
decisions, and review reads the same file. In `edit_plan`, `update_request`
accepts a replacement `constraints` object and refreshes existing active
assignments, while package edits refresh only affected assignments.
Dispatching a `dispatched` or `ready` package again reuses its
worktree, and a `ready` package returns to `dispatched` and must requalify. With
the same review mode it keeps the review id. With a different mode it stores the
new mode and mints a fresh review id (none for mode `none`), because Review
Suite fixes a review's mode once it starts; qualification then follows the new
review. If the worktree can't be prepared, the package stays dispatched and the
response carries the error and next action. In a worker terminal the sympp
bridge serves no tools. See the
[orchestrator procedure](../packages/sympp/skills/symphony-orchestrator/SKILL.md#dispatch).
Every `read_work_request` view has the same fields in JSON and TOON. The
`board` view shows the current PR head, checks, review, and merge eligibility
for live packages.
The factory's Observer watches dispatched packages: worker terminals through the
factory host's herdr-core, PRs, CI and merges through one batched GitHub GraphQL
read per minute, and the Review Suite cycle by its review id on the worker's
machine. Review progress for a branch with no PR is read when a board or detail
reader needs it. Explicit Review Suite successor links are followed to the latest
cycle on the same branch, preserving the dispatch id and predecessor outcomes.
It qualifies, unqualifies and records merges itself; `sync_pr` attaches
PRs it can't find. A review counts while Review Suite accepts it for the PR's
current head, including after a merge or rebase that leaves the PR's own patch
unchanged ([review across head changes](operator-board-api.md#review-across-head-changes)). A package whose GitHub
or review state can't be read is flagged `stale` and changes nothing, except
that a ready package whose PR moved to a new head goes back until that head's
checks and review are known.
A package qualifies only on passing CI. An orchestrator's manual `sync_pr` also
qualifies a head whose CI reports nothing when no PR snapshot recorded for the
repository has ever reported checks (kept per repository, so retention doesn't
erase it). Otherwise `sync_pr` with `ci_override`
(a non-blank reason) qualifies the current head while its CI is pending or
reports nothing; the override is stored on the package for that head, shows on
both boards as `ci_override`, and a new head clears it. Failing CI is never
overridden.
Check the board for merge eligibility and cleared dependencies. Pass the PR URL
to `sync_pr` for an on-demand refresh. The Observer sends terminal notices
for blockers that become impossible and for WorkRequests that become unresolved.
Terminal packages have no pending merge next action. WorkRequest reads expose
the derived `phase`, plus `next_action` when the operator has to act
(`complete_or_archive` for `unresolved`, `restore` for `archived`). Native Herdr
views show `done` and `unresolved` goals as Done and retain the dropped-package
count.
These contract changes require updated Skills and fresh MCP sessions after upgrade.
