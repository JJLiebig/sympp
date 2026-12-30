# Linux factory service

One Linux factory owns the ledger. Agents and Herdr on the owner's devices connect
over HTTP on a private tailnet. The service listens on both `127.0.0.1:19998` and
the configured tailnet IPv4 address. Limit access to trusted devices. Direct
tailnet clients using a recognized factory address have full board and native
Herdr access, including operator actions. See [Board access](operator-board-api.md#access)
for the address, origin and credential rules. Agent writes still need the
appropriate Herdr terminal identity and WorkRequest ownership.

Install Git, mise, Python 3, iproute2 (`ss`), a C/C++ build toolchain and the system libraries needed
by Erlang/Elixir. The installer uses `elixir/mise.toml` for Node, Erlang and Elixir.
The user needs a working systemd user manager with linger enabled.

From a checkout on the server:

```sh
SYMPP_SERVICE_HOST=100.123.207.19 just install
```

From a global Skills installation on the server:

```sh
SYMPP_SERVICE_HOST=100.123.207.19 bash ~/.agents/skills/sympp/scripts/setup-sympp-service.sh
```

The Skills helper builds the official `main` branch in
`~/.local/share/symphony-plus-plus/source`. `SYMPP_SERVICE_REF` selects another
branch or tag. It refuses to overwrite local changes. It installs the same
systemd user service as `just install`; it does not register an MCP client.

The installer builds the release, installs it under
`~/.agents/splusplus/service/`, enables `sympp.service`, and restarts
it. Repeating the command updates that service. It uses the existing ledger at
`~/.agents/splusplus/symphony_plus_plus.sqlite3`; it never chooses a fallback
ledger. Set `SYMPP_HOME` and `SYMPP_DATABASE` to explicit absolute paths for an
isolated factory. `SYMPP_BACKEND_PORT` overrides the default port and
`SYMPP_SERVICE_NAME` selects a separate unit. Set `SYMPP_WORKFLOW_FILE` if the
factory needs workspace hooks from a workflow. Unix hooks run through `sh`.

Clean up active worktrees before changing the configured worktree root. Existing
recorded worktrees must remain under the root used to create them.

Set `SYMPP_REPOS_ROOT` at installation to the server's checkout directory
(default `$HOME/Code`; on jjdev `/srv/jjdev/Code`). Repositories are selected by
remote URL or `owner/name`. The factory reuses a matching checkout or clones it
once, using the service user's Git credentials. Discovery searches three directory
levels below the root, skips `.worktrees` and directory symlinks, and stops at Git
checkouts. The shallowest matching checkout wins; equally shallow matches return
an ambiguity error. New repositories go beside checkouts of the same GitHub owner
when those checkouts share one parent, otherwise directly under the root. A same-name checkout with a
different remote is refused. Worktrees live under
`<repos root>/.worktrees/<repo>/<branch slug>-<package hash>`.
Clients never prepare local worktrees. The bridge resolves client paths to their
origin and can infer the intake repo from its working checkout. Preparation
returns `worktree: <server alias>:<path>`; the caller launches the worker with
`hc run --bg --on <server alias> --cwd <path> ...`. The factory does not launch
workers automatically. Same-machine factories without `SYMPP_REPOS_ROOT` retain
the existing local checkout and worktree behavior.

On first startup the service creates `remote-token` inside `SYMPP_HOME` with
mode `0600` and preserves it on subsequent starts. On each client, install the
skill with `npx skills add JJLiebig/sympp -g`, then ask the agent to set up sympp.
After initial setup, use:

```sh
sympp --server jjdev
sympp status
sympp update
```

Setup retrieves the credential privately over SSH and installs the panel when
Herdr-app is present. `sympp update` refreshes the skill and client registrations,
then updates the factory locally (a loopback server) or over that same SSH host, preserving its
ledger, repository root, port, workflow and service name. Never print the credential.

Factory updates refuse dirty checkouts and overlapping updates immediately. The
updater compares the revision of the healthy running service with the target.
Changes confined to the Herdr panel, desktop setup and update commands, their
tests, `skills/`, `docs/`, `plans/`, Markdown under `packages/sympp/skills/`
and top-level Markdown files skip the build and restart. The managed checkout
advances while the running service keeps reporting its original revision.

For other changes the Elixir installer uses the CI-built Linux runtime for the exact target
commit when available. The archive checksum, payload identity, MCP contract and
dashboard fingerprint are verified before activation. When no verified runtime
is available, the factory builds from source, retaining build caches and existing
Hex and Rebar installations. Preparation finishes before the service stops. Failed
readiness restores the previous release and unit, waits for readiness again, and
exits nonzero. Updates stream fetching, runtime preparation, restart and ready
phases; failures name the phase and log location. Full install logs are in the
factory home's `logs/install.log`. No timer
is installed. Existing MCP sessions keep using unchanged tools; failed calls to
removed tools or changed input schemas ask the agent to restart its session.

For a separate factory, set `SYMPP_REMOTE_HOME`, `SYMPP_REMOTE_PORT`, and
`SYMPP_REMOTE_SERVICE` on the client before setup. Setup saves them for updates.
Service installs record their checkout and ref for future updates. Older Skills
service installs use the documented default checkout and main ref; reinstall a
custom checkout once with `just install` before updating it from a client.

## Trying Blood on Linux

Elixir remains the default, including on the `blood` branch. For an isolated
trial use a disposable Linux account with a private test IPv4 address and
no provider credentials. Install the [Blood toolchain](../blood/README.md)
and keep the Elixir build tools available for switching back. On the `blood`
checkout, set `SYMPP_SERVICE_HOST` to that address and run the following.

```sh
export SYMPP_HOME="$HOME/sympp-trial" SYMPP_SERVICE_NAME=sympp-trial SYMPP_BACKEND_PORT=19999
export SYMPP_DATABASE="$SYMPP_HOME/trial.sqlite3" SYMPP_REPOS_ROOT="$SYMPP_HOME/repos"
mkdir -p "$SYMPP_REPOS_ROOT"
SYMPP_SERVICE_REF=blood SYMPP_SERVICE_ENGINE=blood just install
```

With the Skills helper from this branch, set both `SYMPP_SERVICE_REF=blood` and
`SYMPP_SERVICE_ENGINE=blood` on the setup command. Older helpers can install a
fresh trial. Use `just install` to change an existing trial's engine. It builds
the current checkout. `SYMPP_SERVICE_REF` selects the ref for future updates.
After client setup for this trial, `sympp update` keeps its engine and ref.
Blood builds from source and checks the staged service and board on a temporary
ledger before restarting. Six seconds after the first ready response, the
installer checks the same Blood process again to catch crashes during startup.
An automatic restart during activation triggers rollback.
Keep `blood`, Node and npm on the installation PATH
or in `~/.local/bin` for non-interactive updates.

Keep the trial settings above, including the host and port, in the shell for
every checkout install. The installer takes these values from the shell.
Back up the trial ledger before switching engines if you need to undo writes.

To return to Elixir **and resume updates from main**, run this from a clean
`main` checkout with the same trial settings.

```sh
SYMPP_SERVICE_REF=main SYMPP_SERVICE_ENGINE=elixir just install
```

To compare engines on the same code, run
`SYMPP_SERVICE_REF=blood SYMPP_SERVICE_ENGINE=elixir just install` from the
`blood` branch instead. Updates will still follow `blood`. Both routes
reuse the trial ledger and token. A failed build leaves the service running.
If activation fails, the installer tries to restore the previous release and
unit and reports whether they became ready. After activation, systemd restarts
the selected release on failure. Switching engines keeps all database writes.

## Client access and service lifecycle

Configured remote clients send the saved factory token on HTTP requests.
Direct tailnet users can open and edit the board in a browser without signing
in. Browser writes must come from the board's own origin. Other remote clients
need credentials for the routes they use.

The service stays running with zero clients and restarts on process failure.
It does not open a browser. Inspect or stop it with:

```sh
systemctl --user status sympp.service
journalctl --user -u sympp.service
systemctl --user stop sympp.service
```

To prevent startup on future logins, use `systemctl --user disable --now
sympp.service`. The ledger and token remain on disk. Token changes
require a service restart. Keep tokens out of logs and shared configuration.

For Linux checkout validation, install the locked dashboard dependencies with
`npm --prefix elixir/assets ci`, then run `just test`. This covers the launcher
JavaScript, factory access, token persistence, Unix worktree cleanup, and dashboard
checks. Full repository qualification remains `make -C elixir all`.

Git clones and prepared worktrees use source permissions of `0644` for regular
files and `0755` for executables and directories. The service retains its private
`0077` umask for ledger, credential and other state files.

Worktree preparation requires the checkout's `origin` to match the WorkRequest
repository. An `upstream` match alone is insufficient because preparation fetches
its base from `origin`. When the default checkout is a fork, pass
`target_repo_root` pointing to a separate checkout of the requested repository.
The mismatch error includes the expected repository, selected path and recovery
hint. In factory repository mode, checkout selection is managed under
`SYMPP_REPOS_ROOT`; provide a matching origin there instead of a client path.
