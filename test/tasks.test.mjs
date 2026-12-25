import test from "node:test";
import assert from "node:assert/strict";
import {
  ARCHIVE_FILENAME,
  appendToArchive,
  archivePathFor,
  blockText,
  findTaskBlocks,
  findTasks,
  removeTaskBlocks,
  taskTextMatches,
  taskTitlePlainText,
} from "../public/tasks.js";

// Shape taken from ~/Notes/10 - Projects/2025 Tasks.md (NotePlan export):
// "*" markers, "[X]" uppercase, continuation tables/images, plain bullets mixed in.
const sample = [
  "# 2025 Tasks",
  "",
  "# Digital tools",
  "",
  "* Pourquoi est-ce qu'il n'y a pas de notifications",
  "* roaming in iPhone enable disable",
  "",
  "# 2026 End March-April",
  "",
  "* [ ]  Amazon DAC >2026-04-19  [Link](https://mail.google.com/x)",
  "* [ ]  Finance whiz software",
  "* [X] ",
  "  |                      |                    |",
  "  | -------------------- | ------------------ |",
  "  | 13.09.2026 Eingezahlt | 120,79 €          |",
  "* [X]  OGUZFI Wizzair 120 Euro",
  "  ![image](2025%20Smaller%20tasks_attachments/7B3D3896.jpg)",
  "* [ ]  Clearer organization tasks",
  "",
  "#### Warsaw tasks",
  "",
  "* [X] Send Moriz [I Tried Every Distro](https://www.youtube.com/watch?v=lp1W5w6eJi8)",
  "  - [x] nested done",
  "  - [ ] nested open",
  "  - second-level plain",
  "* [ ] jazz musics",
  "",
  "```",
  "* [x] inside a fence is code, not a task",
  "```",
  "",
  "Para",
  "",
  "    - [x] indented code after a paragraph",
  "",
  "* [ ] parent open",
  "    - [x] deep nested after a list item",
  "",
  "- [X] dash marker done",
  "1. [X] ordered done",
  "* [x]no-space-after-bracket",
  "* [X]  done with link [\\[FEATURE\\]: Speech-to-Text](https://github.com/x/y/issues/4695) Voice mode",
  "",
  "After.",
  "",
].join("\n");

test("findTasks mirrors Lute: markers, spacing, fences, indented code, nesting, ordered items", () => {
  const tasks = findTasks(sample);
  assert.deepEqual(
    tasks.map((t) => t.raw),
    [
      "* [ ]  Amazon DAC >2026-04-19  [Link](https://mail.google.com/x)",
      "* [ ]  Finance whiz software",
      "* [X] ",
      "* [X]  OGUZFI Wizzair 120 Euro",
      "* [ ]  Clearer organization tasks",
      "* [X] Send Moriz [I Tried Every Distro](https://www.youtube.com/watch?v=lp1W5w6eJi8)",
      "  - [x] nested done",
      "  - [ ] nested open",
      "* [ ] jazz musics",
      "* [ ] parent open",
      "    - [x] deep nested after a list item",
      "- [X] dash marker done",
      "1. [X] ordered done",
      "* [X]  done with link [\\[FEATURE\\]: Speech-to-Text](https://github.com/x/y/issues/4695) Voice mode",
    ],
  );
  assert.deepEqual(tasks.map((t) => t.state === "done"), [
    false, false, true, true, false, true, true, false, false, false, true, true, true, true,
  ]);
  // Plain bullets (no checkbox) are not tasks; frontmatter-like first lines are not parsed as tasks.
  assert.ok(!tasks.some((t) => t.raw.includes("Pourquoi")));
});

test("task blocks extend over indented continuation lines and nested items, never over siblings", () => {
  const tasks = findTasks(sample);
  const byRaw = Object.fromEntries(tasks.map((t) => [t.raw, t]));
  // "[X] " with the table beneath it spans 4 lines (task + 3 table rows).
  assert.equal(byRaw["* [X] "].endLine - byRaw["* [X] "].startLine, 4);
  // Image continuation belongs to the Wizzair task only.
  assert.equal(byRaw["* [X]  OGUZFI Wizzair 120 Euro"].endLine - byRaw["* [X]  OGUZFI Wizzair 120 Euro"].startLine, 2);
  // Parent done task owns its nested sub-list (done, open, and plain) but stops at the sibling "* [ ] jazz musics".
  const parent = byRaw["* [X] Send Moriz [I Tried Every Distro](https://www.youtube.com/watch?v=lp1W5w6eJi8)"];
  assert.equal(parent.endLine - parent.startLine, 4);
  assert.equal(parent.markerIndent, 0);
  assert.equal(byRaw["  - [x] nested done"].markerIndent, 2);
  assert.equal(byRaw["    - [x] deep nested after a list item"].markerIndent, 4);
  assert.equal(byRaw["* [ ] jazz musics"].startLine, parent.endLine);
});

