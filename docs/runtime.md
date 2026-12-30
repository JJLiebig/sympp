# Install And Run

One always-on Linux `x86-64-v3` factory runs the native Blood runtime
(`blood/bin/sympp start`) as a `systemd --user` service and owns the SQLite
ledger and worktrees; see [Linux factory service](linux-service.md). Desktop
clients on Windows, macOS, and Linux connect over HTTP using the installed
Skills bundle; see [Portable skills](portable-skills.md).

## Channel, publication, and updates

`main` is the only runtime release channel (`sympp-runtime-stable`). GitHub
Actions builds and qualifies the Linux `x86-64-v3` archive
(`sympp-runtime-<sha>-linux-x64.tar.gz`) and its `.sha256` checksum. Only
pushes to `main` publish to that release; if publication fails, rerun the
failed `publish-runtime` job on that same `main` push run.
After publication, the release keeps the ten newest complete Linux builds
plus current `main` and the published revision. Cleanup leaves installed rollback
packages untouched.

Publication can lag `main`. Check the running factory revision (via
`/mcp/readiness` or `sympp.health`) before relying on a newly merged change.

Run `sympp update` in a terminal to update the global skill, reconnect hosts
and the Herdr panel, and update the Linux factory over SSH (or locally on Linux
loopback). Open fresh host sessions after updates that change tools or schemas.
If the skill update step is declined, skipped, or blocked, run
`npx skills update sympp -g` in a terminal to review it, then run `sympp update`
again.

## Open the board

From any configured client:

```sh
sympp status
sympp board
```

`sympp status` confirms the saved factory responds on `/mcp/readiness` with a
reachable ledger. On SSH-configured clients, `sympp board` exchanges the saved token for a 60-second
one-time sign-in code (without printing either) and opens `/sympp/board` in
your default browser. Direct tailnet browsers using a [recognized address](operator-board-api.md#access) can also open
`http://<factory-host>:19998/sympp/board` without sign-in. See
[Operations](operations.md) for using the Work board and Herdr views.

## Connect, recover, and inspect offline

The Linux factory stays running with zero clients and restarts automatically on
process failure. Each host session spawns its own STDIO MCP bridge
(`start-sympp-mcp-bridge.js`) pointing at the saved factory origin and private
token file.

For a connection or authentication failure:

1. Keep healthy sessions running.
2. Run `sympp status` and inspect the host's startup error.
3. If the factory endpoint or token changed, rerun `sympp --server <ssh-host>`
   (or `--server http://127.0.0.1:19998` on the factory machine) and open a
   fresh session.
4. Check ownership after reconnecting. Never replay
   an ambiguous write blindly; read current canonical state first. See
   [connection recovery](../skills/sympp/connection.md#recovery).

For safe offline inspection on Linux, see
[Copy, convert, and view an offline ledger](portable-skills.md#copy-convert-and-view-an-offline-ledger).
The offline viewer disables MCP, leases, dispatch, worktrees, and external
probes; stop it before refreshing and never promote a copy to live.

Installed agents must run scripts from the installed skill bundle
(`~/.agents/skills/sympp`), never from a developer checkout. `SYMPP_REPO_ROOT`
is only for explicit developer validation. Keep local source builds
(`make build`, `make release`) separate from `just install`.
