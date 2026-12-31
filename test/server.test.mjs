import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNotesServer } from "../server/server.mjs";
import { parseVaultsSpec, loadVaultsFromConfigFile, validateVaultId } from "../server/config.mjs";

function makeVault() {
  const dir = mkdtempSync(join(tmpdir(), "pwn-srv-test-"));
  mkdirSync(join(dir, "World-perspectives/i"), { recursive: true });
  mkdirSync(join(dir, "pi-web-conversations"), { recursive: true });
  writeFileSync(join(dir, "World-perspectives/Alpha.md"), "# Alpha\n\nhello\n", "utf8");
  writeFileSync(join(dir, "World-perspectives/i/dot.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "pi-web-conversations/x.md"), "hidden forever", "utf8");
  return dir;
}

test("HTTP API, Host/Origin validation, Vditor whitelist, and SSE watch", async () => {
  const dir = makeVault();
  const app = createNotesServer({ port: 0, vaultRoot: dir, allowedHosts: ["notes.example.ts.net"] });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const cfg = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfg.vditorVersion, "4.0.1");

    const notes = await (await fetch(`${base}/api/notes?folder=World-perspectives`)).json();
    assert.equal(notes.notes.length, 1);
    assert.equal(notes.notes[0].title, "Alpha");

    // Vditor whitelisted file works; non-whitelisted (mathjax) is blocked.
    const okVd = await fetch(`${base}/vditor/dist/index.min.js?v=${cfg.vditorVersion}`);
    assert.equal(okVd.status, 200);
    assert.match(okVd.headers.get("cache-control") || "", /immutable/);
    const blockedVd = await fetch(`${base}/vditor/dist/js/mathjax/tex-svg-full.js`);
    assert.equal(blockedVd.status, 404);

    // Disallowed Origin rejected on POST.
    const badOrigin = await fetch(`${base}/api/note/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ path: "World-perspectives/Evil.md", content: "no" }),
    });
    assert.equal(badOrigin.status, 403);

    // Wrong Content-Type rejected.
    const badCt = await fetch(`${base}/api/note/new`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(badCt.status, 415);

    // Asset route works; excluded path returns 403.
    assert.equal((await fetch(`${base}/api/asset?note=World-perspectives/Alpha.md&ref=i/dot.png`)).status, 200);
    assert.equal((await fetch(`${base}/api/note?path=pi-web-conversations/x.md`)).status, 403);

    // Round-trip save + 409 conflict over HTTP.
    const loaded = await (await fetch(`${base}/api/note?path=World-perspectives/Alpha.md`)).json();
    const saveRes = await fetch(`${base}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: loaded.path, content: "# Alpha\n\nupdated\n", baseSha256: loaded.sha256 }),
    });
    assert.equal(saveRes.status, 200);
    const conflictRes = await fetch(`${base}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: loaded.path, content: "stale", baseSha256: loaded.sha256 }),
    });
    assert.equal(conflictRes.status, 409);

    // SSE watch receives change events.
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/watch`, { signal: ac.signal });
    const reader = sseRes.body.getReader();
    let seen = "";
    const readLoop = (async () => {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += new TextDecoder().decode(value);
        if (seen.includes("event: change")) break;
      }
    })();
    await new Promise((r) => setTimeout(r, 150));
    writeFileSync(join(dir, "World-perspectives/Alpha.md"), "# Alpha\n\nexternal\n", "utf8");
    await Promise.race([readLoop, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE timeout")), 3000))]);
    ac.abort();
    assert.ok(seen.includes("event: change"));
    assert.ok(seen.includes("Alpha.md"));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/inquiry/send forwards to pi-web with auth, removes section, and handles errors safely", async () => {
  const dir = makeVault();
  const noteRel = "World-perspectives/Inquiries.md";
  const noteAbs = join(realpathSync(dir), noteRel);
  const initialNote = [
    "# Notes",
    "",
    "## Ask entropy #glm5_4 #llm_prompt",
    "Why does entropy rise?",
    "",
    "## Keep this",
    "Untouched paragraph.",
    "",
  ].join("\n");
  writeFileSync(noteAbs, initialNote, "utf8");

  const seen = [];
  let promptMode = "ok";
  const mockPiWeb = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && req.url === "/api/agent/new") {
        res.end(JSON.stringify({ success: true, sessionId: "sess-123" }));
        return;
      }
      if (req.method === "PATCH" && req.url === "/api/sessions/sess-123") {
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/agent/sess-123") {
        if (promptMode === "reject") {
          res.statusCode = 409;
          res.end(JSON.stringify({ code: "prompt_rejected", error: "session busy" }));
          return;
        }
        res.end(JSON.stringify({ success: true, data: { disposition: "started" } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise((r) => mockPiWeb.listen(0, "127.0.0.1", r));
  const piWebPort = mockPiWeb.address().port;

  const app = createNotesServer({
    port: 0,
    vaultRoot: dir,
    piWebUrl: `http://127.0.0.1:${piWebPort}`,
    piWebPassword: "secret-pw",
  });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const cfg = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfg.inquiry.triggerTag, "llm_prompt");
    assert.ok(cfg.inquiry.models.some((m) => m.tag === "glm5_4"));
    assert.ok(!JSON.stringify(cfg).includes("secret-pw"));

    const loaded = await (await fetch(`${base}/api/note?path=${encodeURIComponent(noteRel)}`)).json();

    // Missing #llm_prompt fails with 400 and never calls pi-web.
    const badTag = await fetch(`${base}/api/inquiry/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: noteRel,
        baseSha256: loaded.sha256,
        headingIndex: 2,
        expectedHeading: "## Keep this",
      }),
    });
    assert.equal(badTag.status, 400);
    assert.equal(seen.length, 0);

    // Rejected prompt leaves note untouched.
    promptMode = "reject";
    const rejRes = await fetch(`${base}/api/inquiry/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: noteRel,
        baseSha256: loaded.sha256,
        headingIndex: 1,
        expectedHeading: "## Ask entropy #glm5_4 #llm_prompt",
      }),
    });
    assert.equal(rejRes.status, 409);
    assert.equal(readFileSync(noteAbs, "utf8"), initialNote);

    // Successful send authenticates, names session, sends prompt, and removes the section.
    seen.length = 0;
    promptMode = "ok";
    const okRes = await fetch(`${base}/api/inquiry/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: noteRel,
        baseSha256: loaded.sha256,
        headingIndex: 1,
        expectedHeading: "## Ask entropy #glm5_4 #llm_prompt",
      }),
    });
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.sessionId, "sess-123");
    assert.equal(data.sessionName, "Ask entropy");
    assert.equal(data.model, "glm-5.4");
    assert.equal(data.thinking, "max");
    assert.equal(data.noteUpdated, true);
    assert.equal(data.cwd, join(realpathSync(dir), "World-perspectives"));
    assert.equal(readFileSync(noteAbs, "utf8"), "# Notes\n\n## Keep this\nUntouched paragraph.\n");

    const expectedAuth = `Basic ${Buffer.from("pi:secret-pw").toString("base64")}`;
    assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), [
      "POST /api/agent/new",
      "PATCH /api/sessions/sess-123",
      "POST /api/agent/sess-123",
    ]);
    assert.ok(seen.every((s) => s.auth === expectedAuth));
    assert.deepEqual(seen[0].body, {
      cwd: join(realpathSync(dir), "World-perspectives"),
      type: "ensure_session",
      provider: "zai",
      modelId: "glm-5.4",
      thinkingLevel: "max",
    });
    assert.deepEqual(seen[1].body, { name: "Ask entropy" });
    assert.deepEqual(seen[2].body, { type: "prompt", message: "Why does entropy rise?" });

    // Stale baseSha256 returns 409 without calling pi-web.
    seen.length = 0;
    const staleRes = await fetch(`${base}/api/inquiry/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: noteRel,
        baseSha256: loaded.sha256,
        headingIndex: 1,
        expectedHeading: "## Keep this",
      }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal(seen.length, 0);
  } finally {
    await app.close();
    await new Promise((r) => mockPiWeb.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("follow-up #<session_id> and POST /api/inquiry/send-all handle mixed notes safely", async () => {
  const dir = makeVault();
  const noteRel = "World-perspectives/Batch.md";
  const noteAbs = join(realpathSync(dir), noteRel);
  const idleId = "aaaa1111-2222-3333-4444-555566667777";
  const busyId = "bbbb1111-2222-3333-4444-555566667777";
  const ambig1 = "cccc1111-0000-0000-0000-000000000001";
  const ambig2 = "cccc1111-0000-0000-0000-000000000002";

  const seen = [];
  let newSeq = 0;
  const mockPiWeb = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, body });
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET" && req.url === "/api/sessions") {
        res.end(JSON.stringify({
          sessions: [
            { id: idleId, cwd: "/tmp/old", name: "Existing Thread" },
            { id: busyId, cwd: "/tmp/busy", name: "Busy Thread" },
            { id: ambig1, cwd: "/tmp/a1" },
            { id: ambig2, cwd: "/tmp/a2" },
          ],
          runningSessionIds: [busyId],
        }));
        return;
      }
      if (req.method === "GET" && req.url.startsWith("/api/agent/")) {
        const sid = req.url.slice("/api/agent/".length);
        res.end(JSON.stringify({
          running: sid === busyId,
          state: { isStreaming: sid === busyId, isPromptRunning: false },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/agent/new") {
        res.end(JSON.stringify({ success: true, sessionId: `new-sess-${++newSeq}` }));
        return;
      }
      if (req.method === "PATCH" && req.url.startsWith("/api/sessions/")) {
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (req.method === "POST" && req.url.startsWith("/api/agent/")) {
        res.end(JSON.stringify({ success: true, data: { disposition: "started" } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise((r) => mockPiWeb.listen(0, "127.0.0.1", r));
  const app = createNotesServer({
    port: 0,
    vaultRoot: dir,
    piWebUrl: `http://127.0.0.1:${mockPiWeb.address().port}`,
  });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Single follow-up with model override via POST /api/inquiry/send.
    const singleNote = `# Notes\n\n## Continue #${idleId.slice(0, 8)} #glm5_3flash #high #llm_prompt\nFollow up text.\n`;
    writeFileSync(noteAbs, singleNote, "utf8");
    const loaded1 = await (await fetch(`${base}/api/note?path=${encodeURIComponent(noteRel)}`)).json();
    const res1 = await fetch(`${base}/api/inquiry/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: noteRel,
        baseSha256: loaded1.sha256,
        headingIndex: 1,
        expectedHeading: `## Continue #${idleId.slice(0, 8)} #glm5_3flash #high #llm_prompt`,
      }),
    });
    assert.equal(res1.status, 200);
    const d1 = await res1.json();
    assert.equal(d1.isFollowup, true);
    assert.equal(d1.sessionId, idleId);
    assert.equal(d1.model, "glm-5.3-flash");
    assert.equal(d1.thinking, "high");
    assert.equal(d1.noteUpdated, true);
    assert.equal(readFileSync(noteAbs, "utf8"), "# Notes\n");
    assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), [
      "GET /api/sessions",
      `GET /api/agent/${idleId}`,
      `POST /api/agent/${idleId}`,
      `POST /api/agent/${idleId}`,
      `POST /api/agent/${idleId}`,
    ]);
    assert.deepEqual(seen[2].body, { type: "set_model", provider: "zai", modelId: "glm-5.3-flash" });
    assert.deepEqual(seen[3].body, { type: "set_thinking_level", level: "high" });
    assert.deepEqual(seen[4].body, { type: "prompt", message: "Follow up text." });

    // 2. Batch send-all with new + follow-up + duplicate + busy + ambiguous + invalid.
    seen.length = 0;
    const batchNote = [
      "# Batch",
      "",
      "## Fresh #glm5_3flash #llm_prompt",
      "Brand new.",
      "",
      `## Ping idle #${idleId.slice(0, 8)} #llm_prompt`,
      "First follow-up.",
      "",
      `## Dup idle #${idleId.slice(0, 8)} #llm_prompt`,
      "Second follow-up same session.",
      "",
      `## Ping busy #${busyId.slice(0, 8)} #llm_prompt`,
      "Should stay.",
      "",
      `## Ping ambig #${ambig1.slice(0, 8)} #llm_prompt`,
      "Should stay too.",
      "",
      "## Missing model #llm_prompt",
      "Issue stays.",
      "",
      "## Normal heading",
      "Keep me.",
      "",
    ].join("\n");
    writeFileSync(noteAbs, batchNote, "utf8");
    const loaded2 = await (await fetch(`${base}/api/note?path=${encodeURIComponent(noteRel)}`)).json();
    const res2 = await fetch(`${base}/api/inquiry/send-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: noteRel, baseSha256: loaded2.sha256 }),
    });
    assert.equal(res2.status, 200);
    const d2 = await res2.json();
    assert.equal(d2.sent.length, 2);
    assert.equal(d2.sent[0].isFollowup, false);
    assert.equal(d2.sent[0].model, "glm-5.3-flash");
    assert.equal(d2.sent[1].isFollowup, true);
    assert.equal(d2.sent[1].sessionId, idleId);
    assert.equal(d2.failed.length, 3);
    assert.match(d2.failed[0].error, /same session/);
    assert.match(d2.failed[1].error, /busy/);
    assert.match(d2.failed[2].error, /ambiguous/);
    assert.equal(d2.issues.length, 1);
    assert.equal(d2.noteUpdated, true);
    assert.equal(seen.filter((s) => s.method === "GET" && s.url === "/api/sessions").length, 1);

    const diskAfter = readFileSync(noteAbs, "utf8");
    assert.ok(!diskAfter.includes("## Fresh"));
    assert.ok(!diskAfter.includes("## Ping idle"));
    assert.ok(diskAfter.includes("## Dup idle"));
    assert.ok(diskAfter.includes("## Ping busy"));
    assert.ok(diskAfter.includes("## Ping ambig"));
    assert.ok(diskAfter.includes("## Missing model"));
    assert.ok(diskAfter.includes("## Normal heading"));
  } finally {
    await app.close();
    await new Promise((r) => mockPiWeb.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/tasks/archive moves completed tasks into a sibling 'Archived tasks.md', archive-first", async () => {
  const dir = makeVault();
  mkdirSync(join(dir, "10 - Projects"), { recursive: true });
  const noteRel = "10 - Projects/2025 Tasks.md";
  const noteAbs = join(dir, noteRel);
  const archiveRel = "10 - Projects/Archived tasks.md";
  const archiveAbs = join(dir, archiveRel);
  const note = [
    "# 2025 Tasks",
    "",
    "## Shop",
    "",
    "* [ ]  open one",
    "* [X]  done with image",
    "  ![image](i/x.png)",
    "* [X] ",
    "  | a | b |",
    "  | - | - |",
    "  | 1 | 2 |",
    "",
    "## Later",
    "",
    "* [x] dash lower",
    "* plain bullet",
    "",
    "```",
    "* [x] not a task in code",
    "```",
    "",
    "After.",
    "",
  ].join("\n");
  writeFileSync(noteAbs, note, "utf8");
  const app = createNotesServer({ port: 0, vaultRoot: dir });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const post = (body) =>
    fetch(`${base}/api/tasks/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const read = async (rel) => (await fetch(`${base}/api/note?path=${encodeURIComponent(rel)}`)).json();

  try {
    const loaded = await read(noteRel);
    assert.equal(loaded.editable, true);

    // Validation: stale sha -> 409 with the server copy; bad line -> 400; nothing is written.
    const stale = await post({ path: noteRel, baseSha256: "0".repeat(64), all: true });
    assert.equal(stale.status, 409);
    assert.match((await stale.json()).error, /conflict/);
    const badLine = await post({ path: noteRel, baseSha256: loaded.sha256, line: 999 });
    assert.equal(badLine.status, 400);
    assert.match((await badLine.json()).error, /not on a task/);
    const openTask = await post({ path: noteRel, baseSha256: loaded.sha256, line: 4 });
    assert.equal(openTask.status, 400);
    assert.match((await openTask.json()).error, /not completed/);
    const noLine = await post({ path: noteRel, baseSha256: loaded.sha256 });
    assert.equal(noLine.status, 400);
    assert.equal(existsSync(archiveAbs), false, "failed requests must not create the archive");
    assert.equal(readFileSync(noteAbs, "utf8"), note, "failed requests must not touch the note");

    // Cursor mode: caret on the image continuation line (6) resolves to "done with image" (5) and
    // the sub-block travels with it. The archive file is created next to the note.
    const single = await post({ path: noteRel, baseSha256: loaded.sha256, line: 6 });
    assert.equal(single.status, 200);
    const s = await single.json();
    assert.equal(s.archived, 1);
    assert.equal(s.archivePath, archiveRel);
    assert.equal(s.archiveCreated, true);
    assert.equal(s.archivePreviousContent, null);
    assert.equal(s.previousContent, note);
    const noteAfter1 = readFileSync(noteAbs, "utf8");
    assert.equal(noteAfter1, s.updatedContent);
    assert.ok(!noteAfter1.includes("done with image"));
    assert.ok(noteAfter1.includes("* [ ]  open one\n* [X] \n  | a | b |"), "sibling tasks must stay in place");
    assert.equal(
      readFileSync(archiveAbs, "utf8"),
      "# Archived tasks\n\n* [X]  done with image\n  ![image](i/x.png)\n",
    );
    assert.equal(s.archiveContent, readFileSync(archiveAbs, "utf8"));

    // All mode: the remaining completed tasks (table task, dash task) move; open/plain/code stay.
    const loaded2 = await read(noteRel);
    assert.equal(loaded2.sha256, s.sha256);
    const all = await post({ path: noteRel, baseSha256: loaded2.sha256, all: true });
    assert.equal(all.status, 200);
    const a = await all.json();
    assert.equal(a.archived, 2);
    assert.equal(a.archiveCreated, false);
    assert.equal(a.archiveSha256.length, 64);
    const noteAfter2 = readFileSync(noteAbs, "utf8");
    assert.ok(!noteAfter2.includes("| a | b |"));
    assert.ok(!noteAfter2.includes("dash lower"));
    for (const keep of ["open one", "plain bullet", "not a task in code", "After.", "## Later"]) {
      assert.ok(noteAfter2.includes(keep), `lost: ${keep}`);
    }
    const archive2 = readFileSync(archiveAbs, "utf8");
    assert.equal(
      archive2,
      [
        "# Archived tasks",
        "",
        "* [X]  done with image",
        "  ![image](i/x.png)",
        "",
        "* [X] ",
        "  | a | b |",
        "  | - | - |",
        "  | 1 | 2 |",
        "* [x] dash lower",
        "",
      ].join("\n"),
    );

    // Nothing left to archive -> ok with archived 0 and unchanged note.
    const loaded3 = await read(noteRel);
    const none = await post({ path: noteRel, baseSha256: loaded3.sha256, all: true });
    assert.equal(none.status, 200);
    const n = await none.json();
    assert.equal(n.archived, 0);
    assert.equal(n.updatedContent, loaded3.content);
    assert.equal(readFileSync(noteAbs, "utf8"), noteAfter2);

    // The archive itself is a normal note: archiving from it is refused, and it is listed.
    const archiveNote = await read(archiveRel);
    assert.equal(archiveNote.editable, true);
    const selfRef = await post({ path: archiveRel, baseSha256: archiveNote.sha256, all: true });
    assert.equal(selfRef.status, 400);
    assert.match((await selfRef.json()).error, /already the task archive/);

    // A stale archive sha (archive edited concurrently) aborts before the note is modified.
    writeFileSync(join(dir, "World-perspectives/Org.md"), "# Org\n\n* [X] a\n* [ ] b\n", "utf8");
    writeFileSync(join(dir, "World-perspectives/Archived tasks.md"), "# Archived tasks\n\n* [X] old\n", "utf8");
    const org = await read("World-perspectives/Org.md");
    const orgNoteBefore = readFileSync(join(dir, "World-perspectives/Org.md"), "utf8");
    writeFileSync(join(dir, "World-perspectives/Archived tasks.md"), "# Archived tasks\n\n* [X] old\n* [X] newer\n", "utf8");
    // A stale note sha is rejected before the archive is touched (no partial two-file write).
    const stale2 = await post({ path: "World-perspectives/Org.md", baseSha256: "f".repeat(64), all: true });
    assert.equal(stale2.status, 409);
    assert.equal(readFileSync(join(dir, "World-perspectives/Org.md"), "utf8"), orgNoteBefore);
    assert.equal(readFileSync(join(dir, "World-perspectives/Archived tasks.md"), "utf8"), "# Archived tasks\n\n* [X] old\n* [X] newer\n");
    // Now with the right sha the existing archive is appended to (not overwritten).
    const ok = await post({ path: "World-perspectives/Org.md", baseSha256: org.sha256, all: true });
    assert.equal(ok.status, 200);
    const okData = await ok.json();
    assert.equal(okData.archivePreviousContent, "# Archived tasks\n\n* [X] old\n* [X] newer\n");
    assert.equal(
      readFileSync(join(dir, "World-perspectives/Archived tasks.md"), "utf8"),
      "# Archived tasks\n\n* [X] old\n* [X] newer\n\n* [X] a\n",
    );
    assert.equal(readFileSync(join(dir, "World-perspectives/Org.md"), "utf8"), "# Org\n\n* [ ] b\n");

    // Undo round-trip through the regular CAS API restores both files exactly.
    const undoNote = await fetch(`${base}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "World-perspectives/Org.md", content: okData.previousContent, baseSha256: okData.sha256 }),
    });
    assert.equal(undoNote.status, 200);
    const undoArchive = await fetch(`${base}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "World-perspectives/Archived tasks.md", content: okData.archivePreviousContent, baseSha256: okData.archiveSha256 }),
    });
    assert.equal(undoArchive.status, 200);
    assert.equal(readFileSync(join(dir, "World-perspectives/Org.md"), "utf8"), "# Org\n\n* [X] a\n* [ ] b\n");
    assert.equal(readFileSync(join(dir, "World-perspectives/Archived tasks.md"), "utf8"), "# Archived tasks\n\n* [X] old\n* [X] newer\n");

    // Origin/JSON enforcement applies like every other mutating route.
    const wrongType = await fetch(`${base}/api/tasks/archive`, { method: "POST", body: "x" });
    assert.equal(wrongType.status, 415);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/config exposes noteExtensions and scopes CORS to allowed parent origins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pwn-cors-"));
  mkdirSync(join(dir, "World-perspectives"), { recursive: true });
  const app = createNotesServer({
    port: 0,
    vaultRoot: dir,
    frameAncestors: ["'self'", "http://127.0.0.1:30141"],
  });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const allowed = await fetch(`${base}/api/config`, {
      headers: { Origin: "http://127.0.0.1:30141" },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("access-control-allow-origin"), "http://127.0.0.1:30141");
    assert.equal(allowed.headers.get("vary"), "Origin");
    const cfg = await allowed.json();
    assert.ok(Array.isArray(cfg.noteExtensions) && cfg.noteExtensions.includes(".md"));
    assert.ok(Array.isArray(cfg.assetExtensions) && cfg.assetExtensions.includes(".pdf") && cfg.assetExtensions.includes(".png"));
    assert.deepEqual(cfg.parentOrigins, ["http://127.0.0.1:30141"]);

    const denied = await fetch(`${base}/api/config`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(denied.status, 200);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NOTES_ALLOWED_HOSTS accepts host:port for Host, Origin, CORS, and frame-ancestors", async () => {
  const dir = makeVault();
  const prevAllowed = process.env.NOTES_ALLOWED_HOSTS;
  process.env.NOTES_ALLOWED_HOSTS = "notes.example.ts.net:8443";
  const app = createNotesServer({ port: 0, vaultRoot: dir });
  const { port } = await app.listen();
  const origin = "https://notes.example.ts.net:8443";
  try {
    const cfgRes = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/api/config", headers: { Host: "notes.example.ts.net:8443", Origin: origin } },
        (res) => {
          let raw = "";
          res.on("data", (c) => { raw += c; });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw) }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.headers["access-control-allow-origin"], origin);
    assert.match(cfgRes.headers["content-security-policy"] || "", /https:\/\/notes\.example\.ts\.net:8443\b/);
    assert.ok(cfgRes.body.parentOrigins.includes(origin));

    const postRes = await fetch(`http://127.0.0.1:${port}/api/note/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ path: "World-perspectives/PortTest.md", content: "# Port test\n" }),
    });
    assert.equal(postRes.status, 201);

    const badHost = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/api/config", headers: { Host: "evil.example:8443" } },
        (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(badHost, 403);
  } finally {
    if (prevAllowed === undefined) delete process.env.NOTES_ALLOWED_HOSTS;
    else process.env.NOTES_ALLOWED_HOSTS = prevAllowed;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/url-title validates input, blocks private targets, and returns fetched titles", async () => {
  const dir = makeVault();
  const realApp = createNotesServer({ port: 0, vaultRoot: dir });
  const { port: realPort } = await realApp.listen();
  const realBase = `http://127.0.0.1:${realPort}`;
  try {
    // Disallowed content type -> 415.
    const badCt = await fetch(`${realBase}/api/url-title`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "https://example.com",
    });
    assert.equal(badCt.status, 415);

    // Disallowed Origin -> 403.
    const badOrigin = await fetch(`${realBase}/api/url-title`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ url: "https://example.com" }),
    });
    assert.equal(badOrigin.status, 403);

    // Non-http scheme -> 400.
    const badScheme = await fetch(`${realBase}/api/url-title`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "file:///etc/passwd" }),
    });
    assert.equal(badScheme.status, 400);

    // Loopback/metadata SSRF targets are blocked safely (no request made).
    for (const target of ["http://127.0.0.1:30141/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/"]) {
      const res = await fetch(`${realBase}/api/url-title`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: target }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.title, null);
      assert.equal(body.source, "blocked");
    }
  } finally {
    await realApp.close();
  }

  const seen = [];
  const mockApp = createNotesServer({
    port: 0,
    vaultRoot: dir,
    urlTitleFetcher: async (url) => {
      seen.push(url);
      return { url, title: "Mocked Page Title", hostname: "example.com", source: "fetch" };
    },
  });
  const { port: mockPort } = await mockApp.listen();
  try {
    const res = await fetch(`http://127.0.0.1:${mockPort}/api/url-title`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/article" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      url: "https://example.com/article",
      title: "Mocked Page Title",
      hostname: "example.com",
      source: "fetch",
    });
    assert.deepEqual(seen, ["https://example.com/article"]);
  } finally {
    await mockApp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseVaultsSpec uses POSIX delimiter, allows spaces/commas/Unicode, and enforces invariants", () => {
  assert.deepEqual(parseVaultsSpec("/tmp/philosophical-movements/"), [
    { id: "philosophical-movements", root: "/tmp/philosophical-movements" },
  ]);
  assert.deepEqual(parseVaultsSpec("custom=/tmp/other:/tmp/My Notes, 2026"), [
    { id: "custom", root: "/tmp/other" },
    { id: "My Notes, 2026", root: "/tmp/My Notes, 2026" },
  ]);
  // Bare path containing '=' must not be misread as an alias.
  assert.deepEqual(parseVaultsSpec("/tmp/dir=1"), [{ id: "dir=1", root: "/tmp/dir=1" }]);
  // NFD input is normalized to NFC.
  assert.deepEqual(parseVaultsSpec(`/tmp/${"Bücher".normalize("NFD")}`), [
    { id: "Bücher", root: `/tmp/${"Bücher".normalize("NFD")}` },
  ]);
  assert.throws(() => parseVaultsSpec("/tmp/Books:/tmp/other/books"), /duplicate vault id/);
  assert.throws(() => parseVaultsSpec("/tmp/.hidden"), /start with "\."/);
  assert.throws(() => parseVaultsSpec("/tmp/pi-web-conversations"), /reserved vault name/);
  assert.throws(() => parseVaultsSpec("/tmp/all"), /reserved vault name/);
  assert.throws(() => parseVaultsSpec("/tmp/(root)"), /reserved vault name/);
  assert.throws(() => parseVaultsSpec("=/tmp/foo"), /missing alias/);
  assert.throws(() => parseVaultsSpec("foo="), /missing path/);
  assert.throws(() => validateVaultId("bad/name"), /path separators/);
  assert.throws(() => validateVaultId("bad\0name"), /control characters/);
});

