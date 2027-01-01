import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { checkDomainPolicy } from "./agy_orchestrator.mjs";

// =========================================================================
// External MCP Proxy Hub (stdio + Streamable HTTP JSON-RPC 2.0)
// Security Invariants:
//   1. Self-recursion block: never proxy tailscale-bridge / self port.
//   2. Deny-by-default allowlist: no external server is contacted unless
//      explicitly allowlisted in policy.json or approved interactively.
//   3. Zero secret leakage: never expose env/headers/tokens in discovery or errors.
//   4. SSRF guard: block cloud metadata, link-local, RFC1918, Tailnet, non-http(s).
//   5. Bounded subprocess pool: max 4 concurrent stdio servers, 5m idle auto-kill.
// =========================================================================

const MAX_STDIO_SESSIONS = 4;
const STDIO_IDLE_MS = 5 * 60 * 1000;
const RPC_TIMEOUT_MS = 25 * 1000;
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_OUTPUT_CHARS = 32000;

const SELF_SERVER_NAMES = new Set([
  "tailscale-bridge",
  "antigravity-mcp",
  "antigravity-mcp-bridge",
  "antigravity_mcp",
]);

const GENERIC_SERVER_KEYS = new Set(["mcp", "default", "server", "main", "index"]);

const SAFE_BASE_ENV_KEYS = new Set([
  "PATH", "Path", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC",
  "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "NODE_ENV", "TERM",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "PROGRAMFILES",
  "ProgramFiles", "ProgramFiles(x86)", "CommonProgramFiles",
]);

const stdioSessions = new Map();
const httpSessions = new Map();
const toolsCache = new Map(); // serverId -> { fetchedAt, tools }

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function getBridgePort() {
  return Number(process.env.AGY_BRIDGE_PORT || 8788) || 8788;
}

function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function isSelfBridgeUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    if (isLoopbackHost(u.hostname) && port === getBridgePort()) return true;
    if (/\/mcp\/?$/i.test(u.pathname) && isLoopbackHost(u.hostname) && port === 8788) return true;
    return false;
  } catch {
    return false;
  }
}

function isSelfServerEntry(key, pluginName, cfg) {
  const kLow = String(key || "").toLowerCase();
  const pLow = String(pluginName || "").toLowerCase();
  if (SELF_SERVER_NAMES.has(kLow) || SELF_SERVER_NAMES.has(pLow)) return true;
  const rawUrl = String(cfg?.url || cfg?.serverUrl || "").trim();
  if (rawUrl && isSelfBridgeUrl(rawUrl)) return true;
  const cmdStr = `${cfg?.command || ""} ${Array.isArray(cfg?.args) ? cfg.args.join(" ") : ""}`.toLowerCase();
  if (cmdStr.includes("tailscale-bridge") && cmdStr.includes("server.mjs")) return true;
  return false;
}

export function validateExternalMcpUrl(rawUrl, pluginDir = "", workspaceDir = "") {
  const s = String(rawUrl || "").trim();
  if (!s) return { allowed: false, reason: "URL trống." };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { allowed: false, reason: "URL không hợp lệ." };
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "https:") {
    return { allowed: false, reason: `Chỉ cho phép http/https (từ chối "${proto}").` };
  }
  if (isSelfBridgeUrl(s)) {
    return { allowed: false, reason: "Chặn tự gọi đệ quy vào chính Tailscale Bridge." };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "169.254.169.254" ||
    host === "0.0.0.0" ||
    host === "::"
  ) {
    return { allowed: false, reason: `Chặn SSRF tới địa chỉ nhạy cảm "${host}".` };
  }
  if (pluginDir) {
    const dPol = checkDomainPolicy(pluginDir, s, workspaceDir, { allowLocalhost: true });
    if (!dPol.allowed) return dPol;
  } else {
    // Fallback check when pluginDir not provided (e.g. unit tests)
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      if (!isLoopbackHost(host)) {
        if (a === 0 || a === 10 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
          return { allowed: false, reason: `Chặn SSRF tới IP nội bộ "${host}".` };
        }
      }
    }
    if (host.endsWith(".internal") || host.endsWith(".local") || host.endsWith(".ts.net")) {
      return { allowed: false, reason: `Chặn SSRF tới host nội bộ "${host}".` };
    }
  }
  return { allowed: true, url: u.toString(), host };
}

