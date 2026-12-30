"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test('board opens the saved factory with a private fragment and never logs its credential', { skip: process.platform !== 'linux' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sympp-board-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), config = path.join(root, '.local/share/sympp/connection.json');
  fs.mkdirSync(bin); fs.mkdirSync(path.dirname(config), { recursive: true });
  const token = require('node:crypto').randomBytes(32).toString('base64url');
  const tokenFile = path.join(root, 'token'), receipt = path.join(root, 'opened');
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  const code = require('node:crypto').randomBytes(32).toString('base64url');
  let authorization;
  const server = require('node:http').createServer((request, response) => {
    authorization = request.headers.authorization;
    assert.equal(request.method, 'POST'); assert.equal(request.url, '/api/v1/sympp/board-sign-in-code');
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ code }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(config, JSON.stringify({ env: { SYMPP_SERVER_URL: endpoint, SYMPP_SERVER_TOKEN_FILE: tokenFile } }));
  fs.writeFileSync(path.join(bin, 'xdg-open'), '#!/bin/sh\nprintf "%s" "$1" > "$RECEIPT"\n', { mode: 0o755 });
  const result = await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, [path.resolve(__dirname, '../../packages/sympp/scripts/sympp-command.js'), 'board'], {
    env: { ...process.env, HOME: root, PATH: bin + path.delimiter + process.env.PATH, RECEIPT: receipt }, encoding: 'utf8',
  });
  assert.equal(authorization, `Bearer ${token}`);
  const url = new URL(fs.readFileSync(receipt, 'utf8'));
  assert.equal(url.origin, endpoint); assert.equal(url.pathname, '/sympp/board'); assert.equal(url.search, '');
  assert.equal(new URLSearchParams(url.hash.slice(1)).get('sympp-code'), code);
  assert.equal(result.stdout.includes(token) || result.stderr.includes(token), false);
  fs.writeFileSync(tokenFile, ''); // Loopback setup saves an empty token file.
  authorization = null;
  await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, [path.resolve(__dirname, '../../packages/sympp/scripts/sympp-command.js'), 'board'], {
    env: { ...process.env, HOME: root, PATH: bin + path.delimiter + process.env.PATH, RECEIPT: receipt }, encoding: 'utf8',
  });
  assert.equal(authorization, null);
  assert.equal(new URL(fs.readFileSync(receipt, 'utf8')).hash, '');
});

test('update shows the Skills prompt live and reports a declined or blocked update separately from the factory', { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
  const { spawn } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sympp-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const connection = path.join(root, '.local/share/sympp/connection.json');
  fs.mkdirSync(path.dirname(connection), { recursive: true });
  fs.writeFileSync(connection, JSON.stringify({ setup: { server: 'fixture', hosts: 'codex', cwd: root } }));
  for (const file of ['sympp-command.js', 'sympp-remote.js'])
    fs.copyFileSync(path.resolve(__dirname, '../../packages/sympp/scripts', file), path.join(root, file));
  fs.writeFileSync(path.join(root, 'setup-sympp.js'), '');
  fs.writeFileSync(path.join(root, 'update-sympp-service.sh'), 'echo "factory: ready"');
  fs.writeFileSync(path.join(root, 'ssh'), `#!/bin/sh
[ "$4" = "bash -s -- 'sympp' '19998'" ] || exit 1
exec sh -s
`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'npx'), [
    '#!/bin/sh',
    '[ "$*" = "skills update sympp -g" ] || exit 2',
    '[ -t 0 ] || { echo "SKILLS_AUDIT_BLOCKED" >&2; exit 1; }',
    'printf "Review required\\n" >&2',
    'printf "Install the update for sympp anyway?"',
    'read -r answer',
    'if [ "$answer" = y ]; then echo "Updated 1 skill(s)"; else echo "Skipped sympp"; fi',
  ].join('\n'), { mode: 0o755 });
  const env = { ...process.env, HOME: root, SYMPP_REMOTE_PORT: '12345', PATH: root + path.delimiter + process.env.PATH };
  for (const answer of ['n', 'y', null]) {
    const child = answer
      ? spawn('script', ['-qefc', 'node sympp-command.js update', '/dev/null'], { cwd: root, env })
      : spawn(process.execPath, ['sympp-command.js', 'update'], { cwd: root, env });
    t.after(() => child.kill());
    let output = '', replied = false;
    const observe = chunk => {
      output += chunk;
      if (answer && !replied && output.includes('Review required') && output.includes('anyway?')) {
        replied = true;
        child.stdin.write(answer + '\n');
      }
    };
    child.stdout.on('data', observe);
    child.stderr.on('data', observe);
    const [code] = await require('node:events').once(child, 'close');
    assert.equal(replied, Boolean(answer), output);
    assert.equal(code, answer === 'y' ? 0 : 1, output);
    assert.match(output, /factory: ready/);
    if (answer === 'y') assert.match(output, /skill: updated/);
    else {
      assert.match(output, answer ? /Skipped sympp/ : /SKILLS_AUDIT_BLOCKED/);
      assert.match(output, /skill: not updated/);
      assert.match(output, /setup: using installed skill/);
      assert.match(output, /npx skills update sympp -g/);
    }
  }
});

