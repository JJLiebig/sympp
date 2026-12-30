# Operations

This page maps each job to its authoritative entrypoint. Agent procedures live
in packaged skills and are not repeated here.

## Install And Open

Install the Linux factory with [Linux factory service](linux-service.md) and
connect desktop clients (Windows, macOS, Linux) with
[Portable skills](portable-skills.md). See [Install and run](runtime.md) for
updates and recovery.

From any configured client:

```sh
sympp status
sympp board
```

`sympp board` opens `/sympp/board` in your default browser, signed in without
printing credentials. Direct Tailscale tailnet browsers can also open
`http://<factory-host>:19998/sympp/board` directly.

## Work Board

The board lists goals, one per WorkRequest, with the ones that need you first:
a goal whose chief asks you something, then goals with a road bump or
stalled work, then goals on track. Parked, dormant, not-started and settled
goals sit on shelves that open on demand, and recently merged work is listed
under Landed.

Each goal shows a verdict, the orchestrator's brief and ETA, and its packages as
Done, Now and Up next along Build, PR, Checks, Review and Merge. Outline,
Briefing and Phases (keys `1` to `3`) show the same goals in different shapes;
Show sets how much each goal opens. Choose an area to narrow the board.
This browser remembers your view, Show setting and area across reloads and new
tabs; a `view`, `show` or `area` query parameter in a link overrides what is
saved.

The header says whether you are needed and names each open question; the tab
title and icon repeat it. A line under the header sums up what changed since
you last looked, and each figure on it takes you to the goals behind it.