test("loadVaultsFromConfigFile loads JSON extraVaults and handles spaces/commas/Unicode end-to-end", async () => {
  const dir = makeVault();
  const extraParent = mkdtempSync(join(tmpdir(), "pwn-cfg-extra-"));
  const fancyDir = join(extraParent, "My Notes, Bücher");
  const aliasedDir = join(extraParent, "other");
  mkdirSync(fancyDir, { recursive: true });
  mkdirSync(aliasedDir, { recursive: true });
  writeFileSync(join(fancyDir, "Hello.md"), "# Hello\n\nworld\n", "utf8");
  writeFileSync(join(aliasedDir, "Two.md"), "# Two\n\nsecond\n", "utf8");

  // Missing optional file returns []; missing required file throws.
  const missingFile = join(extraParent, "missing.json");
  assert.deepEqual(loadVaultsFromConfigFile(missingFile), []);
  assert.throws(() => loadVaultsFromConfigFile(missingFile, { required: true }), /config file not found/);

  const badJson = join(extraParent, "bad.json");
  writeFileSync(badJson, "{not json", "utf8");
  assert.throws(() => loadVaultsFromConfigFile(badJson, { required: true }), /invalid JSON/);

  const badShape = join(extraParent, "bad-shape.json");
  writeFileSync(badShape, JSON.stringify({ extraVaults: [123] }), "utf8");
  assert.throws(() => loadVaultsFromConfigFile(badShape, { required: true }), /path string or/);

  const cfgFile = join(extraParent, "pi-web-notes.json");
  writeFileSync(
    cfgFile,
    JSON.stringify({
      extraVaults: [
        fancyDir,
        { path: aliasedDir, name: "Custom Label" },
      ],
    }),
    "utf8",
  );

  const app = createNotesServer({ port: 0, vaultRoot: dir, configFile: cfgFile });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const cfg = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfg.displayRoot, cfg.vaultRoot);
    assert.deepEqual(
      cfg.roots.map((r) => r.id),
      [null, "My Notes, Bücher", "Custom Label"],
    );
    const notes = await (await fetch(`${base}/api/notes`)).json();
    assert.ok(notes.folders.includes("My Notes, Bücher"));
    assert.ok(notes.folders.includes("Custom Label"));
    // NFD-encoded folder prefix resolves cleanly to the NFC vault id.
    const nfdPath = `${"My Notes, Bücher".normalize("NFD")}/Hello.md`;
    const readRes = await fetch(`${base}/api/note?${new URLSearchParams({ path: nfdPath })}`);
    assert.equal(readRes.status, 200);
    const note = await readRes.json();
    assert.equal(note.path, "My Notes, Bücher/Hello.md");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(extraParent, { recursive: true, force: true });
  }
});

