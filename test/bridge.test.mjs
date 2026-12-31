import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedParentOrigins,
  buildNoteUrl,
  findNoteLinkCandidates,
  formatLineRange,
  lineRangeToOffsets,
  newNotePromptLabel,
  normalizeOpenRequest,
  parseLineRange,
  primaryRootLabel,
  renameNotePromptLabel,
  resolveRelativeLink,
  selectInnermostLineMatches,
  vaultContextForPath,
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

test("resolveRelativeLink handles encoded paths, line fragments, assets, schemes, and vault boundaries", () => {
  const linkCfg = {
    vaultRoot: "/Users/roman/Notes",
    roots: [
      { id: null, root: "/Users/roman/Notes" },
      { id: "extra", root: "/Users/roman/Dropbox/Code/extra" },
    ],
    excluded: [".git", "pi-web-conversations", ".trash", ".DS_Store"],
    noteExtensions: [".md", ".markdown", ".txt"],
    assetExtensions: [".png", ".pdf"],
  };

  // Percent-encoded comma & space + line range fragment (exact World-perspectives case).
  assert.deepEqual(
    resolveRelativeLink("Organization%2C%20goals.md#L56-L60", "World-perspectives/Content creator strategy.md", linkCfg),
    {
      kind: "note",
      relPath: "World-perspectives/Organization, goals.md",
      vaultId: null,
      vaultPrefix: "",
      rawRel: "Organization, goals.md",
      tailPath: "Organization, goals.md",
      lines: { start: 56, end: 60 },
      attempted: "Organization, goals.md",
    },
  );

  // Relative parent inside primary vault stays valid for dynamic fallback.
  const parentLink = resolveRelativeLink("../Archived%20tasks.md", "World-perspectives/Plan.md", linkCfg);
  assert.equal(parentLink.kind, "note");
  assert.equal(parentLink.relPath, "Archived tasks.md");
  assert.equal(parentLink.tailPath, "Archived tasks.md");

  // Traversal above primary vault or out of an extra vault is blocked.
  assert.equal(resolveRelativeLink("../../secret.md", "World-perspectives/Plan.md", linkCfg).kind, "blocked");
  assert.equal(resolveRelativeLink("../secret.md", "extra/Note.md", linkCfg).kind, "blocked");
  assert.equal(resolveRelativeLink("../pi-web-conversations/Secret.md", "World-perspectives/Plan.md", linkCfg).kind, "blocked");

  // Extra vault stays isolated with `<id>/` prefix (including leading `/`).
  const extraSub = resolveRelativeLink("../Root.md#L3", "extra/sub/A.md", linkCfg);
  assert.equal(extraSub.kind, "note");
  assert.equal(extraSub.relPath, "extra/Root.md");
  assert.equal(extraSub.vaultId, "extra");
  assert.deepEqual(extraSub.lines, { start: 3, end: 3 });

  const extraAbs = resolveRelativeLink("/Top.md", "extra/sub/A.md", linkCfg);
  assert.equal(extraAbs.relPath, "extra/Top.md");

  // Literal %23 stays in filename instead of being split as a fragment.
  const hashName = resolveRelativeLink("Note%20%231.md#L2", "World-perspectives/A.md", linkCfg);
  assert.equal(hashName.relPath, "World-perspectives/Note #1.md");
  assert.deepEqual(hashName.lines, { start: 2, end: 2 });

  // Malformed percent sequence does not throw.
  const malformed = resolveRelativeLink("100% done.md", "World-perspectives/A.md", linkCfg);
  assert.equal(malformed.kind, "note");
  assert.equal(malformed.relPath, "World-perspectives/100% done.md");

  // Angle-bracket wrapped href, Cyrillic, and heading anchor.
  const cyrillic = resolveRelativeLink("<%D0%9F%D1%80%D0%B8%D0%B2%D0%B5%D1%82.md#section>", "World-perspectives/A.md", linkCfg);
  assert.equal(cyrillic.relPath, "World-perspectives/Привет.md");
  assert.equal(cyrillic.lines, null);
  assert.deepEqual(resolveRelativeLink("#heading", "World-perspectives/A.md", linkCfg), { kind: "anchor", fragment: "heading" });

  // Assets route through /api/asset with single encoding.
  const pdf = resolveRelativeLink("docs/My%20File.pdf#page=2", "World-perspectives/A.md", linkCfg);
  assert.equal(pdf.kind, "asset");
  assert.equal(pdf.url, "./api/asset?note=World-perspectives%2FA.md&ref=docs%2FMy%2520File.pdf");

  // External, file:// inside vault, unsafe schemes, and unsupported extensions.
  assert.deepEqual(resolveRelativeLink("https://example.com/a", "World-perspectives/A.md", linkCfg), {
    kind: "external",
    href: "https://example.com/a",
  });
  assert.deepEqual(resolveRelativeLink("javascript:alert(1)", "World-perspectives/A.md", linkCfg).kind, "blocked");
  assert.deepEqual(resolveRelativeLink("data:text/html,x", "World-perspectives/A.md", linkCfg).kind, "blocked");
  const fileInVault = resolveRelativeLink("file:///Users/roman/Notes/World-perspectives/B.md#L9", "World-perspectives/A.md", linkCfg);
  assert.equal(fileInVault.kind, "note");
  assert.equal(fileInVault.relPath, "World-perspectives/B.md");
  assert.deepEqual(fileInVault.lines, { start: 9, end: 9 });
  assert.equal(resolveRelativeLink("file:///etc/passwd", "World-perspectives/A.md", linkCfg).kind, "blocked");
  assert.equal(resolveRelativeLink("script.sh", "World-perspectives/A.md", linkCfg).kind, "unsupported");
  assert.equal(vaultContextForPath("extra/sub/A.md", linkCfg).vaultPrefix, "extra/");
});