Each goal is worked on by at most one Herdr terminal. The board API reports that
terminal and whether it is live, unknown or finished; if an owner crashed on a
machine the factory can't see, any chief can call `release_work_request`.
The next owner-gated write takes the goal. See
[worked on by](operator-board-api.md#worked-on-by).

On a phone, or any screen up to 640 px wide, the board has two tabs at the
bottom. Needs you holds questions, what is broken (failing checks, failed
deploys), what is stuck (unresolved goals, owners that stopped answering,
pull requests waiting on another repository, workers that exited) and decisions
to review, each with its action. Goals lists every goal with what is moving.
A goal opens on its own screen with its phases; back returns to the list.
The phone always shows the present, without a replay bar.

Use a goal's menu to mark it done, archive it or delete it. You can also
archive a whole shelf. Marking a goal done skips planned work and abandons
work in progress. The observer then stops workers it can locate by their
recorded launch machine. None of these actions merges a pull request.

The board rereads the ledger as soon as it changes and checks every few
minutes in case it missed a change. If a read fails, it keeps the last
view and says the connection is lost.

An answered question leaves the board at once. The board says when the answer
reached the terminal that asked. If it never arrives, for example because the
factory restarted while typing it, the question comes back under Needs you
marked Undelivered, with the answer to copy into that terminal by hand. The
board never sends an answer again on its own.

The `sympp` mark opens the settings: after how many days finished and
never-started goals are archived, when archived goals are deleted for good, and
two switches for this machine. Nothing changes until it is saved; a shorter
limit then applies at once.

The board does not create requests. Start one from a trusted Herdr MCP session.

An optional orchestrator report gives the goal a brief, free-text ETA and request-wide
waits. `read_work_request` lists only waiting or impossible blockers.
On the board and in the Herdr panel, a package with an open blocker shows a red
Blocked label in its status column. Hovering it lists what still blocks the
package, and clicking it opens the first blocker (a PR in the browser, or the
package, WorkRequest or ask on the board). Cleared blockers are not shown on the
board. An impossible target calls for replanning. A chief can record a hold that
stays in place until someone clears it. Legacy free-text holds ask for
reclassification. Questions from a chief appear as Needs you. See the
[orchestrator procedure](../packages/sympp/skills/symphony-orchestrator/SKILL.md#report)
for optional milestone updates.

MCP `read_work_request` defaults to a status overview with phase, next action
and actor, report preview, open asks, live packages, ended counts, and recent
decisions. The `plan` view shows live packages and dependency delivery, and
`board` shows delivery evidence and next actions. `package` reads one
contract, `request` reads the brief and constraints, and `ask` and
`decision` read individual entries by ID. `flagged_decisions` includes
acknowledged calls.

For owners and chiefs, the first page of the overview and `board` highlights
the dependency with the most combined waiting time. Each planned package
counts from dispatch of its sole remaining prerequisite or the later time
it became otherwise ready. The note requires at least one hour of waiting
and two combined task-hours. Explicit holds suppress it.

Pass `next_cursor` as `cursor` with the same view and IDs to read the next
page. Oversize documents return ordered `chunk` strings. Concatenate them and
parse the result as JSON. Start the read again if its cursor expires after a
change to the document or row list.

Run `sympp update` and open fresh MCP sessions to load updated tool schemas.

### Herdr Panel And Execution Inspector

When `herdr-app` is on `PATH`, client setup (`sympp --server <ssh-host>`) and
`sympp update` automatically install and verify the native Herdr-next panel
(`mods/sympp`). You can also install or open it manually from a checkout, replacing `jjdev` with your SSH host.

```sh
node integrations/herdr-next/install.mjs --server jjdev --open overview
```

See [sympp in Herdr-next](../integrations/herdr-next/README.md) for panel
options, shortcuts, and desk-mod contracts (and
[sympp × Herdr-next](design/herdr-next-integration.md) for the target contract).

For the optional Herdr execution inspector plugin:

```sh
herdr plugin install JJLiebig/sympp --ref main --yes
```

When a Herdr tab contains an sympp orchestrator that has written to a WorkRequest it
owns, one execution inspector opens to its right. It follows that tab's focused
agent and stays compact for a trivial WorkRequest. Larger or branching work
shows its execution frontier.

- `Up`/`Down` or `k`/`j`: select a WorkPackage.
- `Enter`: focus the one live Codex pane whose session exactly owns it.
- `p`: pin or unpin the current WorkRequest.
- `q`: close the inspector. It stays closed until the owned WorkRequest changes.

The board and inspector detail API carry the owning terminal separately from the
current observed run. Activity includes the actual stage,
native review progress and next action, dependency waits, latest update, and
current, stale, or unknown observation state. Review elapsed time is
available only when the provider supplies a start time; missing timing stays
unknown. Opening inspector details refreshes native review observations directly.
Missing panes or actors do not transfer ownership or prove completion.

The inspector shows these facts for the selected package, with pane connected,
missing or disconnected reported separately from
runtime freshness. Unknown timing and observations remain explicit.

## Choose A Flow

| Need | Entry point |
|---|---|
| Implement one assigned package | [sympp worker](../skills/sympp/references/symphony-worker/procedure.md) |
| Clarify and slice a WorkRequest | [sympp orchestrator](../skills/sympp/references/symphony-orchestrator/procedure.md) |
| Turn an idea into a WorkRequest and settle product calls | [sympp chief](../skills/sympp/references/symphony-chief/procedure.md) |
| Inspect human progress | Work board and Herdr panel / execution inspector |

All agent-facing sympp ledger reads and writes use configured MCP tools.
Workers given ordinary tasks need no backend. Shell commands remain for installation, startup, diagnosis, upgrade,
and recovery; recover MCP before continuing required ledger work.

The packaged skill is the procedure. Assignment text should contain only the
specific goal, scope, evidence, constraints, review requirement, and desired
output.

## WorkRequest Flow

1. Create a WorkRequest from a Herdr terminal.
2. Give an orchestrator the WorkRequest id; its first plan write makes its terminal
   the owner.
3. Answer the asks the board shows as Needs you, and acknowledge or give
   feedback on the decisions agents flag for review.
4. Let the orchestrator plan WorkPackages, optional group paths and dependencies.
5. Dispatch dependency-ready WorkPackages to isolated workers.
6. Merge reviewed pull requests.
7. Reconcile or record terminal delivery evidence.

Use [delivery recovery](runbooks/delivery-recovery.md) when GitHub and the
ledger disagree after a merge or abandoned execution.

## Developer Visual QA

For cheap board iteration without a backend or Blood compiler:

```sh
make demo                            # Vite demo server on 0.0.0.0 (sample data)
npm --prefix assets run dev:snapshot # Board served from a captured ledger snapshot
```

For a full cockpit with synthetic data, use the [isolated native example](../blood/README.md#run-locally).

## Runtime Problems

Use [Install and run](runtime.md) for Skills ownership, client recovery, and
offline inspection, and [Linux factory service](linux-service.md) for systemd
logs and rollback. Do not repair an installed runtime from a developer checkout.
