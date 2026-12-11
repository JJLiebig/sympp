# Testing

Native acceptance uses TesterArmy e2e against candidate source. Build in the
hosted runner using the toolchain in `elixir/mise.toml`. Put its native binaries
on `PATH` before isolating runtime homes. Set `MIX_HOME` to a disposable build-tool
directory and `MIX_ARCHIVES` to its `archives` subdirectory; install Hex and Rebar
there with `mix local.hex --force` and `mix local.rebar --force`. Run
`mix deps.get` and `mix compile --warnings-as-errors` in `elixir/`, install the
root lock with `npm ci --ignore-scripts`, then run:

```text
ACCEPTANCE_CHECKOUT_SHA=$(git rev-parse HEAD) npm run test:e2e
node scripts/acceptance/check-report.mjs
```

The `api` target has no browser, engine, executor, or model. It uses zero
retries and a strict read-only cache. No recordings are needed.
Without a configured model, accidental agent acquisition fails before model
transport is constructed. Hosted acceptance supplies `E2E_OAUTH_CREDENTIALS={}`
and no provider credentials.

The bootstrap journey starts two real `mix sympp.mcp` processes with nonexistent
temporary homes and separate SQLite paths. It checks protocol initialization,
health, version, candidate revision, and independent ledger identities. Children
receive an explicit environment allowlist and stop before their temporary trees
are removed. This qualifies the candidate STDIO boundary; installed launcher and
Windows process qualification remain separate gates.

Factory journeys start the candidate cockpit on an ephemeral loopback port with
a separate disposable SQLite ledger. They use real HTTP MCP clients for request
creation, ownership, asks, decisions, plan edits, grouping,
repository scope, dependency refusal, ordinary dispatch, and explicit blockers.
Human choice validation also exercises the public operator answer route with its
required same-origin header and reads persisted answers through MCP. The cockpit
uses a dashboard origin without opening a browser or building UI assets. No worker
process, worker MCP call, live provider, or model is required for dispatch proof.
Each candidate retains a separate process log and exits before its temporary
ledger/home is removed.

Delivery journeys place a test-only `gh` subprocess on the candidate child's PATH.
It forwards actual argv to a controlled loopback HTTP provider and returns its
JSON and exit status. The factory and GitHub adapters run unchanged. This proves
adapter behavior and the external CLI protocol, not the real `gh` implementation,
GitHub HTTP compatibility, or live provider operation. No provider credentials
are supplied. MCP drives dispatch, dependency selection and reconciliation;
public operator reads observe stored qualification and request completion.
Provider and MCP receipts accompany the process logs, including failed calls.

Watcher journeys (delivery, stacking and cards) start the candidate as the
installed service runs it: the packaged supervision tree on a disposable ledger
(`tests/support/watcher.exs`). The Observer's two passes run only when the
journey asks and finish before it continues, so no timer runs between steps.
GitHub's HTTP API is the same loopback provider, answering GraphQL and REST
from the PR model `gh` reads; a test-only `hc` stands in for herdr-core; card
checkouts are real disposable Git repositories. This proves the Observer's
decisions on real inputs, not GitHub's GraphQL compatibility or a live
herdr-core.

Authority and recovery journeys use real candidate clients that assert distinct
synthetic Herdr terminal identities for ownership contention, read-only access
without an identity, operator Release, reconnects, terminal delivery, and an
actual backend restart. They start no managed worker agents. Liveness takeover,
answer and decision-feedback delivery, and product-call notices put a test-only
`hc` on the candidate's PATH. It answers from a controlled loopback herdr-core and
records what the factory types; it does not qualify a live Herdr. Offline denial uses the supported snapshot
operation on the disposable ledger. The failed-call journey checks that refused
calls are counted by tool and reason without their arguments.

Installed journeys install the skill with the Skills CLI into disposable homes.
Windows setup registers local Codex and Claude Code. Linux and macOS setup
registers a remote client of a candidate cockpit in factory repository mode,
which clones from a loopback Git smart-HTTP remote. The journey starts Codex's
registration from `config.toml` in a terminal of a test-only `hc` that serves
`hc connect` and `hc run` from a JSON file, runs the dispatch launch line through
it, and checks that the worker terminal's server lists no tools. The task
launcher journey uses the same `hc` and a test-only Codex config API. These
qualify sympp's use of the host, Herdr and Git protocols, not live Codex, Herdr
or a tailnet factory. Linux runs in native acceptance; macOS is a best-effort job
in its own non-blocking `macos-best-effort` workflow.

Keep precise lower-level checks for ownership races and herdr-core liveness,
along with stored authority and transaction qualifications. A repository-backed
failed-call journey does not qualify health calls that lack the selected ledger
context. Report that diagnostic limitation separately.

The `make-all` workflow requires native API acceptance, live browser acceptance,
installed Windows runtime, offline copy, Windows frontend and Linux frontend
checks, static checks, Dialyzer, and boundary checks when selected.
On PRs, Windows jobs run for their launcher, packaging, release, toolchain,
frontend and workflow inputs; ordinary Elixir source changes skip them.
Non-docs main pushes and manual runs include Windows.

Changes only to recognized documentation and skill Markdown files or
documentation diagrams skip runtime, frontend, native, offline and browser
qualification, including macOS. Docs-only PRs still run path selection, portable package consistency
(`node scripts/package-portable-skills.mjs --check`), PR description validation
and the aggregate `make-all` check, but skip runtime artifact builds.
Main runtime artifact publication is unchanged. The final gate accepts only
skips explicitly allowed by a successful path selection job.

