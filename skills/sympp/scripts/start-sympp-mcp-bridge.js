"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");
const sessionLocation = require("./sympp-session-location.js").createReporter();

const HEALTH_PROBE_TIMEOUT_MS = 10000;
let remoteConnection = null;
const agent = new http.Agent({ keepAlive: true });
let livenessServer = null;
let livenessPipe = null;
let livenessToken = null;
let herdrBinding = null;
let herdrBackend = null;
let herdrMetadataChild = null;
let herdrMetadataOwned = false;
let herdrMetadataPending = null;
let herdrInspectorChild = null;
let herdrRefresh = null;
let herdrReportedAt = 0;
let herdrInspectorPending = false;
let herdrInspectorRevision = 0;

const HERDR_METADATA_SOURCE = "symphony-plus-plus";
const HERDR_METADATA_COMMAND_TIMEOUT_MS = 5000;
const HERDR_METADATA_TTL_MS = 150000;
const HERDR_METADATA_REFRESH_MS = 60000;
const HERDR_METADATA_TOKENS = ["sympp_role", "sympp_work_request_id", "sympp_work_package_id", "sympp_show_inspector", "sympp_endpoint"];
const HERDR_INSPECTOR_PLUGIN = "symphony-plus-plus.execution-inspector";

function trace(event, fields) {
  const dir = process.env.SYMPP_LAUNCHER_TRACE_DIR;
  if (!dir) return;
  try {
    const record = { at_ms: Date.now(), pid: process.pid, test_client: process.env.SYMPP_BENCH_CLIENT_ID || null, ...(fields || {}) };
    fs.appendFileSync(path.join(dir, `${process.pid}.log`), `${event}\t${JSON.stringify(record)}\n`);
  } catch (_) {
  }
}

function diagnostic(message) {
  process.stderr.write(`${message}\n`);
}

function herdrAvailable() {
  return !sessionLocation.native && process.env.HERDR_ENV === "1" && Boolean(process.env.HERDR_PANE_ID);
}

function decodeHerdrBinding(value) {
  if (!value) return undefined;
  if (value === "clear") return null;
  const padding = "=".repeat((4 - value.length % 4) % 4);
  return JSON.parse(Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/") + padding, "base64").toString("utf8"));
}

function runHerdrMetadata(args) {
  if (!herdrAvailable()) return;
  herdrMetadataPending = args;
  startHerdrMetadata();
}

function startHerdrMetadata() {
  if (herdrMetadataChild || !herdrMetadataPending || !herdrAvailable()) return;
  const args = herdrMetadataPending;
  herdrMetadataPending = null;
  const commands = process.platform === "win32" ? ["herdr.exe", "herdr.cmd"] : ["herdr"];
  const commandArgs = ["pane", "report-metadata", process.env.HERDR_PANE_ID, "--source", HERDR_METADATA_SOURCE, ...args];
  const launch = (index) => {
    if (index >= commands.length) return;
    let child;
    try {
      child = spawn(commands[index], commandArgs, { stdio: "ignore", windowsHide: true });
    } catch (_) {
      return launch(index + 1);
    }
    herdrMetadataChild = child;
    let finished = false;
    const finish = (retry, succeeded = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (herdrMetadataChild !== child) return;
      herdrMetadataChild = null;
      if (retry) launch(index + 1);
      else if (succeeded) {
        startHerdrMetadata();
        if (herdrInspectorPending) {
          if (!herdrMetadataChild && !herdrMetadataPending) {
            startHerdrInspectorSync();
          }
        }
      }
    };
    const timeout = setTimeout(() => {
      try { child.kill(); } catch (_) { }
      finish(true);
    }, HERDR_METADATA_COMMAND_TIMEOUT_MS);
    timeout.unref();
    child.once("error", () => finish(true));
    child.once("exit", (code) => finish(code !== 0, code === 0));
    child.unref();
  };
  launch(0);
}

function startHerdrInspectorSync() {
  if (herdrInspectorChild) return;
  const revision = herdrInspectorRevision;
  const commands = process.platform === "win32" ? ["herdr.exe", "herdr.cmd"] : ["herdr"];
  const launch = (index) => {
    if (index >= commands.length) {
      herdrInspectorPending = true;
      return;
    }
    let child;
    try {
      child = spawn(commands[index], ["plugin", "action", "invoke", "sync", "--plugin", HERDR_INSPECTOR_PLUGIN], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (_) {
      return launch(index + 1);
    }
    herdrInspectorChild = child;
    let finished = false;
    const finish = (succeeded) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (herdrInspectorChild !== child) return;
      herdrInspectorChild = null;
      if (!succeeded) {
        launch(index + 1);
        return;
      }
      if (revision === herdrInspectorRevision) herdrInspectorPending = false;
      if (herdrInspectorPending && !herdrMetadataChild && !herdrMetadataPending) startHerdrInspectorSync();
    };
    const timeout = setTimeout(() => {
      try { child.kill(); } catch (_) { }
      finish(false);
    }, HERDR_METADATA_COMMAND_TIMEOUT_MS);
    timeout.unref();
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0));
    child.unref();
  };
  launch(0);
}

