import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedParentOrigins,
  formatLineRange,
  lineRangeToOffsets,
  newNotePromptLabel,
  normalizeOpenRequest,
  parseLineRange,
  primaryRootLabel,
  renameNotePromptLabel,
  selectInnermostLineMatches,
} from "../public/bridge.js";

const cfg = {
  vaultRoot: "/Users/roman/Notes",
  excluded: [".git", "pi-web-conversations", ".trash", ".DS_Store"],
  noteExtensions: [".md", ".markdown", ".txt"],
  parentOrigins: ["http://127.0.0.1:30141", "http://localhost:30141"],
  inquiry: { piWebUrl: "http://127.0.0.1:30141" },
};

test("parseLineRange & formatLineRange", () => {
  assert.deepEqual(parseLineRange("L13"), { start: 13, end: 13 });
  assert.deepEqual(parseLineRange("L13-L16"), { start: 13, end: 16 });
  assert.deepEqual(parseLineRange("13-16"), { start: 13, end: 16 });
  assert.deepEqual(parseLineRange("l5-2"), { start: 5, end: 5 });
  assert.deepEqual(parseLineRange({ start: 7, end: 9 }), { start: 7, end: 9 });
  assert.equal(parseLineRange("0"), null);
  assert.equal(parseLineRange("abc"), null);
  assert.equal(formatLineRange({ start: 13, end: 13 }), "13");
  assert.equal(formatLineRange({ start: 13, end: 16 }), "13-16");
});

test("allowedParentOrigins includes self and configured parent origins only", () => {
  const s = allowedParentOrigins(cfg, "http://127.0.0.1:30142");
  assert.ok(s.has("http://127.0.0.1:30142"));
  assert.ok(s.has("http://127.0.0.1:30141"));
  assert.ok(s.has("http://localhost:30141"));
  assert.ok(!s.has("https://evil.example"));
});

test("normalizeOpenRequest validates vault bounds, excluded dirs, and extensions", () => {
  assert.deepEqual(normalizeOpenRequest({ relPath: "World-perspectives/Digital tools.md", lines: "L42-L83" }, cfg), {
    ok: true,
    relPath: "World-perspectives/Digital tools.md",
    lines: { start: 42, end: 83 },
  });
  assert.deepEqual(normalizeOpenRequest({ absPath: "/Users/roman/Notes/World-perspectives/A.md", lines: "7" }, cfg), {
    ok: true,
    relPath: "World-perspectives/A.md",
    lines: { start: 7, end: 7 },
  });
  assert.equal(normalizeOpenRequest({ absPath: "/Users/roman/Dropbox/Code/AGENTS.md" }, cfg).reason, "outside-vault");
  assert.equal(normalizeOpenRequest({ relPath: "pi-web-conversations/thread.md" }, cfg).reason, "outside-vault");
  assert.equal(normalizeOpenRequest({ relPath: "World-perspectives/file.pdf" }, cfg).reason, "outside-vault");
  assert.equal(normalizeOpenRequest({ relPath: "../secret.md" }, cfg).reason, "invalid");
  assert.equal(normalizeOpenRequest({ relPath: "a\\b.md" }, cfg).reason, "invalid");
});

test("selectInnermostLineMatches picks minimal exact covering DOM nodes", () => {
  // ul(13..15) -> li1(13..14) -> ul2(14..14) -> li2(14..14); li3(15..15)
  const nodes = [
    { index: 0, parentIndex: -1, start: 13, end: 15 }, // ul
    { index: 1, parentIndex: 0, start: 13, end: 14 },  // li1
    { index: 2, parentIndex: 1, start: 14, end: 14 },  // ul2
    { index: 3, parentIndex: 2, start: 14, end: 14 },  // li2
    { index: 4, parentIndex: 0, start: 15, end: 15 },  // li3
  ];
  // Only nested line 14 -> picks li2.
  assert.deepEqual(selectInnermostLineMatches(nodes, { start: 14, end: 14 }), [3]);
  // Only parent line 13 -> picks li1 (no child covers 13).
  assert.deepEqual(selectInnermostLineMatches(nodes, { start: 13, end: 13 }), [1]);
  // Whole list 13..15 -> descends ul into li1 (covers 13 & 14) + li3 (covers 15), no double-highlight of li2.
  assert.deepEqual(selectInnermostLineMatches(nodes, { start: 13, end: 15 }), [1, 4]);
  // Table with uncovered delimiter row 32.
  const table = [
    { index: 10, parentIndex: -1, start: 31, end: 34 },
    { index: 11, parentIndex: 10, start: 31, end: 31 },
    { index: 12, parentIndex: 10, start: 33, end: 33 },
    { index: 13, parentIndex: 10, start: 34, end: 34 },
  ];
  assert.deepEqual(selectInnermostLineMatches(table, { start: 31, end: 31 }), [11]);
  assert.deepEqual(selectInnermostLineMatches(table, { start: 32, end: 32 }), [10]);
  assert.deepEqual(selectInnermostLineMatches(table, { start: 33, end: 34 }), [12, 13]);
});