test('Linux setup and desktop updates stage exact releases, migrate trials and recover failed activation', { skip: process.platform !== 'linux', timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sympp-engine-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = root + '/origin', home = root + '/factory', bin = root + '/bin';
  const managed = root + '/.local/share/symphony-plus-plus/source';
  const unit = root + '/.config/systemd/user/qa.service', current = home + '/service/current';
  const read = file => fs.readFileSync(file, 'utf8');
  let mode, revision, archive, fetching;
  const requests = [];
  function publish() {
    revision = git('rev-parse', 'HEAD');
    fs.writeFileSync(root + '/blood/SOURCE_REVISION', revision);
    const result = spawnSync('tar', ['-czf', '-', 'blood', 'priv'], { cwd: root });
    assert.equal(result.status, 0);
    archive = result.stdout;
  }
  const server = require('node:http').createServer(async (request, response) => {
    if (request.url !== '/mcp/readiness') {
      requests.push(request.url);
      await fetching;
      const name = 'sympp-runtime-' + revision + '-linux-x64.tar.gz';
      const sidecar = request.url === '/' + name + '.sha256';
      if (mode === (sidecar ? 'missing digest' : 'missing archive') || (!sidecar && request.url !== '/' + name)) {
        response.statusCode = 404;
        return response.end();
      }
      const digest = require('node:crypto').createHash('sha256').update(archive).digest('hex');
      if (sidecar) return response.end(digest + '  ' + (mode === 'wrong name' ? 'other' : name) + '\n');
      return response.end(mode === 'corrupt' ? 'corrupt' : archive);
    }
    response.end(JSON.stringify({ status: 'ok', ledger: { reachable: true }, dashboard: { ready: !['legacy', 'missing archive'].includes(mode) },
      source: { revision: read(root + '/running') } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = {
    HOME: root, XDG_RUNTIME_DIR: root, PATH: bin + ':/usr/bin:/bin', PYTHONPATH: root,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.' + repo + '.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/JJLiebig/sympp.git',
    SYMPP_HOME: home, SYMPP_DATABASE: home + '/custom.sqlite3', SYMPP_REPOS_ROOT: root + '/projects',
    SYMPP_SERVICE_NAME: 'qa', SYMPP_SERVICE_HOST: '192.0.2.3', SYMPP_BACKEND_PORT: String(server.address().port),
    SYMPP_RUNTIME_RELEASE_URL: 'http://127.0.0.1:' + server.address().port, SYMPP_WORKFLOW_FILE: root + '/custom workflow.md',
    PORT: String(server.address().port), UNIT: unit, NODE: process.execPath, LISTENER_PID: String(process.pid),
  };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  for (const dir of [bin, root + '/blood/bin', root + '/priv/static', repo + '/scripts', home]) fs.mkdirSync(dir, { recursive: true });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(repo + '/scripts/install-sympp-checkout.sh', 'touch "$HOME/built"');
  git('add', '.'); git('commit', '-qm', 'old installer'); git('branch', 'old');
  for (const file of ['install-sympp-release.sh', 'install-sympp-linux-runtime.py'])
    fs.copyFileSync(path.resolve(__dirname, '..', file), repo + '/scripts/' + file);
  fs.mkdirSync(repo + '/elixir');
  fs.writeFileSync(repo + '/elixir/WORKFLOW.md', 'previous workflow');
  fs.writeFileSync(env.SYMPP_WORKFLOW_FILE, 'custom');
  fs.writeFileSync(repo + '/elixir/.gitignore', '/priv/static/index.html\n/assets/*.tsbuildinfo\n');
  git('add', '.'); git('commit', '-qm', 'release installer');
  fs.writeFileSync(root + '/blood/bin/sympp', 'fixture', { mode: 0o755 });
  fs.writeFileSync(root + '/priv/static/index.html', 'board');
  fs.writeFileSync(home + '/remote-token', 'fixture');
  fs.writeFileSync(env.SYMPP_DATABASE, 'saved ledger');
  publish();
  const original = revision;
  const executable = (file, body) => fs.writeFileSync(file, '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o755 });
  // Reproduce a process dying just after its first sweep starts at five seconds.
  fs.writeFileSync(root + '/sitecustomize.py', `
import time
from pathlib import Path
real_clock = time.monotonic
elapsed = 0
def advance(seconds):
    global elapsed
    elapsed += seconds
    if elapsed >= 5.2 and (Path.home() / 'crash-on-sweep').exists():
        (Path.home() / 'crashed').touch()
time.sleep = advance
time.monotonic = lambda: real_clock() + elapsed
`);
  executable(bin + '/codex', 'exit 0');
  executable(bin + '/ssh', `
    case "$*" in
      -G*) echo hostname 192.0.2.3;;
      *cat*) cat "$SYMPP_HOME/remote-token";;
      *"bash -s -- "*) exec sh -c "$4";;
      *) exit 1;;
    esac
  `);
  executable(bin + '/npx', 'exit 0');
  executable(bin + '/systemctl', `
    case "$*" in
      *link*) test ! -f "$HOME/fail-link";;
      *Environment*) sed -n 's/^Environment=//p' "$UNIT" | tr '\\n' ' ';;
      *FragmentPath*) echo "$UNIT";;
      *MainPID*)
        if [ -f "$HOME/crashed" ] && cmp -s "$HOME/running" "$HOME/crash-on-sweep"; then echo 0; else echo "$LISTENER_PID"; fi;;
      *NRestarts*) if [ -f "$HOME/restarted" ]; then echo 1; else echo 0; fi;;
      *restart*)
        workflow=$(sed -n 's/^Environment="SYMPP_WORKFLOW_FILE=\\([^"]*\\)"$/\\1/p' "$UNIT")
        test -z "$workflow" || test -f "$workflow"
        echo restart >> "$HOME/restarts"
        if grep -q '/blood/bin/sympp' "$UNIT"; then
          ln -sf "$NODE" "$SYMPP_HOME/service/current/blood/bin/sympp"
        fi
        sed -n 's/^Environment="SYMPP_SOURCE_REVISION=\\([^"]*\\)"$/\\1/p' "$UNIT" | tr -d '\\n' > "$HOME/running";;
      *disable*) touch "$HOME/disabled";;
    esac
  `);
  executable(bin + '/ss', `
    if [ -f "$HOME/reject" ] && cmp -s "$HOME/running" "$HOME/reject"; then exit 1; fi
    if [ -f "$HOME/foreign" ]; then LISTENER_PID=99999; fi
    for address in 127.0.0.1 192.0.2.3; do
      echo "LISTEN 0 128 $address:$PORT *:* users:(pid=$LISTENER_PID,fd=1)"
    done
  `);
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const setup = options => exec('bash', [path.resolve(__dirname, '../../packages/sympp/scripts/setup-sympp-service.sh')], { env: { ...env, ...options } });
  const updater = path.resolve(__dirname, '../../packages/sympp/scripts/update-sympp-service.sh');
  const update = () => exec('bash', [updater, 'qa', env.PORT], { env });
  const install = options => exec('bash', [repo + '/scripts/install-sympp-release.sh'], { env: { ...env, ...options } });
  await assert.rejects(setup({ SYMPP_SERVICE_REF: 'old' }), /lacks the release installer/);
  assert.ok(!fs.existsSync(root + '/built'));
  fs.writeFileSync(root + '/restarted', '');
  await assert.rejects(setup(), /failed during restarting\/readiness/);
  assert.ok(fs.existsSync(root + '/disabled'));
  assert.ok(!fs.existsSync(unit) && !fs.existsSync(current));
  fs.unlinkSync(root + '/restarted');
  await setup();
  assert.match(read(unit), /ExecStart=.*\/blood\/bin\/sympp" start/);
  assert.equal(read(current + '/priv/static/index.html'), 'board');
  assert.equal(read(current + '/blood/SOURCE_REVISION'), revision);
  const previous = fs.readlinkSync(current);
  const oldWorkflow = root + '/saved workflow.md';
  fs.symlinkSync(managed, root + '/source-alias');
  fs.symlinkSync(root + '/source-alias/elixir/WORKFLOW.md', oldWorkflow);
  const trial = read(unit).replace(env.SYMPP_WORKFLOW_FILE, oldWorkflow).replace('SYMPP_SERVICE_REF=main', 'SYMPP_SERVICE_REF=blood');
  fs.writeFileSync(unit, trial);
  git('-C', managed, 'config', 'sympp.serviceRef', 'blood');
  // Trial builds leave ignored output behind when the old board tree moves.
  for (const file of ['elixir/priv/static/index.html', 'elixir/assets/tsconfig.tsbuildinfo']) {
    fs.mkdirSync(path.dirname(managed + '/' + file), { recursive: true });
    fs.writeFileSync(managed + '/' + file, 'generated');
  }
  fs.unlinkSync(repo + '/elixir/.gitignore');
  fs.unlinkSync(repo + '/elixir/WORKFLOW.md');
  fs.copyFileSync(path.resolve(__dirname, '../../WORKFLOW.md'), repo + '/WORKFLOW.md');
  fs.copyFileSync(path.resolve(__dirname, '../../.gitignore'), repo + '/.gitignore');
  fs.writeFileSync(repo + '/version', 'new');
  git('add', '.'); git('commit', '-qm', 'new release');
  publish();
  const target = revision;
  const restarts = read(root + '/restarts');
  await assert.rejects(exec('flock', [root + '/sympp-factory-update.lock', 'bash',
    updater, 'qa', env.PORT], { env }), /Another factory update/);
  fs.writeFileSync(managed + '/dirty', '');
  await assert.rejects(update(), /local changes/);
  fs.unlinkSync(managed + '/dirty');
  fs.writeFileSync(root + '/foreign', '');
  await assert.rejects(update(), /belongs to another process/);
  fs.unlinkSync(root + '/foreign');
  for (mode of ['missing digest', 'wrong name', 'missing archive', 'corrupt', 'unsafe', 'unsupported']) {
    if (mode === 'unsafe') {
      fs.symlinkSync(home, root + '/blood/escape');
      publish();
      fs.unlinkSync(root + '/blood/escape');
    }
    if (mode === 'unsupported') fs.appendFileSync(root + '/sitecustomize.py', '\nimport platform\nplatform.machine = lambda: "aarch64"\n');
    await assert.rejects(update(), /retry setup or sympp update/);
    assert.equal(read(oldWorkflow), 'previous workflow');
    assert.equal(read(unit), trial);
    assert.equal(fs.readlinkSync(current), previous);
    assert.equal(read(root + '/restarts'), restarts);
    assert.equal(git('-C', managed, 'config', 'sympp.serviceRef'), 'blood');
    if (mode === 'unsafe') assert.match(read(home + '/logs/install.log'), /Unsafe/);
    if (mode === 'unsupported') assert.match(read(home + '/logs/install.log'), /x86-64-v3/);
  }
  fs.writeFileSync(root + '/sitecustomize.py', read(root + '/sitecustomize.py').split('import platform')[0]);
  mode = null;
  publish();
  // A pre-cutover unit has no Blood executable or dashboard readiness requirement.
  const legacy = trial.replace('/blood/bin/sympp', '/bin/previous');
  fs.writeFileSync(unit, legacy);
  mode = 'legacy';
  fs.writeFileSync(root + '/fail-link', '');
  await assert.rejects(install({ SYMPP_BACKEND_PORT: '1' }), /previous release restored and ready/);
  assert.equal(read(unit), legacy);
  mode = null;
  fs.unlinkSync(root + '/fail-link');
  fs.writeFileSync(unit, trial);
  fs.writeFileSync(root + '/crash-on-sweep', target);
  await assert.rejects(update(), error => {
    assert.match(error.stderr, /previous release restored and ready/);
    assert.doesNotMatch(error.stdout, /factory: ready/);
    return true;
  });
  assert.equal(read(unit), trial);
  assert.equal(fs.readlinkSync(current), previous);
  assert.equal(read(root + '/running'), original);
  assert.equal(read(oldWorkflow), 'previous workflow');
  assert.ok(fs.existsSync(root + '/crashed'));
  fs.unlinkSync(root + '/crash-on-sweep');
  fs.writeFileSync(root + '/reject', target);
  // A different home has no current link. The old unit still has its own release.
  const other = root + '/second-factory';
  await assert.rejects(install({ SYMPP_HOME: other, SYMPP_DATABASE: other + '/new.sqlite3' }), /previous release restored and ready/);
  assert.equal(read(unit), trial);
  assert.equal(read(root + '/running'), original);
  assert.ok(!fs.existsSync(other + '/service/current'));
  fs.unlinkSync(root + '/reject');
  const command = path.resolve(__dirname, '../../packages/sympp/scripts/sympp-command.js');
  const connection = root + '/.local/share/sympp/connection.json';
  fs.mkdirSync(path.dirname(connection), { recursive: true });
  const desktopUpdate = (server, port = env.PORT) => {
    fs.writeFileSync(connection, JSON.stringify({ env: {}, setup: { server, hosts: 'codex', cwd: root, remote: { SYMPP_REMOTE_SERVICE: 'qa', SYMPP_REMOTE_PORT: port } } }));
    return exec(process.execPath, [command, 'update'], { env });
  };
  const developerConfig = read(repo + '/.git/config');
  fs.writeFileSync(repo + '/dirty', 'local change');
  await assert.rejects(install(), /local changes/);
  requests.length = 0;
  const before = read(root + '/restarts');
  await assert.rejects(exec('bash', [updater, 'sympp'], { env }), /Run sympp update again after the skill refresh/);
  await assert.rejects(desktopUpdate('scratch', '1'), error => {
    assert.match(error.stderr, /does not match the saved server port/);
    assert.doesNotMatch(error.stdout, /factory: fetching/);
    return true;
  });
  assert.deepEqual(requests, []);
  assert.equal(read(unit), trial);
  assert.equal(fs.readlinkSync(current), previous);
  assert.equal(read(root + '/restarts'), before);
  // Hold the response until the CLI streams progress to the caller.
  let releaseDownload;
  fetching = new Promise(resolve => { releaseDownload = resolve; });
  const remote = desktopUpdate('scratch');
  let progress = '';
  remote.child.stdout.on('data', chunk => { progress += chunk; if (progress.includes('factory: fetching main')) releaseDownload(); });
  const result = await remote;
  assert.match(result.stdout, /factory: fetching main[\s\S]*factory: ready/);
  assert.deepEqual(requests, ['.sha256', ''].map(suffix => '/sympp-runtime-' + target + '-linux-x64.tar.gz' + suffix));
  assert.equal(read(repo + '/dirty'), 'local change');
  assert.equal(read(repo + '/.git/config'), developerConfig);
  fs.unlinkSync(repo + '/dirty');
  assert.equal(read(root + '/running'), target);
  assert.equal(git('-C', managed, 'config', 'sympp.serviceRef'), 'main');
  assert.ok(read(unit).includes('SYMPP_WORKFLOW_FILE=' + managed + '/WORKFLOW.md'));
  assert.equal(read(managed + '/WORKFLOW.md'), read(repo + '/WORKFLOW.md'));
  for (const key of ['SYMPP_DATABASE', 'SYMPP_REPOS_ROOT', 'SYMPP_SERVICE_HOST', 'SYMPP_BACKEND_PORT'])
    assert.ok(read(unit).includes(key + '=' + env[key]));
  assert.match(read(unit), /SYMPP_SERVICE_REF=main/);
  assert.equal(read(previous + '/blood/SOURCE_REVISION'), original);
  assert.equal(read(home + '/remote-token'), 'fixture');
  assert.equal(read(env.SYMPP_DATABASE), 'saved ledger');
  assert.equal(read(managed + '/elixir/priv/static/index.html'), 'generated');
  assert.equal(git('-C', managed, 'status', '--porcelain'), '');
  fs.writeFileSync(unit, trial.replace(oldWorkflow, env.SYMPP_WORKFLOW_FILE));
  await update();
  assert.ok(read(unit).includes('SYMPP_WORKFLOW_FILE=' + env.SYMPP_WORKFLOW_FILE));
  // An unset workflow stays unset even when a local caller has one.
  fs.writeFileSync(unit, trial.replace(/^Environment="SYMPP_WORKFLOW_FILE=.*"\n/m, ''));
  await desktopUpdate(env.SYMPP_RUNTIME_RELEASE_URL);
  assert.doesNotMatch(read(unit), /SYMPP_WORKFLOW_FILE/);
  assert.match(read(unit), /SYMPP_SERVICE_REF=main/);
  requests.length = 0;
  assert.match((await update()).stdout, /factory: already current/);
  mode = 'missing archive';
  await assert.rejects(update(), /retry setup or sympp update/);
  mode = null;
  requests.length = 0;
  const release = fs.readlinkSync(current);
  const change = files => {
    for (const file of files) {
      fs.mkdirSync(path.dirname(repo + '/' + file), { recursive: true });
      fs.writeFileSync(repo + '/' + file, 'changed');
    }
    git('add', '.'); git('commit', '-qm', 'update');
    publish();
    return desktopUpdate(env.SYMPP_RUNTIME_RELEASE_URL);
  };
  const desktop = await change([
    'integrations/herdr-next/mods/sympp/main.js', 'integrations/herdr-next/panel.test.mjs',
    'packages/sympp/scripts/sympp-command.js', 'packages/sympp/scripts/setup-sympp.js',
    'packages/sympp/tests/launcher/remote.test.js',
    'packages/sympp/scripts/update-sympp-service.sh', 'scripts/tests/linux-service-install.test.js',
  ]);
  assert.match(desktop.stdout, /factory: runtime unchanged/);
  assert.equal(git('-C', managed, 'config', 'sympp.serviceRevision'), revision);
  assert.equal(fs.readlinkSync(current), release);
  assert.deepEqual(requests, []);
  await change(['blood/app.blood']);
  assert.equal(read(root + '/running'), revision);
  git('tag', '-a', 'stable', '-m', 'published commit');
  await setup({ SYMPP_SERVICE_REF: 'stable' });
  assert.equal(read(root + '/running'), revision);
  assert.match((await update()).stdout, /factory: already current/);
  assert.match((await install()).stdout, /factory: ready/);
  assert.equal(read(repo + '/.git/config'), developerConfig);
  assert.equal(read(root + '/running'), revision);
});
