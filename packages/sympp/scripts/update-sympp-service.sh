#!/usr/bin/env bash
set -euo pipefail
# Read only the chosen unit's install settings; do not print its environment.
python3 - "$@" <<'PY'
import fcntl
import json
import urllib.request
import os
import re
from pathlib import Path
import shlex
import subprocess
import sys
import time
started = time.monotonic()
phase = 'reading service settings'
log_path = 'the factory install.log'
def failed(kind, value, traceback):
    print('factory: failed during ' + phase + '; inspect ' + log_path, file=sys.stderr, flush=True)
sys.excepthook = failed
service_name = sys.argv[1]
if not re.fullmatch(r'[a-zA-Z0-9_-]+', service_name):
    raise SystemExit('Invalid service name.')
unit = service_name + '.service'
raw = subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', 'Environment', '--value'], text=True)
values = dict(item.split('=', 1) for item in shlex.split(raw) if '=' in item)
log_path = values.get('SYMPP_HOME', '') + '/logs/install.log'
if not values.get('SYMPP_HOME') or not values.get('SYMPP_SERVICE_HOST'):
    raise SystemExit('Factory service is not installed. Run its installer first.')
if len(sys.argv) > 2 and sys.argv[2] != values.get('SYMPP_BACKEND_PORT', '19998'):
    raise SystemExit('Selected factory service does not match the saved server port. Rerun setup with its service name.')
allowed = ['PATH', 'XDG_DATA_HOME', 'SYMPP_HOME', 'SYMPP_DATABASE', 'SYMPP_REPOS_ROOT', 'SYMPP_BACKEND_PORT', 'SYMPP_SERVICE_HOST', 'SYMPP_WORKFLOW_FILE', 'ERL_FLAGS', 'SYMPP_SERVICE_REF']
env = dict(os.environ, **{key: values[key] for key in allowed if key in values})
env['SYMPP_SERVICE_NAME'] = sys.argv[1]
fragment = subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', 'FragmentPath', '--value'], text=True).strip()
env['XDG_CONFIG_HOME'] = str(Path(fragment).resolve().parents[2])
# Always update the managed source, never the checkout saved by older installers.
saved_source = values.get('SYMPP_SERVICE_SOURCE')
source_name = 'source-' + service_name
# Older managed installs recorded the complete path, but not XDG_DATA_HOME.
legacy_path = Path(saved_source) if saved_source else None
legacy_data_home = (legacy_path.parents[1] if legacy_path and
                    legacy_path.parent.name == 'symphony-plus-plus' and
                    legacy_path.name in ('source', source_name) else None)
data_home = os.path.abspath(values.get('XDG_DATA_HOME') or legacy_data_home or
                            env.get('XDG_DATA_HOME') or Path.home() / '.local/share')
env['XDG_DATA_HOME'] = data_home
source = Path(data_home) / 'symphony-plus-plus' / source_name
migrating = legacy_path != source
ref = values.get('SYMPP_SERVICE_REF', 'main')
lock_path = Path(os.environ.get('XDG_RUNTIME_DIR', '/run/user/' + str(os.getuid()))) / 'sympp-factory-update.lock'
lock_path.parent.mkdir(parents=True, exist_ok=True)
lock = open(lock_path, 'a')
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    raise SystemExit('Another factory update is running. Retry later.')
env['SYMPP_UPDATE_LOCK_FD'] = str(lock.fileno())
if not (source / '.git').is_dir():
    subprocess.run(['git', 'init', '--quiet', str(source)], check=True)
if subprocess.run(['git', '-C', str(source), 'config', '--get', 'remote.origin.url'],
                  capture_output=True).returncode != 0:
    subprocess.run(['git', '-C', str(source), 'remote', 'add', 'origin', 'https://github.com/JJLiebig/sympp.git'], check=True)
if migrating and saved_source and Path(saved_source).is_dir():
    # Read the legacy checkout's origin without fetching or modifying it.
    origin = subprocess.run(['git', '-C', saved_source, 'config', '--get', 'remote.origin.url'],
                            capture_output=True, text=True)
    if origin.returncode == 0:
        url = origin.stdout.strip()
        if not os.path.isabs(url) and ':' not in url:
            url = os.path.abspath(Path(saved_source) / url)
        subprocess.run(['git', '-C', str(source), 'remote', 'set-url', 'origin', url], check=True)
if subprocess.check_output(['git', '-C', str(source), 'status', '--porcelain'], text=True).strip():
    raise SystemExit('Factory checkout has local changes. Commit or remove them before updating.')
phase = 'fetching'
print('factory: fetching ' + ref, flush=True)
subprocess.run(['git', '-C', str(source), 'fetch', '--quiet', 'origin', ref], check=True, env={**env, 'GIT_TERMINAL_PROMPT': '0'})
target = subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'FETCH_HEAD'], text=True).strip()
pid = subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', 'MainPID', '--value'], text=True).strip()
port = values.get('SYMPP_BACKEND_PORT', '19998')
sockets = subprocess.check_output(['ss', '-H', '-ltnpe', 'sport = :' + port], text=True)
local_addresses = {'127.0.0.1:' + port, '0.0.0.0:' + port, '*:' + port, '[::]:' + port}
listeners = [line for line in sockets.splitlines() if line.split()[3] in local_addresses and 'v6only:1' not in line]
owns_listener = bool(listeners) and pid != '0' and all('pid=' + pid + ',' in line for line in listeners)
if listeners and not owns_listener:
    raise SystemExit('Saved factory endpoint belongs to another process. Rerun setup with its service name.')
try:
    with urllib.request.urlopen('http://127.0.0.1:' + port + '/mcp/readiness', timeout=3) as response:
        health = json.load(response)
    running = health.get('source', {}).get('revision') if owns_listener and health.get('status') == 'ok' and health.get('ledger', {}).get('reachable') is True else None
except (OSError, ValueError):
    running = None
subprocess.run(['git', '-C', str(source), 'checkout', '--quiet', '--detach', target], check=True)
def non_runtime(path):
    return (path.startswith(('skills/', 'docs/', 'plans/'))
            or (path.startswith('packages/sympp/skills/') and path.endswith('.md'))
            or ('/' not in path and path.endswith('.md')))
needs_build = running != target
if running and needs_build:
    diff = subprocess.run(['git', '-C', str(source), 'diff', '--name-only', '-z', '--no-renames', running, target], capture_output=True)
    if diff.returncode == 0:
        paths = diff.stdout.decode().rstrip('\0').split('\0') if diff.stdout else []
        needs_build = not all(non_runtime(path) for path in paths)
if not needs_build and not migrating:
    subprocess.run(['git', '-C', str(source), 'config', 'sympp.serviceRef', ref], check=True)
    subprocess.run(['git', '-C', str(source), 'config', 'sympp.serviceRevision', target], check=True)
    print('factory: already current' if running == target else 'factory: runtime unchanged', flush=True)
    print('factory: ready (' + str(round(time.monotonic() - started)) + 's)', flush=True)
    raise SystemExit(0)
env['SYMPP_SERVICE_REF'] = ref
result = subprocess.run(['bash', str(source / 'scripts/install-sympp-checkout.sh')], env=env, pass_fds=(lock.fileno(),))
raise SystemExit(result.returncode)
PY
