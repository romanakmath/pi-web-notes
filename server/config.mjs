import { resolve, dirname, join, basename, delimiter } from "node:path";
import { homedir } from "node:os";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = resolve(HERE, "..");
export const PUBLIC_DIR = resolve(APP_ROOT, "public");
export const VDITOR_DIST = resolve(APP_ROOT, "node_modules/vditor/dist");
export const CUSTOM_LUTE_FILE = resolve(APP_ROOT, "vendor/lute/lute.min.js");

// Active subset only (~10.1 MB raw / ~3.0 MB gzip vs 21.9 MB full dist).
export const VDITOR_ALLOW_PREFIXES = [
  "index.css",
  "index.min.js",
  "css/content-theme/",
  "js/lute/",
  "js/icons/",
  "js/i18n/",
  "js/katex/",
  "js/highlight.js/",
  "js/mermaid/",
];

export const ALWAYS_EXCLUDED_NAMES = new Set([
  ".git",
  "pi-web-conversations",
  ".trash",
  ".DS_Store",
]);

export const TOGGLE_HIDDEN_NAMES = new Set([
  "Trash",
  "@Trash",
  ".miaoyan-conflicts",
]);

export const NOTE_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

const RESERVED_VAULT_IDS = new Set(["all", "(root)"]);
const EXCLUDED_VAULT_IDS_FOLDED = new Set(
  [...ALWAYS_EXCLUDED_NAMES, ...RESERVED_VAULT_IDS].map((s) => s.toLowerCase()),
);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_VAULT_ID_LEN = 128;

/**
 * Validates and NFC-normalizes an extra vault folder name/alias.
 * Allows spaces and Unicode (matching primary-vault folders); rejects only
 * path separators, hidden/dot prefixes, control chars, reserved sentinels,
 * excluded names, and case-insensitive duplicates.
 */
export function validateVaultId(rawId, seenFolded = new Set()) {
  const id = String(rawId ?? "").trim().normalize("NFC");
  if (!id || id === "." || id === ".." || id.startsWith(".")) {
    throw new Error(`invalid vault name "${rawId}" (must not be empty or start with ".")`);
  }
  if (id.includes("/") || id.includes("\\") || CONTROL_CHAR_RE.test(id)) {
    throw new Error(`invalid vault name "${id}" (must not contain path separators or control characters)`);
  }
  if (id.length > MAX_VAULT_ID_LEN) {
    throw new Error(`invalid vault name "${id}" (exceeds ${MAX_VAULT_ID_LEN} characters)`);
  }
  const folded = id.toLowerCase();
  if (EXCLUDED_VAULT_IDS_FOLDED.has(folded)) {
    throw new Error(`reserved vault name "${id}"`);
  }
  if (seenFolded.has(folded)) {
    throw new Error(`duplicate vault id "${id}"`);
  }
  seenFolded.add(folded);
  return id;
}

function normalizeVaultEntries(entries) {
  if (!Array.isArray(entries)) {
    throw new Error("extraVaults must be an array");
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.root !== "string" || !item.root.trim()) {
      throw new Error(`invalid extraVaults[${i}]: expected { id?, root }`);
    }
    const resolvedRoot = resolve(item.root.trim());
    const id = validateVaultId(item.id ?? basename(resolvedRoot), seen);
    out.push({ id, root: resolvedRoot });
  }
  return out;
}

/**
 * Loads extra vaults from a JSON config file (`~/.pi/agent/pi-web-notes.json`
 * by default): `{ "extraVaults": ["/abs/path", { "path": "/abs/path", "name": "optional" }] }`.
 */
