/**
 * Pure ESM inquiry parser and model registry shared between server and browser.
 * Ports mdLM's inquiry rules to pi-web-notes, using #llm_prompt instead of #llm_to_ask.
 */

export const DEFAULT_TRIGGER_TAG = "llm_prompt";
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

export const DEFAULT_MODEL_SPECS = [
  { tag: "glm5_4", provider: "zai", model: "glm-5.4", thinking: "max", allowedThinking: ["low", "high", "max"] },
  { tag: "glm5_3flash", provider: "zai", model: "glm-5.3-flash", thinking: "max", allowedThinking: ["low", "high", "max"] },
  { tag: "glm5_3", provider: "zai", model: "glm-5.3", thinking: "max", allowedThinking: ["low", "high", "max"] },
  { tag: "grok47", provider: "xai", model: "grok-4.7", thinking: "high", allowedThinking: ["low", "medium", "high", "xhigh"] },
  { tag: "grok4_7", provider: "xai", model: "grok-4.7", thinking: "high", allowedThinking: ["low", "medium", "high", "xhigh"] },
  { tag: "gemini4hydrogen", provider: "meridian-agy", model: "gemini-4-hydrogen", thinking: "xhigh", allowedThinking: ["low", "medium", "high", "xhigh"] },
  { tag: "gemini4carbon", provider: "meridian-agy", model: "gemini-4-carbon", thinking: "high", allowedThinking: ["low", "medium", "high"] },
  { tag: "gemini4neon", provider: "meridian-agy", model: "gemini-4-neon", thinking: "high", allowedThinking: ["low", "medium", "high", "xhigh"] },
  { tag: "helium", provider: "meridian-agy", model: "gemini-helium", thinking: "xhigh", allowedThinking: ["xhigh"] },
  { tag: "qwen3_8max", provider: "qwen", model: "qwen3.8-max", thinking: "max", allowedThinking: ["high", "xhigh", "max"] },
  { tag: "qwen38max", provider: "qwen", model: "qwen3.8-max", thinking: "max", allowedThinking: ["high", "xhigh", "max"] },
];