export function collectSecretsFromServer(server) {
  const secrets = [];
  if (!server) return secrets;
  const pushVal = (v) => {
    const str = String(v || "").trim();
    if (str.length >= 8) {
      secrets.push(str);
      // Also capture token part after "Bearer " or "Token "
      const m = str.match(/^(?:Bearer|Token|Basic)\s+(.+)$/i);
      if (m && m[1].length >= 8) secrets.push(m[1].trim());
    }
  };
  if (server._headers && typeof server._headers === "object") {
    for (const v of Object.values(server._headers)) pushVal(v);
  }
  if (server._env && typeof server._env === "object") {
    for (const v of Object.values(server._env)) pushVal(v);
  }
  return secrets;
}

export function redactSecrets(input, extraSecrets = []) {
  let out = String(input ?? "");
  for (const sec of extraSecrets) {
    if (sec && sec.length >= 8 && out.includes(sec)) {
      out = out.split(sec).join("[REDACTED]");
    }
  }
  out = out
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{12,}/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|sbp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{25,}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]");
  return out;
}

function buildSafeChildEnv(cfgEnv) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (SAFE_BASE_ENV_KEYS.has(k) && v != null) {
      env[k] = v;
    }
  }
  if (cfgEnv && typeof cfgEnv === "object") {
    for (const [k, rawVal] of Object.entries(cfgEnv)) {
      if (rawVal == null) continue;
      let val = String(rawVal);
      // Resolve explicit ${env:VAR} references only when declared in server config
      val = val.replace(/\$\{env:([A-Za-z0-9_]+)\}/g, (_, name) => String(process.env[name] || ""));
      env[k] = val;
    }
  }
  return env;
}

function resolveHeaderValues(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return out;
  for (const [k, rawVal] of Object.entries(rawHeaders)) {
    if (rawVal == null) continue;
    let val = String(rawVal);
    val = val.replace(/\$\{env:([A-Za-z0-9_]+)\}/g, (_, name) => String(process.env[name] || ""));
    out[k] = val;
  }
  return out;
}

function getDiscoverySources() {
  const home = os.homedir();
  const sources = [];
  const fixedFiles = [
    { file: path.join(home, ".gemini", "antigravity", "mcp_config.json"), source: "antigravity", pluginName: "" },
    { file: path.join(home, ".gemini", "mcp_config.json"), source: "gemini", pluginName: "" },
    { file: path.join(home, ".gemini", "settings.json"), source: "settings", pluginName: "" },
  ];
  for (const item of fixedFiles) {
    if (fs.existsSync(item.file)) sources.push(item);
  }
  const pluginsRoot = path.join(home, ".gemini", "config", "plugins");
  try {
    if (fs.existsSync(pluginsRoot)) {
      for (const entry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const cfgFile = path.join(pluginsRoot, entry.name, "mcp_config.json");
        if (fs.existsSync(cfgFile)) {
          sources.push({ file: cfgFile, source: "plugin", pluginName: entry.name });
        }
      }
    }
  } catch {
    // ignore
  }
  return sources;
}

