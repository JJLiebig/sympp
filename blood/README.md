# Symphony++ on Blood

This `blood` branch is an experimental native Blood build of Symphony++ for Linux `x86-64-v3`. Elixir remains the default. See the [Linux service trial](../docs/linux-service.md#trying-blood-on-linux) for isolated installation, updates and switching back. The existing board and clients speak to this backend. Run all commands from the repository root.

## Install the toolchain

No Elixir runtime is required. On Ubuntu, install these tools.

- `clang` >= 16, `make`, `libsqlite3-dev`, `libpcre2-dev`, `git`, `/usr/bin/curl` >= 7.83, and Python 3
- Node from `elixir/mise.toml` (`npm`)

Installing Ubuntu's optional `lld` package alongside `clang` enables ThinLTO for `make -C blood release`. This takes longer to build and speeds up cold board reads. Development builds stay unchanged.

Install Blood `v0.0.26` into a dedicated directory, keeping the compiler and `std-store` together.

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
make -C blood build      # native binary only
make -C blood check test # Blood checks and tests
make -C blood release    # binary, assets, and blood/bin/sympp-linux-x86_64.tar.gz
```

The first build fetches the locked Blood dependencies from GitHub. The release target also downloads the board's npm dependencies. Extract `blood/bin/sympp-linux-x86_64.tar.gz` with its directory layout intact. The archive serves the board without Elixir or Node. It needs the SQLite and PCRE2 shared libraries on Linux. Integrations still need their usual tools and configuration.

## Run locally

Never point this experiment at an installed ledger. Run `make -C blood release` first so the assets are present. The following Bash commands isolate the demo database and home, with only Git on the child process's path.

```bash
tmp="$(mktemp -d)"
mkdir -p "$tmp/home" "$tmp/bin"
ln -s /usr/bin/git "$tmp/bin/git"
demo=(env -i HOME="$tmp/home" PATH="$tmp/bin" blood/bin/sympp)

# Seed a demo ledger (or skip this step and use a fresh empty file path)
"${demo[@]}" sympp.demo_ledger --database "$tmp/demo.sqlite3"

# Start the cockpit for local browsing
"${demo[@]}" sympp.cockpit --database "$tmp/demo.sqlite3" --port 0 --no-open-dashboard
```

Open the URL printed by `sympp.cockpit` in your browser to view the board.

Use the same demo ledger for an MCP client over stdio.

```bash
"${demo[@]}" sympp.mcp --database "$tmp/demo.sqlite3"
```

To exercise packaged startup instead, use a new, empty ledger. This Bash example works in the checkout after a release build or at the root of the extracted archive.

```bash
tmp="$(mktemp -d)"
mkdir -p "$tmp/home" "$tmp/logs"
env -i HOME="$tmp/home" PATH="" SYMPP_DATABASE="$tmp/test.sqlite3" \
  SYMPP_RUNTIME_ARTIFACT=1 SYMPP_RUNTIME_ARTIFACT_ACKNOWLEDGED=1 \
  SYMPP_LOGS_ROOT="$tmp/logs" SYMPP_BACKEND_PORT=0 SYMPP_OPEN_DASHBOARD=0 \
  blood/bin/sympp start
```

Keep `start` and `upstream` away from live provider access. Both can launch background work.

`upstream --port` also serves the board, its API and MCP. It needs no ledger to start. The first board request or MCP tool call that needs one opens or creates `.agents/splusplus/symphony_plus_plus.sqlite3` in the home directory, or else in `TMPDIR`, so set `HOME` and `TMPDIR` to disposable directories here too.

## Shared tests

From the checkout, run the shared tests against the Blood binary.

```bash
npm ci --ignore-scripts
export SYMPP_BLOOD_BIN="$PWD/blood/bin/sympp" ACCEPTANCE_CHECKOUT_SHA="$(git rev-parse HEAD)"
export E2E_OAUTH_CREDENTIALS='{}' E2E_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
npm run test:e2e
node scripts/acceptance/check-report.mjs
```

A separate hosted workflow, `Blood qualification`, checks offline and real browser scenarios.
