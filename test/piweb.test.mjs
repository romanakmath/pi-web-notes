import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiWebClient, loadPiWebPassword, PiWebError } from "../server/piweb.mjs";
import { createNotesServer } from "../server/server.mjs";

function startMockServer(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => resolve(raw ? JSON.parse(raw) : null));
  });
}

test("loadPiWebPassword parses env file syntax and honors precedence", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwn-env-"));
  const envFile = join(dir, "pi-web.env");
  const prev = process.env.PI_WEB_PASSWORD;
  delete process.env.PI_WEB_PASSWORD;
  try {
    writeFileSync(
      envFile,
      [
        "# PI_WEB_PASSWORD=commented-out",
        'export PI_WEB_PASSWORD="quoted-value"',
        "",
      ].join("\n"),
      "utf8",
    );
    assert.equal(loadPiWebPassword(envFile), "quoted-value");

    writeFileSync(envFile, "PI_WEB_PASSWORD=plain-secret # trailing comment\n", "utf8");
    assert.equal(loadPiWebPassword(envFile), "plain-secret");

    writeFileSync(envFile, "PI_WEB_PASSWORD='single-quoted'\n", "utf8");
    assert.equal(loadPiWebPassword(envFile), "single-quoted");

    writeFileSync(envFile, "# disabled\nPORT=30141\n", "utf8");
    assert.equal(loadPiWebPassword(envFile), null);

    assert.equal(loadPiWebPassword(join(dir, "missing.env")), null);
    assert.equal(loadPiWebPassword(envFile, "explicit-pw"), "explicit-pw");

    process.env.PI_WEB_PASSWORD = "from-env";
    assert.equal(loadPiWebPassword(envFile), "from-env");
    assert.equal(loadPiWebPassword(envFile, "explicit-pw"), "explicit-pw");
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_PASSWORD;
    else process.env.PI_WEB_PASSWORD = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-web 0.25.0 API contract: sessions, resolveSessionRef, isBusy, create, rename, model, prompt", async () => {
  const seen = [];
  let agentState = { isStreaming: false, isPromptRunning: false, isBashRunning: false, isCompacting: false };
  let promptResp = { status: 200, body: { success: true, data: null } };

  const mock = await startMockServer(async (req, res) => {
    const body = await readJson(req);
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    res.setHeader("Content-Type", "application/json");

    if (req.method === "GET" && req.url === "/api/sessions") {
      // Matches pi-web 0.25.0 response shape (extra keys ignored cleanly).
      res.end(JSON.stringify({
        sessions: [
          { id: "01a2adff-3757-740b-9628-79d631e76630" },
          { id: "deadbeef-1111-2222-3333-444455556666" },
          { id: "deadbeef-9999-8888-7777-666655554444" },
        ],
        sessionListVersion: 42,
        runningSessionIds: ["01a2adff-3757-740b-9628-79d631e76630"],
        awaitingInputSessionIds: [],
        completionNotificationSuppressedSessionIds: [],
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/agent/deadbeef-1111-2222-3333-444455556666") {
      res.end(JSON.stringify({ running: true, state: agentState }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/agent/idle-no-state") {
      res.end(JSON.stringify({ running: false }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/agent/new") {
      // Matches pi-web 0.25.0 ensure_session response shape.
      res.end(JSON.stringify({
        success: true,
        sessionId: "01a2ae03-ae9e-7038-a111-52fc117f1cab",
        data: null,
        model: { provider: body.provider, modelId: body.modelId },
        thinkingLevel: body.thinkingLevel,
      }));
      return;
    }
    if (req.method === "PATCH" && req.url === "/api/sessions/01a2ae03-ae9e-7038-a111-52fc117f1cab") {
      // Matches pi-web 0.25.0 PATCH response shape ({ ok: true }).
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/agent/01a2ae03-ae9e-7038-a111-52fc117f1cab") {
      if (body.type === "prompt") {
        res.statusCode = promptResp.status;
        res.end(JSON.stringify(promptResp.body));
        return;
      }
      res.end(JSON.stringify({ success: true, data: null }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });

  try {
    const client = createPiWebClient({ baseUrl: mock.url, password: "pw" });

    const snap = await client.listSessions();
    assert.equal(snap.sessions.length, 3);
    assert.deepEqual([...snap.runningIds], ["01a2adff-3757-740b-9628-79d631e76630"]);

    // resolveSessionRef matches ignoring hyphens when no hyphen is given, and exact prefix when hyphenated.
    const r = await client.resolveSessionRef("#01a2adff", snap);
    assert.equal(r.sessionId, "01a2adff-3757-740b-9628-79d631e76630");
    const rHyphen = await client.resolveSessionRef("01a2adff-3757", snap);
    assert.equal(rHyphen.sessionId, "01a2adff-3757-740b-9628-79d631e76630");

    await assert.rejects(
      () => client.resolveSessionRef("01a2", snap),
      (err) => err instanceof PiWebError && err.status === 400,
    );
    await assert.rejects(
      () => client.resolveSessionRef("cafebabe", snap),
      (err) => err instanceof PiWebError && err.status === 404,
    );
    await assert.rejects(
      () => client.resolveSessionRef("deadbeef", snap),
      (err) => err instanceof PiWebError && err.status === 409,
    );

    // isBusy shortcuts via runningIds without extra GET.
    const before = seen.length;
    assert.equal(await client.isBusy("01a2adff-3757-740b-9628-79d631e76630", snap.runningIds), true);
    assert.equal(seen.length, before);

    assert.equal(await client.isBusy("idle-no-state", new Set()), false);
    for (const flag of ["isStreaming", "isPromptRunning", "isBashRunning", "isCompacting"]) {
      agentState = { isStreaming: false, isPromptRunning: false, isBashRunning: false, isCompacting: false, [flag]: true };
      assert.equal(await client.isBusy("deadbeef-1111-2222-3333-444455556666", new Set()), true, flag);
    }
    agentState = { isStreaming: false, isPromptRunning: false, isBashRunning: false, isCompacting: false };
    assert.equal(await client.isBusy("deadbeef-1111-2222-3333-444455556666", new Set()), false);

    // createSession sends ensure_session and returns sessionId.
    const sid = await client.createSession({
      cwd: "/tmp",
      provider: "zai",
      modelId: "glm-5.3-flash",
      thinkingLevel: "low",
    });
    assert.equal(sid, "01a2ae03-ae9e-7038-a111-52fc117f1cab");

    // setSessionName accepts pi-web 0.25.0 { ok: true }.
    await client.setSessionName(sid, "Test inquiry");
    await client.setModel(sid, "meridian-agy", "gemini-helium");
    await client.setThinkingLevel(sid, "xhigh");

    // Real pi-web returns data: null (no disposition); defaults to "started".
    assert.equal(await client.prompt(sid, "hello"), "started");

    // Explicit disposition is preserved.
    promptResp = { status: 200, body: { success: true, data: { disposition: "queued" } } };
    assert.equal(await client.prompt(sid, "follow up"), "queued");

    // prompt_rejected maps to 409.
    promptResp = { status: 409, body: { code: "prompt_rejected", accepted: false, error: "busy" } };
    await assert.rejects(
      () => client.prompt(sid, "blocked"),
      (err) => err instanceof PiWebError && err.status === 409 && /busy/.test(err.message),
    );

    // Authorization header is Basic pi:<password>.
    const expectedAuth = `Basic ${Buffer.from("pi:pw", "utf8").toString("base64")}`;
    assert.ok(seen.every((s) => s.auth === expectedAuth));
  } finally {
    await mock.close();
  }
});

test("pi-web client maps 401 and unreachable errors to clean PiWebError codes", async () => {
  const unauth = await startMockServer((_req, res) => {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "unauthorized" }));
  });
  let deadUrl;
  try {
    const c1 = createPiWebClient({ baseUrl: unauth.url });
    await assert.rejects(
      () => c1.listSessions(),
      (err) => err instanceof PiWebError && err.status === 502 && /PI_WEB_PASSWORD/.test(err.message),
    );
    deadUrl = unauth.url;
  } finally {
    await unauth.close();
  }

  const c2 = createPiWebClient({ baseUrl: deadUrl, timeoutMs: 2000 });
  await assert.rejects(
    () => c2.listSessions(),
    (err) => err instanceof PiWebError && err.status === 503 && /not reachable/.test(err.message),
  );
});

test("server sets frame-ancestors CSP allowing pi-web local and configured remote hosts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pwn-csp-"));
  mkdirSync(join(dir, "World-perspectives"), { recursive: true });
  const prevAllowed = process.env.NOTES_ALLOWED_HOSTS;
  process.env.NOTES_ALLOWED_HOSTS = "notes.example.ts.net";
  const app = createNotesServer({ port: 0, vaultRoot: dir });
  const { port } = await app.listen();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const csp = res.headers.get("content-security-policy") || "";
    assert.match(csp, /frame-ancestors\b/);
    assert.match(csp, /'self'/);
    assert.match(csp, /http:\/\/127\.0\.0\.1:30141\b/);
    assert.match(csp, /http:\/\/localhost:30141\b/);
    assert.match(csp, /https:\/\/notes\.example\.ts\.net\b/);
  } finally {
    if (prevAllowed === undefined) delete process.env.NOTES_ALLOWED_HOSTS;
    else process.env.NOTES_ALLOWED_HOSTS = prevAllowed;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
