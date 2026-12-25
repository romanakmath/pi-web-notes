import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TRIGGER_TAG,
  classifySessionRef,
  sessionIdMatchesRef,
  findHeadings,
  findHeadingIndexAtLine,
  parseInquiryAt,
  scanInquiries,
  removeSectionLines,
  removeSectionsLines,
} from "../public/inquiry.js";

test("parseInquiryAt accepts #llm_prompt and rejects legacy #llm_to_ask", () => {
  const note = [
    "# Top",
    "",
    "## Old tag #glm5_4 #llm_to_ask",
    "old body",
    "",
    "## New tag #glm5_4 #llm_prompt",
    "Explain why entropy increases.",
    "",
    "### Next heading",
    "keep this",
    "",
  ].join("\n");

  const headings = findHeadings(note);
  assert.equal(headings.length, 4);

  const oldRes = parseInquiryAt(note, { headingIndex: 1, expectedHeading: headings[1].rawHeading });
  assert.equal(oldRes.ok, false);
  assert.equal(oldRes.status, 400);
  assert.match(oldRes.error, new RegExp(`#${DEFAULT_TRIGGER_TAG}`));

  const newRes = parseInquiryAt(note, { headingIndex: 2, expectedHeading: headings[2].rawHeading });
  assert.equal(newRes.ok, true);
  assert.equal(newRes.task.title, "New tag");
  assert.equal(newRes.task.sessionName, "New tag");
  assert.equal(newRes.task.provider, "zai");
  assert.equal(newRes.task.model, "glm-5.4");
  assert.equal(newRes.task.thinking, "max");
  assert.equal(newRes.task.ignoredEffort, null);
  assert.equal(newRes.task.promptText, "Explain why entropy increases.");

  const removed = removeSectionLines(note, newRes.task.startLine, newRes.task.endLine);
  assert.equal(
    removed,
    ["# Top", "", "## Old tag #glm5_4 #llm_to_ask", "old body", "", "### Next heading", "keep this", ""].join("\n"),
  );
});

test("model tags, effort overrides, allowedThinking, and aliases", () => {
  const helium = parseInquiryAt("## Check #helium #high #llm_prompt\nbody\n", { headingIndex: 0 });
  assert.equal(helium.ok, true);
  assert.equal(helium.task.model, "gemini-helium");
  assert.equal(helium.task.thinking, "xhigh");
  assert.equal(helium.task.ignoredEffort, "high");

  const carbon = parseInquiryAt("## Check #gemini4carbon #xhigh #llm_prompt\nbody\n", { headingIndex: 0 });
  assert.equal(carbon.ok, true);
  assert.equal(carbon.task.model, "gemini-4-carbon");
  assert.equal(carbon.task.thinking, "high");
  assert.equal(carbon.task.ignoredEffort, "xhigh");

  const hydrogen = parseInquiryAt("## Check #gemini4hydrogen #high #llm_prompt\nbody\n", { headingIndex: 0 });
  assert.equal(hydrogen.ok, true);
  assert.equal(hydrogen.task.provider, "meridian-agy");
  assert.equal(hydrogen.task.model, "gemini-4-hydrogen");
  assert.equal(hydrogen.task.thinking, "high");
  assert.equal(hydrogen.task.ignoredEffort, null);

  const glmMedium = parseInquiryAt("## Check #glm5_4 #medium #llm_prompt\nbody\n", { headingIndex: 0 });
  assert.equal(glmMedium.ok, true);
  assert.equal(glmMedium.task.thinking, "max");
  assert.equal(glmMedium.task.ignoredEffort, "medium");

  const grokDup = parseInquiryAt("## Check #grok47 #grok4_7 #LLM_PROMPT\nbody\n", { headingIndex: 0 });
  assert.equal(grokDup.ok, true);
  assert.equal(grokDup.task.model, "grok-4.7");
  assert.equal(grokDup.task.thinking, "high");
});