test("findTaskBlocks: all completed, skipping descendants covered by a done parent", () => {
  const { ok, blocks } = findTaskBlocks(sample, { all: true });
  assert.equal(ok, true);
  assert.deepEqual(blocks.map((b) => b.raw), [
    "* [X] ",
    "* [X]  OGUZFI Wizzair 120 Euro",
    "* [X] Send Moriz [I Tried Every Distro](https://www.youtube.com/watch?v=lp1W5w6eJi8)",
    "    - [x] deep nested after a list item",
    "- [X] dash marker done",
    "1. [X] ordered done",
    "* [X]  done with link [\\[FEATURE\\]: Speech-to-Text](https://github.com/x/y/issues/4695) Voice mode",
  ]);
  // "nested done" is inside the Send Moriz block and therefore not listed separately;
  // "deep nested after a list item" sits under an OPEN parent and is archived on its own.
  assert.ok(blocks.some((b) => b.raw.includes("deep nested")));
});

test("findTaskBlocks: cursor on a task line, on a continuation line, on an open task, off tasks", () => {
  const lines = sample.split("\n");
  const at = (needle) => lines.findIndex((l) => l.includes(needle));
  const wizzair = at("OGUZFI");
  assert.equal(findTaskBlocks(sample, { line: wizzair }).blocks[0].raw, lines[wizzair]);
  // Caret on the image continuation line resolves to the owning task.
  assert.equal(findTaskBlocks(sample, { line: wizzair + 1 }).blocks[0].raw, lines[wizzair]);
  // Caret on the nested open item resolves to that item (innermost), not the done parent.
  const nestedOpen = at("nested open");
  const r = findTaskBlocks(sample, { line: nestedOpen });
  assert.equal(r.ok, false);
  assert.equal(r.error, "task is not completed");
  // Caret on an open top-level task.
  assert.equal(findTaskBlocks(sample, { line: at("Finance whiz") }).error, "task is not completed");
  // Caret on a plain bullet / paragraph.
  assert.equal(findTaskBlocks(sample, { line: at("Pourquoi") }).error, "cursor is not on a task");
  assert.equal(findTaskBlocks(sample, { line: at("After.") }).error, "cursor is not on a task");
  // Caret inside the fenced block is code, not a task.
  assert.equal(findTaskBlocks(sample, { line: at("inside a fence") }).error, "cursor is not on a task");
  // Caret on the nested plain bullet under the done parent resolves to the parent.
  const plain = at("second-level plain");
  assert.equal(findTaskBlocks(sample, { line: plain }).blocks[0].raw, lines[at("Send Moriz")]);
  assert.equal(findTaskBlocks(sample, { line: null }).status, 400);
});