function herdrMetadataArgs(binding, backend) {
  const values = {
    sympp_role: binding.role,
    sympp_work_request_id: binding.work_request_id,
    sympp_work_package_id: binding.work_package_id,
    sympp_show_inspector: String(binding.show_inspector === true),
    sympp_endpoint: trimOrigin(backend),
  };
  const args = ["--ttl-ms", String(HERDR_METADATA_TTL_MS)];
  for (const name of HERDR_METADATA_TOKENS) {
    if (values[name]) args.push("--token", `${name}=${values[name]}`);
    else args.push("--clear-token", name);
  }
  return args;
}

function reportHerdrBinding(force = false) {
  if (sessionLocation.native) {
    if (herdrBinding && (force || Date.now() - herdrReportedAt >= HERDR_METADATA_REFRESH_MS)) {
      sessionLocation.report(herdrBinding, { pipe: livenessPipe, token: livenessToken });
      herdrReportedAt = Date.now();
    }
    return;
  }
  if (!herdrBinding || !herdrBackend || !herdrAvailable()) return;
  if (!force && Date.now() - herdrReportedAt < HERDR_METADATA_REFRESH_MS) return;
  herdrMetadataOwned = true;
  runHerdrMetadata(herdrMetadataArgs(herdrBinding, herdrBackend));
  herdrReportedAt = Date.now();
}

function clearHerdrBinding() {
  sessionLocation.clear();
  const owned = herdrMetadataOwned;
  herdrBinding = null;
  herdrBackend = null;
  herdrMetadataOwned = false;
  herdrReportedAt = 0;
  herdrInspectorPending = false;
  herdrInspectorRevision += 1;
  if (herdrInspectorChild) {
    const child = herdrInspectorChild;
    herdrInspectorChild = null;
    try { child.kill(); } catch (_) { }
  }
  herdrMetadataPending = null;
  if (herdrRefresh) clearInterval(herdrRefresh);
  herdrRefresh = null;
  if (!owned) return;
  const args = [];
  for (const name of HERDR_METADATA_TOKENS) args.push("--clear-token", name);
  runHerdrMetadata(args);
}

async function clearHerdrBindingAndDrain() {
  if (herdrMetadataOwned) {
    herdrMetadataPending = null;
    const previousChild = herdrMetadataChild;
    herdrMetadataChild = null;
    if (previousChild) {
      try { previousChild.kill(); } catch (_) { }
    }
  }
  clearHerdrBinding();
  const deadline = Date.now() + HERDR_METADATA_COMMAND_TIMEOUT_MS + 1000;
  while ((herdrMetadataChild || herdrMetadataPending) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  herdrMetadataPending = null;
  if (herdrMetadataChild) {
    const child = herdrMetadataChild;
    herdrMetadataChild = null;
    try { child.kill(); } catch (_) { }
  }
}

function updateHerdrBinding(response, backend) {
  let next;
  try { next = decodeHerdrBinding(response && response.headers && response.headers["sympp-herdr-binding"]); } catch (_) { return; }
  if (next === undefined) return;
  if (next === null) return clearHerdrBinding();
  const changed = JSON.stringify(next) !== JSON.stringify(herdrBinding) || trimOrigin(backend) !== herdrBackend;
  herdrBinding = next;
  herdrBackend = trimOrigin(backend);
  if (changed) {
    herdrInspectorPending = true;
    herdrInspectorRevision += 1;
  }
  reportHerdrBinding(changed);
  if (!herdrRefresh) {
    herdrRefresh = setInterval(() => reportHerdrBinding(), HERDR_METADATA_REFRESH_MS);
    herdrRefresh.unref();
  }
}

// A terminal labelled as a chief reports a chief session once its identity is verified, so the
// Herdr panel can check it like any bound agent before the chief writes to a WorkRequest.
function ensureChiefBinding() {
  if (!sessionLocation.native || herdrBinding || !sessionLocation.chief()) return;
  herdrBinding = { role: "chief", show_inspector: false };
  reportHerdrBinding(true);
  if (!herdrRefresh) {
    herdrRefresh = setInterval(() => reportHerdrBinding(), HERDR_METADATA_REFRESH_MS);
    herdrRefresh.unref();
  }
}

function ensureLivenessProbe() {
  if (livenessServer) return Promise.resolve({ pipe: livenessPipe, token: livenessToken });
  livenessPipe = process.platform === "win32"
    ? `\\\\.\\pipe\\sympp-mcp-${process.pid}-${crypto.randomUUID().replace(/-/g, "")}`
    : path.join(os.tmpdir(), `spp-${process.pid}-${crypto.randomBytes(8).toString("hex")}.sock`);
  livenessToken = crypto.randomBytes(32).toString("hex");
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {}); // Probes can time out or exit before the reply.
      socket.end(livenessToken);
    });
    const failed = (error) => { try { server.close(); } catch (_) { } reject(error); };
    server.once("error", failed);
    server.listen(livenessPipe, () => {
      if (process.platform !== "win32") fs.chmodSync(livenessPipe, 0o600);
      server.removeListener("error", failed);
      livenessServer = server;
      resolve({ pipe: livenessPipe, token: livenessToken });
    });
  });
}