const HEADING_RE = /^(#{1,6})\s+(.*?)\s*$/;
const FENCE_RE = /^\s*(```+|~~~+)/;
const HASHTAG_RE = /(?:(?<=^)|(?<=\s))#([A-Za-z0-9_/-]+)(?=$|\s)/g;
const FULL_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const UUID_PREFIX_RE = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{1,4}(?:-[0-9a-fA-F]{1,4}(?:-[0-9a-fA-F]{1,4}(?:-[0-9a-fA-F]{1,12})?)?)?)?$/;
const HEX_PREFIX_RE = /^[0-9a-fA-F]{8,}$/;
const SHORT_UUID_PREFIX_RE = /^[0-9a-fA-F]{1,7}(?:-[0-9a-fA-F]{1,4})+$/;
const SHORT_HEX_MIXED_RE = /^(?=.*[0-9])(?=.*[a-fA-F])[0-9a-fA-F]{5,7}$/;
const DATE_LIKE_RE = /^\d{4}-\d{2}-\d{2}$/;

const EFFORT_SET = new Set(EFFORT_LEVELS);

export function classifySessionRef(tag) {
  const cleaned = String(tag || "").replace(/^#/, "").trim();
  if (!cleaned || DATE_LIKE_RE.test(cleaned)) return null;
  if (FULL_UUID_RE.test(cleaned)) return { kind: "valid", value: cleaned.toLowerCase() };
  if (UUID_PREFIX_RE.test(cleaned) || HEX_PREFIX_RE.test(cleaned)) {
    return /\d/.test(cleaned) ? { kind: "valid", value: cleaned.toLowerCase() } : null;
  }
  if ((SHORT_UUID_PREFIX_RE.test(cleaned) || SHORT_HEX_MIXED_RE.test(cleaned)) && /\d/.test(cleaned)) {
    return { kind: "short", value: cleaned.toLowerCase() };
  }
  return null;
}

export function sessionIdMatchesRef(sessionId, ref) {
  const sid = String(sessionId || "").toLowerCase().trim();
  const needle = String(ref || "").replace(/^#/, "").toLowerCase().trim();
  if (needle.replace(/-/g, "").length < 8) return false;
  if (needle.includes("-")) return sid.startsWith(needle);
  return sid.startsWith(needle) || sid.replace(/-/g, "").startsWith(needle);
}

export function normalizeSessionName(name) {
  return String(name || "").replace(/[\r\n]+/g, " ").trim();
}

export function normalizeHeadingForCompare(raw) {
  return String(raw || "")
    .replace(/[\u200b\ufeff]/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

export function extractHashtags(text) {
  const tags = [];
  for (const m of String(text || "").matchAll(HASHTAG_RE)) {
    tags.push(m[1]);
  }
  return tags;
}

export function stripHashtags(text, onlyTags = null) {
  const filter = onlyTags ? new Set([...onlyTags].map((t) => String(t).replace(/^#/, "").toLowerCase())) : null;
  const cleaned = String(text || "").replace(HASHTAG_RE, (full, tagName) => {
    if (!filter || filter.has(tagName.toLowerCase())) return "";
    return full;
  });
  return cleaned.replace(/[ \t]{2,}/g, " ").trim();
}

export function splitLinesKeepEnds(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  if (!normalized) return [];
  const parts = normalized.split("\n");
  const lines = [];
  for (let i = 0; i < parts.length - 1; i++) lines.push(`${parts[i]}\n`);
  if (parts[parts.length - 1] !== "") lines.push(parts[parts.length - 1]);
  return lines;
}

export function frontmatterEndLine(lines) {
  if (lines.length < 3) return 0;
  if (lines[0].replace(/\n$/, "") !== "---") return 0;
  let sawField = false;
  for (let i = 1; i < lines.length; i++) {
    const bare = lines[i].replace(/\n$/, "");
    if (bare === "---" || bare === "...") return sawField ? i + 1 : 0;
    if (!bare.trim() || /^\s*#/.test(bare) || /^\s+/.test(bare)) continue;
    if (/^[A-Za-z0-9_.-]+:(\s|$)/.test(bare)) {
      sawField = true;
      continue;
    }
    return 0;
  }
  return 0;
}

export function findHeadings(text) {
  const lines = splitLinesKeepEnds(text);
  const startAt = frontmatterEndLine(lines);
  const raw = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let idx = startAt; idx < lines.length; idx++) {
    const stripped = lines[idx].replace(/\n$/, "");
    const fenceMatch = FENCE_RE.exec(stripped);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;

    const m = HEADING_RE.exec(stripped);
    if (m) {
      raw.push({
        startLine: idx,
        level: m[1].length,
        rawTitle: m[2],
        rawHeading: stripped,
      });
    }
  }

  return raw.map((h, i) => ({
    index: i,
    startLine: h.startLine,
    endLine: i + 1 < raw.length ? raw[i + 1].startLine : lines.length,
    level: h.level,
    rawTitle: h.rawTitle,
    rawHeading: h.rawHeading,
  }));
}

export function findHeadingIndexAtLine(text, lineIdx) {
  const headings = findHeadings(text);
  let match = -1;
  for (const h of headings) {
    if (h.startLine > lineIdx) break;
    match = h.index;
  }
  return match;
}

export function lookupModelSpec(tag, models = DEFAULT_MODEL_SPECS) {
  const key = String(tag || "").replace(/^#/, "").trim().toLowerCase();
  return models.find((spec) => spec.tag.toLowerCase() === key) || null;
}

function parseHeadingTask(target, lines, { triggerTag = DEFAULT_TRIGGER_TAG, models = DEFAULT_MODEL_SPECS } = {}) {
  const triggerLower = String(triggerTag || DEFAULT_TRIGGER_TAG).replace(/^#/, "").toLowerCase();
  const tags = extractHashtags(target.rawTitle);
  if (!tags.some((t) => t.toLowerCase() === triggerLower)) {
    return {
      ok: false,
      status: 400,
      error: `section has no #${triggerLower}: ${target.rawHeading}`,
    };
  }

  const matchedById = new Map();
  const effortTags = [];
  const validRefs = [];
  const shortRefs = [];
  const otherTags = [];

  for (const tag of tags) {
    const lower = tag.toLowerCase();
    if (lower === triggerLower) continue;
    const spec = lookupModelSpec(tag, models);
    if (spec) {
      const id = `${spec.provider}/${spec.model}`;
      if (!matchedById.has(id)) matchedById.set(id, spec);
    } else if (EFFORT_SET.has(lower)) {
      if (!effortTags.includes(lower)) effortTags.push(lower);
    } else {
      const classified = classifySessionRef(tag);
      if (classified?.kind === "valid") {
        if (!validRefs.includes(classified.value)) validRefs.push(classified.value);
      } else if (classified?.kind === "short") {
        if (!shortRefs.includes(classified.value)) shortRefs.push(classified.value);
      } else {
        otherTags.push(tag);
      }
    }
  }

  if (shortRefs.length > 0) {
    return {
      ok: false,
      status: 400,
      error: `session id prefix too short (need at least 8 hex characters): #${shortRefs[0]}`,
    };
  }
  if (validRefs.length > 1) {
    return {
      ok: false,
      status: 400,
      error: `multiple session id tags (${validRefs.map((r) => `#${r}`).join(", ")})`,
    };
  }

  const targetSessionId = validRefs[0] || null;
  const matchedModels = [...matchedById.values()];
  if (matchedModels.length === 0 && !targetSessionId) {
    return {
      ok: false,
      status: 400,
      error: "missing model tag (e.g. #glm5_4, #glm5_3flash, #gemini4hydrogen, #helium, #grok4_7)",
    };
  }
  if (matchedModels.length > 1) {
    return {
      ok: false,
      status: 400,
      error: `multiple model tags (${matchedModels.map((m) => `#${m.tag}`).join(", ")})`,
    };
  }
  if (effortTags.length > 1) {
    return {
      ok: false,
      status: 400,
      error: `multiple effort tags (${effortTags.map((t) => `#${t}`).join(", ")})`,
    };
  }
  if (matchedModels.length === 0 && effortTags.length > 0) {
    return {
      ok: false,
      status: 400,
      error: "effort tag requires a model tag on follow-up",
    };
  }

  const spec = matchedModels[0] || null;
  const effortOverride = effortTags[0] || null;
  let thinking = spec ? spec.thinking : null;
  let ignoredEffort = null;
  if (spec && effortOverride) {
    if (Array.isArray(spec.allowedThinking) && !spec.allowedThinking.includes(effortOverride)) {
      ignoredEffort = effortOverride;
    } else {
      thinking = effortOverride;
    }
  }

  const cleanTitle = stripHashtags(target.rawTitle);
  const bodyRaw = lines.slice(target.startLine + 1, target.endLine).join("");
  const bodyClean = bodyRaw.replace(/^\n+|\n+$/g, "");

  if (!cleanTitle && !bodyClean.trim()) {
    return {
      ok: false,
      status: 400,
      error: "empty heading title and empty body",
    };
  }

  const effectiveTitle = cleanTitle || "Untitled inquiry";
  const promptText = bodyClean.trim() ? bodyClean : effectiveTitle;

  return {
    ok: true,
    task: {
      headingIndex: target.index,
      level: target.level,
      startLine: target.startLine,
      endLine: target.endLine,
      rawHeading: target.rawHeading,
      title: effectiveTitle,
      sessionName: normalizeSessionName(effectiveTitle),
      promptBody: bodyClean,
      promptText,
      targetSessionId,
      isFollowup: Boolean(targetSessionId),
      tag: spec ? spec.tag : null,
      provider: spec ? spec.provider : null,
      model: spec ? spec.model : null,
      thinking,
      defaultThinking: spec ? spec.thinking : null,
      effortOverride,
      ignoredEffort,
      otherTags,
    },
  };
}

