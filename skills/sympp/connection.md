# MCP connection

Windows, macOS and Linux desktops, including Herdr, connect to a running Linux
x86-64-v3 factory. Opening or closing a client never starts or stops the service.
If there is no factory yet, have its operator follow the
[Linux service guide](https://github.com/JJLiebig/sympp/blob/main/docs/linux-service.md).

## Setup

Install Git, Node.js 22.20+ and the skill (`npx skills add JJLiebig/sympp -g`).
Use the installed skill directory, usually `~/.agents/skills/sympp` or
`~/.claude/skills/sympp` for Claude-only installs.

For an update, use the saved connection with `sympp update`. Before setting up
or switching factories, set `SYMPP_REMOTE_SERVICE` for a nondefault unit
(e.g. `qa` for `qa.service`). Otherwise updates target `sympp.service`. For SSH,
also set `SYMPP_REMOTE_HOME` and `SYMPP_REMOTE_PORT` if the factory uses a
custom home or port. Setup saves these settings.

- From another desktop, run `node <installed-skill>/scripts/setup-sympp.js --server <ssh-host>`.
  Use a trusted private network with direct HTTP access to the factory and
  noninteractive SSH. Setup retrieves the token over SSH and stores it user-only.
  Never print tokens or put them in prompts, skills or shared config.
- On the Linux factory itself, run
  `node <installed-skill>/scripts/setup-sympp.js --server http://127.0.0.1:19998`.
  Substitute the service port if different.

Setup installs the `sympp` command, configures the Herdr panel when Herdr-app
is available and registers the bridge for Codex, Claude Code and Antigravity CLI
found on PATH. Use `--host codex|claude|agy` for one or `--host both` for Codex
and Claude Code. To switch factories later, run `sympp --server <ssh-host>`.

On Windows, open a fresh terminal from Start. On Linux or macOS, apply the
printed `activate` export if shown or open a login shell.
Run `sympp status` to check the selected factory and look for `answers: true`.
`sympp board` opens the board signed in. Open a fresh agent session and verify
the MCP tools before ledger work.

## Herdr identity

The bridge verifies the caller's terminal with local herdr-core and sends the
core ID, terminal address and `sympp.*` labels with each call. Outside Herdr,
reads work and writes fail with `read_only_outside_herdr`. Restarting or clearing
an agent in the same terminal preserves ownership. Check `sympp.health` for the
terminal's WorkRequests. Worker terminals (`sympp.role=worker`) get no sympp tools.

## Updates and recovery

Run `sympp update` from the desktop. It refreshes the skill, registrations and
panel and updates the saved service over SSH or locally on Linux loopback.
A service tracking `blood` moves to `main` with its existing ledger and settings.
When a release is needed, the installer downloads GitHub's tested package for
the exact commit and checks the archive SHA-256 once. It never builds locally.

- If the release is unavailable or fails verification, the running service
  stays up. Retry `sympp update` when the release is available. For initial
  installation, retry service setup.
- If startup fails, the installer tries to restore the previous release and
  unit. Check the reported phase, install log and service journal. Confirm
  readiness with `sympp status` before resuming work.
- If the factory is unreachable, check the private network and service with
  its operator. For an authentication error or broken registration, rerun
  setup with the same server and custom settings. Check for Claude local or
  project registrations that override user scope.

Keep healthy sessions running. After setup or updates, open a fresh session.
After reconnecting, read current state before retrying an uncertain write.
For Linux offline copies see [portable skills](https://github.com/JJLiebig/sympp/blob/main/docs/portable-skills.md).
Keep [source development](https://github.com/JJLiebig/sympp/blob/main/docs/development.md)
isolated from installed skills and live ledgers.
