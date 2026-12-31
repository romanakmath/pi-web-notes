/**
 * Pure helpers for cross-frame link opening and line-range targeting.
 * Shared between the browser (`app.js`) and Node unit tests.
 */

const LINE_RANGE_RE = /^L?(\d+)(?:-L?(\d+))?$/i;

/**
 * Parses `"L13"`, `"L13-L16"`, `"13"`, `"13-16"`, or `{ start, end }` into
 * a 1-based inclusive `{ start, end }` range, or `null` if invalid.
 */
export function parseLineRange(raw) {
  if (!raw) return null;
  if (typeof raw === "object") {
    const start = Number(raw.start);
    const end = raw.end == null ? start : Number(raw.end);
    if (!Number.isSafeInteger(start) || start < 1) return null;
    if (!Number.isSafeInteger(end) || end < start) return { start, end: start };
    return { start, end };
  }
  const m = LINE_RANGE_RE.exec(String(raw).trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (!Number.isSafeInteger(start) || start < 1) return null;
  if (!Number.isSafeInteger(end) || end < start) return { start, end: start };
  return { start, end };
}

export function formatLineRange(range) {
  const norm = parseLineRange(range);
  if (!norm) return null;
  return norm.start === norm.end ? String(norm.start) : `${norm.start}-${norm.end}`;
}

export function allowedParentOrigins(config, selfOrigin) {
  const set = new Set();
  if (selfOrigin) set.add(selfOrigin);
  for (const o of config?.parentOrigins || []) {
    try {
      set.add(new URL(o).origin);
    } catch {
      // ignore non-origin entries such as 'self'
    }
  }
  const piWebUrl = config?.inquiry?.piWebUrl;
  if (piWebUrl) {
    try {
      set.add(new URL(piWebUrl).origin);
    } catch {
      // ignore invalid URL
    }
  }
  return set;
}

function hasInvalidSegment(rel) {
  const parts = rel.split("/");
  return parts.some((p) => !p || p === "." || p === "..");
}

function extOf(rel) {
  const slash = rel.lastIndexOf("/");
  const base = slash >= 0 ? rel.slice(slash + 1) : rel;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function primaryRootLabel(config) {
  return config?.displayRoot || config?.vaultRoot || "primary vault";
}

export function extraVaultIds(config) {
  return (config?.roots || []).filter((r) => r?.id).map((r) => r.id);
}

export function newNotePromptLabel(config, { compact = false } = {}) {
  const primary = primaryRootLabel(config);
  const extras = extraVaultIds(config);
  if (!extras.length) {
    return compact ? `New note path (${primary}):` : `New note path (relative to ${primary}):`;
  }
  return compact
    ? `New note path (${primary}, or ${extras[0]}/…):`
    : `New note path (bare = ${primary}, or folder prefix like ${extras[0]}/):`;
}

export function renameNotePromptLabel(config, displayPath = "") {
  const primary = primaryRootLabel(config);
  const norm = String(displayPath || "").normalize("NFC");
  const extraId = extraVaultIds(config).find((id) => norm === id || norm.startsWith(`${id}/`));
  if (extraId) {
    return `Rename / move inside ${extraId} (keep ${extraId}/ prefix):`;
  }
  return `Rename / move inside ${primary}:`;
}

/**
 * Validates and normalizes an inbound `pi-notes:open` message against the
 * server's authoritative `/api/config` (`vaultRoot`, `excluded`, `noteExtensions`).
 */
export function normalizeOpenRequest(msg, config) {
  if (!msg || typeof msg !== "object") {
    return { ok: false, reason: "invalid", error: "invalid open request" };
  }
  const vaultRoot = typeof config?.vaultRoot === "string" ? config.vaultRoot.replace(/\/+$/, "") : "";
  const roots =
    Array.isArray(config?.roots) && config.roots.length > 0
      ? config.roots
          .map((r) => ({ id: r?.id ?? null, root: String(r?.root ?? "").replace(/\/+$/, "") }))
          .filter((r) => r.root)
      : vaultRoot
        ? [{ id: null, root: vaultRoot }]
        : [];
  const excluded = new Set(config?.excluded || []);
  const exts = new Set((config?.noteExtensions || [".md", ".markdown", ".txt"]).map((e) => e.toLowerCase()));

  let relPath = null;
  if (typeof msg.relPath === "string" && msg.relPath.trim()) {
    relPath = msg.relPath.trim();
  } else if (typeof msg.absPath === "string" && msg.absPath.trim()) {
    const abs = msg.absPath.trim();
    if (abs.includes("\0") || abs.includes("\\")) {
      return { ok: false, reason: "invalid", error: "invalid path" };
    }
    const match = roots.find((r) => abs.startsWith(`${r.root}/`));
    if (!match) {
      return { ok: false, reason: "outside-vault", error: "path is outside vault" };
    }
    const rest = abs.slice(match.root.length + 1);
    relPath = match.id ? `${match.id}/${rest}` : rest;
  }

  if (!relPath || relPath.includes("\0") || relPath.includes("\\") || relPath.startsWith("/")) {
    return { ok: false, reason: "invalid", error: "invalid path" };
  }
  if (hasInvalidSegment(relPath)) {
    return { ok: false, reason: "invalid", error: "invalid path segment" };
  }
  if (relPath.split("/").some((seg) => excluded.has(seg))) {
    return { ok: false, reason: "outside-vault", error: "path is excluded" };
  }
  if (!exts.has(extOf(relPath))) {
    return { ok: false, reason: "outside-vault", error: "unsupported file extension" };
  }

  const lines = parseLineRange(msg.lines);
  return { ok: true, relPath, lines };
}

function coversRange(intervals, lo, hi) {
  if (lo > hi) return true;
  if (!intervals.length) return false;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cursor = lo;
  for (const [s, e] of sorted) {
    if (e < cursor) continue;
    if (s > cursor) return false;
    cursor = e + 1;
    if (cursor > hi) return true;
  }
  return cursor > hi;
}

/**
 * Given block nodes `{ index, parentIndex, start, end }` carrying Lute's
 * 1-based source lines, selects the minimal covering set of DOM elements
 * overlapping `target = { start, end }`.
 *
 * A container (e.g. `<ul>`, `<li>` with nested list, `<table>`) is descended
 * into iff its overlapping children cover every line of `container ∩ target`.
 * Otherwise the container itself is selected so parent-line content is never
 * dropped and nested content is not double-highlighted.
 */
export function selectInnermostLineMatches(nodes, target) {
  const range = parseLineRange(target);
  if (!range || !nodes.length) return [];

  const byIndex = new Map();
  const childrenByParent = new Map();
  for (const n of nodes) {
    if (!Number.isFinite(n.start) || !Number.isFinite(n.end) || n.start < 1) continue;
    const end = Math.max(n.start, n.end);
    const copy = { index: n.index, parentIndex: n.parentIndex ?? -1, start: n.start, end };
    byIndex.set(copy.index, copy);
    const key = copy.parentIndex;
    if (!childrenByParent.has(key)) childrenByParent.set(key, []);
    childrenByParent.get(key).push(copy);
  }

  const roots = [];
  for (const n of byIndex.values()) {
    if (!byIndex.has(n.parentIndex)) roots.push(n);
  }

  const selected = [];
  const visit = (node) => {
    const lo = Math.max(node.start, range.start);
    const hi = Math.min(node.end, range.end);
    if (lo > hi) return;
    const childOverlaps = [];
    for (const ch of childrenByParent.get(node.index) || []) {
      const clo = Math.max(ch.start, range.start);
      const chi = Math.min(ch.end, range.end);
      if (clo <= chi) childOverlaps.push({ ch, clo, chi });
    }
    if (childOverlaps.length && coversRange(childOverlaps.map((c) => [c.clo, c.chi]), lo, hi)) {
      for (const c of childOverlaps) visit(c.ch);
    } else {
      selected.push(node.index);
    }
  };

  for (const r of roots) visit(r);
  return selected;
}

/**
 * Computes exact character offsets for a 1-based inclusive line range inside
 * LF-normalized plain Markdown text (used for SV `<textarea>` mode).
 */
export function lineRangeToOffsets(text, range) {
  const norm = parseLineRange(range);
  if (!norm) return null;
  const lf = String(text ?? "").replace(/\r\n/g, "\n");
  const lines = lf.split("\n");
  const totalLines = Math.max(1, lines.length);
  const clamped = norm.start > totalLines;
  const startLine = Math.min(norm.start, totalLines);
  const endLine = Math.min(Math.max(startLine, norm.end), totalLines);

  let startOffset = 0;
  for (let i = 0; i < startLine - 1; i++) startOffset += lines[i].length + 1;
  let endOffset = startOffset;
  for (let i = startLine - 1; i < endLine; i++) {
    endOffset += lines[i].length;
    if (i < endLine - 1) endOffset += 1;
  }
  return { startOffset, endOffset, startLine, endLine, totalLines, clamped };
}

function safeDecodeUri(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function dirnamePosix(relPath) {
  const slash = relPath.lastIndexOf("/");
  return slash >= 0 ? relPath.slice(0, slash) : "";
}

function basenamePosix(relPath) {
  const slash = relPath.lastIndexOf("/");
  return slash >= 0 ? relPath.slice(slash + 1) : relPath;
}

/**
 * Matches server/server.mjs `routeVault`: extra vaults prefix UI paths with `<id>/`;
 * primary-vault notes use bare relative paths.
 */
export function vaultContextForPath(uiPath, config) {
  const str = String(uiPath || "").normalize("NFC");
  const slash = str.indexOf("/");
  const head = slash >= 0 ? str.slice(0, slash) : str;
  const extras = extraVaultIds(config);
  const id = extras.find((v) => v.normalize("NFC") === head) ?? null;
  if (id) {
    return {
      vaultId: id,
      vaultPrefix: `${id}/`,
      relInVault: slash >= 0 ? str.slice(slash + 1) : "",
    };
  }
  return { vaultId: null, vaultPrefix: "", relInVault: str };
}

function normalizePosixSegments(baseDir, rawRel) {
  const isRootAbs = rawRel.startsWith("/");
  const stack = !isRootAbs && baseDir ? baseDir.split("/").filter(Boolean) : [];
  for (const part of rawRel.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return { ok: false, reason: "outside-vault" };
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  if (stack.length === 0) return { ok: false, reason: "invalid" };
  return { ok: true, rel: stack.join("/") };
}

function stripLeadingRelativePrefixes(decodedPath) {
  const parts = decodedPath.split("/");
  let i = 0;
  while (i < parts.length && (parts[i] === "" || parts[i] === "." || parts[i] === "..")) i++;
  return parts.slice(i).join("/");
}

/**
 * Resolves a Markdown link href relative to the active note's directory inside its vault.
 * Keeps extra vaults isolated and reuses `/api/config` rules (`excluded`, `noteExtensions`,
 * `assetExtensions`) so the client never duplicates vault configuration.
 */
export function resolveRelativeLink(rawHref, activeNotePath, config) {
  let trimmed = String(rawHref ?? "").trim();
  if (trimmed.length >= 2 && trimmed.startsWith("<") && trimmed.endsWith(">")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return { kind: "invalid", reason: "empty", attempted: "" };
  if (trimmed.includes("\0")) return { kind: "invalid", reason: "invalid-path", attempted: trimmed };
  if (trimmed.startsWith("#")) return { kind: "anchor", fragment: trimmed.slice(1) };

  const hashIdx = trimmed.indexOf("#");
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
  const noHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const qIdx = noHash.indexOf("?");
  const rawPath = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
  if (!rawPath) return { kind: "anchor", fragment };

  const lower = rawPath.toLowerCase();
  if (/^(javascript|vbscript|data|blob):/.test(lower)) {
    return { kind: "blocked", reason: "unsafe-scheme", attempted: trimmed };
  }
  if (/^(https?|mailto|tel):/.test(lower)) {
    return { kind: "external", href: trimmed };
  }
  if (rawPath.startsWith("//")) {
    return { kind: "external", href: `https:${trimmed}` };
  }
  if (lower.startsWith("file:")) {
    try {
      const u = new URL(rawPath);
      if (u.protocol !== "file:" || u.hostname) {
        return { kind: "blocked", reason: "outside-vault", attempted: trimmed };
      }
      const norm = normalizeOpenRequest({ absPath: safeDecodeUri(u.pathname).normalize("NFC"), lines: fragment }, config);
      if (!norm.ok) return { kind: "blocked", reason: norm.reason || "outside-vault", attempted: trimmed };
      const ctx = vaultContextForPath(norm.relPath, config);
      return {
        kind: "note",
        relPath: norm.relPath,
        vaultId: ctx.vaultId,
        vaultPrefix: ctx.vaultPrefix,
        rawRel: null,
        tailPath: basenamePosix(norm.relPath),
        lines: norm.lines,
        attempted: trimmed,
      };
    } catch {
      return { kind: "invalid", reason: "invalid-url", attempted: trimmed };
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) {
    return { kind: "blocked", reason: "unsupported-scheme", attempted: trimmed };
  }

  const decodedPath = safeDecodeUri(rawPath).normalize("NFC");
  if (!decodedPath || decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return { kind: "invalid", reason: "invalid-path", attempted: decodedPath || trimmed };
  }

  const ctx = vaultContextForPath(activeNotePath, config);
  const baseDir = dirnamePosix(ctx.relInVault);
  const resolved = normalizePosixSegments(baseDir, decodedPath);
  if (!resolved.ok) {
    return { kind: "blocked", reason: resolved.reason, attempted: decodedPath };
  }

  const excluded = new Set((config?.excluded || []).map((s) => String(s).normalize("NFC")));
  if (resolved.rel.split("/").some((seg) => excluded.has(seg))) {
    return { kind: "blocked", reason: "outside-vault", attempted: decodedPath };
  }

  const noteExts = new Set((config?.noteExtensions || [".md", ".markdown", ".txt"]).map((e) => e.toLowerCase()));
  const assetExts = new Set((config?.assetExtensions || []).map((e) => e.toLowerCase()));
  const ext = extOf(resolved.rel);
  const fullRelPath = `${ctx.vaultPrefix}${resolved.rel}`;

  if (noteExts.has(ext)) {
    return {
      kind: "note",
      relPath: fullRelPath,
      vaultId: ctx.vaultId,
      vaultPrefix: ctx.vaultPrefix,
      rawRel: decodedPath,
      tailPath: stripLeadingRelativePrefixes(decodedPath),
      lines: parseLineRange(fragment),
      attempted: decodedPath,
    };
  }
  if (assetExts.has(ext)) {
    return {
      kind: "asset",
      relPath: fullRelPath,
      url: `./api/asset?note=${encodeURIComponent(activeNotePath)}&ref=${encodeURIComponent(noHash)}`,
    };
  }
  return { kind: "unsupported", relPath: fullRelPath, ext, attempted: decodedPath };
}

/**
 * Dynamic fallback when a note link's exact relative path returns 404 (e.g. a file shifted
 * to another folder). Searches only within the same vault and never guesses silently:
 * returns exact-case/NFC, vault-root, suffix, or basename tier matches sorted deterministically.
 */
export function findNoteLinkCandidates(target, notes, config) {
  if (!target || target.kind !== "note" || !Array.isArray(notes) || !notes.length) return [];
  const sameVault = notes.filter((n) => n?.path && vaultContextForPath(n.path, config).vaultId === target.vaultId);
  if (!sameVault.length) return [];

  const fold = (s) => String(s || "").normalize("NFC").toLowerCase();
  const dedupAndSort = (arr) => {
    const seen = new Set();
    const out = [];
    for (const n of arr) {
      const key = n.path.normalize("NFC");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(n);
    }
    return out.sort((a, b) => (a.displayPath || a.path).localeCompare(b.displayPath || b.path, undefined, { sensitivity: "base" }));
  };

  // Tier 1: exact UI path (handles case or NFC/NFD normalization mismatch).
  const targetFold = fold(target.relPath);
  const exact = sameVault.filter((n) => fold(n.path) === targetFold);
  if (exact.length) return dedupAndSort(exact);

  // Tier 2: link written relative to the active vault's root instead of the note's directory.
  if (target.rawRel && !target.rawRel.split("/").includes("..")) {
    const cleanRootRel = target.rawRel.replace(/^(?:\.\/|\/)+/, "");
    if (cleanRootRel) {
      const rootFold = fold(`${target.vaultPrefix}${cleanRootRel}`);
      const rootMatches = sameVault.filter((n) => fold(n.path) === rootFold);
      if (rootMatches.length) return dedupAndSort(rootMatches);
    }
  }

  // Tier 3: relative subpath suffix (e.g. `Sub/Note.md` moved to `Archive/Sub/Note.md`).
  const tail = String(target.tailPath || "").normalize("NFC").replace(/^\/+/, "");
  if (tail && tail.includes("/")) {
    const suffix = `/${fold(tail)}`;
    const suffixMatches = sameVault.filter((n) => fold(n.path).endsWith(suffix));
    if (suffixMatches.length) return dedupAndSort(suffixMatches);
  }

  // Tier 4: unique or ambiguous basename match anywhere inside the same vault.
  const base = fold(basenamePosix(tail || target.relPath));
  if (!base) return [];
  const baseMatches = sameVault.filter((n) => fold(basenamePosix(n.path)) === base);
  return dedupAndSort(baseMatches);
}

/**
 * Builds a shareable/new-tab note URL preserving the current app mount path (`/` or `/notes/`).
 */
export function buildNoteUrl(relPath, lines = null, baseHref = "") {
  const u = new URL(baseHref);
  u.search = "";
  u.hash = "";
  u.searchParams.set("note", relPath);
  const lineParam = formatLineRange(lines);
  if (lineParam) u.searchParams.set("lines", lineParam);
  return u.toString();
}