test("code fences and YAML frontmatter do not create fake headings", () => {
  const note = [
    "---",
    "title: Test",
    "# yaml comment",
    "---",
    "",
    "## Real #glm5_4 #llm_prompt",
    "```md",
    "## Fake heading inside fence",
    "```",
    "after fence",
    "",
    "## Second",
    "keep",
    "",
  ].join("\n");

  const headings = findHeadings(note);
  assert.equal(headings.length, 2);
  assert.equal(headings[0].rawTitle, "Real #glm5_4 #llm_prompt");
  assert.equal(findHeadingIndexAtLine(note, 2), -1);
  assert.equal(findHeadingIndexAtLine(note, 7), 0);
  assert.equal(findHeadingIndexAtLine(note, 11), 1);

  const parsed = parseInquiryAt(note, { headingIndex: 0 });
  assert.equal(parsed.ok, true);
  assert.ok(parsed.task.promptText.includes("## Fake heading inside fence"));
  assert.ok(parsed.task.promptText.includes("after fence"));
});

test("thematic breaks at top of note are not mistaken for YAML frontmatter", () => {
  const note = ["---", "", "## Real #glm5_4 #llm_prompt", "body", "", "---", "", "## End", ""].join("\n");
  const headings = findHeadings(note);
  assert.equal(headings.length, 2);
  assert.equal(headings[0].rawTitle, "Real #glm5_4 #llm_prompt");
});

test("validation errors, empty body fallback, and Cyrillic/German text", () => {
  const emptyBody = parseInquiryAt("## Über die модель мира #glm5_4 #llm_prompt\n", { headingIndex: 0 });
  assert.equal(emptyBody.ok, true);
  assert.equal(emptyBody.task.title, "Über die модель мира");
  assert.equal(emptyBody.task.promptText, "Über die модель мира");

  const untitled = parseInquiryAt("## #glm5_4 #llm_prompt\nJust body\n", { headingIndex: 0 });
  assert.equal(untitled.ok, true);
  assert.equal(untitled.task.title, "Untitled inquiry");
  assert.equal(untitled.task.promptText, "Just body");

  assert.equal(parseInquiryAt("## #glm5_4 #llm_prompt\n\n", { headingIndex: 0 }).ok, false);
  assert.equal(parseInquiryAt("## No model #llm_prompt\nbody\n", { headingIndex: 0 }).ok, false);
  assert.equal(parseInquiryAt("## Two #glm5_4 #helium #llm_prompt\nbody\n", { headingIndex: 0 }).ok, false);
  assert.equal(parseInquiryAt("## Two efforts #glm5_4 #low #high #llm_prompt\nbody\n", { headingIndex: 0 }).ok, false);

  const mismatch = parseInquiryAt("## Actual #glm5_4 #llm_prompt\nbody\n", {
    headingIndex: 0,
    expectedHeading: "## Different #glm5_4 #llm_prompt",
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 409);
});

test("CRLF notes parse and remove cleanly", () => {
  const note = "# Title\r\n\r\n## Ask #glm5_4 #llm_prompt\r\nhello\r\n\r\n## Keep\r\nworld\r\n";
  const parsed = parseInquiryAt(note, { headingIndex: 1 });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.task.promptText, "hello");
  assert.equal(
    removeSectionLines(note, parsed.task.startLine, parsed.task.endLine),
    "# Title\n\n## Keep\nworld\n",
  );
});

test("glm5_3flash and glm5_3 enforce zai.json allowedThinking", () => {
  const flash = parseInquiryAt("## Quick #glm5_3flash #llm_prompt\nhi\n", { headingIndex: 0 });
  assert.equal(flash.ok, true);
  assert.equal(flash.task.provider, "zai");
  assert.equal(flash.task.model, "glm-5.3-flash");
  assert.equal(flash.task.thinking, "max");
  assert.equal(flash.task.ignoredEffort, null);

  const flashMedium = parseInquiryAt("## Quick #glm5_3flash #medium #llm_prompt\nhi\n", { headingIndex: 0 });
  assert.equal(flashMedium.ok, true);
  assert.equal(flashMedium.task.thinking, "max");
  assert.equal(flashMedium.task.ignoredEffort, "medium");

  const glm53Low = parseInquiryAt("## Quick #glm5_3 #low #llm_prompt\nhi\n", { headingIndex: 0 });
  assert.equal(glm53Low.ok, true);
  assert.equal(glm53Low.task.model, "glm-5.3");
  assert.equal(glm53Low.task.thinking, "low");
});

