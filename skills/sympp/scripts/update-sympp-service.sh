#!/usr/bin/env bash
set -euo pipefail
# Read only the chosen unit's install settings; do not print its environment.
python3 - "$@" <<'PY'
import fcntl
import json
import urllib.request
import os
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
if len(sys.argv) < 3:
    raise SystemExit('The old launcher omitted the factory port. Run sympp update again after the skill refresh.')
unit = sys.argv[1] + '.service'
raw = subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', 'Environment', '--value'], text=True)
values = dict(item.split('=', 1) for item in shlex.split(raw) if '=' in item)
log_path = values.get('SYMPP_HOME', '') + '/logs/install.log'
if not values.get('SYMPP_HOME') or not values.get('SYMPP_SERVICE_HOST'):
    raise SystemExit('Factory service is not installed. Run its installer first.')
port = values.get('SYMPP_BACKEND_PORT', '19998')
if sys.argv[2] != port:
    raise SystemExit('Selected factory service does not match the saved server port. Rerun setup with its service name.')
allowed = ['PATH', 'SYMPP_HOME', 'SYMPP_DATABASE', 'SYMPP_REPOS_ROOT', 'SYMPP_BACKEND_PORT', 'SYMPP_SERVICE_HOST', 'SYMPP_WORKFLOW_FILE', 'SYMPP_SERVICE_REF']
env = dict(os.environ, **{key: values[key] for key in allowed if key in values})
if 'SYMPP_WORKFLOW_FILE' not in values:
    env.pop('SYMPP_WORKFLOW_FILE', None)
env['SYMPP_SERVICE_NAME'] = sys.argv[1]
fragment = subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', 'FragmentPath', '--value'], text=True).strip()
env['XDG_CONFIG_HOME'] = str(Path(fragment).resolve().parents[2])
# Older units may point at a developer checkout; only update the managed source.
source = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share') / 'symphony-plus-plus/source'
ref = values.get('SYMPP_SERVICE_REF', 'main')
if ref == 'blood':
    ref = 'main'
lock_path = Path(os.environ.get('XDG_RUNTIME_DIR', '/run/user/' + str(os.getuid()))) / 'sympp-factory-update.lock'
lock_path.parent.mkdir(parents=True, exist_ok=True)
lock = open(lock_path, 'a')
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    raise SystemExit('Another factory update is running. Retry later.')
env['SYMPP_UPDATE_LOCK_FD'] = str(lock.fileno())
phase = 'fetching'
print('factory: fetching ' + ref, flush=True)
if not (source / '.git').is_dir():
    subprocess.run(['git', 'clone', '--quiet', 'https://github.com/JJLiebig/sympp.git', str(source)], check=True,
                   env={**env, 'GIT_TERMINAL_PROMPT': '0'})
if subprocess.check_output(['git', '-C', str(source), 'status', '--porcelain'], text=True).strip():
    raise SystemExit('Factory checkout has local changes. Commit or remove them before updating.')
subprocess.run(['git', '-C', str(source), 'fetch', '--quiet', 'origin', ref], check=True, env={**env, 'GIT_TERMINAL_PROMPT': '0'})
target = subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'FETCH_HEAD^{commit}'], text=True).strip()
pid = subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', 'MainPID', '--value'], text=True).strip()
sockets = subprocess.check_output(['ss', '-H', '-ltnpe', 'sport = :' + port], text=True)
local_addresses = {'127.0.0.1:' + port, '0.0.0.0:' + port, '*:' + port, '[::]:' + port}
listeners = [line for line in sockets.splitlines() if line.split()[3] in local_addresses and 'v6only:1' not in line]
owns_listener = bool(listeners) and pid != '0' and all('pid=' + pid + ',' in line for line in listeners)
if listeners and not owns_listener:
    raise SystemExit('Saved factory endpoint belongs to another process. Rerun setup with its service name.')
try:
    with urllib.request.urlopen('http://127.0.0.1:' + port + '/mcp/readiness', timeout=3) as response:
        health = json.load(response)
    ready = (owns_listener and health.get('status') == 'ok' and health.get('ledger', {}).get('reachable') is True
             and health.get('dashboard', {}).get('ready') is True)
    running = health.get('source', {}).get('revision') if ready else None
except (OSError, ValueError):
    running = None
def non_runtime(path):
    # The client sends this script over SSH. The running service loads none of these files.
    return (path.startswith(('skills/', 'docs/', 'plans/', 'integrations/herdr-next/', 'packages/sympp/tests/launcher/'))
            or path in ('packages/sympp/scripts/sympp-command.js',
                        'packages/sympp/scripts/setup-sympp.js',
                        'packages/sympp/scripts/update-sympp-service.sh',
                        'scripts/tests/linux-service-install.test.js')
            or (path.startswith('packages/sympp/skills/') and path.endswith('.md'))
            or ('/' not in path and path.endswith('.md')))
needs_install = running != target
if running and needs_install:
    diff = subprocess.run(['git', '-C', str(source), 'diff', '--name-only', '-z', '--no-renames', running, target], capture_output=True)
    if diff.returncode == 0:
        paths = diff.stdout.decode().rstrip('\0').split('\0') if diff.stdout else []
        needs_install = not all(non_runtime(path) for path in paths)
if not needs_install and ref == values.get('SYMPP_SERVICE_REF', 'main'):
    subprocess.run(['git', '-C', str(source), 'checkout', '--quiet', '--detach', target], check=True)
    subprocess.run(['git', '-C', str(source), 'config', 'sympp.serviceRef', ref], check=True)
    subprocess.run(['git', '-C', str(source), 'config', 'sympp.serviceRevision', target], check=True)
    print('factory: already current' if running == target else 'factory: runtime unchanged', flush=True)
    print('factory: ready (' + str(round(time.monotonic() - started)) + 's)', flush=True)
    raise SystemExit(0)
env['SYMPP_SERVICE_REF'] = ref
installer = subprocess.run(['git', '-C', str(source), 'show', target + ':scripts/install-sympp-release.sh'], capture_output=True)
if installer.returncode:
    raise SystemExit('This ref lacks the release installer. Retry setup with SYMPP_SERVICE_REF=main.')
result = subprocess.run(['bash', '-c', installer.stdout, 'install-sympp-release.sh', '--managed', target],
                        env=env, pass_fds=(lock.fileno(),))
raise SystemExit(result.returncode)
PY