export function loadVaultsFromConfigFile(filePath, { required = false } = {}) {
  const full = resolve(filePath);
  if (!existsSync(full)) {
    if (required) {
      throw new Error(`[pi-web-notes] config file not found: ${full}`);
    }
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8"));
  } catch (err) {
    throw new Error(`[pi-web-notes] invalid JSON in config file ${full}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`[pi-web-notes] config file ${full} must contain a JSON object`);
  }
  if (parsed.extraVaults === undefined) return [];
  if (!Array.isArray(parsed.extraVaults)) {
    throw new Error(`[pi-web-notes] "extraVaults" in ${full} must be an array`);
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < parsed.extraVaults.length; i++) {
    const entry = parsed.extraVaults[i];
    let rawPath;
    let rawName = null;
    if (typeof entry === "string") {
      rawPath = entry.trim();
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      if (typeof entry.path !== "string" || !entry.path.trim()) {
        throw new Error(`[pi-web-notes] extraVaults[${i}].path in ${full} must be a non-empty string`);
      }
      rawPath = entry.path.trim();
      if (entry.name !== undefined && entry.name !== null) {
        if (typeof entry.name !== "string" || !entry.name.trim()) {
          throw new Error(`[pi-web-notes] extraVaults[${i}].name in ${full} must be a non-empty string`);
        }
        rawName = entry.name;
      }
    } else {
      throw new Error(`[pi-web-notes] extraVaults[${i}] in ${full} must be a path string or { path, name? }`);
    }
    if (!rawPath) {
      throw new Error(`[pi-web-notes] extraVaults[${i}] in ${full} must not be empty`);
    }
    const resolvedRoot = resolve(rawPath);
    const id = validateVaultId(rawName ?? basename(resolvedRoot), seen);
    out.push({ id, root: resolvedRoot });
  }
  return out;
}

/**
 * Parses NOTES_VAULTS / overrides.vaultsSpec entries separated by `path.delimiter`
 * (`:` on POSIX): `/abs/path` (name defaults to the folder's basename) or `alias=/abs/path`.
 * Only treats `=` as an alias separator when no `/` precedes it.
 */
export function parseVaultsSpec(raw) {
  const out = [];
  const seenIds = new Set();
  for (const part of String(raw || "").split(delimiter)) {
    const entry = part.trim();
    if (!entry) continue;
    let rawId = null;
    let root = entry;
    const eq = entry.indexOf("=");
    if (eq === 0) {
      throw new Error(`invalid vault entry "${entry}" (missing alias before "=")`);
    }
    if (eq > 0 && !entry.slice(0, eq).includes("/")) {
      rawId = entry.slice(0, eq);
      root = entry.slice(eq + 1).trim();
      if (!root) {
        throw new Error(`invalid vault entry "${entry}" (missing path after "=")`);
      }
    }
    const resolvedRoot = resolve(root);
    const id = validateVaultId(rawId ?? basename(resolvedRoot), seenIds);
    out.push({ id, root: resolvedRoot });
  }
  return out;
}

export function formatDisplayRoot(absPath) {
  const home = homedir().replace(/\/+$/, "");
  if (!home || typeof absPath !== "string") return String(absPath ?? "");
  if (absPath === home) return "~";
  if (absPath.startsWith(`${home}/`)) return `~${absPath.slice(home.length)}`;
  return absPath;
}
export const ASSET_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".pdf",
]);

export const MAX_NOTE_BYTES = 4 * 1024 * 1024; // 4 MiB

export function readVditorVersion() {
  try {
    const pkg = JSON.parse(readFileSync(resolve(APP_ROOT, "node_modules/vditor/package.json"), "utf8"));
    return String(pkg.version || "0");
  } catch {
    return "0";
  }
}

export function readCustomLuteVersion() {
  try {
    return createHash("sha256").update(readFileSync(CUSTOM_LUTE_FILE)).digest("hex").slice(0, 12);
  } catch {
    return null;
  }
}

function stripHostPort(entry) {
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    return end > 0 ? entry.slice(1, end) : entry;
  }
  return entry.split(":")[0];
}

function parsePeerUrl(rawUrl, sourceLabel) {
  const value = String(rawUrl || "").trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`[pi-web-notes] invalid sync peer URL "${value}" in ${sourceLabel}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`[pi-web-notes] sync peer URL "${value}" in ${sourceLabel} must use http or https`);
  }
  return parsed.href;
}

function normalizePeerEntries(entries, sourceLabel = "syncPeers") {
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (typeof entry === "string") {
      out.push({ name: "server", url: parsePeerUrl(entry, `${sourceLabel}[${i}]`) });
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      if (typeof entry.url !== "string" || !entry.url.trim()) {
        throw new Error(`[pi-web-notes] ${sourceLabel}[${i}].url must be a non-empty string`);
      }
      const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : "server";
      out.push({ name, url: parsePeerUrl(entry.url, `${sourceLabel}[${i}].url`) });
    } else {
      throw new Error(`[pi-web-notes] ${sourceLabel}[${i}] must be a URL string or { name?, url }`);
    }
  }
  return out;
}

export function parseSyncPeersSpec(raw) {
  const entries = [];
  for (const part of String(raw || "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq > 0 && !item.slice(0, eq).includes("://")) {
      entries.push({ name: item.slice(0, eq).trim(), url: item.slice(eq + 1).trim() });
    } else {
      entries.push(item);
    }
  }
  return normalizePeerEntries(entries, "NOTES_SYNC_PEER_URL");
}

