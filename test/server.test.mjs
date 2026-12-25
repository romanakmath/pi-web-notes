import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNotesServer } from "../server/server.mjs";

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
