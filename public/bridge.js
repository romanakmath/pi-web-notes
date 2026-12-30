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