export function loadSyncPeersFromConfigFile(filePath) {
  const full = resolve(filePath);
  if (!existsSync(full)) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8"));
  } catch (err) {
    throw new Error(`[pi-web-notes] invalid JSON in config file ${full}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`[pi-web-notes] config file ${full} must contain a JSON object`);
  }
  if (parsed.syncPeers === undefined) return [];
  if (!Array.isArray(parsed.syncPeers)) {
    throw new Error(`[pi-web-notes] "syncPeers" in ${full} must be an array`);
  }
  return normalizePeerEntries(parsed.syncPeers, `${full} syncPeers`);
}

export function loadConfig(overrides = {}) {
  const envHostEntries = (process.env.NOTES_ALLOWED_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const envHostnames = envHostEntries.map(stripHostPort).filter(Boolean);
  const overrideHostnames = (overrides.allowedHosts ?? [])
    .map((s) => stripHostPort(String(s).trim().toLowerCase()))
    .filter(Boolean);

  const frameAncestors = overrides.frameAncestors ?? [
    "'self'",
    "http://127.0.0.1:30141",
    "http://localhost:30141",
    ...envHostEntries.map((h) => `https://${h}`),
  ];
  const parentOrigins = [...new Set(frameAncestors.filter((o) => o !== "'self'"))];

  const explicitConfigFile = overrides.configFile ?? process.env.NOTES_CONFIG;
  const configFile = resolve(explicitConfigFile ?? join(homedir(), ".pi/agent/pi-web-notes.json"));
  let extraVaults;
  if (overrides.extraVaults !== undefined) {
    extraVaults = normalizeVaultEntries(overrides.extraVaults);
  } else if (overrides.vaultsSpec !== undefined) {
    extraVaults = parseVaultsSpec(overrides.vaultsSpec);
  } else if (process.env.NOTES_VAULTS !== undefined) {
    extraVaults = parseVaultsSpec(process.env.NOTES_VAULTS);
  } else if (explicitConfigFile !== undefined || overrides.vaultRoot === undefined) {
    extraVaults = loadVaultsFromConfigFile(configFile, { required: explicitConfigFile !== undefined });
  } else {
    extraVaults = [];
  }

  let syncPeers;
  if (overrides.syncPeers !== undefined) {
    syncPeers = normalizePeerEntries(overrides.syncPeers, "overrides.syncPeers");
  } else if (process.env.NOTES_SYNC_PEER_URL !== undefined) {
    syncPeers = parseSyncPeersSpec(process.env.NOTES_SYNC_PEER_URL);
  } else if (explicitConfigFile !== undefined || overrides.vaultRoot === undefined) {
    syncPeers = loadSyncPeersFromConfigFile(configFile);
  } else {
    syncPeers = [];
  }

  const vaultRoot = resolve(overrides.vaultRoot ?? process.env.NOTES_VAULT ?? `${homedir()}/Notes`);

  return {
    host: overrides.host ?? process.env.NOTES_HOST ?? "127.0.0.1",
    port: Number(overrides.port ?? process.env.NOTES_PORT ?? 30142),
    vaultRoot,
    syncStatusFile: resolve(overrides.syncStatusFile ?? process.env.NOTES_SYNC_STATUS_FILE ?? join(vaultRoot, ".git", "notes-sync-status.json")),
    syncPeers,
    configFile,
    extraVaults,
    allowedHosts: new Set(["127.0.0.1", "localhost", "::1", ...envHostnames, ...overrideHostnames]),
    frameAncestors,
    parentOrigins,
    vditorVersion: readVditorVersion(),
    luteVersion: readCustomLuteVersion(),
    watchVault: overrides.watchVault ?? true,
    piWebUrl: String(overrides.piWebUrl ?? process.env.PI_WEB_URL ?? "http://127.0.0.1:30141").replace(/\/+$/, ""),
    piWebEnvFile: overrides.piWebEnvFile ?? process.env.PI_WEB_ENV_FILE ?? join(homedir(), ".pi/agent/pi-web.env"),
    piWebPassword: overrides.piWebPassword ?? null,
    piWebTimeoutMs: Number(overrides.piWebTimeoutMs ?? 30000),
    inquiryTriggerTag: String(overrides.inquiryTriggerTag ?? "llm_prompt").replace(/^#/, ""),
  };
}
