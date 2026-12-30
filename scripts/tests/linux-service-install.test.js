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

test('failed activation restores the previous release, unit and readiness settings', { skip: process.platform !== 'linux' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sympp-activation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = require('node:http').createServer((request, response) => response.end(JSON.stringify({ status: 'ok', ledger: { reachable: true }, source: { revision: 'previous' } })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const repo = path.join(root, 'repo'), bin = path.join(root, 'bin'), home = path.join(root, 'factory');
  const unit = path.join(root, 'config/systemd/user/qa.service');
  for (const directory of ['scripts', 'elixir/_build/prod/rel/symphony_elixir/bin']) fs.mkdirSync(path.join(repo, directory), { recursive: true });
  fs.mkdirSync(bin); fs.mkdirSync(path.dirname(unit), { recursive: true }); fs.mkdirSync(path.join(home, 'service/old'), { recursive: true });
  fs.symlinkSync(path.join(home, 'service/old'), path.join(home, 'service/current'));
  const previousUnit = `Environment="SYMPP_SOURCE_REVISION=previous"\nEnvironment="SYMPP_BACKEND_PORT=${server.address().port}"\nEnvironment="SYMPP_SERVICE_HOST=127.0.0.1"\n`;
  fs.writeFileSync(unit, previousUnit);
  fs.copyFileSync(path.resolve(__dirname, '../install-sympp-checkout.sh'), path.join(repo, 'scripts/install-sympp-checkout.sh'));
  fs.copyFileSync(path.resolve(__dirname, '../install-sympp-linux-runtime.py'), path.join(repo, 'scripts/install-sympp-linux-runtime.py'));
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.test'], ['add', '.'], ['commit', '-qm', 'candidate']]) assert.equal(spawnSync('git', args, { cwd: repo }).status, 0);
  fs.writeFileSync(path.join(bin, 'mise'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\ncase "$*" in *link*) exit 42;; *MainPID*) printf "%s\\n" "$LISTENER_PID";; *) exit 0;; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ss'), '#!/bin/sh\nprintf "LISTEN 0 128 127.0.0.1:%s *:* users:(pid=%s,fd=1)\\n" "$OLD_PORT" "$LISTENER_PID"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, XDG_RUNTIME_DIR: root, XDG_CONFIG_HOME: path.join(root, 'config'), SYMPP_HOME: home, SYMPP_REPOS_ROOT: root, SYMPP_SERVICE_NAME: 'qa', SYMPP_SERVICE_HOST: '192.0.2.1', SYMPP_BACKEND_PORT: '1', LISTENER_PID: String(process.pid), OLD_PORT: String(server.address().port) };
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  await assert.rejects(exec('bash', [path.join(repo, 'scripts/install-sympp-checkout.sh')], { env }), error => {
    assert.equal(error.code, 1); assert.match(error.stderr, /previous release restored and ready/); return true;
  });
  assert.equal(fs.readlinkSync(path.join(home, 'service/current')), path.join(home, 'service/old'));
  assert.equal(fs.readFileSync(unit, 'utf8'), previousUnit);
});

test('update shows the Skills prompt live and reports a declined or blocked update separately from the factory', { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
  const { spawn } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sympp-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const connection = path.join(root, '.local/share/sympp/connection.json');
  fs.mkdirSync(path.dirname(connection), { recursive: true });
  fs.writeFileSync(connection, JSON.stringify({ setup: { server: 'fixture', hosts: 'codex', cwd: root } }));
  fs.copyFileSync(path.resolve(__dirname, '../../packages/sympp/scripts/sympp-command.js'), path.join(root, 'sympp-command.js'));
  fs.writeFileSync(path.join(root, 'setup-sympp.js'), '');
  fs.writeFileSync(path.join(root, 'update-sympp-service.sh'), 'echo "factory: ready"');
  fs.writeFileSync(path.join(root, 'ssh'), '#!/bin/sh\nexec sh -s\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'npx'), [
    '#!/bin/sh',
    '[ "$*" = "skills update sympp -g" ] || exit 2',
    '[ -t 0 ] || { echo "SKILLS_AUDIT_BLOCKED" >&2; exit 1; }',
    'printf "Review required\\n" >&2',
    'printf "Install the update for sympp anyway?"',
    'read -r answer',
    'if [ "$answer" = y ]; then echo "Updated 1 skill(s)"; else echo "Skipped sympp"; fi',
  ].join('\n'), { mode: 0o755 });
  const env = { ...process.env, HOME: root, PATH: root + path.delimiter + process.env.PATH };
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

test('update streams factory phases, installs an exact CI runtime, and builds on a miss', { skip: process.platform !== 'linux', timeout: 30000 }, async t => {
  const { spawn } = require('node:child_process');
  const crypto = require('node:crypto');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sympp-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo'), bin = path.join(root, 'bin'), home = path.join(root, 'factory');
  const config = path.join(root, 'config/systemd/user/qa.service');
  const runtime = path.join(repo, 'elixir/_build/prod/rel/symphony_elixir');
  for (const directory of [bin, path.dirname(config), runtime + '/bin', repo + '/scripts', repo + '/packages/sympp', repo + '/elixir/priv/symphony_plus_plus']) fs.mkdirSync(directory, { recursive: true });
  for (const file of ['install-sympp-checkout.sh', 'install-sympp-linux-runtime.py']) fs.copyFileSync(path.resolve(__dirname, '..', file), path.join(repo, 'scripts', file));
  for (const file of ['packages/sympp/package.json', 'elixir/priv/symphony_plus_plus/mcp_contract.json']) fs.copyFileSync(path.resolve(__dirname, '../..', file), path.join(repo, file));
  fs.writeFileSync(runtime + '/bin/symphony_elixir', 'source release');
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  git('add', '.'); git('commit', '-qm', 'candidate');
  const revision = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', repo);
  const managed = root + '/.local/share/symphony-plus-plus/source';
  const developerConfig = fs.readFileSync(repo + '/.git/config', 'utf8');
  const state = path.join(root, 'revision'); fs.writeFileSync(state, 'previous');
  let artifactAvailable = true, corrupt = false;
  const server = require('node:http').createServer((request, response) => {
    if (request.url === '/mcp/readiness') return response.end(JSON.stringify({ status: 'ok', ledger: { reachable: true }, source: { revision: fs.readFileSync(state, 'utf8') } }));
    if (!artifactAvailable) { response.statusCode = 404; return response.end(); }
    const file = request.url.endsWith('.zip') ? archive : manifestFile;
    response.end(corrupt && request.url.endsWith('.zip') ? 'corrupt' : fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const port = String(server.address().port), archive = path.join(root, 'runtime.zip'), manifestFile = path.join(root, 'runtime.json');
  const dashboard = '<main>CI runtime</main>';
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const payload = {
    source_revision: revision, platform: 'linux-x64', plugin: JSON.parse(fs.readFileSync(repo + '/packages/sympp/package.json')),
    launcher_contract: { mcp_contract_fingerprint: JSON.parse(fs.readFileSync(repo + '/elixir/priv/symphony_plus_plus/mcp_contract.json')).mcp_contract_fingerprint },
    backend: { kind: 'mix_release' }, dashboard: { relative_path: 'dashboard-static', fingerprint: hash('index.html ' + hash(dashboard)) },
  };
  const payloadFile = path.join(root, 'payload.json'); fs.writeFileSync(payloadFile, JSON.stringify(payload));
  const zipped = spawnSync('python3', ['-c', 'import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w") as z:\n z.write(sys.argv[2],"runtime-manifest.json")\n z.writestr("dashboard-static/index.html",sys.argv[3])\n i=zipfile.ZipInfo("bin/symphony_elixir"); i.external_attr=0o755<<16; z.writestr(i,"#!/bin/sh\\nexit ${PROBE_FAILURE:-0}\\n# CI release")', archive, payloadFile, dashboard], { encoding: 'utf8' });
  assert.equal(zipped.status, 0, zipped.stderr);
  fs.writeFileSync(manifestFile, JSON.stringify({ ...payload, artifact: { sha256: hash(fs.readFileSync(archive)) }, payload_manifest: { sha256: hash(fs.readFileSync(payloadFile)) } }));
  const settings = {
    SYMPP_HOME: home, SYMPP_DATABASE: home + '/ledger.sqlite3', SYMPP_REPOS_ROOT: root,
    SYMPP_SERVICE_HOST: '127.0.0.1', SYMPP_BACKEND_PORT: port, SYMPP_SERVICE_SOURCE: repo, SYMPP_SERVICE_REF: 'main',
  };
  fs.writeFileSync(config, 'previous unit');
  const environment = Object.entries(settings).map(([key, value]) => key + '=' + value).join(' ');
  const executable = (name, body) => fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  executable('systemctl', 'case "$*" in *Environment*) printf "%s\\n" "$SERVICE_ENV";; *FragmentPath*) printf "%s\\n" "$UNIT";; *MainPID*) printf "%s\\n" "$LISTENER_PID";; *restart*) printf "%s" "$REVISION" > "$STATE";; esac');
  executable('ss', 'printf "LISTEN 0 128 127.0.0.1:%s *:* users:(pid=%s,fd=1)\\n" "$PORT" "$LISTENER_PID"');
  executable('mise', 'echo build >> "$BUILD_RECEIPT"; sleep 0.1');
  executable('npx', 'exit 0');
  executable('ssh', 'sleep 0.2; exec bash -s -- qa');
  // Run the public command with a disposable installed bundle and saved setup.
  const bundle = path.join(root, 'bundle'); fs.mkdirSync(bundle);
  for (const file of ['sympp-command.js', 'update-sympp-service.sh']) fs.copyFileSync(path.resolve(__dirname, '../../packages/sympp/scripts', file), path.join(bundle, file));
  fs.writeFileSync(path.join(bundle, 'setup-sympp.js'), '');
  const connection = path.join(root, '.local/share/sympp/connection.json'); fs.mkdirSync(path.dirname(connection), { recursive: true });
  const env = { ...process.env, HOME: root, XDG_DATA_HOME: root + '/.local/share',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.' + repo + '.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/JJLiebig/sympp.git',
    PATH: bin + path.delimiter + process.env.PATH, XDG_RUNTIME_DIR: root, XDG_CONFIG_HOME: root + '/config', SYMPP_RUNTIME_RELEASE_URL: `http://127.0.0.1:${port}`, SERVICE_ENV: environment, UNIT: config, LISTENER_PID: String(process.pid), PORT: port, STATE: state, REVISION: revision, BUILD_RECEIPT: root + '/builds' };
  for (const mode of ['artifact', 'missing', 'corrupt', 'incompatible', 'dirty', 'local']) {
    artifactAvailable = mode !== 'missing'; corrupt = mode === 'corrupt'; fs.writeFileSync(state, 'previous');
    fs.rmSync(root + '/builds', { force: true });
    fs.rmSync(repo + '/local-change', { force: true });
    if (mode === 'dirty' || mode === 'artifact') fs.writeFileSync(repo + '/local-change', 'uncommitted runtime changes');
    const developerStatus = git('status', '--porcelain');
    env.PROBE_FAILURE = mode === 'incompatible' ? '1' : '0';
    fs.writeFileSync(connection, JSON.stringify({ env: {}, setup: { server: mode === 'local' ? `http://127.0.0.1:${port}` : 'scratch', hosts: 'codex', cwd: root, remote: { SYMPP_REMOTE_SERVICE: 'qa' } } }));
    const started = performance.now(); let output = '', errors = '', finished = false, sawFetching = false;
    const child = mode === 'dirty'
      ? spawn('bash', [repo + '/scripts/install-sympp-checkout.sh'], { env: { ...env, ...settings, SYMPP_SERVICE_NAME: 'qa' } })
      : spawn(process.execPath, [bundle + '/sympp-command.js', 'update'], { env });
    child.stdout.on('data', data => { output += data; if (output.includes('factory: fetching main')) { assert.equal(finished, false); sawFetching = true; } });
    child.stderr.on('data', data => { errors += data; });
    // The update must expose fetching before the delayed artifact/build finishes.
    if (mode !== 'dirty') await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('No live fetching progress: ' + output + errors)); }, 10000);
      const observe = () => { if (sawFetching) { clearTimeout(timer); child.stdout.off('data', observe); assert.equal(output.includes('factory: ready'), false); resolve(); } };
      child.stdout.on('data', observe);
      child.on('error', reject);
    });
    const code = await new Promise(resolve => child.on('close', code => { finished = true; resolve(code); }));
    assert.equal(code, 0, output + errors);
    assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(git('rev-parse', 'HEAD'), revision);
    assert.equal(git('status', '--porcelain'), developerStatus);
    assert.equal(fs.readFileSync(repo + '/.git/config', 'utf8'), developerConfig);
    assert.equal(spawnSync('git', ['-C', managed, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), revision);
    assert.ok(fs.readFileSync(config, 'utf8').includes('SYMPP_SERVICE_SOURCE=' + managed));
    assert.match(output, /factory: ready \(\d+s\)/);
    const builds = fs.existsSync(root + '/builds');
    assert.equal(builds, ['missing', 'corrupt', 'incompatible', 'dirty'].includes(mode));
    assert.match(output, builds ? /factory: building \(no usable CI runtime/ : /factory: installing runtime/);
    assert.match(fs.readFileSync(home + '/service/current/bin/symphony_elixir', 'utf8'), builds ? /^source release$/ : /# CI release$/);
    t.diagnostic(`${mode}: ${Math.round(performance.now() - started)}ms (controlled runtime and build commands)`);
  }

  // The last local update left a healthy factory on revision. Its checkout can advance independently.
  const update = async files => {
    for (const file of files) {
      const target = path.join(repo, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'changed');
    }
    git('add', '.'); git('commit', '-qm', 'update');
    env.REVISION = git('rev-parse', 'HEAD');
    return require('node:util').promisify(require('node:child_process').execFile)(
      process.execPath, [bundle + '/sympp-command.js', 'update'], { env });
  };
  const release = fs.readlinkSync(home + '/service/current');
  const desktop = await update([
    'integrations/herdr-next/mods/sympp/main.js', 'integrations/herdr-next/panel.test.mjs',
    'packages/sympp/scripts/sympp-command.js', 'packages/sympp/scripts/setup-sympp.js',
    'packages/sympp/tests/launcher/remote.test.js',
    'packages/sympp/scripts/update-sympp-service.sh', 'scripts/tests/linux-service-install.test.js',
  ]);
  assert.match(desktop.stdout, /factory: runtime unchanged/);
  assert.equal(git('-C', managed, 'config', 'sympp.serviceRevision'), env.REVISION);
  assert.equal(fs.readFileSync(state, 'utf8'), revision);
  assert.equal(fs.readlinkSync(home + '/service/current'), release);
  assert.equal(fs.existsSync(root + '/builds'), false);

  // The running process still predates both the desktop changes and this server change.
  const mixed = await update(['elixir/lib/app.ex']);
  assert.match(mixed.stdout, /factory: building/);
  assert.equal(fs.readFileSync(state, 'utf8'), env.REVISION);
});

test('Linux factory keeps the chosen engine across builds, failures and a switch back', { skip: process.platform !== 'linux' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sympp-engine-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = root + '/origin', home = root + '/factory', bin = root + '/bin';
  const managed = root + '/.local/share/symphony-plus-plus/source';
  const unit = root + '/.config/systemd/user/qa.service', current = home + '/service/current';
  const read = file => fs.readFileSync(file, 'utf8');
  const server = require('node:http').createServer((request, response) => {
    response.end(JSON.stringify({ status: 'ok', ledger: { reachable: true }, dashboard: { ready: true },
      source: { revision: read(root + '/running') } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = {
    HOME: root, XDG_RUNTIME_DIR: root, PATH: bin + ':/usr/bin:/bin', PYTHONPATH: root,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.' + repo + '.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/JJLiebig/sympp.git',
    SYMPP_HOME: home, SYMPP_DATABASE: home + '/custom.sqlite3', SYMPP_REPOS_ROOT: root + '/projects',
    SYMPP_SERVICE_NAME: 'qa', SYMPP_SERVICE_HOST: '192.0.2.3', SYMPP_BACKEND_PORT: String(server.address().port),
    UNIT: unit, NODE: process.execPath, LISTENER_PID: String(process.pid),
  };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  for (const dir of [bin, root + '/.local/bin', repo + '/scripts', repo + '/blood', repo + '/elixir']) fs.mkdirSync(dir, { recursive: true });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  fs.copyFileSync(path.resolve(__dirname, '../install-sympp-checkout.sh'), repo + '/scripts/install-sympp-checkout.sh');
  fs.writeFileSync(repo + '/.gitignore', 'elixir/_build/\n');
  fs.writeFileSync(repo + '/elixir/.keep', '');
  git('add', '.'); git('commit', '-qm', 'Elixir only'); git('switch', '-c', 'blood');
  fs.copyFileSync(path.resolve(__dirname, '../install-sympp-blood.sh'), repo + '/scripts/install-sympp-blood.sh');
  fs.writeFileSync(repo + '/blood/.gitignore', '/bin/\n');
  fs.writeFileSync(repo + '/blood/Makefile', 'release:\n\tblood\n');
  fs.writeFileSync(repo + '/blood/check_release.mjs', `
    import { readFileSync } from 'node:fs';
    if (readFileSync(process.argv[2] + '/blood/SOURCE_REVISION', 'utf8').trim() !== process.env.ACCEPTANCE_CHECKOUT_SHA) process.exit(2);
  `);
  git('add', '.'); git('commit', '-qm', 'Linux service');
  const original = git('rev-parse', 'HEAD');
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
  // The non-interactive shell cannot see the compiler until the installer finds it.
  fs.symlinkSync(process.execPath, root + '/.local/bin/node');
  executable(root + '/.local/bin/blood', `
    mkdir -p bin/metadata/blood
    ln -sf "$NODE" bin/sympp
    git rev-parse HEAD > bin/metadata/blood/SOURCE_REVISION
    if [ -f "$HOME/stale" ]; then echo stale > bin/metadata/blood/SOURCE_REVISION; fi
    tar -czf bin/sympp-linux-x86_64.tar.gz -C .. blood/bin/sympp -C blood/bin/metadata blood/SOURCE_REVISION
  `);
  executable(bin + '/mise', 'mkdir -p _build/prod/rel/symphony_elixir/bin; touch _build/prod/rel/symphony_elixir/bin/symphony_elixir');
  executable(bin + '/systemctl', `
    case "$*" in
      *Environment*) sed -n 's/^Environment=//p' "$UNIT" | tr '\\n' ' ';;
      *FragmentPath*) echo "$UNIT";;
      *MainPID*)
        if [ -f "$HOME/crashed" ] && cmp -s "$HOME/running" "$HOME/crash-on-sweep"; then echo 0; else echo "$LISTENER_PID"; fi;;
      *NRestarts*) if [ -f "$HOME/restarted" ]; then echo 1; else echo 0; fi;;
      *restart*) sed -n 's/^Environment="SYMPP_SOURCE_REVISION=\\([^"]*\\)"$/\\1/p' "$UNIT" | tr -d '\\n' > "$HOME/running";;
      *disable*) touch "$HOME/disabled";;
    esac
  `);
  executable(bin + '/ss', `
    if [ -f "$HOME/reject" ] && cmp -s "$HOME/running" "$HOME/reject"; then exit 1; fi
    for address in 127.0.0.1 192.0.2.3; do
      echo "LISTEN 0 128 $address:$SYMPP_BACKEND_PORT *:* users:(pid=$LISTENER_PID,fd=1)"
    done
  `);
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const setup = options => exec('bash', [path.resolve(__dirname, '../../packages/sympp/scripts/setup-sympp-service.sh')], { env: { ...env, ...options } });
  const update = () => exec('bash', [path.resolve(__dirname, '../../packages/sympp/scripts/update-sympp-service.sh'), 'qa'], { env });
  const install = options => exec('bash', [managed + '/scripts/install-sympp-checkout.sh'], { env: { ...env, ...options } });
  const blood = { SYMPP_SERVICE_ENGINE: 'blood' };
  await assert.rejects(setup({ ...blood, SYMPP_SERVICE_REF: 'main' }), /cannot install Blood/);
  fs.writeFileSync(root + '/restarted', '');
  await assert.rejects(setup(blood), /failed during restarting\/readiness/);
  assert.ok(fs.existsSync(root + '/disabled'));
  assert.ok(!fs.existsSync(unit) && !fs.existsSync(current));
  fs.unlinkSync(root + '/restarted');
  await setup(blood);
  const saved = read(unit), previous = fs.readlinkSync(current);
  assert.match(saved, /SYMPP_SERVICE_REF=blood/);
  assert.match(saved, /SYMPP_SERVICE_ENGINE=blood/);
  assert.match(saved, /ExecStart=.*\/blood\/bin\/sympp" start/);

  fs.writeFileSync(repo + '/blood/version', 'new');
  git('add', '.'); git('commit', '-qm', 'new build');
  const target = git('rev-parse', 'HEAD');
  fs.writeFileSync(root + '/stale', '');
  await assert.rejects(update(), /failed during building and checking Blood/);
  assert.equal(read(unit), saved);
  assert.equal(fs.readlinkSync(current), previous);
  fs.unlinkSync(root + '/stale');
  fs.writeFileSync(root + '/crash-on-sweep', target);
  await assert.rejects(update(), error => {
    assert.match(error.stderr, /previous release restored and ready/);
    assert.doesNotMatch(error.stdout, /factory: ready/);
    return true;
  });
  assert.equal(read(unit), saved);
  assert.equal(fs.readlinkSync(current), previous);
  assert.equal(read(root + '/running'), original);
  assert.ok(fs.existsSync(root + '/crashed'));
  fs.unlinkSync(root + '/crash-on-sweep');
  fs.writeFileSync(root + '/reject', target);
  // A different home has no current link. The old unit still has its own release.
  const other = root + '/second-factory';
  await assert.rejects(install({ ...blood, SYMPP_HOME: other, SYMPP_DATABASE: other + '/new.sqlite3' }), /previous release restored and ready/);
  assert.equal(read(unit), saved);
  assert.equal(read(root + '/running'), original);
  assert.ok(!fs.existsSync(other + '/service/current'));
  fs.unlinkSync(root + '/reject');
  await update();
  assert.equal(read(root + '/running'), target);
  assert.match(read(unit), /SYMPP_SERVICE_ENGINE=blood/);
  // Older local clients pass the update lock but inherit the shell's engine.
  const legacyUpdate = engine => exec('bash', ['-c', `
    exec 9>>"$XDG_RUNTIME_DIR/sympp-factory-update.lock"
    flock -n 9 && SYMPP_UPDATE_LOCK_FD=9 bash "$1"
  `, 'update', managed + '/scripts/install-sympp-checkout.sh'], { env: { ...env, SYMPP_SERVICE_ENGINE: engine } });
  await legacyUpdate('elixir');
  assert.match(read(unit), /SYMPP_SERVICE_ENGINE=blood/);
  await setup({ SYMPP_SERVICE_ENGINE: 'elixir', SYMPP_SERVICE_REF: 'blood' });
  await legacyUpdate('blood');
  assert.match(read(unit), /SYMPP_SERVICE_ENGINE=elixir/);
  assert.match(read(unit), /ExecStart=.*\/bin\/symphony_elixir" start/);
  assert.ok(read(unit).includes('SYMPP_DATABASE=' + env.SYMPP_DATABASE));
  // Only the Blood branch ignores its build products. Returning to main must
  // leave the managed checkout clean enough for the next ordinary update.
  await setup({ SYMPP_SERVICE_ENGINE: 'elixir' });
  assert.match((await update()).stdout, /factory: already current/);
});