test("removeTaskBlocks + appendToArchive move blocks losslessly", () => {
  const { blocks } = findTaskBlocks(sample, { all: true });
  const updated = removeTaskBlocks(sample, blocks);
  // Nothing open or structural was removed.
  for (const keep of ["Amazon DAC", "Finance whiz", "Clearer organization tasks", "jazz musics", "parent open", "Pourquoi", "After.", "#### Warsaw tasks", "no-space-after-bracket", "inside a fence"]) {
    assert.ok(updated.includes(keep), `lost: ${keep}`);
  }
  for (const gone of ["OGUZFI", "13.09.2026 Eingezahlt", "Send Moriz", "nested open", "deep nested", "dash marker", "ordered done", "FEATURE"]) {
    assert.ok(!updated.includes(gone), `still present: ${gone}`);
  }
  assert.ok(updated.endsWith("\n"), "trailing newline preserved");
  assert.ok(!/\n{3,}/.test(updated), "no triple blank lines left behind");
  // The done parent left together with its whole sub-list. The open parent stays (its deep
  // done child was archived on its own), as do the open tasks around the removed ones.
  assert.match(updated, /\* \[ \]\s+Clearer organization tasks\n\n#### Warsaw tasks\n\n\* \[ \] jazz musics/);
  assert.match(updated, /\* \[ \] parent open\n\n\* \[x\]no-space-after-bracket\n\nAfter\.\n$/);

  const archive = appendToArchive(null, sample, blocks);
  assert.equal(archive.split("\n")[0], "# Archived tasks");
  assert.equal(archive.split("\n")[1], "");
  assert.match(archive, /^\n*# Archived tasks\n\n\* \[X\] \n  \| {22}\|/);
  assert.ok(archive.includes("* [X]  OGUZFI Wizzair 120 Euro\n  ![image](2025%20Smaller%20tasks_attachments/7B3D3896.jpg)"));
  assert.ok(archive.includes("* [X] Send Moriz [I Tried Every Distro](https://www.youtube.com/watch?v=lp1W5w6eJi8)\n  - [x] nested done\n  - [ ] nested open\n  - second-level plain"));
  // Deep-nested task is dedented to column 0 in the archive (would be a code block otherwise).
  assert.ok(archive.includes("\n- [x] deep nested after a list item\n"));
  assert.ok(!archive.includes("\n    - [x] deep nested"), "nested task not dedented");
  assert.ok(archive.endsWith("\n"), "archive ends with newline");

  // A second batch into an existing archive keeps the first batch intact and is separated by one blank line.
  const again = appendToArchive(archive, sample, blocks.slice(0, 1));
  assert.ok(again.startsWith(`${archive.replace(/\n$/, "")}\n\n`), "first batch must stay intact");
  assert.ok(again.endsWith("\n\n* [X] \n  |                      |                    |\n  | -------------------- | ------------------ |\n  | 13.09.2026 Eingezahlt | 120,79 €          |\n"), "second batch appended after a blank line");
  // Existing archive without a trailing newline still gets a clean blank-line separation.
  const noNl = appendToArchive("# Archived tasks\n\n* [X] old", sample, blocks.slice(0, 1));
  assert.ok(noNl.startsWith("# Archived tasks\n\n* [X] old\n\n* [X] \n"));
  // Whitespace-only archive gets the title.
  assert.ok(appendToArchive("   \n", sample, blocks.slice(0, 1)).startsWith("# Archived tasks\n\n"));
});

test("blockText keeps relative indentation and removes the marker indent", () => {
  const { blocks } = findTaskBlocks(sample, { all: true });
  const deep = blocks.find((b) => b.raw.includes("deep nested"));
  assert.equal(blockText(sample, deep), "- [x] deep nested after a list item");
  const parent = blocks.find((b) => b.raw.includes("Send Moriz"));
  assert.equal(blockText(sample, parent).split("\n").length, 4);
});

test("archivePathFor puts the archive next to the note (root-level and nested)", () => {
  assert.equal(archivePathFor("10 - Projects/2025 Tasks.md"), `10 - Projects/${ARCHIVE_FILENAME}`);
  assert.equal(archivePathFor("World-perspectives/Organization, goals.md"), `World-perspectives/${ARCHIVE_FILENAME}`);
  assert.equal(archivePathFor("Phone notes.md"), ARCHIVE_FILENAME);
  assert.equal(ARCHIVE_FILENAME, "Archived tasks.md");
});

test("CRLF notes and empty / no-task notes behave", () => {
  const crlf = "# T\r\n\r\n* [X] done\r\n* [ ] open\r\n";
  const { blocks } = findTaskBlocks(crlf, { all: true });
  assert.equal(blocks.length, 1);
  assert.equal(removeTaskBlocks(crlf, blocks), "# T\n\n* [ ] open\n");
  assert.deepEqual(findTasks(""), []);
  assert.deepEqual(findTaskBlocks("", { all: true }).blocks, []);
  assert.equal(findTaskBlocks("", { line: 0 }).error, "cursor is not on a task");
  // All-done note becomes just its trailing structure, never empty garbage.
  const all = "# A\n\n* [X] one\n* [X] two\n";
  const r = findTaskBlocks(all, { all: true });
  assert.equal(removeTaskBlocks(all, r.blocks), "# A\n");
});

test("taskTitlePlainText + taskTextMatches compare markdown title with rendered DOM text", () => {
  assert.equal(taskTitlePlainText("done with link [\\[FEATURE\\]: Speech-to-Text](https://github.com/x/y) Voice mode"), "done with link [FEATURE]: Speech-to-Text Voice mode");
  assert.equal(taskTitlePlainText("![image](i/x.png) **bold** _it_ `code` ~~gone~~ <b>html</b>"), "bold it code gone html");
  assert.equal(taskTitlePlainText("[I Tried Every Distro](https://www.youtube.com/watch?v=lp1W5w6eJi8)"), "I Tried Every Distro");
  assert.equal(taskTitlePlainText("<https://example.com>"), "https://example.com");
  // IR DOM text (with marker spans removed) and WYSIWYG text both match the markdown title.
  assert.ok(taskTextMatches("done with link [\\[FEATURE\\]: Speech-to-Text](https://github.com/x/y) Voice mode", "done with link [FEATURE]: Speech-to-Text Voice mode"));
  assert.ok(taskTextMatches("OGUZFI Wizzair 120 Euro", "OGUZFI Wizzair 120 Euro"));
  assert.ok(taskTextMatches("", ""), "empty title vs empty DOM text");
  assert.ok(!taskTextMatches("", "something"), "empty title vs text");
  assert.ok(!taskTextMatches("Amazon DAC >2026-04-19", "Finance whiz software"), "different tasks");
  // Tail differences beyond the compared 24-char prefix are tolerated; leading differences are not.
  assert.ok(taskTextMatches("Ärger mit der Straße und längeren Texten danach noch mehr", "Ärger mit der Straße und längeren Texten danach ganz andere Wörter"));
});

test("YAML frontmatter with an indented list does not create tasks", () => {
  const fm = "---\ntags:\n  - [x] not a task in frontmatter\n---\n\n* [X] real\n";
  const tasks = findTasks(fm);
  assert.deepEqual(tasks.map((t) => t.raw), ["* [X] real"]);
});
