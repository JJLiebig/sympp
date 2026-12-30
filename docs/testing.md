# Testing

Native acceptance uses TesterArmy `e2e` against the compiled Blood binary. On
Linux `x86-64-v3`, install Node from root `mise.toml` and Blood `v0.0.26` per
[blood/README.md](../blood/README.md), build the candidate with `make release`
(or `make build` and `make -C blood assets`), install root acceptance
dependencies with `npm ci --ignore-scripts`, and run:

```sh
SYMPP_BLOOD_BIN="$PWD/blood/bin/sympp" \
  ACCEPTANCE_CHECKOUT_SHA="$(git rev-parse HEAD)" \
  E2E_OAUTH_CREDENTIALS='{}' E2E_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 \
  npm run test:e2e
node scripts/acceptance/check-report.mjs
```

The `api` target has no browser, engine, executor, or model. It uses zero
retries and a strict read-only cache; no recordings are needed. Without a
configured model, accidental agent acquisition fails before model transport is
constructed. Hosted acceptance supplies `E2E_OAUTH_CREDENTIALS='{}'` and no
provider credentials.

## Journeys

- **Bootstrap:** starts two real `blood/bin/sympp sympp.mcp` processes with
  nonexistent temporary homes and separate SQLite paths. Checks protocol
  initialization, health, version, candidate revision, and independent ledger
  identities. Children receive an explicit environment allowlist and stop
  before their temporary trees are removed.
- **Factory planning and control:** starts `blood/bin/sympp sympp.cockpit` on
  an ephemeral loopback port with a disposable SQLite ledger. Real HTTP MCP
  clients exercise request creation, ownership, asks, decisions, plan edits,
  grouping, repository scope, dependency refusal, ordinary dispatch, explicit
  blockers, and public operator answer routes with same-origin checks. No
  worker process, worker MCP call, live provider, or model is required.
- **Delivery:** places a test-only `gh` subprocess on the candidate's `PATH`
  that forwards argv to a controlled loopback HTTP provider. Proves adapter
  behavior and CLI protocol without live GitHub access or credentials.
- **Watcher (delivery, stacking, cards, worktree cleanup):** starts
  `blood/bin/sympp watcher` on a disposable ledger, stepping Observer passes
  explicitly on stdin (`sweep`, `terminals`) so no timer races steps. Uses the
  loopback GitHub GraphQL/REST provider, a test-only `hc`, and real disposable
  Git repositories. Proves Observer decisions on real inputs, not live GitHub
  or live `herdr-core`.
- **Authority and recovery:** uses real candidate clients with distinct
  synthetic Herdr terminal identities for ownership contention, read-only
  access without an identity, operator Release, reconnects, terminal delivery,
  and an actual backend restart. Liveness takeover, answer/feedback delivery,
  and notices use a test-only `hc` against a loopback `herdr-core`. Failed-call
  counts are checked by tool and reason without arguments.
- **Offline copy (`SYMPP_OFFLINE_ACCEPTANCE=1`):** runs
  `scripts/sympp_offline_snapshot.py` against a live candidate ledger with
  `sympp.offline_migrate`, verifying unchanged source bytes/WAL, marker checks,
  denied `/mcp` and `/mcp/client-lease`, local-only mutations, Ctrl+C shutdown,
  refused replacement while busy, `--replace` refresh with pending migration,
  and untouched external-command sentinels.
- **Installed remote clients:** installs the skill with the Skills CLI into
  disposable homes and registers remote clients (`--server`) against a loopback
  peer or candidate cockpit in factory repository mode (cloning from a loopback
  Git smart-HTTP remote). Exercises host registration, preservation of
  unrelated settings, refusal of unmanaged entries, Herdr panel installation,
  dispatch launch lines through a test-only `hc`, and empty tool lists in
  worker terminals. Qualifies host, Herdr, and Git protocol integration, not
  live Codex, Claude, Antigravity CLI, Herdr, or a tailnet factory.
