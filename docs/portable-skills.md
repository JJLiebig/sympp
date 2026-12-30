# Portable Skills Installation

Install sympp client procedures, the MCP bridge, the `sympp` command, and the
optional Herdr panel for **Codex, Claude Code, and Antigravity CLI (`agy`)** on
**Windows, macOS, and Linux** using the
[Skills CLI](https://github.com/vercel-labs/skills).

Prerequisites on client machines: Git, Node.js 22.20+ (`npm`/`npx`), SSH (for
remote `--server <ssh-host>`), PowerShell 7 on Windows, and at least one
supported host (`codex`, `claude`, or `agy`) on `PATH`. No Blood or C/C++ build
toolchain is required on desktop clients. Clients connect to an existing Linux
factory; see [Linux factory service](linux-service.md) to set up the server.

## Install and connect

Replace `jjdev` with an SSH alias that resolves to the factory on your private
network and supports non-interactive login. Setup uses SSH to retrieve the token.
The client must also reach the HTTP service directly.

```sh
npx skills add JJLiebig/sympp -g
node ~/.agents/skills/sympp/scripts/setup-sympp.js --server jjdev
```

On Windows PowerShell use `$HOME/.agents/skills/sympp/scripts/setup-sympp.js`.
Claude-only installs live under `~/.claude/skills/sympp`. On the Linux factory
machine itself, pass `--server http://127.0.0.1:19998`.

- **Host selection:** omit `--host` (or pass `--host auto`) to register every
  installed host among `codex`, `claude`, and `agy`. Use `--host codex`,
  `--host claude`, or `--host agy` for one host, or `--host both` for Codex and
  Claude Code.
- **Host configuration files:**
  - Codex: `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`), inside a
    managed `# BEGIN sympp Skills MCP` block with
    `env_vars = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"]`.
  - Claude Code: user scope (`~/.claude.json` or `$CLAUDE_CONFIG_DIR/.claude.json`).
    Local and project registrations take precedence over user scope. Do not
    commit machine-specific MCP paths to a shared repository.
  - Antigravity CLI (`agy`): `~/.gemini/config/mcp_config.json` (JSONC comments
    are preserved).
- **Credentials:** for an SSH host, setup reads the factory's `remote-token`
  once over SSH and stores it user-only (`0600` on Unix; user-only ACL on
  Windows) under `$SYMPP_HOME`. Loopback setup uses no token. Never print
  tokens or commit them.
- **Custom factory settings:** set `SYMPP_HOME`, `SYMPP_REMOTE_HOME`,
  `SYMPP_REMOTE_PORT`, `SYMPP_REMOTE_SERVICE`, `CODEX_HOME`,
  `CLAUDE_CONFIG_DIR`, or `HERDR_APP_HOME` before setup; setup saves them for
  future `sympp update` runs.
- **Herdr panel:** when `herdr-app` is on `PATH`, setup installs or updates
  `mods/sympp` and `tools/sympp-herdr.js` (`--replace --check`), validates with
  `herdr-app check`, and restores changed files on failure. Existing desk mods,
  layouts, topics, and terminals stay untouched. Open the view manually with
  `herdr-app do tab.new '{"name":"sympp","mod":"sympp"}'`.

Setup installs the `sympp` command in `~/.local/bin` (`sympp.cmd` on Windows,
added to the user `PATH`). Open a fresh terminal from the Windows Start menu or
a Unix login shell. If setup prints an `activate` line on Linux or macOS, run
that `export` in the current shell before typing `sympp`.

After setup, use:

```sh
sympp --server jjdev        # switch factories or rerun setup
sympp status                # check factory origin and ledger readiness
sympp board                 # open /sympp/board signed in without printing tokens
sympp update                # update skill, client setup, Herdr panel, and factory
```

Use `sympp <board|status|update> --help` to inspect usage without acting; those
subcommands reject any other arguments before connecting.

Repeated setup is idempotent, migrates legacy `symphony_plus_plus` entries, and
repairs owned registrations after relocation. Unrelated `sympp` entries or
inline Codex `mcp_servers = { ... }` tables are refused until you remove them
or select a separate config home.

Open **fresh host sessions** after setup, follow host approval prompts, and
verify `sympp` tools before ledger work. Setup cannot add tools to already-open
sessions.

## Update and removal

