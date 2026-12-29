#!/usr/bin/env bash
set -euo pipefail

[[ "$(uname -s)" == Linux ]] || { echo 'This installer requires Linux.' >&2; exit 1; }
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export SYMPP_SERVICE_SOURCE="${XDG_DATA_HOME:-$HOME/.local/share}/symphony-plus-plus/source"
service_revision="$(git -C "$repo_root" rev-parse HEAD)"
service_ref="${SYMPP_SERVICE_REF:-$(git -C "$repo_root" symbolic-ref --short -q HEAD || true)}"
if [[ -z "$service_ref" && "$(git -C "$repo_root" config --get sympp.serviceRevision || true)" == "$service_revision" ]]; then
  service_ref="$(git -C "$repo_root" config --get sympp.serviceRef || true)"
fi
export SYMPP_SERVICE_REF="${service_ref:-$service_revision}"
export SYMPP_HOME="${SYMPP_HOME:-$HOME/.agents/splusplus}"
export SYMPP_REPOS_ROOT="${SYMPP_REPOS_ROOT:-$HOME/Code}"
export SYMPP_DATABASE="${SYMPP_DATABASE:-$SYMPP_HOME/symphony_plus_plus.sqlite3}"
export SYMPP_SERVICE_HOST="${SYMPP_SERVICE_HOST:?Set SYMPP_SERVICE_HOST to the machine tailnet IPv4 address}"
export SYMPP_BACKEND_PORT="${SYMPP_BACKEND_PORT:-19998}"
export SYMPP_SERVICE_NAME="${SYMPP_SERVICE_NAME:-sympp}"
export SYMPP_SERVICE_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
[[ "$SYMPP_HOME" == /* && "$SYMPP_DATABASE" == /* && "$SYMPP_REPOS_ROOT" == /* ]] || { echo 'Factory home, ledger and repos root paths must be absolute.' >&2; exit 1; }
[[ "$SYMPP_SERVICE_NAME" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo 'Invalid service name.' >&2; exit 1; }
systemctl --user show-environment >/dev/null
command -v ss >/dev/null
mkdir -p "$SYMPP_HOME/service"
unit_file="$SYMPP_SERVICE_CONFIG/$SYMPP_SERVICE_NAME.service"
if [[ -z "${SYMPP_UPDATE_LOCK_FD:-}" ]]; then
  exec {SYMPP_UPDATE_LOCK_FD}>>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/sympp-factory-update.lock"
elif [[ "${1:-}" != --setup && -f "$unit_file" ]]; then
  # Older local updaters pass the lock and the caller's shell environment.
  # Only an explicit setup or checkout install may change the saved engine.
  unset SYMPP_SERVICE_ENGINE
fi
flock -n "$SYMPP_UPDATE_LOCK_FD" || { echo 'Another factory update is running. Retry later.' >&2; exit 1; }

if [[ -z "${SYMPP_SERVICE_ENGINE:-}" && -f "$unit_file" ]]; then
  SYMPP_SERVICE_ENGINE="$(sed -n 's/^Environment="SYMPP_SERVICE_ENGINE=\([^"]*\)"$/\1/p' "$unit_file")"
fi
export SYMPP_SERVICE_ENGINE="${SYMPP_SERVICE_ENGINE:-elixir}"
case "$SYMPP_SERVICE_ENGINE" in
  blood|elixir) ;;
  *) echo 'Set SYMPP_SERVICE_ENGINE to blood or elixir.' >&2; exit 1 ;;
esac

# Build before stopping the existing service. Never select a substitute ledger.
mkdir -p "$SYMPP_HOME/logs"
build_log="$SYMPP_HOME/logs/install.log"
started=$SECONDS
phase='checking CI runtime'
trap 'echo "factory: failed during $phase; inspect $build_log" >&2' ERR
release="$SYMPP_HOME/service/releases/$(date -u +%Y%m%dT%H%M%S)-$$"
mkdir -p "$release" "$SYMPP_SERVICE_CONFIG"
export SYMPP_SOURCE_REVISION="$service_revision"
install_ci_runtime() {
  printf 'factory: checking CI runtime %s\n' "${service_revision:0:12}"
  [[ -z "$(git --no-optional-locks -C "$repo_root" status --porcelain)" ]] &&
    python3 "$repo_root/scripts/install-sympp-linux-runtime.py" "$service_revision" "$release" >"$build_log" 2>&1
}
if [[ "$SYMPP_SERVICE_ENGINE" == blood ]]; then
  phase='building and checking Blood'
  printf 'factory: building Blood %s\n' "${service_revision:0:12}"
  bash "$repo_root/scripts/install-sympp-blood.sh" "$release" >"$build_log" 2>&1
elif install_ci_runtime; then
  printf 'factory: installing runtime %s\n' "${service_revision:0:12}"
else
  phase=building
  printf 'factory: building (no usable CI runtime for %s)\n' "${service_revision:0:12}"
(
set -e
cd "$repo_root/elixir" || exit 1
mise install || exit 1
mise exec -- npm --prefix assets ci || exit 1
mise exec -- npm --prefix assets run build || exit 1
# Probe the tools in this mise toolchain; retain Hex, Rebar, deps and _build caches.
mise exec -- mix local.hex --if-missing --force || exit 1
mise exec -- mix local.rebar --if-missing --force || exit 1
MIX_ENV=prod mise exec -- mix deps.get --only prod || exit 1
MIX_ENV=prod mise exec -- mix release symphony_elixir --overwrite || exit 1
) >>"$build_log" 2>&1 || {
  echo "factory: failed during building; inspect $build_log" >&2
  exit 1
}
cp -a "$repo_root/elixir/_build/prod/rel/symphony_elixir/." "$release/"
fi
cd "$repo_root/elixir"

if [[ "$repo_root" -ef "$SYMPP_SERVICE_SOURCE" ]]; then
  git -C "$repo_root" config sympp.serviceRef "$SYMPP_SERVICE_REF"
  git -C "$repo_root" config sympp.serviceRevision "$service_revision"
fi

previous_release="$(readlink -e "$SYMPP_HOME/service/current" || true)"
previous_unit="$release/previous.service"
[[ ! -f "$unit_file" ]] || cp "$unit_file" "$previous_unit"

write_unit() {
python3 - <<'PY'
import os
from pathlib import Path

def quoted(value):
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%').replace('\n', '\\n') + '"'

home = os.environ['SYMPP_HOME']
env = {
    'HOME': os.environ['HOME'],
    'PATH': os.environ['PATH'],
    'SYMPP_HOME': home,
    'SYMPP_SERVICE_SOURCE': os.environ['SYMPP_SERVICE_SOURCE'],
    'SYMPP_SERVICE_REF': os.environ['SYMPP_SERVICE_REF'],
    'SYMPP_SERVICE_ENGINE': os.environ['SYMPP_SERVICE_ENGINE'],
    'SYMPP_DATABASE': os.environ['SYMPP_DATABASE'],
    'SYMPP_REPOS_ROOT': os.environ['SYMPP_REPOS_ROOT'],
    'SYMPP_SOURCE_REVISION': os.environ['SYMPP_SOURCE_REVISION'],
    'SYMPP_SERVICE_MODE': '1',
    'SYMPP_SERVICE_HOST': os.environ['SYMPP_SERVICE_HOST'],
    'SYMPP_BACKEND_PORT': os.environ['SYMPP_BACKEND_PORT'],
    'SYMPP_RUNTIME_ARTIFACT': '1',
    'SYMPP_RUNTIME_ARTIFACT_ACKNOWLEDGED': '1',
    'SYMPP_LOGS_ROOT': home + '/logs',
    'SYMPP_OPEN_DASHBOARD': '0',
    'RELEASE_TMP': home + '/service/tmp',
}
for key in ['SYMPP_WORKFLOW_FILE', 'ERL_FLAGS']:
    if os.environ.get(key):
        env[key] = os.environ[key]
entrypoint = 'blood/bin/sympp' if env['SYMPP_SERVICE_ENGINE'] == 'blood' else 'bin/symphony_elixir'
unit = '\n'.join([
    '[Unit]', 'Description=sympp factory', 'After=network-online.target', '',
    '[Service]', 'Type=simple', 'UMask=0077', 'Restart=on-failure', 'RestartSec=3',
    'WorkingDirectory=' + home.replace('%', '%%'),
    *['Environment=' + quoted(key + '=' + value) for key, value in env.items()],
    'ExecStart=' + quoted(home + '/service/current/' + entrypoint) + ' start',
    '', '[Install]', 'WantedBy=default.target', '',
])
Path(home + '/service/tmp').mkdir(parents=True, exist_ok=True)
file = Path(os.environ['SYMPP_SERVICE_CONFIG']) / (os.environ['SYMPP_SERVICE_NAME'] + '.service')
file.write_text(unit)
PY
}
# Link also supports a scratch XDG_CONFIG_HOME without changing the default unit.
wait_ready() {
python3 - <<'READY'
import json
import os
import time
import subprocess
import urllib.error
import urllib.request

port = os.environ['SYMPP_BACKEND_PORT']
unit = os.environ['SYMPP_SERVICE_NAME'] + '.service'
addresses = {'127.0.0.1:' + port, os.environ['SYMPP_SERVICE_HOST'] + ':' + port}
url = 'http://127.0.0.1:' + port + '/mcp/readiness'
blood = os.environ['SYMPP_SERVICE_ENGINE'] == 'blood'
first_pid = None

def service_property(name):
    return subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', name, '--value'], text=True).strip()

deadline = time.monotonic() + 60
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen(url, timeout=2) as response:
            health = json.load(response)
        pid = service_property('MainPID')
        if blood and (service_property('NRestarts') != '0' or (first_pid and pid != first_pid)):
            raise SystemExit('Blood restarted during activation. Inspect journalctl --user -u ' + unit)
        sockets = subprocess.check_output(['ss', '-H', '-ltnp', 'sport = :' + port], text=True).splitlines()
        owned = {line.split()[3] for line in sockets if 'pid=' + pid + ',' in line}
        if (pid != '0' and addresses <= owned and health.get('status') == 'ok'
                and health.get('ledger', {}).get('reachable') is True
                and (not blood or (health.get('dashboard', {}).get('ready') is True and
                     os.path.samefile('/proc/' + pid + '/exe', os.environ['SYMPP_HOME'] + '/service/current/blood/bin/sympp')))
                and health.get('source', {}).get('revision') == os.environ['SYMPP_SOURCE_REVISION']):
            if not blood or first_pid:
                break
            # The first observer sweep starts after five seconds. Check that
            # the same process still owns both listeners once that work starts.
            first_pid = pid
            time.sleep(6)
            continue
    except (OSError, ValueError, urllib.error.URLError):
        pass
    time.sleep(0.2)
else:
    raise SystemExit('Service did not become ready. Inspect journalctl --user -u ' + os.environ['SYMPP_SERVICE_NAME'])
READY
}
phase=restarting
echo 'factory: restarting'
if { write_unit &&
   ln -s "$release" "$SYMPP_HOME/service/current.new" &&
   mv -Tf "$SYMPP_HOME/service/current.new" "$SYMPP_HOME/service/current" &&
   systemctl --user link "$SYMPP_SERVICE_CONFIG/$SYMPP_SERVICE_NAME.service" &&
   systemctl --user daemon-reload &&
   systemctl --user enable "$SYMPP_SERVICE_NAME.service" &&
   systemctl --user restart "$SYMPP_SERVICE_NAME.service" && wait_ready; } >>"$build_log" 2>&1; then
  printf 'factory: ready (%ss)\n' "$((SECONDS-started))"
else
  echo "factory: failed during restarting/readiness; inspect $build_log and journalctl --user -u $SYMPP_SERVICE_NAME; restoring previous release" >&2
  # The previous unit can point at a different home. Restore the candidate
  # home's link separately, then use the old unit's own settings for readiness.
  if [[ -n "$previous_release" ]]; then
    ln -s "$previous_release" "$SYMPP_HOME/service/current.rollback"
    mv -Tf "$SYMPP_HOME/service/current.rollback" "$SYMPP_HOME/service/current"
  elif [[ "$SYMPP_HOME/service/current" -ef "$release" ]]; then
    unlink "$SYMPP_HOME/service/current"
  fi
  if [[ -f "$previous_unit" ]]; then
    cp "$previous_unit" "$unit_file"
    mapfile -t previous_settings < <(python3 - "$unit_file" <<'REV'
import shlex, sys
values = {}
for line in open(sys.argv[1]):
    if line.startswith('Environment='):
        value = shlex.split(line[len('Environment='):])[0]
        key, _, value = value.partition('=')
        values[key] = value
for key in ['SYMPP_SOURCE_REVISION', 'SYMPP_BACKEND_PORT', 'SYMPP_SERVICE_HOST']:
    print(values[key])
print(values.get('SYMPP_SERVICE_ENGINE', 'elixir'))
print(values.get('SYMPP_HOME', '').replace('%%', '%'))
REV
)
    export SYMPP_SOURCE_REVISION="${previous_settings[0]}"
    export SYMPP_BACKEND_PORT="${previous_settings[1]}"
    export SYMPP_SERVICE_HOST="${previous_settings[2]}"
    export SYMPP_SERVICE_ENGINE="${previous_settings[3]}"
    export SYMPP_HOME="${previous_settings[4]:-$SYMPP_HOME}"
    systemctl --user daemon-reload
    if { systemctl --user restart "$SYMPP_SERVICE_NAME.service" && wait_ready; } >>"$build_log" 2>&1; then
      echo 'factory: previous release restored and ready' >&2
    else
      echo 'factory: rollback failed readiness; inspect the service journal' >&2
    fi
  else
    # No old service to restart. A newly enabled candidate must not keep retrying.
    if [[ "$(systemctl --user show "$SYMPP_SERVICE_NAME.service" -p FragmentPath --value)" -ef "$unit_file" ]]; then
      systemctl --user disable --now "$SYMPP_SERVICE_NAME.service" >>"$build_log" 2>&1
    fi
    rm -f "$unit_file"
    systemctl --user daemon-reload
  fi
  exit 1
fi