test("classifySessionRef, sessionIdMatchesRef, and follow-up parsing rules", () => {
  const fullId = "01a2ace4-10cb-740b-9628-79c9401dcc25";
  assert.deepEqual(classifySessionRef(fullId), { kind: "valid", value: fullId });
  assert.deepEqual(classifySessionRef("#01a2ace4"), { kind: "valid", value: "01a2ace4" });
  assert.deepEqual(classifySessionRef("01a2ac"), { kind: "short", value: "01a2ac" });
  assert.equal(classifySessionRef("feedbeef"), null); // pure letters ignored
  assert.equal(classifySessionRef("2026-12-25"), null); // date tag ignored

  assert.equal(sessionIdMatchesRef(fullId, "01a2ace4"), true);
  assert.equal(sessionIdMatchesRef(fullId, "01a2ace410cb"), true);
  assert.equal(sessionIdMatchesRef(fullId, "01a2ace4-10cb"), true);
  assert.equal(sessionIdMatchesRef(fullId, "01a2ace"), false);

  const bare = parseInquiryAt(`## Follow up #${fullId.slice(0, 8)} #llm_prompt\nMore detail.\n`, { headingIndex: 0 });
  assert.equal(bare.ok, true);
  assert.equal(bare.task.isFollowup, true);
  assert.equal(bare.task.targetSessionId, "01a2ace4");
  assert.equal(bare.task.provider, null);
  assert.equal(bare.task.model, null);
  assert.equal(bare.task.title, "Follow up");

  const withModel = parseInquiryAt(`## Switch #${fullId} #glm5_3flash #high #llm_prompt\nCheck.\n`, { headingIndex: 0 });
  assert.equal(withModel.ok, true);
  assert.equal(withModel.task.isFollowup, true);
  assert.equal(withModel.task.model, "glm-5.3-flash");
  assert.equal(withModel.task.thinking, "high");

  const effortNoModel = parseInquiryAt(`## Bad #01a2ace4 #high #llm_prompt\nbody\n`, { headingIndex: 0 });
  assert.equal(effortNoModel.ok, false);
  assert.match(effortNoModel.error, /effort tag requires a model tag/);

  const shortRef = parseInquiryAt("## Short #01a2ac #llm_prompt\nbody\n", { headingIndex: 0 });
  assert.equal(shortRef.ok, false);
  assert.match(shortRef.error, /too short/);

  const multiRef = parseInquiryAt("## Two #01a2ace4 #dead1234 #llm_prompt\nbody\n", { headingIndex: 0 });
  assert.equal(multiRef.ok, false);
  assert.match(multiRef.error, /multiple session id tags/);
});

test("scanInquiries and removeSectionsLines handle mixed notes", () => {
  const note = [
    "# Top",
    "",
    "## New #glm5_3flash #llm_prompt",
    "First.",
    "",
    "## Bad #llm_prompt",
    "Missing model.",
    "",
    "## Follow #01a2ace4 #llm_prompt",
    "Second.",
    "",
    "## Keep",
    "Stay.",
    "",
  ].join("\n");

  const scan = scanInquiries(note);
  assert.equal(scan.tasks.length, 2);
  assert.equal(scan.issues.length, 1);
  assert.match(scan.issues[0].error, /missing model tag/);

  const cleaned = removeSectionsLines(note, scan.tasks);
  assert.equal(cleaned, ["# Top", "", "## Bad #llm_prompt", "Missing model.", "", "## Keep", "Stay.", ""].join("\n"));
});