Run `sympp update` in an interactive terminal and review any Skills audit prompt
before approving.

- **If the skill update is declined, skipped, or blocked:** `sympp update`
  prints `skill: not updated`, runs setup with the currently installed skill
  (`setup: using installed skill`), still runs the factory update over SSH (or
  local loopback), and exits nonzero. Run `npx skills update sympp -g` in a
  terminal to review and install the skill update, then run `sympp update`
  again and open fresh host sessions.
- **Older updaters:** if an older bundle blocks without prompting, run
  `npx skills update sympp -g` directly in a terminal first, then run
  `sympp update`.

Factory-side rollback and previous packages are covered in
[Linux factory service](linux-service.md#previous-packages-retry-and-manual-rollback).

Before `npx skills remove sympp -g`, close agent sessions and remove the
`sympp` MCP entry from each configured host (`claude mcp remove --scope user sympp`,
the managed block in Codex `config.toml`, and `sympp` in
`~/.gemini/config/mcp_config.json`). Removing skill files does not remove host
configuration.

## Copy, convert, and view an offline ledger

Offline snapshots run on **Linux** (where the factory ledger and
`blood/bin/sympp` live) using Python 3 and the installed helper script
`~/.agents/skills/sympp/scripts/sympp_offline_snapshot.py` (Claude-only
installs use `~/.claude/skills/sympp/scripts/sympp_offline_snapshot.py`; source
checkouts have `scripts/sympp_offline_snapshot.py`). No checkout, host
registration, or MCP connection is needed, and the live source ledger may stay
open in its running factory.

Use a private directory and a separate port. This example uses the default
factory paths. For a source build use `scripts/sympp_offline_snapshot.py`
and `blood/bin/sympp` from the checkout with built board assets.

```sh
helper="$HOME/.agents/skills/sympp/scripts/sympp_offline_snapshot.py"
runtime="$HOME/.agents/splusplus/service/current/blood/bin/sympp"
source_db="$HOME/.agents/splusplus/symphony_plus_plus.sqlite3"
offline="$HOME/sympp-offline"
mkdir -m 700 "$offline"
copy="$offline/ledger.sqlite3"

python3 "$helper" snapshot "$source_db" "$copy" --sandbox-root "$offline" \
  --migrate "$runtime" sympp.offline_migrate
python3 "$helper" verify "$copy"
HOME="$offline" SYMPP_OFFLINE_SANDBOX=1 "$runtime" sympp.cockpit \
  --database "$copy" --port 0 --no-open-dashboard
```

Open the printed loopback URL on Linux. To discard edits and refresh the
copy, stop the viewer with **Ctrl+C** and wait for it to exit. Put
`--replace` before `--migrate`, which consumes all remaining arguments.

```sh
python3 "$helper" snapshot "$source_db" "$copy" --sandbox-root "$offline" \
  --replace --migrate "$runtime" sympp.offline_migrate
```

Run the viewer command again to open the new copy.

Safety guarantees:

- `snapshot` uses SQLite's read-only online backup, writes the
  `sympp_offline_sandbox` marker, runs `sympp.offline_migrate` under
  `SYMPP_OFFLINE_SANDBOX=1` without starting application services, verifies
  SQLite `integrity_check`, and folds the staged WAL before atomic publication.
- A failed migration preserves any previous snapshot. Active viewer WAL
  sidecars refuse replacement. The destination must stay inside
  `--sandbox-root` and differ from the source.
- Complete, archive, restore, delete, and retention affect only the copy. MCP
  (`/mcp`, `/mcp/client-lease`), dispatch, worktree preparation/cleanup, and
  external provider or review probes are disabled.
- Never connect agents to the copy, clear its marker, or promote it to live.
  `blood/bin/sympp` refuses ordinary startup of a marked copy and refuses
  offline mode on an unmarked live ledger. Keep the copy local; it retains
  private ledger data.

## Maintenance and packaging

Canonical procedures, bridge/setup scripts, and panel files live under
`packages/sympp`, `scripts/sympp_offline_snapshot.py`, and
`integrations/herdr-next`. `node scripts/package-portable-skills.mjs` mirrors
them into `skills/sympp`; `--check` detects drift.

Windows remote client qualification is required; macOS remote client
qualification is best effort on pushes to `main` and manual dispatches. See
[Testing](testing.md) for hosted CI details.