export function scanInquiries(text, { triggerTag = DEFAULT_TRIGGER_TAG, models = DEFAULT_MODEL_SPECS } = {}) {
  const lines = splitLinesKeepEnds(text);
  const headings = findHeadings(text);
  const triggerLower = String(triggerTag || DEFAULT_TRIGGER_TAG).replace(/^#/, "").toLowerCase();
  const tasks = [];
  const issues = [];

  for (const h of headings) {
    const tags = extractHashtags(h.rawTitle);
    if (!tags.some((t) => t.toLowerCase() === triggerLower)) continue;
    const parsed = parseHeadingTask(h, lines, { triggerTag, models });
    if (parsed.ok) {
      tasks.push(parsed.task);
    } else {
      issues.push({
        headingIndex: h.index,
        lineNumber: h.startLine + 1,
        rawHeading: h.rawHeading,
        error: parsed.error,
      });
    }
  }
  return { tasks, issues };
}

export function parseInquiryAt(
  text,
  {
    headingIndex = null,
    expectedHeading = null,
    triggerTag = DEFAULT_TRIGGER_TAG,
    models = DEFAULT_MODEL_SPECS,
  } = {},
) {
  const lines = splitLinesKeepEnds(text);
  const headings = findHeadings(text);
  const hasExpected = typeof expectedHeading === "string" && expectedHeading.trim() !== "";
  const normExpected = hasExpected ? normalizeHeadingForCompare(expectedHeading) : null;

  let target = null;
  if (Number.isInteger(headingIndex) && headingIndex >= 0 && headingIndex < headings.length) {
    const candidate = headings[headingIndex];
    if (normExpected !== null && normalizeHeadingForCompare(candidate.rawHeading) !== normExpected) {
      return {
        ok: false,
        status: 409,
        error: "heading changed before send — retry inside the heading",
      };
    }
    target = candidate;
  } else if (normExpected !== null) {
    const matches = headings.filter((h) => normalizeHeadingForCompare(h.rawHeading) === normExpected);
    if (matches.length === 1) {
      target = matches[0];
    } else if (matches.length > 1) {
      return {
        ok: false,
        status: 409,
        error: "multiple sections share this heading — could not identify which one",
      };
    }
  }

  if (!target) {
    return {
      ok: false,
      status: 400,
      error: "cursor is not inside a heading section",
    };
  }

  return parseHeadingTask(target, lines, { triggerTag, models });
}

export function removeSectionsLines(text, spans) {
  if (!Array.isArray(spans) || spans.length === 0) {
    return String(text || "").replace(/\r\n/g, "\n");
  }
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const hadTrailingNewline = normalized.endsWith("\n");
  const lines = splitLinesKeepEnds(normalized);
  const removeIndices = new Set();
  for (const s of spans) {
    for (let i = s.startLine; i < s.endLine; i++) removeIndices.add(i);
  }
  const remaining = [];
  for (let i = 0; i < lines.length; i++) {
    if (!removeIndices.has(i)) remaining.push(lines[i]);
  }
  let updated = remaining.join("").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "");
  if (hadTrailingNewline && updated) updated += "\n";
  return updated;
}

export function removeSectionLines(text, startLine, endLine) {
  return removeSectionsLines(text, [{ startLine, endLine }]);
}
