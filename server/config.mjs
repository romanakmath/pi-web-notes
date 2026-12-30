import { resolve, dirname, join, basename } from "node:path";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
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

/**
 * Parses NOTES_VAULTS / overrides.extraVaults entries: comma-separated
 * `/abs/path` (id defaults to the folder's basename) or `id=/abs/path`.
 * Ids must be filename-safe — they become the path prefix that routes a
 * request to this vault and the top-level folder name shown in the UI.
 */
export function parseVaultsSpec(raw) {
  const out = [];
  const seenIds = new Set();
  for (const part of String(raw || "").split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    let id = null;
    let root = entry;
    const eq = entry.indexOf("=");
    if (eq > 0) {
      id = entry.slice(0, eq).trim();
      root = entry.slice(eq + 1).trim();
    }
    if (!root) continue;
    const resolvedRoot = resolve(root);
    if (!id) id = basename(resolvedRoot);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
      throw new Error(`invalid vault id "${id}" (use letters, digits, dot, dash, underscore)`);
    }
    if (seenIds.has(id)) {
      throw new Error(`duplicate vault id "${id}"`);
    }
    seenIds.add(id);
    out.push({ id, root: resolvedRoot });
  }
  return out;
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

  return {
    host: overrides.host ?? process.env.NOTES_HOST ?? "127.0.0.1",
    port: Number(overrides.port ?? process.env.NOTES_PORT ?? 30142),
    vaultRoot: resolve(overrides.vaultRoot ?? process.env.NOTES_VAULT ?? `${homedir()}/Notes`),
    extraVaults:
      overrides.extraVaults ?? parseVaultsSpec(overrides.vaultsSpec ?? process.env.NOTES_VAULTS ?? ""),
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
