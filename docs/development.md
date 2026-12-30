# Development

## Toolchain

Root `mise.toml` pins Node for the board, client tests, and packaging scripts:

```sh
mise trust mise.toml
mise install
```

For Linux native Blood builds and tests, install Blood `v0.0.26` and the system
build packages (`clang` >= 16, optional `lld`, `make`, `libsqlite3-dev`,
`libpcre2-dev`, `git`, `curl`, Python 3) per [blood/README.md](../blood/README.md).

## Local Iteration

See [Testing](testing.md) for acceptance suites, hosted CI, and the workstation
runtime execution restriction. Run the commands below only where local
execution is authorized.

### Cheap board iteration

Work on the dashboard without compiling Blood or running a backend:

```sh
make demo                             # Vite demo server on 0.0.0.0 (sample data)
npm --prefix assets run dev:snapshot  # Captured ledger snapshot with replay
```

### Board, clients, and service scripts

Check clients and the board without compiling the native factory:

```sh
just test     # Linux: make clients board service; macOS/Windows: clients + board
make board    # assets typecheck, eslint, and Vitest
make clients  # portable skills parity check + Herdr-next + launcher tests
make service  # Linux service install, update, and rollback tests (Linux)
```

On Windows run `npm --prefix assets ci` before `just test`. The Make targets
install board dependencies automatically. For direct commands, install them
first with `make setup` or `npm --prefix assets ci`.

```sh
npm --prefix assets run quality
npm --prefix assets test
npm --prefix assets run build
npm --prefix assets run build:herdr
```

After changing files under `packages/sympp`, `scripts/sympp_offline_snapshot.py`,
or `integrations/herdr-next`, regenerate the mirrored `skills/sympp` bundle:

```sh
node scripts/package-portable-skills.mjs
node scripts/package-portable-skills.mjs --check
```

### Native Blood builds and repository gate (Linux `x86-64-v3`)

```sh
make build    # build blood/bin/sympp (--release)
make native   # Blood check, lint, and native tests (make -C blood check test)
make release  # assets + blood/bin/sympp + blood/bin/sympp-linux-x86_64.tar.gz (+ .sha256)
make all      # board + clients + service + native + production board build
```

Keep local builds separate from `just install`, which downloads and activates a
published GitHub Linux release for a clean checkout's `HEAD`.

Hosted CI (`make-all.yml`) additionally runs unpacked release verification,
shared API/offline/browser acceptance suites, and desktop client checks
described in [Testing](testing.md).

## Release Discipline

- Validate the exact pull-request head.
- Keep `mcp_contract.json` synchronized with `blood/mcp/`.
- Keep `skills/sympp` synchronized with `packages/sympp` via
  `node scripts/package-portable-skills.mjs`.
- Only pushes to `main` publish the Linux runtime package
  (`sympp-runtime-stable`). If publication fails on a `main` push, rerun the
  failed `publish-runtime` job on that run.
- Do not mutate the user's installed skill, running factory service, or live
  ledger during development or tests.

See [Runtime](runtime.md) and [Linux factory service](linux-service.md) for
installed ownership, updates, and rollback.

## Documentation Changes

Current guides describe implemented behavior. Approved beta target contracts
belong under `docs/design/`, explicitly labeled and linked from the index; they
do not replace current operating procedures. Update the owning skill when agent
procedure changes, code/tests when behavior changes, and the current guides
when the human model changes. Do not keep duplicate plans, migration diaries,
or completed implementation plans in the active tree.
