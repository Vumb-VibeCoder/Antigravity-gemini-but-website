import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { REMOTE_MCP_TOOLS, executeRemoteTool } from "./agy_tools.mjs";
import { redactSecrets } from "./external_mcp.mjs";

// =========================================================================
// Google AI Studio (Gemini Developer API) Client & Profile Manager
// - Supports custom profiles: name, icon (preset/emoji/data-url), API key,
//   model ID, optional custom baseUrl (for proxies), thinking effort,
//   temperature, system instruction, and full Antigravity MCP Function Calling.
// - Security: API keys stored in separate aistudio_profiles.json (0600 on POSIX),
//   never returned raw over HTTP, passed via x-goog-api-key header (never URL),
//   SSRF-validated baseUrl, and scrubbed from all error outputs.
// =========================================================================

export const DEFAULT_AISTUDIO_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export const DEFAULT_AISTUDIO_MODELS = [
  { id: "gemini-helium", displayName: "Gemini Helium", description: "Best-in-class intelligence with speed & efficiency for everyday & agentic tasks" },
  { id: "gemini-4-neon", displayName: "Gemini 4 Neon", description: "Frontier intelligence with fast task completion for coding & knowledge work" },
  { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon", description: "Strongest reasoning model for complex software engineering & science" },
  { id: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", description: "Gemini 4 high-throughput model for fast agentic workloads" },
  { id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash", description: "Stable Flash model for coding, agents & enterprise workflows (replaces 2.5 Pro)" },
  { id: "gemini-3.6-flash", displayName: "Gemini 3.6 Flash", description: "Balanced speed & multimodal capabilities" },
  { id: "gemini-3.5-flash-lite", displayName: "Gemini 3.5 Flash-Lite", description: "Fastest, most cost-effective Flash-Lite model (replaces 2.5 Flash)" },
];

export const VALID_ICON_PRESETS = [
  "spark", "key", "bolt", "brain", "code", "rocket", "terminal", "star", "cpu", "flame",
];

const MAX_AGENT_ROUNDS = 16;
const API_TIMEOUT_MS = 120 * 1000;
const MAX_CONV_HISTORY_MESSAGES = 40;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const convHistories = new Map(); // convId -> [{ role, parts }]
let activeAbortController = null;

function profilesPath(pluginDir) {
  return path.join(pluginDir, "aistudio_profiles.json");
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function maskApiKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function validateAiStudioBaseUrl(rawUrl) {
  const s = String(rawUrl || "").trim() || DEFAULT_AISTUDIO_BASE_URL;
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: "Base URL không hợp lệ." };
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== "https:" && proto !== "http:") {
    return { ok: false, error: `Base URL chỉ hỗ trợ http/https (từ chối "${proto}").` };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = Number(u.port || (proto === "https:" ? 443 : 80));
  if (isLoopbackHost(host) && port === (Number(process.env.AGY_BRIDGE_PORT || 8788) || 8788)) {
    return { ok: false, error: "Chặn Base URL trỏ đệ quy về chính Tailscale Bridge." };
  }
  if (proto === "http:" && !isLoopbackHost(host)) {
    return { ok: false, error: "Base URL ngoài localhost bắt buộc phải dùng HTTPS để bảo vệ API key." };
  }
  if (
    host === "169.254.169.254" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "0.0.0.0" ||
    host === "::"
  ) {
    return { ok: false, error: `Chặn SSRF tới địa chỉ "${host}".` };
  }
  const normalized = u.toString().replace(/\/+$/, "");
  return { ok: true, url: normalized };
}

function sanitizeIcon(rawIcon) {
  const s = String(rawIcon || "").trim();
  if (!s) return "spark";
  if (VALID_ICON_PRESETS.includes(s.toLowerCase())) return s.toLowerCase();
  if (/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(s) && s.length <= 32000) {
    return s;
  }
  if (/^https:\/\/[^\s"'<>]{4,300}$/i.test(s)) {
    return s;
  }
  // Allow short emoji / symbol string (up to 4 grapheme-ish chars, no HTML tags)
  const clean = s.replace(/[<>"'`]/g, "").slice(0, 8);
  return clean || "spark";
}

function normalizeModelId(raw) {
  return String(raw || "")
    .trim()
    .replace(/^models\//i, "")
    .replace(/[^A-Za-z0-9._:-]/g, "");
}

export function loadAiStudioProfiles(pluginDir) {
  const data = readJsonSafe(profilesPath(pluginDir));
  const list = Array.isArray(data?.profiles) ? data.profiles : [];
  return list
    .filter((p) => p && typeof p === "object" && p.id)
    .map((p) => ({
      id: String(p.id),
      name: String(p.name || p.model || "AI Studio").slice(0, 60),
      icon: sanitizeIcon(p.icon),
      model: normalizeModelId(p.model) || "gemini-helium",
      apiKey: String(p.apiKey || "").trim(),
      baseUrl: String(p.baseUrl || DEFAULT_AISTUDIO_BASE_URL).trim().replace(/\/+$/, ""),
      thinkingEffort: ["off", "low", "medium", "high"].includes(String(p.thinkingEffort || "").toLowerCase())
        ? String(p.thinkingEffort).toLowerCase()
        : "medium",
      temperature: Number.isFinite(Number(p.temperature)) ? Math.max(0, Math.min(2, Number(p.temperature))) : 0.7,
      systemInstruction: String(p.systemInstruction || "").slice(0, 8000),
      enableTools: p.enableTools !== false,
      createdAt: Number(p.createdAt) || Date.now(),
      updatedAt: Number(p.updatedAt) || Date.now(),
    }));
}

function writeProfilesAtomic(pluginDir, profiles) {
  const file = profilesPath(pluginDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, profiles }, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
  if (process.platform !== "win32") {
    try { fs.chmodSync(file, 0o600); } catch {}
  }
}

export function sanitizeAiStudioProfile(p) {
  if (!p) return null;
  return {
    id: p.id,
    name: p.name,
    icon: p.icon,
    model: p.model,
    hasApiKey: Boolean(p.apiKey),
    apiKeyPreview: maskApiKey(p.apiKey),
    baseUrl: p.baseUrl,
    thinkingEffort: p.thinkingEffort,
    temperature: p.temperature,
    systemInstruction: p.systemInstruction,
    enableTools: p.enableTools,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function listSanitizedAiStudioProfiles(pluginDir) {
  return loadAiStudioProfiles(pluginDir).map(sanitizeAiStudioProfile);
}

export function getAiStudioProfileById(pluginDir, id) {
  const cleanId = String(id || "").replace(/^aistudio:/i, "").trim();
  if (!cleanId) return null;
  return loadAiStudioProfiles(pluginDir).find((p) => p.id === cleanId) || null;
}

export function saveAiStudioProfile(pluginDir, input) {
  const profiles = loadAiStudioProfiles(pluginDir);
  const rawId = String(input?.id || "").replace(/^aistudio:/i, "").trim();
  const existingIdx = rawId ? profiles.findIndex((p) => p.id === rawId) : -1;
  const existing = existingIdx >= 0 ? profiles[existingIdx] : null;

  const baseCheck = validateAiStudioBaseUrl(input?.baseUrl || existing?.baseUrl || DEFAULT_AISTUDIO_BASE_URL);
  if (!baseCheck.ok) {
    return { ok: false, error: baseCheck.error };
  }

  const model = normalizeModelId(input?.model ?? existing?.model) || "gemini-helium";
  const name = String(input?.name ?? existing?.name ?? model).trim().slice(0, 60) || model;
  const apiKeyInput = typeof input?.apiKey === "string" ? input.apiKey.trim() : "";
  const apiKey = apiKeyInput || existing?.apiKey || "";
  if (!apiKey) {
    return { ok: false, error: "Vui lòng nhập Google AI Studio API Key." };
  }

  const now = Date.now();
  const nextProfile = {
    id: existing ? existing.id : `as_${crypto.randomBytes(5).toString("hex")}`,
    name,
    icon: sanitizeIcon(input?.icon ?? existing?.icon ?? "spark"),
    model,
    apiKey,
    baseUrl: baseCheck.url,
    thinkingEffort: ["off", "low", "medium", "high"].includes(String(input?.thinkingEffort ?? existing?.thinkingEffort ?? "medium").toLowerCase())
      ? String(input?.thinkingEffort ?? existing?.thinkingEffort ?? "medium").toLowerCase()
      : "medium",
    temperature: input?.temperature != null && Number.isFinite(Number(input.temperature))
      ? Math.max(0, Math.min(2, Number(input.temperature)))
      : (existing?.temperature ?? 0.7),
    systemInstruction: typeof input?.systemInstruction === "string"
      ? input.systemInstruction.slice(0, 8000)
      : (existing?.systemInstruction ?? ""),
    enableTools: input?.enableTools != null ? Boolean(input.enableTools) : (existing ? existing.enableTools : true),
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };

  if (existingIdx >= 0) {
    profiles[existingIdx] = nextProfile;
  } else {
    profiles.push(nextProfile);
  }
  writeProfilesAtomic(pluginDir, profiles);
  return {
    ok: true,
    profile: sanitizeAiStudioProfile(nextProfile),
    profiles: profiles.map(sanitizeAiStudioProfile),
  };
}

export function deleteAiStudioProfile(pluginDir, id) {
  const cleanId = String(id || "").replace(/^aistudio:/i, "").trim();
  const profiles = loadAiStudioProfiles(pluginDir);
  const next = profiles.filter((p) => p.id !== cleanId);
  if (next.length === profiles.length) {
    return { ok: false, error: "Không tìm thấy cấu hình AI Studio." };
  }
  writeProfilesAtomic(pluginDir, next);
  return { ok: true, deletedId: cleanId, profiles: next.map(sanitizeAiStudioProfile) };
}

export function clearAiStudioConversation(convId = "") {
  if (convId) {
    convHistories.delete(String(convId));
  } else {
    convHistories.clear();
  }
}

export function abortActiveAiStudioTurn() {
  if (activeAbortController) {
    try { activeAbortController.abort(); } catch {}
    activeAbortController = null;
    return true;
  }
  return false;
}

// =========================================================================
// Live Model Discovery via Gemini Developer API
// =========================================================================
export async function listAiStudioModels(pluginDir, opts = {}) {
  let apiKey = String(opts.apiKey || "").trim();
  let baseUrl = String(opts.baseUrl || "").trim();
  if ((!apiKey || !baseUrl) && opts.profileId) {
    const prof = getAiStudioProfileById(pluginDir, opts.profileId);
    if (prof) {
      if (!apiKey) apiKey = prof.apiKey;
      if (!baseUrl) baseUrl = prof.baseUrl;
    }
  }
  if (!apiKey) {
    return { ok: true, fallback: true, models: DEFAULT_AISTUDIO_MODELS, note: "Nhập API key để tải danh sách model trực tiếp từ Google AI Studio." };
  }
  const baseCheck = validateAiStudioBaseUrl(baseUrl || DEFAULT_AISTUDIO_BASE_URL);
  if (!baseCheck.ok) {
    return { ok: false, error: baseCheck.error, models: DEFAULT_AISTUDIO_MODELS };
  }
  try {
    const res = await fetch(`${baseCheck.url}/models?pageSize=100`, {
      method: "GET",
      headers: { "x-goog-api-key": apiKey, "Accept": "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    const raw = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = JSON.parse(raw);
        if (j?.error?.message) msg = j.error.message;
      } catch {}
      return { ok: false, error: redactSecrets(msg, [apiKey]), models: DEFAULT_AISTUDIO_MODELS };
    }
    const data = JSON.parse(raw);
    const items = Array.isArray(data?.models) ? data.models : [];
    const models = items
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
      .map((m) => ({
        id: normalizeModelId(m.name),
        displayName: String(m.displayName || normalizeModelId(m.name)),
        description: String(m.description || "").slice(0, 140),
        inputTokenLimit: Number(m.inputTokenLimit) || undefined,
        outputTokenLimit: Number(m.outputTokenLimit) || undefined,
      }))
      .filter((m) => m.id && /gemini|gemma/i.test(m.id))
      .sort((a, b) => {
        const score = (id) => {
          if (/^gemini-helium$/i.test(id)) return 140;
          if (/^gemini-4-carbon/i.test(id)) return 135;
          if (/^gemini-4-neon/i.test(id)) return 130;
          if (/^gemini-4-hydrogen/i.test(id)) return 125;
          if (/^gemini-4/i.test(id)) return 120;
          if (/^gemini-3\.8/i.test(id)) return 110;
          if (/^gemini-3\.6/i.test(id)) return 105;
          if (/^gemini-3\.5/i.test(id)) return 102;
          if (/^gemini-3/i.test(id)) return 100;
          if (/^gemini-2\.5/i.test(id)) return 80;
          if (/^gemini-/i.test(id)) return 50;
          return 10;
        };
        return score(b.id) - score(a.id) || a.id.localeCompare(b.id);
      });
    return { ok: true, models: models.length ? models : DEFAULT_AISTUDIO_MODELS };
  } catch (err) {
    return { ok: false, error: redactSecrets(err?.message || String(err), [apiKey]), models: DEFAULT_AISTUDIO_MODELS };
  }
}

// =========================================================================
// JSON Schema -> Gemini FunctionDeclaration Sanitizer
// =========================================================================
function convertSchemaForGemini(schema) {
  if (!schema || typeof schema !== "object") {
    return { type: "OBJECT", properties: {} };
  }
  const typeMap = {
    object: "OBJECT",
    string: "STRING",
    number: "NUMBER",
    integer: "INTEGER",
    boolean: "BOOLEAN",
    array: "ARRAY",
  };
  const rawType = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  const gType = typeMap[String(rawType || "object").toLowerCase()] || "STRING";
  const out = { type: gType };
  if (typeof schema.description === "string" && schema.description.trim()) {
    out.description = schema.description.trim().slice(0, 280);
  }
  if (Array.isArray(schema.enum) && schema.enum.length && gType === "STRING") {
    out.enum = schema.enum.map(String);
  }
  if (gType === "OBJECT") {
    out.properties = {};
    if (schema.properties && typeof schema.properties === "object") {
      for (const [k, v] of Object.entries(schema.properties)) {
        out.properties[k] = convertSchemaForGemini(v);
      }
    }
    if (Array.isArray(schema.required) && schema.required.length) {
      out.required = schema.required.filter((r) => out.properties[r]);
    }
  } else if (gType === "ARRAY") {
    out.items = convertSchemaForGemini(schema.items || { type: "string" });
  }
  return out;
}

function buildGeminiFunctionDeclarations() {
  return REMOTE_MCP_TOOLS.map((t) => ({
    name: t.name,
    description: String(t.description || t.name).slice(0, 320),
    parameters: convertSchemaForGemini(t.inputSchema),
  }));
}

function buildAttachmentParts(savedAttachments = []) {
  const parts = [];
  for (const att of savedAttachments) {
    if (!att || !att.path || !fs.existsSync(att.path)) continue;
    try {
      const st = fs.statSync(att.path);
      if (st.size > MAX_ATTACHMENT_BYTES) {
        parts.push({ text: `[Attachment ${att.name || path.basename(att.path)} skipped: > 10 MB]` });
        continue;
      }
      const ext = path.extname(att.path).toLowerCase();
      const mimeMap = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".gif": "image/gif",
        ".pdf": "application/pdf",
      };
      if (mimeMap[ext]) {
        const b64 = fs.readFileSync(att.path).toString("base64");
        parts.push({ inlineData: { mimeType: mimeMap[ext], data: b64 } });
      } else {
        const txt = fs.readFileSync(att.path, "utf8").slice(0, 40000);
        parts.push({ text: `--- Attached file: ${att.name || path.basename(att.path)} ---\n${txt}` });
      }
    } catch {
      // skip unreadable attachment
    }
  }
  return parts;
}

function buildThinkingConfig(effort, modelId) {
  const e = String(effort || "medium").toLowerCase();
  const id = String(modelId || "").toLowerCase();
  const usesThinkingLevel = /^gemini-(4|helium|3)/i.test(id);
  if (usesThinkingLevel) {
    if (e === "off") {
      // Gemini 4 (except Helium) does not support turning thinking off / MINIMAL; use LOW
      const supportsMinimal = /^gemini-helium/i.test(id) || /^gemini-3(\.\d+)?-flash/i.test(id);
      return { thinkingLevel: supportsMinimal ? "MINIMAL" : "LOW" };
    }
    const levelMap = { low: "LOW", medium: "MEDIUM", high: "HIGH" };
    return { thinkingLevel: levelMap[e] || "MEDIUM" };
  }
  const isPro = /pro/i.test(id);
  if (e === "off") {
    return isPro ? undefined : { thinkingBudget: 0 };
  }
  const budgets = { low: 2048, medium: 8192, high: 24576 };
  const budget = budgets[e] ?? 8192;
  return { thinkingBudget: budget };
}

async function callGenerateContent(profile, body, signal) {
  const endpoint = `${profile.baseUrl}/models/${encodeURIComponent(profile.model)}:generateContent`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": profile.apiKey,
    },
    body: JSON.stringify(body),
    signal,
  });
  const raw = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = JSON.parse(raw);
      if (j?.error?.message) msg = j.error.message;
    } catch {
      msg = `HTTP ${res.status}: ${raw.slice(0, 300)}`;
    }
    const err = new Error(redactSecrets(msg, [profile.apiKey]));
    err.status = res.status;
    throw err;
  }
  return JSON.parse(raw);
}

// =========================================================================
// Main Agent Turn Runner (supports MCP Tool Calling + Live Bus Events)
// =========================================================================
export async function runAiStudioChatTurn(opts) {
  const {
    pluginDir,
    profileId,
    convId,
    turnId,
    message,
    mentionBlock,
    savedAttachments,
    toolCtx,
    emitBus,
    workspaceDir,
  } = opts;

  const emit = typeof emitBus === "function" ? emitBus : () => {};
  const profile = getAiStudioProfileById(pluginDir, profileId);
  if (!profile) {
    return { ok: false, error: `Không tìm thấy cấu hình Google AI Studio (${profileId}). Hãy mở menu Model → Add AI Studio Model.` };
  }
  if (!profile.apiKey) {
    return { ok: false, error: `Cấu hình "${profile.name}" chưa có API Key.` };
  }
  const baseCheck = validateAiStudioBaseUrl(profile.baseUrl);
  if (!baseCheck.ok) {
    return { ok: false, error: baseCheck.error };
  }

  const historyKey = `${convId || "default"}::${profile.id}`;
  const history = convHistories.get(historyKey) || [];
  const userText = mentionBlock ? `${mentionBlock}\n\n${message}` : message;
  const userParts = [{ text: userText }, ...buildAttachmentParts(savedAttachments)];
  const workingContents = [...history, { role: "user", parts: userParts }];

  const defaultSys = [
    `You are an expert AI coding assistant running inside Antigravity IDE via Google AI Studio (${profile.model}).`,
    `Active workspace: ${workspaceDir || "(unknown)"}.`,
    profile.enableTools
      ? "You have direct local MCP tools (read_file, edit_file, write_file, run_command, search_text, get_diagnostics, update_plan, list_external_mcp, call_external_mcp, etc.). Use them proactively to inspect files, make edits, and verify your work before answering. Do not call send_message unless explicitly asked; your final text response is shown directly to the user."
      : "",
    profile.systemInstruction || "",
  ].filter(Boolean).join("\n\n");

  const toolsPayload = profile.enableTools
    ? [{ functionDeclarations: buildGeminiFunctionDeclarations() }]
    : undefined;

  const controller = new AbortController();
  activeAbortController = controller;
  const turnTimer = setTimeout(() => {
    try { controller.abort(); } catch {}
  }, API_TIMEOUT_MS * 3);

  let finalReply = "";
  let sentViaSendMessage = false;
  let lastUsage = null;
  let thinkingSupported = true;
  let rounds = 0;

  try {
    for (let round = 1; round <= MAX_AGENT_ROUNDS; round += 1) {
      rounds = round;
      if (controller.signal.aborted) {
        return { ok: false, stopped: true, error: "Đã dừng bởi người dùng." };
      }
      emit("status", {
        text: `${profile.name} đang suy nghĩ${round > 1 ? ` (vòng ${round})` : ""}...`,
        turnId,
      });

      const generationConfig = { temperature: profile.temperature };
      const tCfg = thinkingSupported ? buildThinkingConfig(profile.thinkingEffort, profile.model) : undefined;
      if (tCfg) generationConfig.thinkingConfig = tCfg;

      const reqBody = {
        contents: workingContents,
        systemInstruction: { parts: [{ text: defaultSys }] },
        generationConfig,
        ...(toolsPayload ? { tools: toolsPayload } : {}),
      };

      let data;
      try {
        data = await callGenerateContent(profile, reqBody, controller.signal);
      } catch (err) {
        // Auto-fallback if model does not support thinkingConfig
        if (thinkingSupported && err?.status === 400 && /thinking/i.test(String(err.message || ""))) {
          thinkingSupported = false;
          delete reqBody.generationConfig.thinkingConfig;
          data = await callGenerateContent(profile, reqBody, controller.signal);
        } else {
          throw err;
        }
      }

      if (data?.usageMetadata) lastUsage = data.usageMetadata;
      const cand = Array.isArray(data?.candidates) ? data.candidates[0] : null;
      const modelParts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];

      if (modelParts.length) {
        workingContents.push({ role: "model", parts: modelParts });
      }

      const fnCalls = modelParts.filter((p) => p && p.functionCall && p.functionCall.name);
      const textBlocks = modelParts
        .filter((p) => p && typeof p.text === "string" && !p.thought)
        .map((p) => p.text)
        .filter(Boolean);

      if (!fnCalls.length) {
        finalReply = textBlocks.join("\n\n").trim();
        break;
      }

      // Execute tool calls sequentially so checkpoints & edits stay deterministic
      const responseParts = [];
      for (const part of fnCalls) {
        if (controller.signal.aborted) {
          return { ok: false, stopped: true, error: "Đã dừng bởi người dùng." };
        }
        const toolName = String(part.functionCall.name);
        const toolArgs = part.functionCall.args && typeof part.functionCall.args === "object"
          ? part.functionCall.args
          : {};
        if (toolName === "send_message") sentViaSendMessage = true;

        // executeRemoteTool already emits rich tool / tool_done events (with callId, resolvedPath, diff counts)
        let toolRes;
        try {
          toolRes = await executeRemoteTool(toolName, toolArgs, toolCtx);
        } catch (err) {
          toolRes = { isError: true, content: [{ type: "text", text: `Error: ${err?.message || err}` }] };
        }
        const outText = Array.isArray(toolRes?.content)
          ? toolRes.content.map((c) => (c?.type === "text" ? String(c.text || "") : JSON.stringify(c))).join("\n")
          : String(toolRes || "");
        const safeOut = redactSecrets(outText, [profile.apiKey]).slice(0, 24000);
        responseParts.push({
          functionResponse: {
            name: toolName,
            response: { ok: !toolRes?.isError, output: safeOut },
          },
        });
      }
      workingContents.push({ role: "user", parts: responseParts });
    }

    // Persist compact history (keep last N messages)
    const trimmed = workingContents.slice(-MAX_CONV_HISTORY_MESSAGES);
    convHistories.set(historyKey, trimmed);

    if (finalReply && !sentViaSendMessage) {
      emit("assistant", { text: finalReply, markdown: true, turnId });
    }
    return {
      ok: true,
      reply: finalReply || (sentViaSendMessage ? "" : "(AI Studio không trả về nội dung văn bản)"),
      provider: "aistudio",
      profileId: profile.id,
      model: profile.model,
      rounds,
      usage: lastUsage,
    };
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, stopped: true, error: "Đã dừng bởi người dùng." };
    }
    return {
      ok: false,
      error: `Google AI Studio (${profile.model}): ${redactSecrets(err?.message || String(err), [profile.apiKey])}`,
    };
  } finally {
    clearTimeout(turnTimer);
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
  }
}
