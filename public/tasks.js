/**
 * Pure GFM task-list helpers shared between server and browser.
 *
 * Locates task items (and their indented sub-blocks) in Markdown with the same
 * rules Lute/Vditor use to render `li.vditor-task`, so the browser can map the
 * list item under the caret onto a Markdown line, and moves completed tasks
 * into an archive note that lives next to the source note.
 */
import { splitLinesKeepEnds, frontmatterEndLine, removeSectionsLines } from "./inquiry.js";

export const ARCHIVE_FILENAME = "Archived tasks.md";
export const ARCHIVE_TITLE = "# Archived tasks";

const FENCE_RE = /^\s*(```+|~~~+)/;
// indent | list marker | checkbox state; a space (or EOL) after "]" is required by CommonMark.
const TASK_RE = /^(\s*)([-*+]|\d+[.)])\s+\[([ xX])\](?:\s|$)/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/;

function bare(line) {
  return line.replace(/\n$/, "");
}

function indentWidth(line) {
  const m = /^[\t ]*/.exec(line);
  let w = 0;
  for (const ch of m[0]) w += ch === "\t" ? 4 - (w % 4) : 1;
  return w;
}

/**
 * All task list items in document order, each spanning its task line plus the
 * indented sub-block beneath it (continuation paragraphs, tables, images and
 * nested list items). Mirrors Lute: fenced code is skipped, and a task indented
 * four or more spaces only counts when the preceding non-blank line is a list
 * item or an indented continuation (otherwise Lute renders it as a code block).
 */
export function findTasks(text) {
  const lines = splitLinesKeepEnds(String(text || "").replace(/\r\n/g, "\n"));
  const tasks = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let listContext = false;

  for (let i = frontmatterEndLine(lines); i < lines.length; i++) {
    const line = bare(lines[i]);
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      // An indented fence belongs to a list item; a top-level fence starts a new block.
      listContext = indentWidth(line) > 0;
      continue;
    }
    if (inFence) continue;

    const m = TASK_RE.exec(line);
    if (m) {
      const markerIndent = indentWidth(line);
      if (markerIndent < 4 || listContext) {
        tasks.push({
          index: tasks.length,
          startLine: i,
          endLine: i + 1,
          markerIndent,
          marker: m[2],
          state: m[3] === " " ? "open" : "done",
          raw: line,
          text: line.slice(m[0].length),
        });
      }
    }
    if (line.trim() !== "") {
      listContext = LIST_ITEM_RE.test(line) || /^\s/.test(line);
    }
  }

  for (const t of tasks) t.endLine = subBlockEnd(lines, t.startLine, t.markerIndent);
  return tasks;
}

function subBlockEnd(lines, start, markerIndent) {
  let end = start + 1;
  let j = start + 1;
  while (j < lines.length) {
    const line = bare(lines[j]);
    if (line.trim() === "") {
      let k = j;
      while (k < lines.length && bare(lines[k]).trim() === "") k++;
      if (k < lines.length && indentWidth(bare(lines[k])) > markerIndent) {
        end = k + 1;
        j = k + 1;
        continue;
      }
      break;
    }
    if (indentWidth(line) > markerIndent) {
      end = j + 1;
      j++;
      continue;
    }
    break;
  }
  return end;
}

/**
 * Picks the blocks to archive. With `all`, every completed task not already
 * covered by a completed parent's sub-block. Otherwise the innermost block
 * containing `line` (the caret may sit on the task or on one of its indented
 * continuation lines), which must be completed.
 */
export function findTaskBlocks(text, { all = false, line = null } = {}) {
  const tasks = findTasks(text);
  if (all) {
    const blocks = [];
    let coveredUntil = -1;
    for (const t of tasks) {
      if (t.state !== "done" || t.startLine < coveredUntil) continue;
      blocks.push(t);
      coveredUntil = t.endLine;
    }
    return { ok: true, tasks, blocks };
  }
  if (!Number.isInteger(line) || line < 0) {
    return { ok: false, status: 400, error: "line is required", tasks, blocks: [] };
  }
  let hit = null;
  for (const t of tasks) {
    if (t.startLine <= line && line < t.endLine) hit = t;
  }
  if (!hit) return { ok: false, status: 400, error: "cursor is not on a task", tasks, blocks: [] };
  if (hit.state !== "done") return { ok: false, status: 400, error: "task is not completed", tasks, blocks: [] };
  return { ok: true, tasks, blocks: [hit] };
}

export function removeTaskBlocks(text, blocks) {
  return removeSectionsLines(
    text,
    blocks.map((b) => ({ startLine: b.startLine, endLine: b.endLine })),
  );
}

/** Block text dedented to the task's own marker column so nested items never become code blocks. */
export function blockText(text, block) {
  const lines = splitLinesKeepEnds(String(text || "").replace(/\r\n/g, "\n"));
  const strip = new RegExp(`^[\\t ]{0,${block.markerIndent}}`);
  return lines
    .slice(block.startLine, block.endLine)
    .map((l) => bare(l).replace(strip, ""))
    .join("\n");
}

/** Existing archive content plus one new batch (a blank line separates batches). */
export function appendToArchive(archiveContent, text, blocks) {
  const existing = typeof archiveContent === "string" ? archiveContent.replace(/\r\n/g, "\n") : `${ARCHIVE_TITLE}\n\n`;
  const head = existing.replace(/\s+$/, "") || ARCHIVE_TITLE;
  const batch = blocks.map((b) => blockText(text, b)).join("\n");
  return `${head ? `${head}\n\n` : ""}${batch}\n`;
}

export function archivePathFor(notePath) {
  const slash = notePath.lastIndexOf("/");
  return slash >= 0 ? notePath.slice(0, slash + 1) + ARCHIVE_FILENAME : ARCHIVE_FILENAME;
}

// ---------------- caret verification (browser side) ----------------

/**
 * Plain-text form of a task title: link destinations, image syntax, escapes,
 * emphasis and inline-code markers removed, so it can be compared with the
 * rendered text Vditor shows for the list item in both IR and WYSIWYG modes.
 */
export function taskTitlePlainText(title) {
  return String(title || "")
    .replace(/!\[((?:\\.|[^\]\\])*)\]\([^)]*\)/g, "")
    .replace(/\[((?:\\.|[^\]\\])*)\]\([^)]*\)/g, "$1")
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\\(.)/g, "$1")
    .replace(/(\*\*|__|\*|_|~~|`+)/g, "")
    .trim();
}

export function comparableText(s) {
  return String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** DOM text of a task item may legitimately differ at the tail; compare a generous prefix. */
export function taskTextMatches(title, domText) {
  const a = comparableText(taskTitlePlainText(title));
  const b = comparableText(domText);
  if (a.length === 0 || b.length === 0) return a.length === b.length;
  const k = Math.min(a.length, b.length, 24);
  return a.slice(0, k) === b.slice(0, k);
}