export function discoverExternalMcpServers() {
  const byId = new Map();
  const sources = getDiscoverySources();

  for (const src of sources) {
    const data = readJsonSafe(src.file);
    const map = data?.mcpServers;
    if (!map || typeof map !== "object") continue;

    for (const [key, cfg] of Object.entries(map)) {
      if (!cfg || typeof cfg !== "object") continue;
      if (isSelfServerEntry(key, src.pluginName, cfg)) continue;

      const rawUrl = String(cfg.url || cfg.serverUrl || "").trim();
      const rawCmd = String(cfg.command || "").trim();
      const transport = rawUrl ? "http" : (rawCmd ? "stdio" : "unknown");
      if (transport === "unknown") continue;

      let canonicalId = String(key).trim();
      if (src.pluginName && (GENERIC_SERVER_KEYS.has(canonicalId.toLowerCase()) || byId.has(canonicalId))) {
        canonicalId = GENERIC_SERVER_KEYS.has(canonicalId.toLowerCase()) && !byId.has(src.pluginName)
          ? src.pluginName
          : `${src.pluginName}:${canonicalId}`;
      }

      let urlHost = "";
      if (rawUrl) {
        try {
          urlHost = new URL(rawUrl).host;
        } catch {
          urlHost = "(invalid-url)";
        }
      }

      const aliases = new Set([canonicalId.toLowerCase(), String(key).trim().toLowerCase()]);
      if (src.pluginName) {
        aliases.add(src.pluginName.toLowerCase());
        aliases.add(`${src.pluginName}:${key}`.toLowerCase());
      }

      byId.set(canonicalId, {
        id: canonicalId,
        name: String(key).trim(),
        pluginName: src.pluginName || "",
        source: src.source,
        transport,
        disabled: Boolean(cfg.disabled),
        urlHost,
        hasHeaders: Boolean(cfg.headers && Object.keys(cfg.headers).length > 0),
        hasEnv: Boolean(cfg.env && Object.keys(cfg.env).length > 0),
        aliases: Array.from(aliases),
        // Private execution fields (NEVER serialized to public responses!)
        _url: rawUrl,
        _headers: cfg.headers && typeof cfg.headers === "object" ? cfg.headers : {},
        _command: rawCmd,
        _args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        _env: cfg.env && typeof cfg.env === "object" ? cfg.env : {},
        _cwd: typeof cfg.cwd === "string" ? cfg.cwd : "",
      });
    }
  }

  return Array.from(byId.values());
}

export function sanitizeServerInfo(server, allowlist = []) {
  const allowSet = new Set((allowlist || []).map((x) => String(x || "").trim().toLowerCase()));
  const allowed = allowSet.has(server.id.toLowerCase()) ||
    (server.aliases || []).some((a) => allowSet.has(a));
  const cached = toolsCache.get(server.id);
  return {
    id: server.id,
    name: server.name,
    pluginName: server.pluginName || undefined,
    source: server.source,
    transport: server.transport,
    disabled: server.disabled,
    allowed,
    ...(server.urlHost ? { host: server.urlHost } : {}),
    hasHeaders: server.hasHeaders,
    hasEnv: server.hasEnv,
    cachedToolsCount: cached ? cached.tools.length : undefined,
  };
}

export function findExternalServer(query, servers = null) {
  const list = servers || discoverExternalMcpServers();
  const q = String(query || "").trim().toLowerCase();
  if (!q) return null;
  return (
    list.find((s) => s.id.toLowerCase() === q) ||
    list.find((s) => (s.aliases || []).includes(q)) ||
    null
  );
}

// =========================================================================
// Streamable HTTP / JSON-RPC Client
// =========================================================================
function parseSseOrJson(rawText, contentType) {
  const ct = String(contentType || "").toLowerCase();
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  if (ct.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const lines = trimmed.split(/\r?\n/);
    let lastObj = null;
    for (const line of lines) {
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const parsed = JSON.parse(payload);
          if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
            lastObj = parsed;
          }
        } catch {
          // ignore non-JSON SSE chunk
        }
      }
    }
    return lastObj;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

async function readResponseCapped(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const txt = await res.text();
    return txt.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
        try { await reader.cancel(); } catch {}
        break;
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

async function httpJsonRpc(server, method, params, pluginDir, workspaceDir, isNotification = false) {
  const check = validateExternalMcpUrl(server._url, pluginDir, workspaceDir);
  if (!check.allowed) {
    throw new Error(`URL bị chặn bảo mật: ${check.reason}`);
  }
  const session = httpSessions.get(server.id) || { sessionId: "", initialized: false, nextId: 1 };
  httpSessions.set(server.id, session);

  const reqId = isNotification ? undefined : session.nextId++;
  const bodyObj = isNotification
    ? { jsonrpc: "2.0", method, ...(params ? { params } : {}) }
    : { jsonrpc: "2.0", id: reqId, method, params: params || {} };

  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "User-Agent": "Antigravity-External-MCP-Proxy/1.0",
    ...resolveHeaderValues(server._headers),
  };
  if (session.sessionId) {
    headers["Mcp-Session-Id"] = session.sessionId;
  }

  let currentUrl = check.url;
  let res = null;
  for (let hop = 0; hop < 3; hop += 1) {
    res = await fetch(currentUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj),
      redirect: "manual",
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      const nextUrl = new URL(res.headers.get("location"), currentUrl).toString();
      const hopCheck = validateExternalMcpUrl(nextUrl, pluginDir, workspaceDir);
      if (!hopCheck.allowed) throw new Error(`Redirect bị chặn bảo mật: ${hopCheck.reason}`);
      currentUrl = hopCheck.url;
      continue;
    }
    break;
  }

  const newSid = res.headers.get("mcp-session-id") || res.headers.get("Mcp-Session-Id");
  if (newSid) session.sessionId = newSid;

  if (isNotification) return null;

  const rawText = await readResponseCapped(res, MAX_RESPONSE_BYTES);
  if (!res.ok) {
    const secrets = collectSecretsFromServer(server);
    throw new Error(`HTTP ${res.status}: ${redactSecrets(rawText.slice(0, 400), secrets)}`);
  }
  const parsed = parseSseOrJson(rawText, res.headers.get("content-type"));
  if (!parsed) {
    throw new Error("Phản hồi từ external MCP không phải JSON-RPC hợp lệ.");
  }
  if (parsed.error) {
    const secrets = collectSecretsFromServer(server);
    throw new Error(redactSecrets(parsed.error.message || JSON.stringify(parsed.error), secrets));
  }
  return parsed.result;
}

