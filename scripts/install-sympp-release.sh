#!/usr/bin/env bash
set -euo pipefail

[[ "$(uname -s)" == Linux ]] || { echo 'This installer requires Linux.' >&2; exit 1; }
export SYMPP_SERVICE_SOURCE="${XDG_DATA_HOME:-$HOME/.local/share}/symphony-plus-plus/source"
# Run from the fetched Git object so a missing package leaves the live workflow intact.
if [[ "${1:-}" == --managed ]]; then
  repo_root="$SYMPP_SERVICE_SOURCE"
  previous_revision="$(git -C "$repo_root" rev-parse HEAD)"
  service_revision="$2"
else
  repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  service_revision="$(git -C "$repo_root" rev-parse HEAD)"
fi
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
unit_file="$SYMPP_SERVICE_CONFIG/$SYMPP_SERVICE_NAME.service"
if [[ -z "${SYMPP_UPDATE_LOCK_FD:-}" ]]; then
  exec {SYMPP_UPDATE_LOCK_FD}>>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/sympp-factory-update.lock"
fi
flock -n "$SYMPP_UPDATE_LOCK_FD" || { echo 'Another factory update is running. Retry later.' >&2; exit 1; }

mkdir -p "$SYMPP_HOME/logs" "$SYMPP_HOME/service/releases" "$SYMPP_SERVICE_CONFIG"
install_log="$SYMPP_HOME/logs/install.log"
started=$SECONDS
export SYMPP_SOURCE_REVISION="$service_revision"
git_status="$(git --no-optional-locks -C "$repo_root" status --porcelain)"
[[ -z "$git_status" ]] || { echo 'Service source checkout has local changes.' >&2; exit 1; }
release="$(mktemp -d "$SYMPP_HOME/service/releases/$(date -u +%Y%m%dT%H%M%S)-XXXXXXXX")"
printf 'factory: downloading runtime %s\n' "${service_revision:0:12}"
if ! git -C "$repo_root" show "$service_revision:scripts/install-sympp-linux-runtime.py" |
    python3 - "$service_revision" "$release" >"$install_log" 2>&1; then
  rm -rf "$release"
  echo "factory: cannot install $service_revision. Inspect $install_log and retry setup or sympp update when the Linux release is available." >&2
  exit 1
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
}
if os.environ.get('SYMPP_WORKFLOW_FILE'):
    env['SYMPP_WORKFLOW_FILE'] = os.environ['SYMPP_WORKFLOW_FILE']
unit = '\n'.join([
    '[Unit]', 'Description=sympp factory', 'After=network-online.target', '',
    '[Service]', 'Type=simple', 'UMask=0077', 'Restart=on-failure', 'RestartSec=3',
    'WorkingDirectory=' + home.replace('%', '%%'),
    *['Environment=' + quoted(key + '=' + value) for key, value in env.items()],
    'ExecStart=' + quoted(home + '/service/current/blood/bin/sympp') + ' start',
    '', '[Install]', 'WantedBy=default.target', '',
])
file = Path(os.environ['SYMPP_SERVICE_CONFIG']) / (os.environ['SYMPP_SERVICE_NAME'] + '.service')
file.write_text(unit)
PY
}
# Link also supports a scratch XDG_CONFIG_HOME without changing the default unit.
wait_ready() {
python3 - "$unit_file" <<'READY'
import sys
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
blood = any(line.startswith('ExecStart=') and '/blood/bin/sympp' in line for line in open(sys.argv[1]))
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
if [[ "${1:-}" == --managed ]]; then
  workflow="${SYMPP_WORKFLOW_FILE:-}"
  [[ "$workflow" == /* ]] || workflow="$SYMPP_HOME/$workflow"
  if [[ "$workflow" -ef "$repo_root/elixir/WORKFLOW.md" ]] &&
      git -C "$repo_root" cat-file -e "$service_revision:WORKFLOW.md" 2>/dev/null; then
    export SYMPP_WORKFLOW_FILE="$repo_root/WORKFLOW.md"
  fi
  git -C "$repo_root" checkout --quiet --detach "$service_revision"
fi
echo 'factory: restarting'
if { write_unit &&
   ln -s "$release" "$SYMPP_HOME/service/current.new" &&
   mv -Tf "$SYMPP_HOME/service/current.new" "$SYMPP_HOME/service/current" &&
   systemctl --user link "$SYMPP_SERVICE_CONFIG/$SYMPP_SERVICE_NAME.service" &&
   systemctl --user daemon-reload &&
   systemctl --user enable "$SYMPP_SERVICE_NAME.service" &&
   systemctl --user restart "$SYMPP_SERVICE_NAME.service" && wait_ready; } >>"$install_log" 2>&1; then
  if [[ "$repo_root" -ef "$SYMPP_SERVICE_SOURCE" ]]; then
    git -C "$repo_root" config sympp.serviceRef "$SYMPP_SERVICE_REF"
    git -C "$repo_root" config sympp.serviceRevision "$service_revision"
  fi
  printf 'factory: ready (%ss)\n' "$((SECONDS-started))"
else
  echo "factory: failed during restarting/readiness; inspect $install_log and journalctl --user -u $SYMPP_SERVICE_NAME; restoring previous release" >&2
  if [[ "${1:-}" == --managed ]]; then
    git -C "$repo_root" checkout --quiet --detach "$previous_revision"
  fi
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
print(values.get('SYMPP_HOME', '').replace('%%', '%'))
REV
)
    export SYMPP_SOURCE_REVISION="${previous_settings[0]}"
    export SYMPP_BACKEND_PORT="${previous_settings[1]}"
    export SYMPP_SERVICE_HOST="${previous_settings[2]}"
    export SYMPP_HOME="${previous_settings[3]:-$SYMPP_HOME}"
    systemctl --user daemon-reload
    if { systemctl --user restart "$SYMPP_SERVICE_NAME.service" && wait_ready; } >>"$install_log" 2>&1; then
      echo 'factory: previous release restored and ready' >&2
    else
      echo 'factory: rollback failed readiness; inspect the service journal' >&2
    fi
  else
    # No old service to restart. A newly enabled candidate must not keep retrying.
    if [[ "$(systemctl --user show "$SYMPP_SERVICE_NAME.service" -p FragmentPath --value)" -ef "$unit_file" ]]; then
      systemctl --user disable --now "$SYMPP_SERVICE_NAME.service" >>"$install_log" 2>&1
    fi
    rm -f "$unit_file"
    systemctl --user daemon-reload
  fi
  exit 1
fi