test("multi-vault: extra vaults default to directory basename, aggregates merge, primary paths unchanged", async () => {
  const dir = makeVault();
  const extraParent = mkdtempSync(join(tmpdir(), "pwn-srv-extra-"));
  const dir2 = join(extraParent, "philosophical-movements");
  const vaultId = "philosophical-movements";
  mkdirSync(join(dir2, "Value-Matrix"), { recursive: true });
  writeFileSync(join(dir2, "README.md"), "# Philosophical Movements\n\noverview\n", "utf8");
  writeFileSync(join(dir2, "Value-Matrix/Ethics.md"), "# Ethics\n\ncontent\n", "utf8");
  writeFileSync(join(dir2, "Value-Matrix/plot.png"), Buffer.from([137, 80, 78, 71]));
  const app = createNotesServer({
    port: 0,
    vaultRoot: dir,
    vaultsSpec: `${dir2}/`,
  });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    // Config exposes all roots; primary entry keeps the legacy vaultRoot field.
    const cfg = await (await fetch(`${base}/api/config`)).json();
    assert.deepEqual(cfg.roots, [
      { id: null, root: realpathSync(dir), primary: true },
      { id: vaultId, root: realpathSync(dir2), primary: false },
    ]);

    // Merged notes list: primary paths bare, extra vault prefixed; folders include the directory name.
    const notes = await (await fetch(`${base}/api/notes`)).json();
    const paths = notes.notes.map((n) => n.path);
    assert.ok(paths.includes("World-perspectives/Alpha.md"));
    assert.ok(paths.includes(`${vaultId}/README.md`));
    assert.ok(paths.includes(`${vaultId}/Value-Matrix/Ethics.md`));
    assert.ok(notes.folders.includes(vaultId));
    const extraNote = notes.notes.find((n) => n.path === `${vaultId}/README.md`);
    assert.equal(extraNote.topFolder, vaultId);
    assert.equal(extraNote.folder, vaultId);

    // Folder filter works on prefixed paths.
    const filtered = await (await fetch(`${base}/api/notes?folder=${vaultId}/Value-Matrix`)).json();
    assert.deepEqual(filtered.notes.map((n) => n.path), [`${vaultId}/Value-Matrix/Ethics.md`]);

    // Read + CAS write through the prefix.
    const loaded = await (await fetch(`${base}/api/note?path=${vaultId}/README.md`)).json();
    assert.equal(loaded.title, "README");
    assert.equal(loaded.path, `${vaultId}/README.md`); // response paths round-trip UI-prefixed
    const save = await fetch(`${base}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: loaded.path, content: "# Philosophical Movements\n\nedited\n", baseSha256: loaded.sha256 }),
    });
    assert.equal(save.status, 200);
    assert.equal(readFileSync(join(dir2, "README.md"), "utf8"), "# Philosophical Movements\n\nedited\n");

    // Create + rename inside the extra vault; bare vault id is rejected.
    const created = await fetch(`${base}/api/note/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: `${vaultId}/Value-Matrix/New.md`, content: "# New\n" }),
    });
    assert.equal(created.status, 201);
    assert.equal(readFileSync(join(dir2, "Value-Matrix/New.md"), "utf8"), "# New\n");
    assert.equal((await fetch(`${base}/api/note?path=${vaultId}`)).status, 400);
    const sameVaultRename = await fetch(`${base}/api/note/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: `${vaultId}/Value-Matrix/New.md`, to: `${vaultId}/Value-Matrix/Renamed.md` }),
    });
    assert.equal(sameVaultRename.status, 200);
    const renamed = await sameVaultRename.json();
    assert.equal(renamed.from, `${vaultId}/Value-Matrix/New.md`);
    assert.equal(renamed.path, `${vaultId}/Value-Matrix/Renamed.md`);
    assert.equal(renamed.displayPath, `${vaultId}/Value-Matrix/Renamed.md`);
    const crossRename = await fetch(`${base}/api/note/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: `${vaultId}/Value-Matrix/Renamed.md`, to: "World-perspectives/Moved.md" }),
    });
    assert.equal(crossRename.status, 400);

    // Assets resolve inside the extra vault.
    const asset = await fetch(`${base}/api/asset?note=${vaultId}/Value-Matrix/Ethics.md&ref=plot.png`);
    assert.equal(asset.status, 200);

    // Manifest, tags, and search include prefixed extra entries.
    const manifest = await (await fetch(`${base}/api/manifest`)).json();
    assert.ok(manifest.entries.some((e) => e.path === `${vaultId}/README.md`));
    const tags = await (await fetch(`${base}/api/tags`)).json();
    assert.ok(Array.isArray(tags.tags));
    const search = await (await fetch(`${base}/api/search?q=edited`)).json();
    const hit = search.results.find((r) => r.path === `${vaultId}/README.md`);
    assert.ok(hit);
    assert.equal(hit.folder, vaultId);
    const subSearch = await (await fetch(`${base}/api/search?q=Ethics`)).json();
    const subHit = subSearch.results.find((r) => r.path === `${vaultId}/Value-Matrix/Ethics.md`);
    assert.ok(subHit);
    assert.equal(subHit.folder, `${vaultId}/Value-Matrix`);

    // Task archive inside the extra vault stays in the extra vault.
    const eth = await (await fetch(`${base}/api/note?path=${vaultId}/Value-Matrix/Ethics.md`)).json();
    const withTask = `${eth.content}\n- [x] done thing\n`;
    const savedEth = await fetch(`${base}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: eth.path, content: withTask, baseSha256: eth.sha256 }),
    });
    const savedJson = await savedEth.json();
    const archive = await fetch(`${base}/api/tasks/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: eth.path, baseSha256: savedJson.sha256, all: true }),
    });
    assert.equal(archive.status, 200);
    assert.equal(existsSync(join(dir2, "Value-Matrix/Archived tasks.md")), true);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(extraParent, { recursive: true, force: true });
  }
});

