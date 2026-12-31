import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const VALID_STATES = new Set([
  "ok",
  "conflict",
  "merge_failed",
  "commit_failed",
  "fetch_failed",
  "push_failed",
  "unreachable",
  "unknown",
]);

function cleanString(value, maxLen = 300) {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/[\r\n\t]+/g, " ").trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function cleanIso(value) {
  if (typeof value !== "string") return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

function cleanCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function cleanFiles(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const s = cleanString(item, 240);
    if (s) out.push(s);
    if (out.length >= 20) break;
  }
  return out;
}

export function sanitizeStatusPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      state: "unknown",
      checkedAt: null,
      lastOkAt: null,
      since: null,
      behindCount: 0,
      aheadCount: 0,
      files: [],
      error: null,
      head: null,
      originHead: null,
    };
  }
  const state = VALID_STATES.has(raw.state) ? raw.state : "unknown";
  return {
    state,
    checkedAt: cleanIso(raw.checkedAt),
    lastOkAt: cleanIso(raw.lastOkAt),
    since: cleanIso(raw.since),
    behindCount: cleanCount(raw.behindCount),
    aheadCount: cleanCount(raw.aheadCount),
    files: cleanFiles(raw.files),
    error: cleanString(raw.error, 300),
    head: cleanString(raw.head, 40),
    originHead: cleanString(raw.originHead, 40),
  };
}

export function readLocalSyncStatus(vaultRoot, { statusFile = null } = {}) {
  const filePath = statusFile || join(vaultRoot, ".git", "notes-sync-status.json");
  let status = sanitizeStatusPayload(null);

  if (existsSync(filePath)) {
    try {
      status = sanitizeStatusPayload(JSON.parse(readFileSync(filePath, "utf8")));
    } catch (err) {
      status = {
        ...sanitizeStatusPayload(null),
        state: "unknown",
        error: cleanString(`Could not read sync status: ${err.message}`, 300),
      };
    }
  }

  const mergeHeadExists = existsSync(join(vaultRoot, ".git", "MERGE_HEAD"));
  if (mergeHeadExists && status.state !== "conflict") {
    status = {
      ...status,
      state: "conflict",
      error: status.error || "Unresolved merge in progress (.git/MERGE_HEAD exists)",
      since: status.since || status.checkedAt || new Date().toISOString(),
    };
  }

  return status;
}

function withLocalOnlyQuery(rawUrl) {
  const u = new URL(rawUrl);
  u.searchParams.set("local", "1");
  return u.href;
}

export function createSyncStatusMonitor({
  vaultRoot,
  statusFile = null,
  peers = [],
  peerTimeoutMs = 3000,
  peerCacheMs = 30000,
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) {
  const peerCache = new Map();

  async function fetchPeer(peer, forceRefresh) {
    const prev = peerCache.get(peer.name);
    const ts = now();
    if (!forceRefresh && prev && ts - prev.fetchedAt < peerCacheMs) {
      return prev.status;
    }

    const nowIso = new Date(ts).toISOString();
    let status;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), peerTimeoutMs);
      timer.unref?.();
      let res;
      try {
        res = await fetchImpl(withLocalOnlyQuery(peer.url), {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      const localObj = data && typeof data === "object" && "local" in data ? data.local : data;
      status = { name: peer.name, ...sanitizeStatusPayload(localObj) };
    } catch (err) {
      const prevStatus = prev?.status;
      status = {
        name: peer.name,
        ...sanitizeStatusPayload(null),
        state: "unreachable",
        checkedAt: nowIso,
        lastOkAt: prevStatus?.lastOkAt ?? null,
        since: prevStatus?.state === "unreachable" && prevStatus?.since ? prevStatus.since : nowIso,
        error: cleanString(err?.name === "AbortError" ? "Timed out" : err?.message || "Connection failed", 240),
      };
    }

    peerCache.set(peer.name, { fetchedAt: ts, status });
    return status;
  }

  async function getStatus({ includePeers = true, refresh = false } = {}) {
    const local = readLocalSyncStatus(vaultRoot, { statusFile });
    if (!includePeers || !peers.length) {
      return { local, peers: [] };
    }
    const peerStatuses = await Promise.all(peers.map((p) => fetchPeer(p, refresh)));
    return { local, peers: peerStatuses };
  }

  return { getStatus };
}