test("lineRangeToOffsets computes exact offsets and clamps past EOF", () => {
  const txt = "alpha\nbeta\ngamma";
  assert.deepEqual(lineRangeToOffsets(txt, { start: 2, end: 2 }), {
    startOffset: 6,
    endOffset: 10,
    startLine: 2,
    endLine: 2,
    totalLines: 3,
    clamped: false,
  });
  assert.deepEqual(lineRangeToOffsets(txt, { start: 1, end: 2 }), {
    startOffset: 0,
    endOffset: 10,
    startLine: 1,
    endLine: 2,
    totalLines: 3,
    clamped: false,
  });
  assert.equal(lineRangeToOffsets(txt, { start: 99, end: 100 }).clamped, true);
  assert.equal(lineRangeToOffsets(txt, { start: 99, end: 100 }).startLine, 3);
});

test("normalizeOpenRequest maps absPath in extra vault roots to prefixed relPath", () => {
  const multiCfg = {
    ...cfg,
    roots: [
      { id: null, root: "/Users/roman/Notes" },
      { id: "philosophical-movements", root: "/Users/roman/Dropbox/Code/philosophical-movements" },
    ],
  };
  const primary = normalizeOpenRequest({ absPath: "/Users/roman/Notes/20 - Areas/AI tools.md" }, multiCfg);
  assert.equal(primary.ok, true);
  assert.equal(primary.relPath, "20 - Areas/AI tools.md");

  const extra = normalizeOpenRequest({ absPath: "/Users/roman/Dropbox/Code/philosophical-movements/Overview_Philosophy.md" }, multiCfg);
  assert.equal(extra.ok, true);
  assert.equal(extra.relPath, "philosophical-movements/Overview_Philosophy.md");

  const outside = normalizeOpenRequest({ absPath: "/Users/roman/Elsewhere/x.md" }, multiCfg);
  assert.equal(outside.ok, false);
  assert.equal(outside.reason, "outside-vault");

  // Legacy config without roots still works via vaultRoot.
  const legacy = normalizeOpenRequest({ absPath: "/Users/roman/Notes/a.md" }, cfg);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.relPath, "a.md");
});

test("prompt label helpers reflect displayRoot and active vault accurately", () => {
  const singleCfg = { vaultRoot: "/srv/my-notes", displayRoot: "/srv/my-notes", roots: [{ id: null, root: "/srv/my-notes" }] };
  assert.equal(primaryRootLabel(singleCfg), "/srv/my-notes");
  assert.equal(newNotePromptLabel(singleCfg), "New note path (relative to /srv/my-notes):");
  assert.equal(newNotePromptLabel(singleCfg, { compact: true }), "New note path (/srv/my-notes):");
  assert.equal(renameNotePromptLabel(singleCfg, "World-perspectives/A.md"), "Rename / move inside /srv/my-notes:");

  const multiCfg = {
    vaultRoot: "/Users/roman/Notes",
    displayRoot: "~/Notes",
    roots: [
      { id: null, root: "/Users/roman/Notes" },
      { id: "My Notes, Bücher", root: "/Users/roman/Dropbox/Code/My Notes, Bücher" },
    ],
  };
  assert.equal(newNotePromptLabel(multiCfg), "New note path (bare = ~/Notes, or folder prefix like My Notes, Bücher/):");
  assert.equal(newNotePromptLabel(multiCfg, { compact: true }), "New note path (~/Notes, or My Notes, Bücher/…):");
  assert.equal(
    renameNotePromptLabel(multiCfg, `${"My Notes, Bücher".normalize("NFD")}/Hello.md`),
    "Rename / move inside My Notes, Bücher (keep My Notes, Bücher/ prefix):",
  );
  assert.equal(renameNotePromptLabel(multiCfg, "World-perspectives/A.md"), "Rename / move inside ~/Notes:");
});