function closeLivenessProbe() {
  if (livenessServer) { try { livenessServer.close(); } catch (_) { } }
  livenessServer = null;
  livenessPipe = null;
  livenessToken = null;
}

function trimOrigin(value) {
  return String(value || "").replace(/\/+$/, "");
}

function request(urlString, method, body, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    if (url.origin !== remoteConnection.origin) return reject(new Error(`unexpected factory origin: ${url.origin}`));
    let connected = false;
    const req = http.request(url, { method, headers: { ...headers, ...(remoteConnection.token ? { Authorization: `Bearer ${remoteConnection.token}` } : {}) }, agent }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      res.once("aborted", () => { const error = new Error("response aborted before completion"); error.symppRequestMayHaveReachedBackend = true; reject(error); });
      res.once("error", (error) => { error.symppRequestMayHaveReachedBackend = true; reject(error); });
    });
    req.once("socket", (socket) => {
      if (socket.connecting) socket.once("connect", () => { connected = true; });
      else connected = true;
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    req.on("error", (error) => {
      error.symppRequestMayHaveReachedBackend = connected;
      reject(error);
    });
    if (body !== undefined && body !== null) req.end(body);
    else req.end();
  });
}

function responseLines(response) {
  const content = response.body.trim();
  if (!content) return [];
  if (!String(response.headers["content-type"] || "").toLowerCase().includes("text/event-stream")) return [content];
  const lines = [];
  for (const event of content.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (data && data !== "[DONE]") lines.push(data);
  }
  return lines;
}

async function mcpPost(url, body, sessionId, protocol, timeoutMs) {
  try {
    body = await sessionLocation.attach(body);
    ensureChiefBinding();
  } catch (error) {
    error.symppRequestMayHaveReachedBackend = false;
    throw error;
  }
  const headers = { Accept: "application/json, text/event-stream", "Content-Type": "application/json" };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  if (protocol) headers["MCP-Protocol-Version"] = protocol;
  const response = await request(url, "POST", body, headers, timeoutMs);
  return { ok: response.status >= 200 && response.status < 300, status: response.status, headers: response.headers, lines: responseLines(response), error: response.status === 401 ? "Remote sympp authentication failed (HTTP 401). Run setup --server again to refresh the token." : response.body || `HTTP ${response.status}`, mayHaveReachedBackend: true };
}

// A close replays safely: the factory keys it by package and outcome unless the caller gave a key.
function replayableDeliveryFailure(parsed, response) {
  if (!(parsed && parsed.method === "tools/call" && parsed.params && parsed.params.name === "close_work_package")) return false;
  if (response.status === 500 || response.status === 503) return true;
  return response.lines.some((line) => {
    try { return JSON.parse(line).error?.data?.code === "ledger_unavailable"; } catch (_) { return false; }
  });
}

function initializeBody() {
  return JSON.stringify({ jsonrpc: "2.0", id: "sympp-plugin-launcher-init", method: "initialize", params: { protocolVersion: "2025-03-26", clientInfo: { name: "sympp-plugin-launcher", version: "0.1.0" }, capabilities: {} } });
}

