# Linux factory service

One always-on Linux `x86-64-v3` factory owns the ledger and worktrees. Agents
and Herdr on the owner's devices connect over HTTP on a private tailnet. The
service listens on both `127.0.0.1:19998` and the configured tailnet IPv4
address (`SYMPP_SERVICE_HOST`). Limit access to trusted devices. Direct tailnet
clients using a recognized factory address have full board and native Herdr
access, including operator actions; see [Board access](operator-board-api.md#access)
for address, origin, and credential rules. Agent writes still require a live
Herdr terminal identity and WorkRequest ownership.

## Prerequisites

- Linux on `x86-64-v3` (the installer checks `/proc/cpuinfo` CPU flags)
- glibc 2.34 or newer, `libsqlite3.so.0` and `libpcre2-8.so.0`
- Git, Bash, `flock`, Python 3 with tarfile data filters and `iproute2` (`ss`)
- A working `systemd --user` manager with linger enabled

For GitHub delivery, authenticate `gh` as the service user and include it on
the service's `PATH`. HTTP provider requests need `/usr/bin/curl` 7.83 or newer.
Install these tools on the Linux factory.

GitHub builds and tests the package. Install Node with npm to fetch the skill
via npx. Replace the example IP with the server's private tailnet IPv4 address.

## Install

### Managed install (recommended)

Install the global skill on the server (`npx skills add JJLiebig/sympp -g`),
then run:

```sh
SYMPP_SERVICE_HOST=100.123.207.19 bash ~/.agents/skills/sympp/scripts/setup-sympp-service.sh
```

Claude-only skill installs use `~/.claude/skills/sympp/scripts/setup-sympp-service.sh`.
The helper clones or fetches `https://github.com/JJLiebig/sympp.git` in
`~/.local/share/symphony-plus-plus/source` (`$XDG_DATA_HOME/symphony-plus-plus/source`),
resolves `SYMPP_SERVICE_REF` (default `main`), refuses dirty checkouts, and
runs that commit's release installer (`scripts/install-sympp-release.sh --managed <sha>`).
It does not register an MCP client.

### Direct checkout install

From a clean checkout of a published commit on the server with `just` installed:

```sh
SYMPP_SERVICE_HOST=100.123.207.19 just install
```

`just install` runs `scripts/install-sympp-release.sh` for the checkout's `HEAD`
commit (refusing local changes). Like managed install, it downloads the
published GitHub Linux release for that exact commit; it does not compile local
source. Keep local source builds (`make build`, `make release`) separate from
`just install`. Future `sympp update` runs still fetch into the managed source
directory (`~/.local/share/symphony-plus-plus/source`) and leave developer
checkouts untouched. The service records the branch for future updates
(or the revision for a detached checkout unless a ref is saved). Set
`SYMPP_SERVICE_REF=main` during direct install to follow main on future updates.
This setting does not change which commit `just install` installs.

### Service paths and repository mode

Both install paths stage the release under `~/.agents/splusplus/service/releases/`,
point `service/current` at it, write `sympp.service`, enable it, and restart it.
The service uses `~/.agents/splusplus/symphony_plus_plus.sqlite3` and never
chooses a fallback ledger. Set explicit absolute paths to run an isolated
factory:

- `SYMPP_HOME` (default `~/.agents/splusplus`)
- `SYMPP_DATABASE` (default `$SYMPP_HOME/symphony_plus_plus.sqlite3`)
- `SYMPP_BACKEND_PORT` (default `19998`)
- `SYMPP_SERVICE_NAME` (default `sympp`)
- `SYMPP_WORKFLOW_FILE` (optional; Unix workspace hooks run through `sh`)
- `SYMPP_REPOS_ROOT` (default `$HOME/Code`; on `jjdev`, `/srv/jjdev/Code`)

Clean up active worktrees before changing `SYMPP_REPOS_ROOT`; recorded
worktrees must remain under the root used to create them.

In repository mode, repositories are selected by remote URL or `owner/name`.
The factory reuses a matching checkout or clones it once using the service
user's Git credentials. Discovery searches three directory levels below
`SYMPP_REPOS_ROOT`, skips `.worktrees` and directory symlinks, and stops at Git
checkouts. The shallowest matching checkout wins; equally shallow matches return
an ambiguity error. New repositories go beside checkouts of the same GitHub
owner when those share one parent, otherwise directly under `SYMPP_REPOS_ROOT`.
A same-name checkout with a different remote is refused. Worktrees live under
`<repos root>/.worktrees/<repo>/<branch slug>-<package hash>`.

Clients never prepare local worktrees. The bridge resolves client paths to
their `origin` and can infer the intake repo from the working checkout.
Preparation returns `worktree: <server alias>:<path>`; the caller launches the
worker with `hc run --bg --on <server alias> --cwd <path> ...`. The factory
does not launch workers automatically.

## Updates and recovery

[Connect a client](portable-skills.md) with the SSH alias of this factory.
For a custom service set `SYMPP_REMOTE_HOME`, `SYMPP_REMOTE_PORT` and
`SYMPP_REMOTE_SERVICE` on the client before setup. Setup saves them for updates.
The factory creates a private `$SYMPP_HOME/remote-token` (0600) and preserves
it across restarts. Never print it.

Run `sympp update` from the connected client. It refreshes the skill, reconnects
hosts and the panel, then updates the service over SSH or locally on Linux
loopback. The updater reads the unit's settings, including the ledger,
repository root, host, port and workflow. It refuses concurrent updates,
dirty managed checkouts and ports owned by another process. For a healthy
service with an unchanged ref, recognized client-only or documentation changes
can advance the managed checkout without restarting the factory. In that case
the running revision stays the same.

### Moving a saved Blood trial to main

Run `sympp update` and accept the skill refresh after reviewing the prompt.
The **refreshed bundle** maps a saved service ref of `blood` to `main`.
It installs the published main package and keeps the ledger and token.
Leave the live trial branch and unit alone.

If the old SSH launcher omitted the factory port, the factory stays unchanged.
Run `sympp update` once more after the skill refresh. The refreshed launcher
checks the saved port (default `19998`) against the service before fetching.

If the skill step was skipped, blocked or stalled, run
`npx skills update sympp -g` interactively, then retry `sympp update`.
An older installed updater can still follow its old ref and build behavior.
A factory restart alone does not confirm the switch. Look for
`factory: fetching main` and a successful readiness check.

### Previous packages, retry, and manual rollback

Only a push to `main` publishes to the `sympp-runtime-stable` GitHub release.
The installer downloads `sympp-runtime-<sha>-linux-x64.tar.gz` for the requested
commit, compares its SHA-256 once with the published checksum, and extracts
safe files and directories into a new release directory.

- **Missing package or failed verification.** The running service stays up.
  Check `$SYMPP_HOME/logs/install.log`. Wait for publication or have the
  maintainer rerun the failed `publish-runtime` job on that same main push run.
  Retry the original installation command or `sympp update`. An unpublished
  branch commit needs a published revision to install.
- **Failed startup.** The installer checks the process, both listeners, ledger,
  board and revision, then checks again after the first observer sweep. On
  failure it tries to restore the previous unit, package link and managed
  revision. Check for `previous release restored and ready`. The update
  still exits with an error. If recovery fails, inspect the journal below
  before retrying. Keep the previous packages in `$SYMPP_HOME/service/releases/`.
- **Manual rollback.** From a separate clean checkout of a previously published
  commit with the release installer, run `just install` with the original
  service settings above, including any custom workflow. This requires the
  published package to remain available. Package rollback never reverses
  ledger writes. Keep a consistent database backup before upgrading and check
  schema compatibility before downgrading.

For private inspection see [offline copies on Linux](portable-skills.md#copy-convert-and-view-an-offline-ledger).

## Service lifecycle, permissions, and validation

The service stays running with zero clients and restarts on process failure. It
does not open a browser. Inspect or stop it with:

```sh
systemctl --user status sympp.service
journalctl --user -u sympp.service
systemctl --user stop sympp.service
```

To prevent startup on future logins, run
`systemctl --user disable --now sympp.service`. The ledger and token remain on
disk. Token changes require a service restart. Keep tokens out of logs and
shared configuration.

Git clones and prepared worktrees use source permissions of `0644` for regular
files and `0755` for executables and directories. The service retains its
private `0077` umask for ledger, credential, and other state files.

Worktree preparation requires the checkout's `origin` to match the WorkRequest
repository; an `upstream` match alone is insufficient because preparation
fetches its base from `origin`. When the default checkout is a fork, pass
`target_repo_root` pointing to a separate checkout of the requested repository.
In factory repository mode, checkout selection is managed under
`SYMPP_REPOS_ROOT`; provide a matching `origin` there instead of a client path.

For local checkout validation on Linux, run `just test` (checks portable skills,
Herdr-next and launcher tests, `assets/` quality and Vitest, and Linux service
install tests) or `make all` (adds Blood static checks, lint, native tests, and
the production board build).
