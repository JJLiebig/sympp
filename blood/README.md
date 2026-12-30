# sympp Native Runtime (Blood)

Blood is the native Linux `x86-64-v3` runtime for sympp and upstream Symphony.
Ordinary factory installations download the qualified GitHub release. See [Linux factory service](../docs/linux-service.md).
Use this guide to build from source, run native commands locally, or run
upstream Symphony from a checkout. Run all commands from the repository root.

## Install the toolchain

On Ubuntu, install:

- `clang` >= 16, `make`, `libsqlite3-dev`, `libpcre2-dev`, `git`, `/usr/bin/curl` >= 7.83, and Python 3
- Node from root `mise.toml` (`npm`)

Installing Ubuntu's optional `lld` package alongside `clang` enables ThinLTO
(`--lto thin`) for `make release`, which takes longer to build and speeds up
cold board reads. Development builds stay unchanged.

Install Blood `v0.0.26` into a dedicated directory, keeping the compiler and
`std-store` together:

```bash
blood_dir="$(mktemp -d)"
tarball="$blood_dir/blood.tar.gz"
curl --fail -L -o "$tarball" https://github.com/anomalyco/blood/releases/download/v0.0.26/blood-0.0.26-linux-x86_64.tar.gz &&
echo "48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6  $tarball" | sha256sum -c - &&
tar -xzf "$tarball" -C "$blood_dir"
export PATH="$blood_dir:$PATH"
```

## Build

```bash
make build      # native binary only (blood/bin/sympp)
make native     # Blood check, lint, and native tests (make -C blood check test)
make release    # binary, assets, and blood/bin/sympp-linux-x86_64.tar.gz (+ .sha256)
```

The first build fetches locked Blood dependencies (`blood/package.lock`) from
GitHub. `make release` also installs locked `assets/` npm dependencies and
builds `priv/static`. Keep local builds separate from `just install`, which
downloads and activates a published GitHub release.

Extract `blood/bin/sympp-linux-x86_64.tar.gz` with its directory layout intact
(`blood/bin/sympp`, `priv/static`, and `blood/SOURCE_REVISION`). The archive
serves the board without Node or the Blood compiler and requires the
[Linux runtime libraries](../docs/linux-service.md#prerequisites). Integrations still need their
usual tools and configuration.

## Native commands

Run `blood/bin/sympp <command> [options]` from the repository root or the root
of an extracted Linux package:

- `start` — packaged service runtime (`SYMPP_RUNTIME_ARTIFACT=1`, `SYMPP_RUNTIME_ARTIFACT_ACKNOWLEDGED=1`, `SYMPP_LOGS_ROOT`, `SYMPP_BACKEND_PORT`; add `SYMPP_SERVICE_MODE=1` and `SYMPP_SERVICE_HOST` for tailnet service mode).
- `sympp.cockpit` — local operator cockpit and HTTP MCP server (`[--host <loopback>] [--port <port>] [--database <sqlite-path>] [--dashboard-origin <vite-origin>] [--open-dashboard|--no-open-dashboard]`).
- `sympp.mcp` — STDIO MCP server (`[--mode stdio] [--database <sqlite-path>] [--repo-root <path>]`).
- `sympp.demo_ledger` — deterministic synthetic SQLite ledger (`--database <sqlite-path> [--scenario simple|multi-repo|superseded|large] [--force]`).
- `sympp.offline_migrate` — migrate a marked offline snapshot (`SYMPP_OFFLINE_SANDBOX=1 --database <staged-snapshot>`).
- `workspace.before_remove` — closes open PRs for the current branch or `--branch <branch>`.
  The default target is always `openai/symphony`, regardless of the workspace
  origin. Pass `--repo owner/name` explicitly for any other repository.
- `upstream` — upstream Symphony daemon (`SPEC.md`).

## Run locally

Never point local experiments at an installed live ledger. Run `make release`
(or `make build` and `make -C blood assets`) first so `priv/static` is present.
These Bash commands isolate the demo database and home, exposing only Git on
`PATH`:

```bash
tmp="$(mktemp -d)"
mkdir -p "$tmp/home" "$tmp/bin"
ln -s /usr/bin/git "$tmp/bin/git"
demo=(env -i HOME="$tmp/home" PATH="$tmp/bin" blood/bin/sympp)

# Seed a demo ledger (or skip to start from a fresh empty file)
"${demo[@]}" sympp.demo_ledger --database "$tmp/demo.sqlite3" --scenario simple

# Start the cockpit for local browsing
"${demo[@]}" sympp.cockpit --database "$tmp/demo.sqlite3" --port 0 --no-open-dashboard
```

Open the URL printed by `sympp.cockpit` in your browser to view the board. Use
the same demo ledger for a STDIO MCP client:

```bash
"${demo[@]}" sympp.mcp --database "$tmp/demo.sqlite3"
```

To exercise packaged startup on a fresh empty ledger (from a checkout after
`make release` or from an extracted archive root):

```bash
tmp="$(mktemp -d)"
mkdir -p "$tmp/home" "$tmp/logs"
env -i HOME="$tmp/home" PATH="" SYMPP_DATABASE="$tmp/test.sqlite3" \
  SYMPP_RUNTIME_ARTIFACT=1 SYMPP_RUNTIME_ARTIFACT_ACKNOWLEDGED=1 \
  SYMPP_LOGS_ROOT="$tmp/logs" SYMPP_BACKEND_PORT=0 SYMPP_OPEN_DASHBOARD=0 \
  blood/bin/sympp start
```

Keep `start` and `upstream` away from live provider credentials unless
intentionally running against live services; both can launch background work.

## Upstream Symphony

Run the upstream Symphony daemon ([SPEC.md](../SPEC.md)) with an explicit
trusted workflow. Review its tracker, hooks and workspace settings first.
The acknowledgement allows Codex to run without its usual guardrails.
Use a disposable home and controlled peers for testing.

```bash
blood/bin/sympp upstream \
  --i-understand-that-this-will-be-running-without-the-usual-guardrails \
  --logs-root ./logs --port 0 ./WORKFLOW.md
```

`upstream --port` also serves the board, its API, and MCP. It needs no ledger
to start; the first board request or MCP call that needs one opens or creates
`.agents/splusplus/symphony_plus_plus.sqlite3` under `HOME` (or `TMPDIR`), so
set `HOME` and `TMPDIR` to disposable directories for local experiments.

See [Testing](../docs/testing.md) for shared API, offline and browser acceptance.
