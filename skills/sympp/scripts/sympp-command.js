"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { stripVTControlCharacters } = require("node:util");
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const missingConnection = "No factory selected. Run sympp --server <ssh-host> or sympp --server http://127.0.0.1:19998 for an existing Linux factory.";

function setupArgument(value) {
  if (/^[\w./:@-]+$/.test(value)) return value;
  return process.platform === 'win32' ? "'" + value.replaceAll("'", "''") + "'" : quote(value);
}

function installCommand(root) {
  const bin = path.join(os.homedir(), ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const script = path.join(root, "scripts", "sympp-command.js");
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "sympp.cmd"), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$p = [string][Environment]::GetEnvironmentVariable('Path','User'); if (@($p -split ';' | Where-Object { $_.TrimEnd('\\') -ieq $env:SYMPP_COMMAND_BIN.TrimEnd('\\') }).Count -eq 0) { [Environment]::SetEnvironmentVariable('Path', (($p.TrimEnd(';') + ';' + $env:SYMPP_COMMAND_BIN).TrimStart(';')), 'User') }"], { env: { ...process.env, SYMPP_COMMAND_BIN: bin }, encoding: "utf8", windowsHide: true });
    if (result.status !== 0) throw new Error("Could not add sympp to the user PATH.");
  } else {
    fs.writeFileSync(path.join(bin, "sympp"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
    if (!(process.env.PATH || "").split(path.delimiter).includes(bin)) {
      const profile = path.join(os.homedir(), path.basename(process.env.SHELL || "") === "zsh" ? ".zprofile" : ".profile");
      const line = 'export PATH="$HOME/.local/bin:$PATH"';
      const before = fs.existsSync(profile) ? fs.readFileSync(profile, "utf8") : "";
      if (!before.includes(line)) fs.appendFileSync(profile, `\n${line}\n`);
      process.stdout.write(`activate: ${JSON.stringify(line)}\n`);
    }
  }
}
const connectionFile = path.join(os.homedir(), ".local", "share", "sympp", "connection.json");
function saveConnection(saved) {
  fs.mkdirSync(path.dirname(connectionFile), { recursive: true });
  fs.writeFileSync(connectionFile, JSON.stringify(saved));
}
function readConnection() {
  if (!fs.existsSync(connectionFile)) throw new Error(missingConnection);
  return JSON.parse(fs.readFileSync(connectionFile, "utf8"));
}
function selectedFactory() {
  const saved = readConnection();
  const env = saved.env || saved;
  if (!env.SYMPP_SERVER_URL) throw new Error(missingConnection);
  return require("./sympp-remote.js").remoteConnection(env.SYMPP_SERVER_URL, env.SYMPP_SERVER_TOKEN_FILE);
}
async function status() {
  const { origin, token } = selectedFactory();
  process.stdout.write(`factory: ${JSON.stringify(origin)}\n`);
  let answers = false;
  try {
    const response = await fetch(`${origin}/mcp/readiness`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(5000) });
    const readiness = await response.json();
    answers = response.ok && readiness.status === "ok" && readiness.ledger?.reachable === true;
  } catch {}
  process.stdout.write(`answers: ${answers}\n`);
  if (!answers) process.exitCode = 1;
}
async function board() {
  const { origin, token } = selectedFactory();
  const url = new URL("/sympp/board", origin);
  if (token) {
    const response = await fetch(new URL("/api/v1/sympp/board-sign-in-code", origin), {
      method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (!response?.ok) throw new Error("Could not sign in to the factory. Check your connection and rerun setup if the token changed.");
    const { code } = await response.json();
    url.hash = new URLSearchParams({ "sympp-code": code }).toString();
  }
  // Never print the URL: its fragment carries a one-time sign-in code, valid for 60 seconds.
  const result = process.platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Process $env:SYMPP_BOARD_URL"], { env: { ...process.env, SYMPP_BOARD_URL: url.href }, stdio: "ignore", windowsHide: true })
    : spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [url.href], { stdio: "ignore" });
  if (result.error || result.status !== 0) throw new Error("Could not open the board in your default browser.");
  process.stdout.write("board: opened\n");
}
async function updateSkill(env) {
  // Skills reads approval from the terminal. A declined update can still exit zero.
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const options = {
    cwd: os.homedir(), env, windowsHide: !interactive,
    stdio: [interactive ? 'inherit' : 'ignore', 'pipe', 'pipe'],
  };
  const child = process.platform === 'win32'
    ? spawn('powershell.exe', ['-NoProfile', '-Command', '& npx.cmd skills update sympp -g; exit $LASTEXITCODE'], options)
    : spawn('npx', ['skills', 'update', 'sympp', '-g'], options);
  let output = '';
  for (const stream of ['stdout', 'stderr']) {
    child[stream].setEncoding('utf8').on('data', chunk => {
      process[stream].write(chunk);
      output += chunk;
    });
  }
  const [code] = await once(child, 'close');
  const text = stripVTControlCharacters(output);
  if (code !== 0 || /Failed to check skills|No installed skills found|No global skills tracked|No project skills|cannot be (?:checked|updated) automatically|Skipped sympp\b|SKILLS_SKILL_SKIPPED/i.test(text)) return false;
  process.stdout.write(/already up to date|are up to date/i.test(text) ? 'skill: already current\n' : 'skill: updated\n');
  return true;
}
async function update() {
  const saved = readConnection();
  const { server, hosts, cwd } = saved.setup || {};
  if (!server) throw new Error(missingConnection);
  const setupArgs = ['--server', server, '--host', hosts];
  const setupCommand = ['sympp', ...setupArgs.map(setupArgument)].join(' ');
  const setupSettings = [
    ...['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HERDR_APP_HOME'].filter(key => saved.setup.homes?.[key]),
    ...['SYMPP_REMOTE_HOME', 'SYMPP_REMOTE_PORT'].filter(key => saved.setup.remote?.[key]),
    ...(saved.env?.SYMPP_HOME ? ['SYMPP_HOME'] : []),
  ];
  const retrySettings = saved.setup.remote?.SYMPP_REMOTE_SERVICE ? [...setupSettings, 'SYMPP_REMOTE_SERVICE'] : setupSettings;
  const setupRetry = retrySettings.length
    ? `Setup failed during update. Restore any custom values for ${retrySettings.join(', ')} before running ${setupCommand}`
    : `Setup failed during the update. Rerun setup with ${setupCommand}`;
  const env = { ...process.env };
  for (const key of ['SYMPP_REMOTE_HOME', 'SYMPP_REMOTE_PORT', 'SYMPP_REMOTE_SERVICE']) delete env[key];
  Object.assign(env, saved.env, saved.setup.homes, saved.setup.remote);
  const failures = [];
  const factory = (command, args, script) => new Promise(resolve => {
    // Inherit output handles so SSH and local phases arrive before the child exits.
    const child = spawn(command, args, { env, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
    child.stdin.on('error', () => {}); // A failed SSH connection can close stdin early.
    child.stdin.end(script);
    child.on('error', () => failures.push('factory failed to start. Check the saved server and retry sympp update.'));
    child.on('close', code => {
      if (code !== 0) failures.push('factory failed. Inspect the reported phase and install log, then retry sympp update.');
      resolve();
    });
  });
  const skillReady = await updateSkill(env).catch(error => {
    process.stderr.write(error.message + '\n');
    return false;
  });
  if (!skillReady) {
    process.stderr.write('skill: not updated\n');
    failures.push('Skill update incomplete. Run npx skills update sympp -g in a terminal to review it, then retry sympp update.');
  }
  // Reload setup from whichever bundle is installed, even when the skill update failed.
  const setup = spawnSync(process.execPath, [path.join(__dirname, 'setup-sympp.js'), ...setupArgs], {
    cwd, env, encoding: 'utf8', windowsHide: true,
  });
  if (setup.error || setup.status !== 0) {
    process.stderr.write((setup.stdout || '') + (setup.stderr || '') + 'setup: failed\n');
    failures.push(setupRetry);
  } else {
    process.stdout.write(skillReady ? 'setup: updated\n' : 'setup: using installed skill\n');
  }
  const script = fs.readFileSync(path.join(__dirname, 'update-sympp-service.sh'), 'utf8');
  const service = saved.setup.remote?.SYMPP_REMOTE_SERVICE || 'sympp';
  if (!/^[a-zA-Z0-9_-]+$/.test(service)) {
    const restore = setupSettings.length ? ` and restore any custom values for ${setupSettings.join(', ')}` : '';
    throw new Error(`The saved remote service name is invalid. Set SYMPP_REMOTE_SERVICE to the correct service name${restore} before running ${setupCommand}`);
  }
  if (server.startsWith('http://')) {
    const endpoint = new URL(server);
    if (process.platform === 'linux' && ['127.0.0.1', 'localhost'].includes(endpoint.hostname)) await factory('bash', ['-s', '--', service, endpoint.port || '80'], script);
  } else {
    const port = require("./sympp-remote.js").remotePort(saved.setup.remote?.SYMPP_REMOTE_PORT);
    await factory('ssh', ['-o', 'BatchMode=yes', server, `bash -s -- ${quote(service)} ${quote(port)}`], script);
  }
  if (failures.length) throw new Error(failures.join(' '));
}
if (require.main === module) {
  Promise.resolve().then(() => {
    const [command, ...args] = process.argv.slice(2);
    const commands = { board, update, status };
    if (!Object.hasOwn(commands, command)) return require("./setup-sympp.js").main(process.argv.slice(2));
    const usage = `sympp ${command} [--help]`;
    if (args.some(arg => arg !== "--help" && arg !== "-h")) {
      throw new Error(`Unknown argument. ${usage}`);
    }
    if (args.length) { process.stdout.write(`usage: ${JSON.stringify(usage)}\n`); return; }
    return commands[command]();
  })
    .catch(error => { process.stderr.write(`error: ${JSON.stringify(error.message)}\n`); process.exitCode = 1; });
}
module.exports = { installCommand, saveConnection };