- **Tasks (`blood/bin/sympp` subcommands):** invokes `sympp.demo_ledger`,
  `sympp.cockpit`, `sympp.mcp`, `sympp.offline_migrate`, and
  `workspace.before_remove` with disposable homes, ledgers, and controlled
  external commands. Proves explicit database selection, no-force preservation,
  `--force` replacement, secret redaction, loopback/origin refusal, opener flag
  overrides, and workspace hook branch/PR closure handling.
- **Retention and worktrees:** exercises operator retention settings and
  lifecycle actions on disposable ledgers (age fixtures stop the candidate
  before updating timestamps) and real disposable Git worktree preparation,
  replay, remote bases, divergent branch refusal, and cleanup queues.
- **Operator board and inspector (`SYMPP_BROWSER_ACCEPTANCE=1`):** runs live
  browser and Herdr execution inspector journeys against the relocated Linux
  archive's built assets and real disposable MCP state with zero retries, strict
  read-only cache, zero model calls, and zero model tokens.
- **Upstream Symphony and providers:** launches `blood/bin/sympp upstream` with
  a disposable workflow and home, plus `blood/bin/sympp provider-api` for
  tracker API operations without a daemon HTTP entrypoint. Controlled Linear
  HTTP and app-server subprocess peers exercise polling, workspace hooks,
  reconciliation, retries, workflow reload, dynamic tools, and status
  accounting without proving live Linear, GitHub, model-provider, or SSH
  compatibility.

## Hosted CI and platform policy

The [make-all workflow](../.github/workflows/make-all.yml) checks the portable
bundle on every run. [Path selection](../scripts/ci/windows-paths.mjs) lets
recognized documentation-only PRs skip runtime and desktop checks. The
`make-all` gate requires each selected job to pass.

- `blood-linux` checks and tests native code, builds the release, unpacks it
  outside the checkout and verifies startup and assets. API, offline and
  browser journeys use that binary. The job keeps reports and traces in
  `blood-linux-evidence` and the tested archive and checksum in `blood-linux-x86_64`.
- `frontend` tests Linux service installation and recovery, snapshot safety,
  launcher and Herdr behavior, and checks and builds the board and inspector.
- Windows frontend builds and installed remote client tests are separate
  required jobs when selected. The installed client uses a simulated factory
  peer. The separate macOS client workflow runs best effort on eligible main pushes
  and manual dispatch.
- Only a push to `main` publishes. After the gate passes, `publish-runtime`
  uploads the tested archive and checksum to `sympp-runtime-stable`. Rerun
  a failed publication job on that same push run.

## Boundary suites and evidence rules

Journeys are the main proof. Blood native tests (`make native`) and Node/Python
unit suites keep only boundary checks that a journey cannot reasonably prove:

- migration loading, locking, and stored constraints;
- true concurrency and atomicity: ownership races, SQLite contention, sequence
  retries, and compare-and-set;
- native route authority, origin checks, and secret redaction;
- worktree cleanup safety, workspace path/symlink/shell safety, and offline
  snapshot refusal on ordinary startup;
- remote bridge authentication, no-replay on ambiguous mid-mutation disconnects,
  and Herdr terminal identity;
- Linux service release staging, SHA-256 verification, safe extraction,
  readiness/post-sweep restart detection, trial transition, and rollback;
- MCP contract parity (`mcp_contract.json` vs `blood/mcp/protocol_tests.blood`
  and bootstrap health) and portable package parity;
- provider protocols.

Boundary checks run once without partitions or coverage thresholds. Prove other
behavior in its owning journey and delete tests that mirror the implementation
or repeat a journey. Define expected outcomes from requirements or external
contracts before writing replacements.

Retain `.e2e/report.json`, traces, process logs, checkout/head/base revisions,
commands, and job timings as hosted artifacts. Distinguish literal definitions
from executed cases and logical guarantees, and handwritten support from
generated reports or replay cache. Report failures, skips, retries, and model
calls/tokens explicitly. Inventory and conversion measurements belong in PR
evidence, not current product guides.

On workstations subject to the runtime execution prohibition, all code
validation runs on GitHub-hosted CI. Local source/Git reads and edits remain
available; do not run tests, builds, formatters, launchers, or runtime probes.