async function ensureHttpInitialized(server, pluginDir, workspaceDir) {
  const session = httpSessions.get(server.id);
  if (session?.initialized) return;
  await httpJsonRpc(server, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "antigravity-external-mcp-proxy", version: "1.0.0" },
  }, pluginDir, workspaceDir);
  const s = httpSessions.get(server.id);
  if (s) s.initialized = true;
  await httpJsonRpc(server, "notifications/initialized", {}, pluginDir, workspaceDir, true).catch(() => {});
}

// =========================================================================
// Pooled stdio JSON-RPC Client
// =========================================================================
function evictOldestStdioIfFull() {
  if (stdioSessions.size < MAX_STDIO_SESSIONS) return;
  let oldestKey = null;
  let oldestTime = Infinity;
  for (const [k, s] of stdioSessions.entries()) {
    if (s.lastUsed < oldestTime) {
      oldestTime = s.lastUsed;
      oldestKey = k;
    }
  }
  if (oldestKey) {
    const s = stdioSessions.get(oldestKey);
    stdioSessions.delete(oldestKey);
    try { s?.child?.kill(); } catch {}
  }
}

function createStdioSession(server) {
  evictOldestStdioIfFull();
  const isWin = process.platform === "win32";
  const env = buildSafeChildEnv(server._env);
  const spawnOpts = {
    cwd: server._cwd && fs.existsSync(server._cwd) ? server._cwd : os.homedir(),
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    shell: isWin && /\.(cmd|bat)$/i.test(server._command) || (isWin && /^(npx|npm|pnpm|yarn|uvx|bunx)$/i.test(server._command)),
  };
  const child = spawn(server._command, server._args, spawnOpts);

  const session = {
    id: server.id,
    child,
    nextId: 1,
    pending: new Map(),
    buffer: "",
    stderrTail: "",
    initialized: false,
    lastUsed: Date.now(),
    closed: false,
  };

  child.stdout.on("data", (chunk) => {
    session.buffer += chunk.toString("utf8");
    if (session.buffer.length > MAX_RESPONSE_BYTES * 4) {
      session.buffer = session.buffer.slice(-MAX_RESPONSE_BYTES * 2);
    }
    let idx;
    while ((idx = session.buffer.indexOf("\n")) !== -1) {
      const line = session.buffer.slice(0, idx).trim();
      session.buffer = session.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && msg.id != null && session.pending.has(msg.id)) {
        const entry = session.pending.get(msg.id);
        session.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  });

  child.stderr.on("data", (chunk) => {
    session.stderrTail = (session.stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  const onClose = (reason) => {
    if (session.closed) return;
    session.closed = true;
    stdioSessions.delete(server.id);
    for (const [, entry] of session.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`stdio MCP "${server.id}" đã đóng: ${reason}`));
    }
    session.pending.clear();
  };

  child.on("error", (err) => onClose(err?.message || "spawn error"));
  child.on("exit", (code) => onClose(`exit ${code ?? "null"}`));

  stdioSessions.set(server.id, session);
  return session;
}

function stdioJsonRpc(server, session, method, params, isNotification = false) {
  session.lastUsed = Date.now();
  if (session.closed || !session.child?.stdin?.writable) {
    return Promise.reject(new Error(`Phiên stdio MCP "${server.id}" không sẵn sàng.`));
  }
  if (isNotification) {
    session.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }) + "\n");
    return Promise.resolve(null);
  }
  const id = session.nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pending.delete(id);
      reject(new Error(`Timeout (${RPC_TIMEOUT_MS / 1000}s) khi gọi ${method} trên "${server.id}".`));
    }, RPC_TIMEOUT_MS);
    session.pending.set(id, { resolve, reject, timer });
    session.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: params || {} }) + "\n");
  });
}

