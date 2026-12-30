# sympp

sympp is a local planning and delivery cockpit for coding agents. Its
ledger, MCP tools, and dashboard connect WorkRequests, bounded WorkPackages,
decisions, blockers, and GitHub delivery evidence.

A human and agent can explore a problem before creating a WorkRequest. An
orchestrator then slices and oversees tracked delivery. Ordinary workers also work
without a backend; when a chief's or orchestrator's child
works on a branch or PR, the board shows it as a card with no setup. sympp does
not own model accounts or terminal sessions.

Ordinary workers receive an assignment, implement it, run required native checks
and review, and return a PR or evidence. The orchestrator coordinates ownership,
dependencies, explicit blockers, readiness, and delivery; workers make no sympp
MCP calls.

## Install

One always-on Linux `x86-64-v3` factory owns the ledger and worktrees; see
[Linux factory service](docs/linux-service.md).

On each client machine (Windows, macOS, or Linux), install the skill and tell
Codex, Claude Code, or Antigravity CLI “set up sympp”.

```sh
npx skills add JJLiebig/sympp -g
```

Setup connects to an existing Linux factory (`--server <ssh-host>`, or
`--server http://127.0.0.1:19998` on the factory machine), installs the `sympp`
command, registers installed hosts (`codex`, `claude`, `agy`), and installs the
Herdr panel when `herdr-app` is available. Open a fresh agent session afterward.
Replace `jjdev` with your SSH host in these examples.

```sh
sympp --server jjdev
sympp status
sympp board
sympp update
```

See [Portable skills](docs/portable-skills.md) for manual setup and
[Install and run](docs/runtime.md) for runtime and recovery details.

Direct Tailscale tailnet clients have full board and native Herdr access without
sign-in or a token, including archived requests and operator actions. Browser
writes must use the board's own origin; native clients need no Origin header.
Credential-free access accepts tailnet IPs, `*.ts.net`, loopback names and the
factory machine's hostname. Other Host values use normal credential rules.
Other remote clients still need a token, board code or board cookie. Forwarded
requests keep the existing restrictions. See [Board access](docs/operator-board-api.md#access).

## Documentation

- [Documentation index](docs/README.md): current system, operations, security,
  development, and recovery.
- [Linux factory service](docs/linux-service.md): factory setup, updates,
  rollback, and offline copies.
- [Native runtime](blood/README.md): Blood source builds, native commands, and
  upstream Symphony.
- [Portable runtime source](packages/sympp/README.md): skill package boundaries.
- [Product](PRODUCT.md) and [Design](DESIGN.md): purpose and interface principles.
- [Factory workflow](docs/design/factory-workflow.md): approved beta contract
  and editable human diagram.
- [Upstream specification](SPEC.md): upstream Symphony behavior.

## License

Apache 2.0. See [LICENSE](LICENSE).
