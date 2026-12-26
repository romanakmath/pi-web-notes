/**
 * Pure smart-paste helpers shared by the browser (`public/app.js`) and server
 * (`server/url-title.mjs`). Mirrors fsnotes-toolkit's ⌘⇧V link-title logic
 * while leaving rich HTML→Markdown conversion to Vditor's own Lute pipeline.
 */

export const TITLE_CACHE_TTL_MS = 10 * 60 * 1000;

const BRAND_SUFFIX_RE = /\s*[-–|]\s*(?:YouTube|GitHub|Google|Wikipedia)$/;

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
};

export function stripZeroWidth(s) {
  return String(s || "").replace(/[\u200B\uFEFF]/g, "");
}

/**
 * Single-pass HTML entity decode so sequences like `&amp;lt;` decode once
 * to `&lt;` instead of `<`.
 */
export function decodeEntities(s) {
  return String(s || "").replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, body) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const cp = parseInt(body.slice(2), 16);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    if (body.startsWith("#")) {
      const cp = parseInt(body.slice(1), 10);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    const mapped = NAMED_ENTITIES[body.toLowerCase()];
    return mapped !== undefined ? mapped : match;
  });
}

function normalizeWhitespace(s) {
  return stripZeroWidth(s).replace(/\u00A0/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Clean a decoded page or link title: strip ZWSP, collapse whitespace, and
 * remove trailing site-brand suffixes (` - YouTube`, ` | GitHub`, etc.).
 * Callers decode HTML entities once before passing raw HTML text here.
 */
export function cleanTitle(raw) {
  const collapsed = normalizeWhitespace(raw);
  if (!collapsed) return "";
  const stripped = collapsed.replace(BRAND_SUFFIX_RE, "").trim();
  return stripped || collapsed;
}

export function isPlainHttpUrl(value) {
  const s = String(value || "").trim();
  if (!/^https?:\/\/\S+$/i.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function hostnameFromUrl(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return String(rawUrl || "").replace(/^https?:\/\/(?:www\.)?/i, "").split(/[/?#\s]/)[0] || String(rawUrl || "");
  }
}

function urlsMatch(a, b) {
  if (a === b) return true;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

function acceptCandidateTitle(raw, url) {
  const t = cleanTitle(raw);
  if (!t || t === url || /^https?:\/\//i.test(t) || urlsMatch(t, url)) return null;
  return t;
}

/**
 * Extract a single plain http(s) URL from clipboard payload, preferring
 * `text/plain` when it is strictly one URL, then `text/uri-list` when `text`
 * is empty or repeats that same URL.
 */
export function extractSingleUrl({ text = "", uriList = "" } = {}) {
  const trimmedText = String(text || "").trim();
  if (trimmedText) {
    return isPlainHttpUrl(trimmedText) ? trimmedText : null;
  }
  const uriLines = String(uriList || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (uriLines.length === 1 && isPlainHttpUrl(uriLines[0])) {
    return uriLines[0];
  }
  return null;
}

function extractSingleAnchorFromHtmlFallback(html) {
  const cleaned = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(meta|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(meta|link)\b[^>]*\/?>/gi, "");
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const matches = [...cleaned.matchAll(anchorRe)];
  if (matches.length !== 1) return null;

  const [full, attrs, inner] = matches[0];
  const outside = cleaned.replace(full, "").replace(/<[^>]*>/g, "");
  if (normalizeWhitespace(outside) !== "") return null;

  const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
  const rawHref = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "") : "";
  const href = decodeEntities(rawHref).trim();
  const label = decodeEntities(inner.replace(/<[^>]*>/g, ""));
  return { href, label };
}

/**
 * Zero-network title extraction when the clipboard HTML is a single anchor
 * matching `url` (e.g. browser "Copy Link Address").
 */
export function extractInstantTitle(html, url) {
  if (!html || typeof html !== "string" || !url) return null;

  if (typeof globalThis.DOMParser === "function") {
    try {
      const doc = new globalThis.DOMParser().parseFromString(html, "text/html");
      const anchors = doc.body ? doc.body.querySelectorAll("a[href]") : [];
      if (anchors.length !== 1) return null;
      const anchor = anchors[0];
      const bodyText = normalizeWhitespace(doc.body.textContent || "");
      const anchorText = normalizeWhitespace(anchor.textContent || "");
      if (!anchorText || bodyText !== anchorText) return null;
      const href = (anchor.getAttribute("href") || "").trim();
      if (!href || !urlsMatch(href, url)) return null;
      return acceptCandidateTitle(anchorText, url);
    } catch {
      return null;
    }
  }

  const parsed = extractSingleAnchorFromHtmlFallback(html);
  if (!parsed || !parsed.href || !urlsMatch(parsed.href, url)) return null;
  return acceptCandidateTitle(parsed.label, url);
}

/**
 * Extract and clean `<title>...</title>` from an HTML document chunk.
 */
export function extractHtmlTitle(html) {
  if (!html || typeof html !== "string") return "";
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return "";
  return cleanTitle(decodeEntities(match[1]));
}

function needsAngleBrackets(url) {
  if (/[\s<>]/.test(url)) return true;
  let depth = 0;
  for (const ch of url) {
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

/**
 * Format `[title](url)` cleanly: escape brackets in the label and angle-wrap
 * URLs containing whitespace, angle brackets, or unbalanced parentheses.
 */
export function formatMarkdownLink(title, url) {
  const cleanUrl = String(url || "").trim();
  const label = normalizeWhitespace(title) || hostnameFromUrl(cleanUrl);
  const escapedLabel = label.replace(/\[/g, "\\[").replace(/\]/g, "\\]");
  const dest = needsAngleBrackets(cleanUrl) ? `<${cleanUrl}>` : cleanUrl;
  return `[${escapedLabel}](${dest})`;
}

/**
 * Wrap non-URL editor selections as `[selection](url)` instead of replacing
 * the user's selected label with a fetched page title.
 */
export function shouldWrapSelection(selectionText) {
  const trimmed = String(selectionText || "").trim();
  return Boolean(trimmed) && !isPlainHttpUrl(trimmed);
}

export function createTitleCache({ ttlMs = TITLE_CACHE_TTL_MS, maxEntries = 500 } = {}) {
  const map = new Map();
  return {
    get(url, now = Date.now()) {
      const entry = map.get(url);
      if (!entry) return null;
      if (now - entry.at >= ttlMs) {
        map.delete(url);
        return null;
      }
      // Refresh insertion order for simple LRU eviction.
      map.delete(url);
      map.set(url, entry);
      return entry.title;
    },
    set(url, title, now = Date.now()) {
      if (!url || !title) return;
      map.delete(url);
      map.set(url, { title, at: now });
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
    },
    get size() {
      return map.size;
    },
  };
}