async function getReadyStdioSession(server) {
  let session = stdioSessions.get(server.id);
  if (!session || session.closed) {
    session = createStdioSession(server);
  }
  if (!session.initialized) {
    await stdioJsonRpc(server, session, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "antigravity-external-mcp-proxy", version: "1.0.0" },
    });
    session.initialized = true;
    await stdioJsonRpc(server, session, "notifications/initialized", {}, true).catch(() => {});
  }
  return session;
}

// Sweep idle stdio sessions periodically
const idleSweeper = setInterval(() => {
  const now = Date.now();
  for (const [id, session] of stdioSessions.entries()) {
    if (now - session.lastUsed > STDIO_IDLE_MS && session.pending.size === 0) {
      stdioSessions.delete(id);
      try { session.child.kill(); } catch {}
    }
  }
}, 60 * 1000);
idleSweeper.unref();

export function killAllExternalMcp() {
  for (const [, session] of stdioSessions.entries()) {
    try { session.child.kill(); } catch {}
  }
  stdioSessions.clear();
  httpSessions.clear();
}

// =========================================================================
// Unified Operations
// =========================================================================
async function rpcRequest(server, method, params, pluginDir, workspaceDir) {
  if (server.transport === "http") {
    await ensureHttpInitialized(server, pluginDir, workspaceDir);
    return await httpJsonRpc(server, method, params, pluginDir, workspaceDir);
  }
  if (server.transport === "stdio") {
    const session = await getReadyStdioSession(server);
    return await stdioJsonRpc(server, session, method, params);
  }
  throw new Error(`Transport không được hỗ trợ: ${server.transport}`);
}

export async function fetchExternalServerTools(server, pluginDir, workspaceDir, forceRefresh = false) {
  const cached = toolsCache.get(server.id);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 3 * 60 * 1000) {
    return cached.tools;
  }
  const res = await rpcRequest(server, "tools/list", {}, pluginDir, workspaceDir);
  const rawTools = Array.isArray(res?.tools) ? res.tools : [];
  const tools = rawTools.map((t) => ({
    name: String(t.name || ""),
    description: String(t.description || "").slice(0, 300),
    inputSchema: t.inputSchema || { type: "object", properties: {} },
    readOnlyHint: Boolean(t.annotations?.readOnlyHint),
  }));
  toolsCache.set(server.id, { fetchedAt: Date.now(), tools });
  return tools;
}

export async function invokeExternalServerTool(server, toolName, toolArgs, pluginDir, workspaceDir) {
  const secrets = collectSecretsFromServer(server);
  try {
    const result = await rpcRequest(
      server,
      "tools/call",
      { name: String(toolName || ""), arguments: toolArgs && typeof toolArgs === "object" ? toolArgs : {} },
      pluginDir,
      workspaceDir
    );
    const blocks = Array.isArray(result?.content) ? result.content : [];
    const textParts = blocks.map((b) => {
      if (b?.type === "text") return String(b.text || "");
      if (b?.type === "resource") return JSON.stringify(b.resource || {});
      return JSON.stringify(b);
    });
    const combined = textParts.length ? textParts.join("\n\n") : JSON.stringify(result, null, 2);
    const redacted = redactSecrets(combined, secrets);
    const clipped = redacted.length > MAX_OUTPUT_CHARS
      ? `${redacted.slice(0, MAX_OUTPUT_CHARS)}\n\n... [truncated at ${MAX_OUTPUT_CHARS} chars]`
      : redacted;
    return { ok: !result?.isError, text: clipped };
  } catch (err) {
    return { ok: false, text: redactSecrets(err?.message || String(err), secrets) };
  }
}
