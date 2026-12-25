import { readFileSync, existsSync } from "node:fs";
import { sessionIdMatchesRef } from "../public/inquiry.js";

const BASIC_AUTH_USER = "pi";

export class PiWebError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function unquoteEnvValue(raw) {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  const hashIdx = s.search(/\s+#/);
  if (hashIdx >= 0) s = s.slice(0, hashIdx).trim();
  return s;
}

export function loadPiWebPassword(envFile, explicit = null) {
  if (explicit) return String(explicit).trim();
  if (process.env.PI_WEB_PASSWORD) return process.env.PI_WEB_PASSWORD;
  if (!envFile || !existsSync(envFile)) return null;
  let text = "";
  try {
    text = readFileSync(envFile, "utf8");
  } catch {
    return null;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    if (key !== "PI_WEB_PASSWORD") continue;
    const val = unquoteEnvValue(line.slice(eq + 1));
    return val || null;
  }
  return null;
}

export function createPiWebClient({ baseUrl, envFile = null, password = null, timeoutMs = 30000 }) {
  const origin = String(baseUrl || "http://127.0.0.1:30141").replace(/\/+$/, "");

  function authHeader() {
    const pw = loadPiWebPassword(envFile, password);
    if (!pw) return null;
    return `Basic ${Buffer.from(`${BASIC_AUTH_USER}:${pw}`, "utf8").toString("base64")}`;
  }

  async function request(method, path, body = null) {
    const headers = { Accept: "application/json" };
    const auth = authHeader();
    if (auth) headers.Authorization = auth;
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== null) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetch(`${origin}${path}`, init);
    } catch (err) {
      const reason = err?.name === "TimeoutError" ? "timed out" : err?.cause?.code || err?.message || "unreachable";
      throw new PiWebError(503, `pi-web not reachable at ${origin} (${reason})`);
    }

    const text = await res.text();
    let json = {};
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        if (!res.ok) throw new PiWebError(502, `pi-web ${method} ${path} -> HTTP ${res.status}`);
        throw new PiWebError(502, `pi-web returned non-JSON from ${path}`);
      }
    }

    if (!res.ok) {
      if (res.status === 401) {
        throw new PiWebError(502, "pi-web authentication failed (HTTP 401): check PI_WEB_PASSWORD");
      }
      const msg = json?.error || text.trim() || `HTTP ${res.status}`;
      if (json?.code === "prompt_rejected") {
        throw new PiWebError(409, String(msg));
      }
      throw new PiWebError(502, `pi-web ${method} ${path} -> HTTP ${res.status}: ${msg}`);
    }

    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new PiWebError(502, `pi-web returned unexpected JSON from ${path}`);
    }
    return json;
  }

  async function send(sessionId, command) {
    const payload = await request("POST", `/api/agent/${encodeURIComponent(sessionId)}`, command);
    if (!payload.success) {
      throw new PiWebError(502, String(payload.error || `command ${command.type} failed`));
    }
    return payload.data && typeof payload.data === "object" ? payload.data : {};
  }

  async function createSession({ cwd, provider, modelId, thinkingLevel }) {
    const body = { cwd: String(cwd), type: "ensure_session" };
    if (provider && modelId) {
      body.provider = provider;
      body.modelId = modelId;
    }
    if (thinkingLevel) body.thinkingLevel = thinkingLevel;
    const payload = await request("POST", "/api/agent/new", body);
    const sessionId = payload.sessionId;
    if (!payload.success || typeof sessionId !== "string" || !sessionId) {
      throw new PiWebError(502, `pi-web could not create a session: ${payload.error || "missing sessionId"}`);
    }
    return sessionId;
  }

  async function setSessionName(sessionId, name) {
    await request("PATCH", `/api/sessions/${encodeURIComponent(sessionId)}`, { name });
  }

  async function listSessions() {
    const payload = await request("GET", "/api/sessions");
    const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
    const runningIds = new Set(
      Array.isArray(payload.runningSessionIds)
        ? payload.runningSessionIds.filter((id) => typeof id === "string")
        : [],
    );
    return { sessions, runningIds };
  }

  async function resolveSessionRef(ref, cached = null) {
    const needle = String(ref || "").replace(/^#/, "").toLowerCase().trim();
    if (needle.replace(/-/g, "").length < 8) {
      throw new PiWebError(400, `session id prefix too short (need at least 8 hex characters): #${needle}`);
    }
    const snapshot = cached || (await listSessions());
    const matches = new Map();
    for (const s of snapshot.sessions) {
      if (s && typeof s.id === "string" && sessionIdMatchesRef(s.id, needle)) {
        matches.set(s.id, s);
      }
    }
    if (matches.size === 0) {
      throw new PiWebError(404, `unknown session id: #${needle}`);
    }
    if (matches.size > 1) {
      const preview = [...matches.keys()].sort().slice(0, 4).join(", ");
      throw new PiWebError(409, `ambiguous session id #${needle} (matches: ${preview})`);
    }
    const [sessionId, session] = [...matches.entries()][0];
    return { sessionId, session, runningIds: snapshot.runningIds };
  }

  async function isBusy(sessionId, runningIds = null) {
    if (runningIds && runningIds.has(sessionId)) return true;
    const payload = await request("GET", `/api/agent/${encodeURIComponent(sessionId)}`);
    const st = payload.state;
    if (!st || typeof st !== "object") return false;
    return Boolean(st.isStreaming || st.isPromptRunning || st.isBashRunning || st.isCompacting);
  }

  async function setModel(sessionId, provider, modelId) {
    await send(sessionId, { type: "set_model", provider, modelId });
  }

  async function setThinkingLevel(sessionId, level) {
    await send(sessionId, { type: "set_thinking_level", level });
  }

  async function prompt(sessionId, message) {
    const data = await send(sessionId, { type: "prompt", message });
    return typeof data.disposition === "string" ? data.disposition : "started";
  }

  return { origin, listSessions, resolveSessionRef, isBusy, createSession, setSessionName, setModel, setThinkingLevel, prompt };
}