function protocolFrom(lines) {
  for (const line of lines) {
    try {
      const payload = JSON.parse(line);
      if (payload.result && payload.result.protocolVersion) return String(payload.result.protocolVersion);
    } catch (_) {
    }
  }
  return null;
}

async function backendHealth(origin) {
  try {
    const mcpUrl = `${trimOrigin(origin)}/mcp`;
    const response = await request(`${trimOrigin(origin)}/mcp/readiness`, "GET", null, { Accept: "application/json" }, HEALTH_PROBE_TIMEOUT_MS);
    if (response.status === 404) return await legacyBackendHealth(mcpUrl);
    if (response.status === 401) return { healthy: false, status: 401, retryable: false };
    if (response.status < 200 || response.status >= 300 || !response.body) return null;
    const readiness = JSON.parse(response.body);
    const contract = String((readiness.source && readiness.source.mcp_contract && readiness.source.mcp_contract.fingerprint) || "").toLowerCase();
    return { contract, factoryOwned: readiness.factory_owned_worktrees };
  } catch (_) {
    return null;
  }
}

async function legacyBackendHealth(mcpUrl) {
  const initialized = await mcpPost(mcpUrl, initializeBody(), null, null, HEALTH_PROBE_TIMEOUT_MS);
  const session = initialized.headers["mcp-session-id"];
  if (!initialized.ok || !session) return null;
  const protocol = protocolFrom(initialized.lines) || "2025-03-26";
  const body = JSON.stringify({ jsonrpc: "2.0", id: "sympp-plugin-launcher-health", method: "tools/call", params: { name: "sympp.health", arguments: {} } });
  const health = await mcpPost(mcpUrl, body, session, protocol, HEALTH_PROBE_TIMEOUT_MS);
  if (!health.ok || !health.lines.length) return null;
  const payload = JSON.parse(health.lines[0]);
  const structured = payload.result && payload.result.structuredContent;
  if (!structured) return null;
  const contract = String((structured.source && structured.source.mcp_contract && structured.source.mcp_contract.fingerprint) || (structured.mcp_contract && structured.mcp_contract.fingerprint) || "").toLowerCase();
  return { contract, factoryOwned: structured.factory_owned_worktrees };
}

async function factoryOwnership(origin) {
  const health = await backendHealth(origin);
  if (health?.status === 401) throw new Error("Remote sympp authentication failed (HTTP 401). Run setup --server again to refresh the token.");
  if (typeof health?.factoryOwned !== "boolean") throw new Error("sympp could not determine repository ownership from the backend.");
  remoteConnection.contract = health.contract;
  return health.factoryOwned;
}

async function clientLease(mcpUrl, clientId, action) {
  try {
    // A bridge in a Herdr terminal names it, so the factory knows that terminal's liveness and can
    // end its ownership on a clean detach.
    const terminal = sessionLocation.terminal();
    const payload = { client_id: clientId, action, ...(terminal ? { terminal } : {}) };
    const response = await request(`${trimOrigin(mcpUrl)}/client-lease`, "POST", JSON.stringify(payload), { "Content-Type": "application/json" }, 2000);
    if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
    const result = response.body ? JSON.parse(response.body) : {};
    if (action !== "heartbeat") trace(`client_lease_${action}_ok`, { active_clients: Number(result.active_client_count) || 0 });
    return result;
  } catch (error) {
    trace(`client_lease_${action}_failed`, { error_code: String(error && error.code || "unknown") });
    return null;
  }
}

function indeterminateToolCall(id) {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32001,
      message: "sympp tool call outcome is indeterminate.",
      data: { reason: "backend_lost_after_request_started", replayed: false },
    },
  };
}