Journeys are the main proof. ExUnit and the other non-journey suites keep only
boundary checks that a journey cannot reasonably prove:

- migration loading and locking, and stored constraints;
- true concurrency and atomicity: ownership races, SQLite contention, sequence
  retries and compare-and-set;
- native route authority, origin checks and secret redaction;
- worktree cleanup safety, and workspace path, symlink and shell safety;
- Windows process, port and path identity;
- packaging, release and MCP manifests;
- provider protocols, with live provider qualification opt-in.

Boundary checks run once, without partitions or coverage thresholds. Prove any
other behaviour in its owning journey, and delete tests that mirror the
implementation or repeat a journey. Sequential authorized clients do not prove
ownership races or SQLite contention. Fresh bootstrap still applies the full
migration chain. Populated historical upgrade fixtures through schema
20261201150000 are retired; the active ledger has already applied those migrations.
Qualify future upgrades from the shipped schema. Define expected outcomes from
requirements or external contracts before writing replacements.

Retain `.e2e/report.json`, traces, process logs, checkout/head/base revisions,
commands, and job timings as hosted artifacts. Distinguish literal definitions
from executed cases and logical guarantees, and handwritten support from
generated reports or replay cache. Report failures, skips, retries, and model
calls/tokens explicitly. Inventory and conversion measurements belong in PR
evidence, not current product guides.

On workstations subject to the runtime execution prohibition, all code
validation runs on GitHub-hosted CI. Local source/Git reads and edits remain
available. Do not run tests, builds, formatters, launchers, or runtime probes.

Task acceptance invokes the candidate's actual Mix CLIs with disposable homes,
databases and controlled external commands. It proves missing-spec rejection and
specific exemptions, demo no-force preservation and explicit force replacement,
cockpit loopback/origin refusal and opener overrides, and workspace hook branch
selection and provider failures. It does not infer live GitHub compatibility.
The cockpit's refusal to boot an offline snapshot without protection stays a
boundary check.

The committed MCP manifest is compared with the real bootstrap health response.
Installed launcher's contract mismatch refusal is a separate compatibility check.
The Windows launcher job retains local lifecycle and process ownership checks.

Portable native qualification starts from the candidate when the published runtime
has an incompatible MCP contract. Cold start, reuse, recovery and offline checks
still run; same-contract cross-revision refresh needs a compatible published baseline.

## Retention and worktrees (B2)

Retention journeys use public operator settings and lifecycle actions against
disposable candidate ledgers. Age fixtures stop the candidate before changing
timestamps; they never manufacture completion, archive, ownership or dispatch.
Card states and asks are watcher journeys; a dismissal racing a sweep stays a
boundary check. Migration loading, locking and precise contention remain
separate hosted storage checks.

Worktree journeys use real disposable Git repositories. They prove preparation,
replay, current remote bases, divergent local branch refusal and offline
preservation of copied worktree paths. Cleanup runs only from the automatic
queue when a package ends, and the cockpit fixture does not start its background
reconciler, so owned dirty cleanup, unsafe target refusal, removal recovery,
startup, scheduling and detached deletion obligations retain dedicated hosted
checks. Historical ownership, preflight persistence failure, Cargo target safety
and Windows partial removal remain separate qualifications.

## Operator board and inspector (B3)

The browser lane uses hosted-built candidate assets and real disposable candidate
MCP state. Operator settings, intake, archive and restore use the live backend
through the board's controls. Controlled GitHub and review-status
programs qualify discovery, command and parser behavior, not live providers or
the owning package's actual FAST review. The same-origin asset proxy does not
qualify origin denial; keep the endpoint's security checks.

Hosted browser acceptance runs the live board and inspector journeys once,
without recording or replay. The browser target uses strict read-only cache,
zero retries and no configured model. The report gate requires every discovered
case to pass in one attempt, with zero skips, model calls and model tokens.

The compiled inspector uses real request detail and invalidation with a synthetic
Herdr socket host. It qualifies binding, graph navigation, pinning, unknown
observations and refusal to focus an absent worker. It does not qualify a live
desktop or positive worker focus. Keep exact focus identity/races, controller
ownership, Windows protocols and terminal content isolation at their distinct
hosted boundaries.

## Upstream Symphony and providers (B5)

Upstream journeys launch the public Symphony CLI from candidate source with a
disposable workflow and home. Controlled Linear HTTP and app-server subprocess
peers exercise polling, workspace hooks, reconciliation, retries, workflow reload,
dynamic tools and status accounting. Public status reads and captured protocol
traffic establish outcomes without ExUnit or injected orchestrator state.
Public tracker API processes cover batched refresh and HTTP comment/state writes
that have no daemon HTTP entrypoint.

These journeys qualify adapter-owned behavior. Existing delivery journeys own
the controlled GitHub CLI boundary. Real Linear, GitHub, model-provider and SSH
compatibility remain separate opt-in qualifications; passing synthetic peers
does not establish live compatibility. Preserve distinct path/SSH/Windows safety,
simultaneous ownership and historical recovery checks where ordinary journeys
cannot reach the failure. All candidate execution occurs on hosted CI when the
workstation execution prohibition applies.