test("findNoteLinkCandidates handles moved files, ambiguity, NFC/case, and vault isolation", () => {
  const linkCfg = {
    vaultRoot: "/Users/roman/Notes",
    roots: [
      { id: null, root: "/Users/roman/Notes" },
      { id: "extra", root: "/Users/roman/Dropbox/Code/extra" },
    ],
    excluded: [".git"],
    noteExtensions: [".md"],
    assetExtensions: [".pdf"],
  };
  const notes = [
    { path: "World-perspectives/Archived tasks.md", displayPath: "World-perspectives/Archived tasks.md" },
    { path: "10 - Projects/Archived tasks.md", displayPath: "10 - Projects/Archived tasks.md" },
    { path: "20 - Areas/Moved Note.md", displayPath: "20 - Areas/Moved Note.md" },
    { path: "Archive/Sub/Deep.md", displayPath: "Archive/Sub/Deep.md" },
    { path: "Elsewhere/Deep.md", displayPath: "Elsewhere/Deep.md" },
    { path: "extra/Moved Note.md", displayPath: "extra/Moved Note.md" },
    { path: "World-perspectives/Über.md", displayPath: "World-perspectives/Über.md" },
  ];

  // Tier 1: NFC/case mismatch in exact path.
  const nfcTarget = resolveRelativeLink(`${"über".normalize("NFD")}.md`, "World-perspectives/A.md", linkCfg);
  assert.deepEqual(findNoteLinkCandidates(nfcTarget, notes, linkCfg).map((n) => n.path), ["World-perspectives/Über.md"]);

  // Tier 2: vault-root relative link inside primary vault.
  const rootRelTarget = resolveRelativeLink("20 - Areas/Moved Note.md", "World-perspectives/A.md", linkCfg);
  assert.deepEqual(findNoteLinkCandidates(rootRelTarget, notes, linkCfg).map((n) => n.path), ["20 - Areas/Moved Note.md"]);

  // Tier 3: suffix match prefers `Sub/Deep.md` over unrelated `Elsewhere/Deep.md`.
  const suffixTarget = resolveRelativeLink("Sub/Deep.md", "World-perspectives/A.md", linkCfg);
  assert.deepEqual(findNoteLinkCandidates(suffixTarget, notes, linkCfg).map((n) => n.path), ["Archive/Sub/Deep.md"]);

  // Tier 4: unique moved file in same vault (ignores extra vault copy with same name).
  const movedTarget = resolveRelativeLink("Moved Note.md", "World-perspectives/A.md", linkCfg);
  assert.deepEqual(findNoteLinkCandidates(movedTarget, notes, linkCfg).map((n) => n.path), ["20 - Areas/Moved Note.md"]);

  // Tier 4: ambiguous basename returns all matches sorted (never guesses silently).
  const ambigTarget = resolveRelativeLink("../Archived%20tasks.md", "World-perspectives/Plan.md", linkCfg);
  assert.deepEqual(
    findNoteLinkCandidates(ambigTarget, notes, linkCfg).map((n) => n.path),
    ["10 - Projects/Archived tasks.md", "World-perspectives/Archived tasks.md"],
  );

  // Extra vault never resolves against primary vault notes.
  const extraMissing = resolveRelativeLink("Deep.md", "extra/A.md", linkCfg);
  assert.deepEqual(findNoteLinkCandidates(extraMissing, notes, linkCfg), []);

  // Literal `..` inside a folder name does not falsely disable Tier 2.
  const dotdotName = resolveRelativeLink("foo..bar/Note.md", "World-perspectives/A.md", linkCfg);
  assert.deepEqual(
    findNoteLinkCandidates(dotdotName, [{ path: "foo..bar/Note.md", displayPath: "foo..bar/Note.md" }], linkCfg).map((n) => n.path),
    ["foo..bar/Note.md"],
  );
});

test("buildNoteUrl preserves mount path and encodes note/lines", () => {
  assert.equal(
    buildNoteUrl("World-perspectives/Organization, goals.md", { start: 56, end: 60 }, "https://notes.example.ts.net/notes/?note=Old.md#foo"),
    "https://notes.example.ts.net/notes/?note=World-perspectives%2FOrganization%2C+goals.md&lines=56-60",
  );
  assert.equal(
    buildNoteUrl("World-perspectives/A.md", null, "http://127.0.0.1:30142/"),
    "http://127.0.0.1:30142/?note=World-perspectives%2FA.md",
  );
});