async function bridge() {
  const { origin, contract: sessionContract } = remoteConnection;
  const mcpUrl = `${origin}/mcp`;
  let sessionTools = null;
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const schemas = tools => new Map(tools.map(tool => [tool.name, JSON.stringify(canonical(tool.inputSchema))]));
  const clientId = `bridge-${process.pid}-${crypto.randomUUID().replace(/-/g, "")}`;
  let attached = false;
  let heartbeat = null;
  let input = null;
  let sessionId = null;
  let protocol = null;
  const timeoutMs = Math.max(1, Math.min(3600, Number(process.env.SYMPP_MCP_HTTP_TIMEOUT_SEC || 300))) * 1000;
  const scheduleHeartbeat = (attachedResponse) => {
    const requested = Math.max(5, Math.min(540, Number(process.env.SYMPP_MCP_CLIENT_HEARTBEAT_SEC || 60))) * 1000;
    const stale = Number(attachedResponse && attachedResponse.stale_after_ms) || 0;
    const interval = stale > 1000 ? Math.min(requested, Math.max(1000, stale - Math.min(60000, Math.max(1000, Math.floor(stale / 10))))) : requested;
    heartbeat = setInterval(() => {
      clientLease(mcpUrl, clientId, "heartbeat").then((response) => {
        // A heartbeat records the lease too, so a remote bridge whose first attach failed still detaches.
        if (response) attached = true;
      });
    }, interval);
  };
  const initializeSession = async () => {
    sessionLocation.setFactoryOwned(await factoryOwnership(remoteConnection.origin));
    const initialized = await mcpPost(mcpUrl, initializeBody(), null, null, timeoutMs);
    if (!initialized.ok) {
      const error = new Error(initialized.error || "sympp MCP session reinitialization failed.");
      error.symppHttpStatus = initialized.status;
      throw error;
    }
    sessionId = String(initialized.headers["mcp-session-id"] || "");
    protocol = protocolFrom(initialized.lines) || protocol || "2025-03-26";
  };
  try {
    // A remote factory never elects this client, but a bridge in a Herdr terminal still heartbeats
    // and detaches there: that is how a factory that can't see this machine knows the terminal.
    if (sessionLocation.native) {
      await sessionLocation.refresh();
      const leaseResponse = await clientLease(mcpUrl, clientId, "attach");
      if (leaseResponse) attached = true;
      scheduleHeartbeat(leaseResponse);
    }
    input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
    input.once("close", () => sessionLocation.close());
    // Antigravity normalizes the dotted health name on calls. Advertise the
    // name it can invoke and restore the factory's name before forwarding.
    const useAgyHealthName = process.env.SYMPP_MCP_HOST === "agy";
    for await (let line of input) {
      if (!line.trim()) continue;
      let parsed = null;
      try { parsed = JSON.parse(line); } catch (_) { }
      trace("mcp_request_begin", { method: parsed && parsed.method });
      if (["tools/list", "tools/call"].includes(parsed?.method) && await sessionLocation.worker()) {
        process.stdout.write(`${JSON.stringify(require("./sympp-session-location.js").workerToolsResponse(parsed))}\n`);
        continue;
      }
      if (useAgyHealthName && parsed?.method === "tools/call" && parsed.params?.name === "sympp_health") {
        parsed.params.name = "sympp.health";
        line = JSON.stringify(parsed);
      }
      const requestProtocol = parsed && parsed.method === "initialize" && parsed.params ? String(parsed.params.protocolVersion || "") : null;
      let response;
      let requestStarted = false;
      try {
        if (!requestProtocol && !sessionId && protocol) await initializeSession();
        requestStarted = true;
        response = await mcpPost(mcpUrl, line, sessionId, protocol, timeoutMs);
        const nextSession = response.headers["mcp-session-id"];
        if (nextSession) sessionId = String(nextSession);
        if (!response.ok && response.status === 404 && sessionId && !requestProtocol) {
          requestStarted = false;
          await initializeSession();
          requestStarted = true;
          response = await mcpPost(mcpUrl, line, sessionId, protocol, timeoutMs);
          const recoverySession = response.headers["mcp-session-id"];
          if (recoverySession) sessionId = String(recoverySession);
        }
        if (replayableDeliveryFailure(parsed, response)) {
          response = await mcpPost(mcpUrl, line, sessionId, protocol, timeoutMs);
          const replaySession = response.headers["mcp-session-id"];
          if (replaySession) sessionId = String(replaySession);
        }
      } catch (error) {
        response = { ok: false, status: error.symppHttpStatus, error: error.message, lines: [], mayHaveReachedBackend: error.symppRequestMayHaveReachedBackend };
      }
      if (!response.ok && !Number.isInteger(response.status) && requestStarted && parsed?.method === "tools/call" && response.mayHaveReachedBackend !== false) {
        process.stdout.write(`${JSON.stringify(indeterminateToolCall(parsed.id))}\n`);
        continue;
      }
      trace("mcp_request_end", { method: parsed && parsed.method });
      updateHerdrBinding(response, origin);
      if (!response.ok) {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: parsed ? parsed.id : null, error: { code: -32000, message: "sympp HTTP MCP bridge request failed.", data: { detail: response.error } } })}\n`);
        continue;
      }
      if (requestProtocol) {
        protocol = protocolFrom(response.lines) || requestProtocol;
      }
      for (const content of response.lines) {
        let forwarded = content;
        if (parsed?.method === "tools/list") {
          const payload = JSON.parse(content);
          const tools = payload.result?.tools;
          if (Array.isArray(tools)) {
            sessionTools = schemas(tools);
            const health = useAgyHealthName && tools.find(tool => tool.name === "sympp.health");
            if (health) {
              health.name = "sympp_health";
              forwarded = JSON.stringify(payload);
            }
          }
        }
        if (parsed?.method === "tools/call") {
          const payload = JSON.parse(content);
          const caller = payload.result?.structuredContent?.caller;
          if (useAgyHealthName && parsed.params?.name === "sympp.health" && caller) {
            // Antigravity exposes text content to the agent without structuredContent.
            const fields = ["caller:", `  access: ${JSON.stringify(caller.access)}`];
            if (caller.terminal) fields.push(`  terminal: ${JSON.stringify(caller.terminal)}`);
            payload.result.content.push({ type: "text", text: fields.join("\n") });
            forwarded = JSON.stringify(payload);
          }
          if ([-32601, -32602].includes(payload.error?.code) && sessionContract && sessionTools?.has(parsed.params?.name)) {
            const health = await backendHealth(origin);
            if (health?.contract && health.contract !== sessionContract) {
              try {
              const listed = await mcpPost(mcpUrl, JSON.stringify({ jsonrpc: "2.0", id: "bridge-current-tools", method: "tools/list", params: {} }), sessionId, protocol, timeoutMs);
              const tools = listed.lines.map(line => JSON.parse(line)).find(result => Array.isArray(result.result?.tools))?.result.tools;
              const name = parsed.params.name;
              const currentSchema = tools?.find(tool => tool.name === name)?.inputSchema;
              const fields = new Set([...Object.keys(JSON.parse(sessionTools.get(name)).properties || {}), ...Object.keys(currentSchema?.properties || {})]);
              const reason = payload.error.data?.code;
              const invalidArguments = ["invalid_tool_arguments", "unexpected_argument"].includes(reason) || [...fields].some(field => reason === `missing_${field}` || reason === `invalid_${field}`) ||
                payload.error.data?.validation_errors?.some(error => fields.has(error.field));
              if (tools && schemas(tools).get(name) !== sessionTools.get(name) && (payload.error.code === -32601 || invalidArguments)) {
                payload.error.message = `${name.startsWith("sympp.") ? name : `sympp.${name}`} was updated and ${schemas(tools).has(name) ? "its schema changed" : "it was removed"}; restart the session to reload the sympp MCP bridge.`;
                forwarded = JSON.stringify(payload);
              }
              } catch (_) { /* Schema lookup is advisory; preserve the original tool error. */ }
            }
          }
        }
        process.stdout.write(`${forwarded.replace(/\r?\n/g, "")}\n`);
      }
    }
  } finally {
    if (input) sessionLocation.close();
    if (heartbeat) clearInterval(heartbeat);
    agent.destroy();
    // A remote bridge in a Herdr terminal always detaches, even if its lease never registered: the
    // factory can't see this terminal, and the detach is how it learns the agent exited.
    if (attached || sessionLocation.terminal()) await clientLease(mcpUrl, clientId, "detach");
    await clearHerdrBindingAndDrain();
    closeLivenessProbe();
  }
}

async function main() {
  if (!process.env.SYMPP_SERVER_URL?.trim()) {
    throw new Error("No sympp server configured. Run node scripts/setup-sympp.js --server <ssh-host> from the sympp skill, then restart the session.");
  }
  remoteConnection = require("./sympp-remote.js").remoteConnection(process.env.SYMPP_SERVER_URL, process.env.SYMPP_SERVER_TOKEN_FILE);
  sessionLocation.setFactoryOwned(await factoryOwnership(remoteConnection.origin));
  if (sessionLocation.native) await ensureLivenessProbe();
  await bridge();
}

if (require.main === module) {
  main().catch((error) => {
    diagnostic(error && error.stack ? error.stack : String(error));
    process.exit(1);
  });
} else {
  module.exports = { ensureLivenessProbe, closeLivenessProbe, decodeHerdrBinding };
}