test("multi-vault: rejects nested roots, primary shadowing, and unknown prefixes fall through", async () => {
  const dir = makeVault();
  const dir2 = mkdtempSync(join(tmpdir(), "pwn-srv-extra-"));
  writeFileSync(join(dir2, "A.md"), "a", "utf8");
  // Nested root inside dir2 → startup error.
  mkdirSync(join(dir2, "sub"), { recursive: true });
  assert.throws(
    () => createNotesServer({ port: 0, vaultRoot: dir, extraVaults: [{ id: "x", root: dir2 }, { id: "y", root: join(dir2, "sub") }] }),
    /must not nest/,
  );
  // Id shadowing a top-level primary entry → startup error.
  assert.throws(
    () => createNotesServer({ port: 0, vaultRoot: dir, extraVaults: [{ id: "World-perspectives", root: dir2 }] }),
    /shadows a top-level entry/,
  );
  // Known prefix resolves in the extra vault; unknown prefixes land in the primary vault (404, not 403).
  const app = createNotesServer({ port: 0, vaultRoot: dir, extraVaults: [{ id: "philosophical-movements", root: dir2 }] });
  const { port } = await app.listen();
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/note?path=philosophical-movements/A.md`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/note?path=nope/A.md`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/note?path=World-perspectives/Alpha.md`)).status, 200);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});
