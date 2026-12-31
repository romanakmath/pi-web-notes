#!/usr/bin/env node
/**
 * End-to-end headless Edge test against a temp vault (never touches ~/Notes
 * or the running pi-web). Verifies:
 *   - zero external/CDN requests, zero console errors, zero exceptions
 *   - World-perspectives default filter, hidden Trash/Conflicts toggle
 *   - opening a note does NOT dirty or rewrite it
 *   - relative preview image resolves via /api/asset WITHOUT changing Markdown source
 *   - real edit + save updates disk; external edit while dirty shows 409 conflict banner
 *   - mobile viewport (390x844): no horizontal overflow, outline hidden by default
 */
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createNotesServer } from "../server/server.mjs";

const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const CDP_PORT = 9391;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const vaultDir = mkdtempSync(join(tmpdir(), "pwn-e2e-vault-"));
mkdirSync(join(vaultDir, "World-perspectives/i"), { recursive: true });
mkdirSync(join(vaultDir, "Trash"), { recursive: true });
mkdirSync(join(vaultDir, "pi-web-conversations"), { recursive: true });

const noteOrig = "# Sample\n\nÜber Straße — Модель мира\n\n![](i/dot.png)\n";
writeFileSync(join(vaultDir, "World-perspectives/Sample.md"), noteOrig, "utf8");
writeFileSync(join(vaultDir, "World-perspectives/i/dot.png"), PNG_1X1);
writeFileSync(join(vaultDir, "Trash/Old.md"), "# Old\n", "utf8");
writeFileSync(join(vaultDir, "pi-web-conversations/Secret.md"), "# Dup\n", "utf8");

const inquiryNote = [
  "# Top",
  "",
  "## First question #glm5_4 #llm_prompt",
  "Explain gravity briefly.",
  "",
  "## Second question #helium #high #llm_prompt",
  "Check helium effort handling.",
  "",
  "## Third keep",
  "Stay untouched.",
  "",
].join("\n");
writeFileSync(join(vaultDir, "World-perspectives/Inquiry.md"), inquiryNote, "utf8");

const followUpId = "aaaa1111-2222-3333-4444-555566667777";
const busyFollowUpId = "bbbb1111-2222-3333-4444-555566667777";
const piWebCalls = [];
let piWebSeq = 0;
const mockPiWeb = http.createServer((req, res) => {
  if (req.method === "GET" && req.url.startsWith("/harness")) {
    const q = new URL(req.url, "http://127.0.0.1");
    const iframeSrc = q.searchParams.get("src") || "";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><body><iframe id="notes" src="${iframeSrc.replace(/"/g, "&quot;")}" style="width:900px;height:700px;border:0"></iframe><script>
      window.__msgs = [];
      window.__ready = null;
      window.addEventListener("message", (e) => {
        window.__msgs.push({ origin: e.origin, data: e.data });
        if (e.data && e.data.type === "pi-notes:ready") window.__ready = e.data;
      });
      window.__sendOpen = (msg, targetOrigin) => new Promise((resolve) => {
        const requestId = "req-" + Math.random().toString(36).slice(2);
        const handler = (e) => {
          if (e.data && e.data.type === "pi-notes:open-result" && e.data.requestId === requestId) {
            window.removeEventListener("message", handler);
            resolve({ origin: e.origin, data: e.data });
          }
        };
        window.addEventListener("message", handler);
        document.getElementById("notes").contentWindow.postMessage({ type: "pi-notes:open", requestId, ...msg }, targetOrigin);
      });
    </script></body></html>`);
    return;
  }
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : null;
    piWebCalls.push({ method: req.method, url: req.url, body });
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url === "/api/sessions") {
      res.end(JSON.stringify({
        sessions: [
          { id: followUpId, cwd: "/tmp/follow", name: "Existing Thread" },
          { id: busyFollowUpId, cwd: "/tmp/busy", name: "Busy Thread" },
        ],
        runningSessionIds: [busyFollowUpId],
      }));
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/api/agent/")) {
      const sid = req.url.slice("/api/agent/".length);
      res.end(JSON.stringify({
        running: sid === busyFollowUpId,
        state: { isStreaming: sid === busyFollowUpId, isPromptRunning: false },
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/agent/new") {
      res.end(JSON.stringify({ success: true, sessionId: `e2e-sess-${++piWebSeq}` }));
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
const mockPiWebPort = mockPiWeb.address().port;

const mockPiWebUrl = `http://127.0.0.1:${mockPiWebPort}`;

const urlTitleCalls = [];
const mockTitles = new Map([
  ["https://example.com/guide", "Awesome Guide - YouTube"],
  ["https://example.com/sv", "SV Title | GitHub"],
  ["https://example.com/rich", "Rich Title – Wikipedia"],
]);
const app = createNotesServer({
  port: 0,
  vaultRoot: vaultDir,
  piWebUrl: mockPiWebUrl,
  frameAncestors: ["'self'", mockPiWebUrl],
  urlTitleFetcher: async (rawUrl) => {
    urlTitleCalls.push(rawUrl);
    if (mockTitles.has(rawUrl)) {
      return { url: rawUrl, title: mockTitles.get(rawUrl), hostname: new URL(rawUrl).hostname, source: "fetch" };
    }
    return { url: rawUrl, title: null, hostname: new URL(rawUrl).hostname, source: "error" };
  },
});
const { port } = await app.listen();
const baseUrl = `http://127.0.0.1:${port}`;

const profile = mkdtempSync(join(tmpdir(), "pwn-e2e-prof-"));
const edge = spawn(
  EDGE,
  ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--window-size=1280,820", "about:blank"],
  { stdio: "ignore" },
);

const cleanup = async () => {
  try { edge.kill("SIGKILL"); } catch {}
  spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  await app.close();
  await new Promise((r) => mockPiWeb.close(r));
  try { rmSync(vaultDir, { recursive: true, force: true }); } catch {}
};

try {
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(200);
    try { page = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === "page"); } catch {}
  }
  assert.ok(page, "headless Edge started");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  const external = [];
  const exceptions = [];
  const consoleErr = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    } else if (m.method === "Network.requestWillBeSent") {
      const u = m.params.request.url;
      if (leavesMachine(u)) external.push(u);
    } else if (m.method === "Runtime.exceptionThrown") {
      exceptions.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || ""));
    } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      consoleErr.push(m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
    }
  };
  const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });

  // Privacy rule: every network request must stay on this machine. Deliberately a host-class rule
  // (loopback only) instead of a URL allow-list: nothing to extend to hide a new destination, and a
  // bypass means rewriting this predicate. The local speech-server probe (dictate.js,
  // 127.0.0.1:31046/health) is loopback, so it passes without being listed.
  const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
  const leavesMachine = (u) => {
    let url;
    try { url = new URL(u); } catch { return true; } // unparsable -> fail closed
    return (url.protocol === "http:" || url.protocol === "https:") && !LOOPBACK.has(url.hostname);
  };
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ": " + (r.exceptionDetails.exception?.description || ""));
    return r.result.value;
  };

  await cdp("Network.enable");
  await cdp("Runtime.enable");
  await cdp("Page.navigate", { url: `${baseUrl}/` });
  for (let i = 0; i < 40; i++) {
    const ready = await ev("Boolean(window.__piWebNotes && document.querySelectorAll('#note-list li').length === 2)");
    if (ready) break;
    await sleep(150);
  }

  // Default filter shows only World-perspectives notes (Trash & pi-web-conversations hidden).
  const initialCount = await ev("document.querySelectorAll('#note-list li').length");
  assert.equal(initialCount, 2, "expected 2 notes in default World-perspectives list");

  // Toggle Trash/Conflicts + All shows Trash/Old.md, still never pi-web-conversations/Secret.md.
  await ev("document.getElementById('filter-all').click(); document.getElementById('hidden-toggle').click();");
  await sleep(300);
  const itemsAfterToggle = await ev("[...document.querySelectorAll('#note-list li')].map(li => li.dataset.path)");
  assert.ok(itemsAfterToggle.includes("Trash/Old.md"), "Trash/Old.md visible after toggle");
  assert.ok(!itemsAfterToggle.some((p) => p.includes("pi-web-conversations")), "pi-web-conversations excluded");
  console.log("PASS  list filters & hidden toggle");

  // Open Sample.md: must NOT dirty or rewrite disk, AND preview image must resolve via /api/asset cleanly.
  await ev("window.__piWebNotes.openNote('World-perspectives/Sample.md')");
  await sleep(600);
  const opened = await ev(`({
    state: window.__piWebNotes.getState(),
    value: window.__piWebNotes.getValue(),
    imgSrcs: [...document.querySelectorAll('#editor img')].map(i => ({ src: i.getAttribute('src'), complete: i.complete, natW: i.naturalWidth })),
  })`);
  assert.equal(opened.state.dirty, false, "opening must not mark dirty");
  assert.equal(readFileSync(join(vaultDir, "World-perspectives/Sample.md"), "utf8"), noteOrig, "opening must not modify disk");
  assert.ok(opened.value.includes("![](i/dot.png)"), `markdown image source mutated: ${opened.value}`);
  if (opened.imgSrcs.length) {
    assert.ok(opened.imgSrcs[0].src.includes("/api/asset?"), `preview img not rewritten: ${opened.imgSrcs[0].src}`);
    assert.ok(opened.imgSrcs[0].natW === 1, `preview img failed to load: ${JSON.stringify(opened.imgSrcs[0])}`);
  }
  console.log("PASS  open read-only + lossless relative image preview", JSON.stringify(opened.imgSrcs));

  // Verify rewritten preview img never leaks into getValue() on save either.
  const valAfterWait = await ev("window.__piWebNotes.getValue()");
  assert.ok(valAfterWait.includes("![](i/dot.png)") && !valAfterWait.includes("/api/asset"), `asset URL leaked into markdown: ${valAfterWait}`);

  // External change while dirty -> triggers 409 conflict banner on save.
  await ev(`(() => {
    const el = document.querySelector('.vditor-ir pre.vditor-reset');
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  })()`);
  await cdp("Input.insertText", { text: "LOCAL_EDIT " });
  await sleep(250);
  const afterType = await ev("({ state: window.__piWebNotes.getState(), val: window.__piWebNotes.getValue() })");
  assert.equal(afterType.state.dirty, true, `expected dirty=true after typing, got ${JSON.stringify(afterType)}`);
  writeFileSync(join(vaultDir, "World-perspectives/Sample.md"), "# Sample\n\nEXTERNAL_CHANGE\n", "utf8");
  await sleep(1400); // wait for autosave (900ms) + SSE
  const banner = await ev("({ hidden: document.getElementById('banner').hidden, text: document.getElementById('banner-text').textContent, status: document.getElementById('status-pill').textContent })");
  assert.equal(banner.hidden, false, `conflict banner must appear on external edit while dirty: ${JSON.stringify(banner)}`);
  assert.ok(readFileSync(join(vaultDir, "World-perspectives/Sample.md"), "utf8").includes("EXTERNAL_CHANGE"), "must not clobber external edit");
  console.log("PASS  conflict detection without clobbering");

  // Inquiry dispatch E2E across IR (+ Undo), SV, and WYSIWYG modes using real Cmd+Shift+Enter.
  const pressCmdShiftEnter = async () => {
    await cdp("Input.dispatchKeyEvent", {
      type: "keyDown",
      modifiers: 12, // Meta(4) + Shift(8)
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 36,
    });
    await cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: 12,
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 36,
    });
  };

  // Switch to Inquiry.md in IR mode (forceReload clears conflict state from Sample.md test).
  await ev("window.__piWebNotes.openNote('World-perspectives/Inquiry.md', { forceReload: true })");
  await sleep(600);
  // Place caret inside the body paragraph under "## First question #glm5_4 #llm_prompt" and type dirty text.
  await ev(`(() => {
    const root = document.querySelector('.vditor-ir pre.vditor-reset');
    const p = [...root.querySelectorAll('p')].find(el => el.textContent.includes('Explain gravity'));
    if (!p) throw new Error('missing IR paragraph');
    root.focus();
    const r = document.createRange();
    r.selectNodeContents(p);
    r.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  })()`);
  await cdp("Input.insertText", { text: " Include examples." });
  await sleep(150);
  const irCursor = await ev("window.__piWebNotes.getCursorHeading()");
  assert.equal(irCursor?.headingIndex, 1, `expected IR headingIndex=1, got ${JSON.stringify(irCursor)}`);
  await pressCmdShiftEnter();
  await sleep(900);
  const afterIr = readFileSync(join(vaultDir, "World-perspectives/Inquiry.md"), "utf8");
  assert.ok(!afterIr.includes("First question"), `IR send did not remove section: ${afterIr}`);
  assert.ok(afterIr.includes("Second question"), `IR send touched wrong section: ${afterIr}`);
  assert.equal(piWebCalls[0]?.body?.provider, "zai");
  assert.equal(piWebCalls[0]?.body?.modelId, "glm-5.4");
  assert.equal(piWebCalls[0]?.body?.thinkingLevel, "max");
  assert.ok(piWebCalls[2]?.body?.message.includes("Include examples."), `dirty edit not flushed before send: ${JSON.stringify(piWebCalls[2])}`);
  const irBannerHidden = await ev("document.getElementById('banner').hidden");
  assert.equal(irBannerHidden, true, "no conflict banner after SSE following IR inquiry send");
  const irToast = await ev("document.getElementById('toast').textContent");
  assert.ok(irToast.includes("glm-5.4"), `unexpected IR toast: ${irToast}`);
  // Click Undo to restore the removed section cleanly.
  await ev("[...document.querySelectorAll('#toast .toast-action')].find(el => el.textContent === 'Undo')?.click()");
  await sleep(400);
  const afterUndo = readFileSync(join(vaultDir, "World-perspectives/Inquiry.md"), "utf8");
  assert.ok(afterUndo.includes("First question"), `Undo did not restore section: ${afterUndo}`);
  console.log("PASS  IR Cmd+Shift+Enter send + dirty flush + Undo");

  // SV mode: send Second question (#helium #high #llm_prompt).
  await ev("document.querySelector('.mode-btn[data-mode=\"sv\"]').click()");
  await sleep(600);
  await ev(`(() => {
    const sv = document.querySelector('textarea.vditor-sv');
    if (!sv) throw new Error('missing textarea.vditor-sv');
    const idx = sv.value.indexOf('Check helium');
    if (idx < 0) throw new Error('missing Check helium text in SV');
    sv.focus();
    sv.setSelectionRange(idx + 4, idx + 4);
  })()`);
  const svCursor = await ev("window.__piWebNotes.getCursorHeading()");
  assert.equal(svCursor?.headingIndex, 2, `expected SV headingIndex=2, got ${JSON.stringify(svCursor)}`);
  piWebCalls.length = 0;
  await pressCmdShiftEnter();
  await sleep(900);
  const afterSv = readFileSync(join(vaultDir, "World-perspectives/Inquiry.md"), "utf8");
  assert.ok(!afterSv.includes("Second question"), `SV send did not remove section: ${afterSv}`);
  assert.ok(afterSv.includes("First question"), `SV send touched First question: ${afterSv}`);
  assert.equal(piWebCalls[0]?.body?.modelId, "gemini-helium");
  assert.equal(piWebCalls[0]?.body?.thinkingLevel, "xhigh");
  console.log("PASS  SV Cmd+Shift+Enter send + helium allowedThinking");

  // WYSIWYG mode: send First question.
  await ev("document.querySelector('.mode-btn[data-mode=\"wysiwyg\"]').click()");
  await sleep(500);
  await ev(`(() => {
    const root = document.querySelector('.vditor-wysiwyg pre.vditor-reset');
    const p = [...root.querySelectorAll('p')].find(el => el.textContent.includes('Explain gravity'));
    if (!p) throw new Error('missing WYSIWYG paragraph');
    root.focus();
    const r = document.createRange();
    r.selectNodeContents(p);
    r.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  })()`);
  const wCursor = await ev("window.__piWebNotes.getCursorHeading()");
  assert.equal(wCursor?.headingIndex, 1, `expected WYSIWYG headingIndex=1, got ${JSON.stringify(wCursor)}`);
  piWebCalls.length = 0;
  await pressCmdShiftEnter();
  await sleep(900);
  const afterW = readFileSync(join(vaultDir, "World-perspectives/Inquiry.md"), "utf8");
  assert.ok(!afterW.includes("First question"), `WYSIWYG send did not remove section: ${afterW}`);
  assert.ok(afterW.includes("Third keep"), `WYSIWYG send touched Third keep: ${afterW}`);
  assert.equal(piWebCalls[0]?.body?.modelId, "glm-5.4");
  console.log("PASS  WYSIWYG Cmd+Shift+Enter send");

  // Switch back to IR mode so mobile check matches original flow.
  await ev("document.querySelector('.mode-btn[data-mode=\"ir\"]').click()");
  await sleep(300);

  // Follow-up #<session_id> via Cmd+Shift+Enter + send-all via Ctrl+Shift+Enter.
  const batchNote = [
    "# Batch",
    "",
    `## Follow idle #${followUpId.slice(0, 8)} #llm_prompt`,
    "Continue existing thread.",
    "",
    "## New flash #glm5_3flash #llm_prompt",
    "Ask flash model.",
    "",
    `## Skip busy #${busyFollowUpId.slice(0, 8)} #llm_prompt`,
    "Busy thread stays.",
    "",
    "## Keep",
    "Untouched.",
    "",
  ].join("\n");
  writeFileSync(join(vaultDir, "World-perspectives/Batch.md"), batchNote, "utf8");
  await ev("window.__piWebNotes.openNote('World-perspectives/Batch.md', { forceReload: true })");
  await sleep(600);
  await ev(`(() => {
    const root = document.querySelector('.vditor-ir pre.vditor-reset');
    const p = [...root.querySelectorAll('p')].find(el => el.textContent.includes('Continue existing'));
    if (!p) throw new Error('missing follow-up paragraph');
    root.focus();
    const r = document.createRange();
    r.selectNodeContents(p);
    r.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  })()`);
  piWebCalls.length = 0;
  await pressCmdShiftEnter();
  await sleep(900);
  const afterFollow = readFileSync(join(vaultDir, "World-perspectives/Batch.md"), "utf8");
  assert.ok(!afterFollow.includes("Follow idle"), `follow-up not removed: ${afterFollow}`);
  assert.ok(afterFollow.includes("New flash"), `Cmd+Shift+Enter touched another section: ${afterFollow}`);
  const followToast = await ev("document.getElementById('toast').textContent");
  assert.ok(followToast.includes("Sent follow-up to #aaaa1111"), `unexpected follow-up toast: ${followToast}`);

  // Restore batchNote and press Ctrl+Shift+Enter to send-all.
  await ev("[...document.querySelectorAll('#toast .toast-action')].find(el => el.textContent === 'Undo')?.click()");
  await sleep(500);
  await ev("document.querySelector('.vditor-ir pre.vditor-reset').focus()");
  piWebCalls.length = 0;
  await cdp("Input.dispatchKeyEvent", {
    type: "keyDown",
    modifiers: 10, // Ctrl(2) + Shift(8)
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 36,
  });
  await cdp("Input.dispatchKeyEvent", {
    type: "keyUp",
    modifiers: 10,
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 36,
  });
  await sleep(1000);
  const afterAll = readFileSync(join(vaultDir, "World-perspectives/Batch.md"), "utf8");
  assert.ok(!afterAll.includes("Follow idle"), `send-all missed Follow idle: ${afterAll}`);
  assert.ok(!afterAll.includes("New flash"), `send-all missed New flash: ${afterAll}`);
  assert.ok(afterAll.includes("Skip busy"), `send-all removed busy section: ${afterAll}`);
  assert.ok(afterAll.includes("## Keep"), `send-all removed Keep: ${afterAll}`);
  const allToast = await ev("document.getElementById('toast').textContent");
  assert.ok(allToast.includes("Sent 2 inquiries · 1 skipped"), `unexpected send-all toast: ${allToast}`);
  const allBanner = await ev("({ hidden: document.getElementById('banner').hidden, text: document.getElementById('banner-text').textContent })");
  assert.equal(allBanner.hidden, false, "expected banner explaining skipped busy section");
  assert.ok(allBanner.text.includes("busy"), `unexpected send-all banner: ${allBanner.text}`);
  console.log("PASS  IR follow-up Cmd+Shift+Enter + send-all Ctrl+Shift+Enter");

  // Hashtag & date AST highlighting (--accent blue, --date-fg brown) in IR & WYSIWYG without altering markdown.
  const tagNote = [
    "# Tag Heading 08-12-2026 #llm_prompt",
    "",
    "08-12-2026 #journal",
    "",
    "Body with #samplehashtag, #über_1, `code #skip_code 08-12-2026`, #abcdef, https://example.com/#frag, 2026-12-08, 31-02-2026.",
    "",
  ].join("\n");
  writeFileSync(join(vaultDir, "World-perspectives/Tags.md"), tagNote, "utf8");
  await ev("window.__piWebNotes.openNote('World-perspectives/Tags.md', { forceReload: true })");
  await sleep(600);
  const irTags = await ev(`(() => {
    const root = document.querySelector('.vditor-ir pre.vditor-reset');
    const spans = [...root.querySelectorAll('.vditor-ir__hashtag')];
    const dateSpans = [...root.querySelectorAll('.vditor-ir__date')];
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent)';
    root.appendChild(probe);
    const accent = getComputedStyle(probe).color;
    probe.style.color = 'var(--date-fg)';
    const dateFg = getComputedStyle(probe).color;
    probe.remove();
    return {
      texts: spans.map(s => s.textContent),
      colors: spans.map(s => getComputedStyle(s).color),
      dateTexts: dateSpans.map(s => s.textContent),
      dateColors: dateSpans.map(s => getComputedStyle(s).color),
      accent,
      dateFg,
    };
  })()`);
  assert.deepEqual(irTags.texts, ["#llm_prompt", "#journal", "#samplehashtag", "#über_1"], `unexpected IR tags: ${JSON.stringify(irTags)}`);
  assert.ok(irTags.colors.every((c) => c === irTags.accent), `IR tags color mismatch: ${JSON.stringify(irTags)}`);
  assert.deepEqual(irTags.dateTexts, ["08-12-2026", "08-12-2026"], `unexpected IR dates: ${JSON.stringify(irTags)}`);
  assert.ok(irTags.dateColors.every((c) => c === irTags.dateFg), `IR dates color mismatch: ${JSON.stringify(irTags)}`);
  const isDirtyTags = await ev("document.getElementById('status-pill').textContent");
  assert.equal(isDirtyTags, "Saved", `opening Tags.md dirtied note: ${isDirtyTags}`);
  console.log("PASS  IR hashtag & date AST styling", JSON.stringify(irTags.texts), irTags.accent, JSON.stringify(irTags.dateTexts), irTags.dateFg);

  // Switch to WYSIWYG and confirm hashtags & dates render colored there too.
  await ev("document.querySelector('.mode-group button[data-mode=\"wysiwyg\"]').click()");
  await sleep(900);
  const wyTags = await ev(`(() => {
    const root = document.querySelector('.vditor-wysiwyg pre.vditor-reset');
    const spans = [...root.querySelectorAll('.vditor-wysiwyg__hashtag')];
    const dateSpans = [...root.querySelectorAll('.vditor-wysiwyg__date')];
    return {
      texts: spans.map(s => s.textContent),
      colors: spans.map(s => getComputedStyle(s).color),
      dateTexts: dateSpans.map(s => s.textContent),
      dateColors: dateSpans.map(s => getComputedStyle(s).color),
    };
  })()`);
  assert.deepEqual(wyTags.texts, ["#llm_prompt", "#journal", "#samplehashtag", "#über_1"], `unexpected WYSIWYG tags: ${JSON.stringify(wyTags)}`);
  assert.ok(wyTags.colors.every((c) => c === irTags.accent), `WYSIWYG tags color mismatch: ${JSON.stringify(wyTags)}`);
  assert.deepEqual(wyTags.dateTexts, ["08-12-2026", "08-12-2026"], `unexpected WYSIWYG dates: ${JSON.stringify(wyTags)}`);
  assert.ok(wyTags.dateColors.every((c) => c === irTags.dateFg), `WYSIWYG dates color mismatch: ${JSON.stringify(wyTags)}`);
  console.log("PASS  WYSIWYG hashtag & date AST styling", JSON.stringify(wyTags.texts), JSON.stringify(wyTags.dateTexts));

  // Switch back to IR, confirm round-trip markdown on disk stayed untouched.
  await ev("document.querySelector('.mode-group button[data-mode=\"ir\"]').click()");
  await sleep(800);
  assert.equal(readFileSync(join(vaultDir, "World-perspectives/Tags.md"), "utf8"), tagNote, "Tags.md mutated on open/mode switch");

  // Completed-task archive: ⌥⇧A moves the task under the caret (with its sub-block) into a sibling
  // "Archived tasks.md"; ⌥A moves every completed task. Real key events across IR, SV, WYSIWYG.
  const tasksNote = [
    "# Tasks",
    "",
    "* [ ]  open one",
    "* [X]  done with image",
    "  ![image](i/dot.png)",
    "* [X] ",
    "  | a | b |",
    "  | - | - |",
    "  | 1 | 2 |",
    "* [x] tick me later",
    "* [ ]  keep me",
    "",
    "## Deep",
    "",
    "* [X] parent done",
    "  - [ ] child open",
    "  - plain child",
    "* [ ] sibling open",
    "",
    "```",
    "* [x] code not task",
    "```",
    "",
    "After.",
    "",
  ].join("\n");
  const tasksRel = "World-perspectives/Tasks.md";
  const archiveRel = "World-perspectives/Archived tasks.md";
  writeFileSync(join(vaultDir, tasksRel), tasksNote, "utf8");
  await ev(`window.__piWebNotes.openNote(${JSON.stringify(tasksRel)}, { forceReload: true })`);
  await sleep(700);
  const pressAltA = async (shift) => {
    const t_modifiers = shift ? 9 : 1; // Alt(1) | Shift(8)
    const t_key = shift ? "Å" : "å";
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", modifiers: t_modifiers, key: t_key, code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 0 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", modifiers: t_modifiers, key: t_key, code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 0 });
  };
  const caretIn = async (mode, needle) => ev(`(() => {
    const t_root = document.querySelector(${JSON.stringify(mode === "wysiwyg" ? ".vditor-wysiwyg pre.vditor-reset" : ".vditor-ir pre.vditor-reset")});
    const t_li = [...t_root.querySelectorAll('li')].filter(el => el.querySelector(':scope > input[type=checkbox], :scope > p > input[type=checkbox]')).find(el => el.textContent.includes(${JSON.stringify(needle)}));
    if (!t_li) throw new Error('missing task t_li: ' + ${JSON.stringify(needle)});
    t_root.focus();
    const walker = document.createTreeWalker(t_li, NodeFilter.SHOW_TEXT);
    let t; while ((t = walker.nextNode())) { if (t.textContent.includes(${JSON.stringify(needle)})) break; }
    if (!t) throw new Error('missing text node');
    const t_r = document.createRange();
    t_r.setStart(t, 1); t_r.collapse(true);
    const t_s = window.getSelection(); t_s.removeAllRanges(); t_s.addRange(t_r);
    return { ok: true };
  })()`);

  // IR: caret on "done with image" (line 3) resolves and ⌥⇧A moves it plus its image line.
  await caretIn("ir", "done with image");
  const taskIrCursor = await ev("window.__piWebNotes.getCursorTask()");
  assert.equal(taskIrCursor?.line, 3, `IR caret→line mismatch: ${JSON.stringify(taskIrCursor)}`);
  assert.equal(taskIrCursor.task.state, "done");
  await pressAltA(true);
  await sleep(700);
  let disk = readFileSync(join(vaultDir, tasksRel), "utf8");
  assert.ok(!disk.includes("done with image") && !disk.includes("![image](i/dot.png)"), `⌥⇧A did not remove IR task: ${disk}`);
  assert.ok(disk.includes("* [ ]  open one\n* [X] \n  | a | b |"), `IR siblings disturbed: ${disk}`);
  assert.equal(readFileSync(join(vaultDir, archiveRel), "utf8"), "# Archived tasks\n\n* [X]  done with image\n  ![image](i/dot.png)\n");
  assert.ok(!(await ev("window.__piWebNotes.getValue()")).includes("å"), "⌥⇧A leaked 'å' into the editor");
  const t_irToast = await ev("document.getElementById('toast').textContent");
  assert.ok(t_irToast.includes("Archived 1 task") && t_irToast.includes("Archived tasks.md"), `unexpected toast: ${t_irToast}`);
  console.log("PASS  IR ⌥⇧A archives the task under the caret with its sub-block");

  // IR: caret on an open task refuses with a hint and changes nothing.
  await caretIn("ir", "open one");
  const openCursor = await ev("window.__piWebNotes.getCursorTask()");
  assert.equal(openCursor?.error, "Task is not completed yet");
  await pressAltA(true);
  await sleep(400);
  assert.equal(readFileSync(join(vaultDir, tasksRel), "utf8"), disk, "⌥⇧A on an open task must not change the note");
  const hintToast = await ev("document.getElementById('toast').textContent");
  assert.ok(hintToast.includes("not completed"), `expected hint toast, got: ${hintToast}`);

  // IR: the empty "[X]" followed by a table renders WITHOUT the vditor-task class; the caret in a
  // table cell must still resolve to that task (and the index of later tasks must not shift).
  await ev(`(() => {
    const root = document.querySelector('.vditor-ir pre.vditor-reset');
    const td = [...root.querySelectorAll('td')].find(el => el.textContent.trim() === '1');
    if (!td) throw new Error('missing table cell');
    root.focus();
    const r = document.createRange(); r.selectNodeContents(td); r.collapse(true);
    const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
  })()`);
  const tableTaskCursor = await ev("window.__piWebNotes.getCursorTask()");
  assert.equal(tableTaskCursor?.line ?? -1, 3, `class-less [X]+table item should resolve to line 3 (after the first removal): ${JSON.stringify(tableTaskCursor)}`);
  assert.ok((await ev("document.querySelector('.vditor-ir pre.vditor-reset li:nth-child(2)').className")) === "", "fixture: the [X]+table item should lack the vditor-task class");
  await caretIn("ir", "keep me");
  const laterCursor = await ev("window.__piWebNotes.getCursorTask()");
  // An open task resolves (and is refused as "not completed"); a shifted index would yield a text mismatch instead.
  assert.equal(laterCursor?.error, "Task is not completed yet", `task after the class-less item must resolve without index shift: ${JSON.stringify(laterCursor)}`);
  console.log("PASS  IR class-less [X]+table item does not shift later task indices");

  // IR: just-ticked checkbox flow. After a real click Vditor leaves the checkbox checked with
  // focus on the input; reproduce that end state (headless Chromium's synthetic clicks are
  // reverted by Vditor's own pipeline), then press ⌥⇧A without clicking into the text.
  const tickBox = await ev(`(() => {
    const root = document.querySelector('.vditor-ir pre.vditor-reset');
    const li = [...root.querySelectorAll('li')].find(el => el.querySelector(':scope > input[type=checkbox], :scope > p > input[type=checkbox]') && el.textContent.includes('tick me later'));
    const input = li.querySelector('input[type=checkbox]');
    input.checked = true;
    input.setAttribute('checked', 'checked');
    input.focus();
    return { active: document.activeElement === input, val: window.__piWebNotes.getValue().split(String.fromCharCode(10)).filter(l => l.includes('tick'))[0] };
  })()`);
  assert.ok((await ev("window.__piWebNotes.getValue()")).includes("* [X]  tick me later"), "checkbox click did not tick the task");
  const tickedCursor = await ev("window.__piWebNotes.getCursorTask()");
  assert.equal(tickedCursor?.line ?? -1, 7, `caret after checkbox click should resolve to the ticked task: ${JSON.stringify(tickedCursor)} (click: ${JSON.stringify(tickBox)})`);
  await pressAltA(true);
  await sleep(700);
  disk = readFileSync(join(vaultDir, tasksRel), "utf8");
  assert.ok(!disk.includes("tick me later"), `⌥⇧A after ticking did not archive: ${disk}`);
  assert.ok(readFileSync(join(vaultDir, archiveRel), "utf8").endsWith("\n\n* [X]  tick me later\n"), "second batch not appended");
  console.log("PASS  IR tick-then-⌥⇧A flow");

  // Undo restores both files exactly.
  await ev("[...document.querySelectorAll('#toast .toast-action')].find(el => el.textContent === 'Undo')?.click()");
  await sleep(600);
  assert.ok(readFileSync(join(vaultDir, tasksRel), "utf8").includes("* [X]  tick me later"), "Undo did not restore the task");
  assert.equal(readFileSync(join(vaultDir, archiveRel), "utf8"), "# Archived tasks\n\n* [X]  done with image\n  ![image](i/dot.png)\n");
  assert.equal(await ev("document.getElementById('status-pill').textContent"), "Saved");
  console.log("PASS  Undo restores note and archive");

  // SV: caret on the table continuation line resolves to the owning task; ⌥⇧A works in the textarea too.
  await ev("document.querySelector('.mode-btn[data-mode=\"sv\"]').click()");
  await sleep(600);
  await ev(`(() => {
    const t_sv = document.querySelector('textarea.vditor-sv');
    const t_idx = t_sv.value.indexOf('| 1 | 2 |');
    t_sv.focus(); t_sv.setSelectionRange(t_idx + 2, t_idx + 2);
  })()`);
  const taskSvCursor = await ev("window.__piWebNotes.getCursorTask()");
  assert.equal(taskSvCursor?.line, 3, `SV caret→line mismatch: ${JSON.stringify(taskSvCursor)}`);
  await pressAltA(true);
  await sleep(700);
  disk = readFileSync(join(vaultDir, tasksRel), "utf8");
  assert.ok(!disk.includes("| a | b |") && !disk.includes("| 1 | 2 |"), `SV ⌥⇧A did not remove table task: ${disk}`);
  assert.ok(!(await ev("document.querySelector('textarea.vditor-sv').value")).includes("å"), "⌥⇧A leaked 'å' into SV textarea");
  console.log("PASS  SV ⌥⇧A archives from a continuation line");

  // WYSIWYG: caret inside the done parent; its nested children travel with it, the open sibling stays.
  await ev("document.querySelector('.mode-btn[data-mode=\"wysiwyg\"]').click()");
  await sleep(700);
  await caretIn("wysiwyg", "parent done");
  const wCursorTask = await ev("window.__piWebNotes.getCursorTask()");
  assert.equal(wCursorTask?.line ?? -1, 8, `WYSIWYG caret→line mismatch: ${JSON.stringify(wCursorTask)}`);
  await pressAltA(true);
  await sleep(700);
  disk = readFileSync(join(vaultDir, tasksRel), "utf8");
  assert.ok(!disk.includes("parent done") && !disk.includes("child open") && !disk.includes("plain child"), `WYSIWYG ⌥⇧A did not move subtree: ${disk}`);
  assert.ok(disk.includes("* [ ] sibling open"), `WYSIWYG ⌥⇧A touched the open sibling: ${disk}`);
  // WYSIWYG serializes the sub-list as a loose list (blank lines between items) on the pre-archive
  // save; the archive must receive exactly what the note held, blank lines included.
  assert.match(
    readFileSync(join(vaultDir, archiveRel), "utf8"),
    /\n\n\* \[X\] parent done\n+  - \[ \] child open\n+  - plain child\n$/,
    "subtree not archived verbatim",
  );
  console.log("PASS  WYSIWYG ⌥⇧A archives a done parent with its sub-list");

  // ⌥A from any mode: every remaining completed task goes; open tasks, code and prose stay.
  await ev("document.querySelector('.mode-btn[data-mode=\"ir\"]').click()");
  await sleep(600);
  await ev("document.querySelector('.vditor-ir pre.vditor-reset').focus()");
  writeFileSync(join(vaultDir, tasksRel), tasksNote, "utf8");
  await ev(`window.__piWebNotes.openNote(${JSON.stringify(tasksRel)}, { forceReload: true })`);
  await sleep(600);
  await pressAltA(false);
  await sleep(700);
  disk = readFileSync(join(vaultDir, tasksRel), "utf8");
  for (const keep of ["open one", "keep me", "sibling open", "code not task", "After.", "## Deep"]) assert.ok(disk.includes(keep), `⌥A lost: ${keep}`);
  for (const gone of ["done with image", "| a | b |", "tick me later", "parent done", "child open"]) assert.ok(!disk.includes(gone), `⌥A kept: ${gone}`);
  const t_allToast = await ev("document.getElementById('toast').textContent");
  assert.ok(t_allToast.includes("Archived 4 tasks"), `unexpected ⌥A toast: ${t_allToast}`);
  const archiveNow = readFileSync(join(vaultDir, archiveRel), "utf8");
  // Vditor re-serializes a task that owns a nested list as a loose list (blank lines, "<p>" wrapper)
  // on the pre-archive save; the archive receives exactly what the note held.
  assert.ok(
    archiveNow.endsWith(
      "\n\n* [X]  done with image\n  ![image](i/dot.png)\n* [X] \n  | a | b |\n  | - | - |\n  | 1 | 2 |\n* [X]  tick me later\n* [X]  parent done\n\n  - [ ]  child open\n\n  - plain child\n",
    ),
    `⌥A batch wrong:\n${archiveNow}`,
  );
  console.log("PASS  ⌥A archives all completed tasks (code/open untouched)");

  // Menu entry path and the archive file itself open as a normal note.
  await ev("document.getElementById('menu-btn').click(); document.querySelector('#menu-pop button[data-action=\"archive-all-tasks\"]').click();");
  await sleep(500);
  const noneToast = await ev("document.getElementById('toast').textContent");
  assert.ok(noneToast.includes("No completed tasks"), `expected empty toast, got: ${noneToast}`);
  await ev(`window.__piWebNotes.openNote(${JSON.stringify(archiveRel)}, { forceReload: true })`);
  await sleep(600);
  assert.ok(await ev(`[...document.querySelectorAll('#note-list li')].some(li => li.dataset.path === ${JSON.stringify(archiveRel)})`), "archive file should be listed next to its notes");
  console.log("PASS  menu action + archive file listed/openable");

  // Mobile viewport sanity check (390x844).
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(250);
  const mobile = await ev(`({
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
    outlineDisplay: getComputedStyle(document.querySelector('#editor .vditor-outline') || document.body).display,
    hasOutlineEl: !!document.querySelector('#editor .vditor-outline'),
  })`);
  assert.equal(mobile.overflowX, false, "no horizontal overflow on mobile");
  if (mobile.hasOutlineEl) assert.equal(mobile.outlineDisplay, "none", "outline must be hidden on mobile");
  console.log("PASS  mobile viewport", JSON.stringify(mobile));

  // Source-line URL boot, IR/Rich/SV jump, dirty preservation, round-trip, 404, and postMessage bridge.
  await cdp("Emulation.clearDeviceMetricsOverride");
  const linesRel = "World-perspectives/Lines.md";
  const linesContent = [
    "---",          // 1
    "title: Lines", // 2
    "---",          // 3
    "",             // 4
    "# Top",        // 5
    "",             // 6
    "- item 1",     // 7
    "  - nested",   // 8
    "- item 2",     // 9
    "",             // 10
    "Target line",  // 11
    "Second line",  // 12
    "",             // 13
    "| A | B |",    // 14
    "| - | - |",    // 15
    "| 1 | 2 |",    // 16
    "",             // 17
  ].join("\n");
  writeFileSync(join(vaultDir, linesRel), linesContent, "utf8");

  await cdp("Page.navigate", { url: `${baseUrl}/?note=${encodeURIComponent(linesRel)}&lines=11-12` });
  for (let i = 0; i < 50; i++) {
    const ok = await ev("Boolean(window.__piWebNotes?.getState().activePath === 'World-perspectives/Lines.md' && document.querySelectorAll('#editor .pwn-line-highlight').length > 0)");
    if (ok) break;
    await sleep(150);
  }
  const irHi = await ev(`[...document.querySelectorAll('#editor .pwn-line-highlight')].map(el => ({ tag: el.tagName, s: el.dataset.lineStart, e: el.dataset.lineEnd, text: el.textContent.trim() }))`);
  assert.equal(irHi.length, 1, `expected 1 highlighted IR block for lines 11-12, got: ${JSON.stringify(irHi)}`);
  assert.equal(irHi[0].s, "11");
  assert.equal(irHi[0].e, "12");
  assert.equal(await ev("window.__piWebNotes.getState().dirty"), false, "URL boot + highlight must not dirty note");
  assert.equal(await ev("window.__piWebNotes.getValue().includes('data-line-')"), false, "getValue must never leak data-line-*");
  assert.equal(readFileSync(join(vaultDir, linesRel), "utf8"), linesContent, "disk file untouched after URL boot + jump");
  console.log("PASS  URL boot ?note=&lines= highlights exact IR block with zero dirty/leak");

  // Nested list item line 8 picks only the nested <li>.
  const nestedJump = await ev("window.__piWebNotes.jumpToLines('L8')");
  assert.equal(nestedJump.highlighted, 1);
  const nestedHi = await ev(`[...document.querySelectorAll('#editor .pwn-line-highlight')].map(el => ({ tag: el.tagName, s: el.dataset.lineStart, e: el.dataset.lineEnd, text: el.textContent.trim() }))`);
  assert.deepEqual(nestedHi, [{ tag: "LI", s: "8", e: "8", text: "nested" }]);
  console.log("PASS  IR nested list item #L8 selects only inner <li>");

  // Rich (WYSIWYG) mode jump works identically.
  await ev("document.querySelector('.mode-btn[data-mode=\"wysiwyg\"]').click()");
  await sleep(600);
  const richJump = await ev("window.__piWebNotes.jumpToLines('14-16')");
  assert.equal(richJump.jumped, true);
  const richHi = await ev(`[...document.querySelectorAll('#editor .pwn-line-highlight')].map(el => ({ tag: el.tagName, s: el.dataset.lineStart, e: el.dataset.lineEnd }))`);
  assert.ok(richHi.length === 1 && richHi[0].tag === "TABLE" && richHi[0].s === "14" && richHi[0].e === "16", `unexpected Rich highlight: ${JSON.stringify(richHi)}`);
  console.log("PASS  Rich (WYSIWYG) mode highlights table 14-16");

  // SV mode exact textarea offset + past-EOF clamp toast.
  await ev("document.querySelector('.mode-btn[data-mode=\"sv\"]').click()");
  await sleep(500);
  const svSel = await ev(`(() => { const r = window.__piWebNotes.jumpToLines('11-12'); const sv = document.querySelector('textarea.vditor-sv'); return { r, sel: sv.value.slice(sv.selectionStart, sv.selectionEnd) }; })()`);
  assert.equal(svSel.sel, "Target line\nSecond line");
  const svClamp = await ev("window.__piWebNotes.jumpToLines('999')");
  assert.equal(svClamp.clamped, true);
  assert.ok((await ev("document.getElementById('toast').textContent")).includes("past end of note"));
  await ev("document.querySelector('.mode-btn[data-mode=\"ir\"]').click()");
  await sleep(500);
  console.log("PASS  SV mode exact selection offsets + past-EOF clamp");

  // 404 clears stale editor and shows straightforward Not found banner.
  const missRes = await ev("window.__piWebNotes.openNote('World-perspectives/Organization.md')");
  assert.equal(missRes.ok, false);
  assert.equal(missRes.status, 404);
  const missDom = await ev(`({
    activePath: window.__piWebNotes.getState().activePath,
    editorHidden: document.getElementById('editor-wrap').hidden,
    emptyHidden: document.getElementById('empty-state').hidden,
    banner: document.getElementById('banner-text').textContent,
    status: document.getElementById('status-pill').textContent,
  })`);
  assert.deepEqual(missDom, {
    activePath: null,
    editorHidden: true,
    emptyHidden: false,
    banner: "Not found: World-perspectives/Organization.md",
    status: "Not found",
  });
  console.log("PASS  404 clears stale editor and shows Not found banner");

  // Smart paste (⌘⇧V) E2E across IR, SV, and WYSIWYG modes using real key events + Clipboard API.
  const pasteRel = "World-perspectives/SmartPaste.md";
  writeFileSync(join(vaultDir, pasteRel), "Hello  world\n\n```js\n\n```\n", "utf8");
  await cdp("Page.bringToFront");
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp("Browser.grantPermissions", {
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    origin: baseUrl,
  });
  const setClipboard = async ({ text = "", html = "" }) => {
    await ev(`(async () => {
      const data = {};
      if (${JSON.stringify(text)}) data["text/plain"] = new Blob([${JSON.stringify(text)}], { type: "text/plain" });
      if (${JSON.stringify(html)}) data["text/html"] = new Blob([${JSON.stringify(html)}], { type: "text/html" });
      await navigator.clipboard.write([new ClipboardItem(data)]);
    })()`);
  };
  const pressCmdShiftV = async () => {
    await cdp("Input.dispatchKeyEvent", {
      type: "keyDown",
      modifiers: 12, // Meta(4) + Shift(8)
      key: "v",
      code: "KeyV",
      windowsVirtualKeyCode: 86,
      nativeVirtualKeyCode: 9,
    });
    await cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: 12,
      key: "v",
      code: "KeyV",
      windowsVirtualKeyCode: 86,
      nativeVirtualKeyCode: 9,
    });
  };
  const setCaretInText = async (selector, needle, offset) => {
    const res = await ev(`(() => {
      const root = document.querySelector(${JSON.stringify(selector)});
      if (!root) return { ok: false, html: "<no root>" };
      root.focus();
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const idx = walker.currentNode.nodeValue.indexOf(${JSON.stringify(needle)});
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(walker.currentNode, idx + ${offset});
          r.collapse(true);
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(r);
          return { ok: true };
        }
      }
      return { ok: false, html: root.innerHTML };
    })()`);
    assert.equal(res.ok, true, `failed to place caret at ${needle}+${offset} in ${selector}; html=${JSON.stringify(res.html)}`);
  };
  const selectTextIn = async (selector, needle) => {
    const ok = await ev(`(() => {
      const root = document.querySelector(${JSON.stringify(selector)});
      if (!root) return false;
      root.focus();
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const idx = walker.currentNode.nodeValue.indexOf(${JSON.stringify(needle)});
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(walker.currentNode, idx);
          r.setEnd(walker.currentNode, idx + ${needle.length});
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(r);
          return true;
        }
      }
      return false;
    })()`);
    assert.equal(ok, true, `failed to select ${needle} in ${selector}`);
  };

  // --- IR mode ---
  await ev("document.querySelector('.mode-btn[data-mode=\"ir\"]').click()");
  await sleep(500);
  await ev(`window.__piWebNotes.openNote(${JSON.stringify(pasteRel)}, { forceReload: true })`);
  await sleep(600);
  urlTitleCalls.length = 0;

  // 1) Plain URL mid-sentence -> server title fetch + brand suffix strip.
  await setClipboard({ text: "https://example.com/guide" });
  await setCaretInText(".vditor-ir pre.vditor-reset", "Hello  world", 6);
  await pressCmdShiftV();
  await sleep(500);
  let md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("Hello [Awesome Guide](https://example.com/guide) world"), `IR plain URL paste failed: ${JSON.stringify(md)}`);
  assert.deepEqual(urlTitleCalls, ["https://example.com/guide"]);
  assert.equal(md.includes("\u200b"), false, `IR ZWSP leaked: ${JSON.stringify(md)}`);

  // 2) Repeat same URL -> cache hit (no extra fetch).
  await setCaretInText(".vditor-ir pre.vditor-reset", "world", 5);
  await pressCmdShiftV();
  await sleep(350);
  md = await ev("window.__piWebNotes.getValue()");
  assert.equal(md.split("[Awesome Guide](https://example.com/guide)").length - 1, 2, `IR cached repeat failed: ${JSON.stringify(md)}`);
  assert.equal(urlTitleCalls.length, 1, `expected client cache hit, got calls: ${JSON.stringify(urlTitleCalls)}`);

  // 3) Instant Copy-Link HTML anchor -> zero network fetch.
  await setClipboard({
    text: "https://example.com/instant",
    html: '<a href="https://example.com/instant">Instant Label | GitHub</a>',
  });
  await setCaretInText(".vditor-ir pre.vditor-reset", "world", 5);
  await pressCmdShiftV();
  await sleep(350);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("[Instant Label](https://example.com/instant)"), `IR instant anchor failed: ${JSON.stringify(md)}`);
  assert.equal(urlTitleCalls.length, 1, `instant anchor must not fetch: ${JSON.stringify(urlTitleCalls)}`);

  // 4) Selection wrap -> [selected](url) with zero fetch.
  await setClipboard({ text: "https://example.com/wrap" });
  await selectTextIn(".vditor-ir pre.vditor-reset", "Hello");
  await pressCmdShiftV();
  await sleep(350);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("[Hello](https://example.com/wrap)"), `IR selection wrap failed: ${JSON.stringify(md)}`);
  assert.equal(urlTitleCalls.length, 1, `selection wrap must not fetch: ${JSON.stringify(urlTitleCalls)}`);

  // 5) Failed title fetch -> hostname fallback.
  await setClipboard({ text: "https://www.offline.example/page" });
  await setCaretInText(".vditor-ir pre.vditor-reset", "world", 5);
  await pressCmdShiftV();
  await sleep(450);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("[offline.example](https://www.offline.example/page)"), `IR fallback failed: ${JSON.stringify(md)}`);
  assert.equal(urlTitleCalls.length, 2);

  // 6) Google AI rich HTML (heading + bold + italic + inline code + nested list + table) via Lute.
  await ev(`window.__piWebNotes.openNote(${JSON.stringify(pasteRel)}, { forceReload: true })`);
  await sleep(500);
  const googleAiHtml = '<h3>Overview</h3><p>This is <strong>bold</strong> and <em>italic</em> and <code>npm test</code>.</p><ul><li>One<ul><li>Nested</li></ul></li><li>Two</li></ul><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1 | x</td><td>2</td></tr></tbody></table>';
  await setClipboard({ text: "Overview This is bold and italic and npm test.", html: googleAiHtml });
  await setCaretInText(".vditor-ir pre.vditor-reset", "Hello  world", 12);
  await pressCmdShiftV();
  await sleep(500);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("### Overview"), `IR rich heading missing: ${JSON.stringify(md)}`);
  assert.ok(md.includes("**bold**"), `IR rich bold missing: ${JSON.stringify(md)}`);
  assert.ok(md.includes("*italic*"), `IR rich italic missing: ${JSON.stringify(md)}`);
  assert.ok(md.includes("`npm test`"), `IR rich code missing: ${JSON.stringify(md)}`);
  assert.ok(md.includes("Nested"), `IR rich nested list missing: ${JSON.stringify(md)}`);
  assert.ok(md.includes("1 \\| x") || md.includes("1 | x"), `IR rich table missing: ${JSON.stringify(md)}`);
  assert.equal(md.includes("\u200b"), false, `IR rich ZWSP leaked: ${JSON.stringify(md)}`);

  // 7) Recall timestamp link HTML.
  await setClipboard({
    text: "00:27 First claim",
    html: '<span><a href="https://www.youtube.com/watch?v=abc&amp;t=27s">00:27</a></span> First claim',
  });
  await setCaretInText(".vditor-ir pre.vditor-reset", "world", 5);
  await pressCmdShiftV();
  await sleep(400);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("[00:27](https://www.youtube.com/watch?v=abc&t=27s) First claim"), `IR Recall link failed: ${JSON.stringify(md)}`);

  // 8) Inside fenced code block -> raw URL verbatim, zero fetch.
  urlTitleCalls.length = 0;
  await setClipboard({ text: "https://example.com/in-code" });
  const inCodeOk = await ev(`(() => {
    const code = document.querySelector('.vditor-ir pre.vditor-reset [data-type="code-block"] code');
    if (!code) return false;
    document.querySelector('.vditor-ir pre.vditor-reset').focus();
    const r = document.createRange();
    r.selectNodeContents(code);
    r.collapse(true);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    return true;
  })()`);
  assert.equal(inCodeOk, true);
  await pressCmdShiftV();
  await sleep(400);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("```js\nhttps://example.com/in-code"), `IR code-block verbatim failed: ${JSON.stringify(md)}`);
  assert.equal(urlTitleCalls.length, 0, `code block paste must not fetch: ${JSON.stringify(urlTitleCalls)}`);
  console.log("PASS  IR ⌘⇧V (fetch, cache, instant anchor, selection wrap, fallback, Google AI HTML, Recall HTML, code block)");

  // --- SV mode ---
  const pasteSvRel = "World-perspectives/SmartPaste-sv.md";
  writeFileSync(join(vaultDir, pasteSvRel), "Hello  world\n\n```js\n\n```\n", "utf8");
  await ev("document.querySelector('.mode-btn[data-mode=\"sv\"]').click()");
  await sleep(500);
  await ev(`window.__piWebNotes.openNote(${JSON.stringify(pasteSvRel)}, { forceReload: true })`);
  await sleep(500);
  urlTitleCalls.length = 0;
  await setClipboard({ text: "https://example.com/sv" });
  await ev(`(() => { const sv = document.querySelector('textarea.vditor-sv'); sv.focus(); sv.setSelectionRange(6, 6); })()`);
  await pressCmdShiftV();
  await sleep(450);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("Hello [SV Title](https://example.com/sv) world"), `SV plain URL failed: ${JSON.stringify(md)}`);
  assert.deepEqual(urlTitleCalls, ["https://example.com/sv"]);

  // SV rich HTML paste (check for ZWSP leakage!).
  await setClipboard({ text: "Overview This is bold and italic and npm test.", html: googleAiHtml });
  await ev(`(() => { const sv = document.querySelector('textarea.vditor-sv'); sv.focus(); sv.setSelectionRange(sv.value.length, sv.value.length); })()`);
  await pressCmdShiftV();
  await sleep(450);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("### Overview") && md.includes("**bold**") && md.includes("*italic*"), `SV rich HTML failed: ${JSON.stringify(md)}`);
  assert.equal(md.includes("\u200b"), false, `SV rich HTML leaked ZWSP: ${JSON.stringify(md)}`);

  // SV inside fenced code block -> raw URL verbatim.
  urlTitleCalls.length = 0;
  await setClipboard({ text: "https://example.com/sv-code" });
  await ev(`(() => { const sv = document.querySelector('textarea.vditor-sv'); const i = sv.value.indexOf('\`\`\`js\\n') + 6; sv.focus(); sv.setSelectionRange(i, i); })()`);
  await pressCmdShiftV();
  await sleep(400);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("\`\`\`js\nhttps://example.com/sv-code"), `SV code block paste failed: ${JSON.stringify(md)}`);
  assert.equal(urlTitleCalls.length, 0);
  console.log("PASS  SV ⌘⇧V (fetch, Google AI HTML without ZWSP, code block)");

  // --- WYSIWYG (Rich) mode ---
  const pasteRichRel = "World-perspectives/SmartPaste-rich.md";
  writeFileSync(join(vaultDir, pasteRichRel), "Hello  world\n\n```js\n\n```\n", "utf8");
  await ev("document.querySelector('.mode-btn[data-mode=\"wysiwyg\"]').click()");
  await sleep(600);
  await ev(`window.__piWebNotes.openNote(${JSON.stringify(pasteRichRel)}, { forceReload: true })`);
  await sleep(500);
  urlTitleCalls.length = 0;
  await setClipboard({ text: "https://example.com/rich" });
  await setCaretInText(".vditor-wysiwyg pre.vditor-reset", "Hello  world", 6);
  await pressCmdShiftV();
  await sleep(450);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("Hello [Rich Title](https://example.com/rich) world"), `WYSIWYG plain URL failed: ${JSON.stringify(md)}`);
  assert.deepEqual(urlTitleCalls, ["https://example.com/rich"]);

  await setClipboard({
    text: "00:27 First claim",
    html: '<span><a href="https://www.youtube.com/watch?v=abc&amp;t=27s">00:27</a></span> First claim',
  });
  await setCaretInText(".vditor-wysiwyg pre.vditor-reset", "world", 5);
  await pressCmdShiftV();
  await sleep(400);
  md = await ev("window.__piWebNotes.getValue()");
  assert.ok(md.includes("[00:27](https://www.youtube.com/watch?v=abc&t=27s) First claim"), `WYSIWYG Recall link failed: ${JSON.stringify(md)}`);
  console.log("PASS  WYSIWYG ⌘⇧V (fetch, Recall HTML)");

  // Search input guard: ⌘⇧V inside #search-input must not fetch URL title.
  urlTitleCalls.length = 0;
  await setClipboard({ text: "https://example.com/search" });
  await ev("document.getElementById('search-input').focus()");
  await pressCmdShiftV();
  await sleep(300);
  assert.equal(urlTitleCalls.length, 0, "search input must not trigger smart paste fetch");
  console.log("PASS  #search-input guard skips smart paste");

  await ev("document.querySelector('.mode-btn[data-mode=\"ir\"]').click()");
  await sleep(500);

  // Undo/redo with real key events: Vditor's built-in ⌘Z and ⌘Y, plus ⌘⇧Z (macOS redo) which
  // Vditor 4 does not bind itself. Each edit waits > undoDelay (800ms) to reach the undo stack.
  const redoRel = "World-perspectives/Redo.md";
  writeFileSync(join(vaultDir, redoRel), "# Redo\n\nBase paragraph.\n", "utf8");
  await ev(`window.__piWebNotes.openNote(${JSON.stringify(redoRel)}, { forceReload: true })`);
  await sleep(600);
  const pressLetter = async (modifiers, key, vk) => {
    const base = { modifiers, key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...base });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  };
  await ev(`(() => {
    const root = document.querySelector('.vditor-ir pre.vditor-reset');
    const p = [...root.querySelectorAll('p')].find(el => el.textContent.includes('Base paragraph'));
    if (!p) throw new Error('missing Redo paragraph');
    root.focus();
    const r = document.createRange();
    r.selectNodeContents(p);
    r.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  })()`);
  await cdp("Input.insertText", { text: " FIRST" });
  await sleep(1000);
  await cdp("Input.insertText", { text: " SECOND" });
  await sleep(1000);
  await pressLetter(4, "z", 90); // ⌘Z
  await sleep(300);
  const rdAfterUndo = await ev("window.__piWebNotes.getValue()");
  assert.ok(rdAfterUndo.includes("FIRST") && !rdAfterUndo.includes("SECOND"), `⌘Z did not undo: ${JSON.stringify(rdAfterUndo)}`);
  await pressLetter(4, "y", 89); // ⌘Y must keep working
  await sleep(300);
  const rdAfterCmdY = await ev("window.__piWebNotes.getValue()");
  assert.ok(rdAfterCmdY.includes("SECOND"), `⌘Y did not redo: ${JSON.stringify(rdAfterCmdY)}`);
  await pressLetter(4, "z", 90);
  await sleep(300);
  const rdAfterUndo2 = await ev("window.__piWebNotes.getValue()");
  assert.ok(!rdAfterUndo2.includes("SECOND"), `second ⌘Z did not undo: ${JSON.stringify(rdAfterUndo2)}`);
  await pressLetter(12, "Z", 90); // ⌘⇧Z = Meta(4) + Shift(8)
  await sleep(300);
  const rdAfterCmdShiftZ = await ev("window.__piWebNotes.getValue()");
  assert.ok(rdAfterCmdShiftZ.includes("SECOND"), `⌘⇧Z did not redo: ${JSON.stringify(rdAfterCmdShiftZ)}`);

  // ⌘Z inside Vditor's 800ms undoDelay must undo the pending edit alone (not the previous one).
  await cdp("Input.insertText", { text: " THIRD" });
  await sleep(100);
  await pressLetter(4, "z", 90);
  await sleep(300);
  const rdFastUndo = await ev("window.__piWebNotes.getValue()");
  assert.ok(rdFastUndo.includes("SECOND") && !rdFastUndo.includes("THIRD"), `fast ⌘Z undid the wrong edit: ${JSON.stringify(rdFastUndo)}`);
  await pressLetter(12, "Z", 90);
  await sleep(300);
  const rdFastRedo = await ev("window.__piWebNotes.getValue()");
  assert.ok(rdFastRedo.includes("THIRD"), `⌘⇧Z after fast ⌘Z did not redo: ${JSON.stringify(rdFastRedo)}`);
  // Caret movement alone must not consume an undo step.
  await sleep(1000);
  for (let i = 0; i < 3; i++) {
    const arrow = { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 };
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...arrow });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...arrow });
  }
  await pressLetter(4, "z", 90);
  await sleep(300);
  const rdAfterCaretUndo = await ev("window.__piWebNotes.getValue()");
  assert.ok(!rdAfterCaretUndo.includes("THIRD"), `⌘Z after a caret move needed two presses: ${JSON.stringify(rdAfterCaretUndo)}`);
  // Typing after an undo invalidates redo: a fast ⌘⇧Z must neither jump back nor drop the new text.
  await cdp("Input.insertText", { text: " FOURTH" });
  await sleep(100);
  await pressLetter(12, "Z", 90);
  await sleep(300);
  const rdAfterTypeRedo = await ev("window.__piWebNotes.getValue()");
  assert.ok(rdAfterTypeRedo.includes("FOURTH") && !rdAfterTypeRedo.includes("THIRD"), `⌘⇧Z after typing clobbered state: ${JSON.stringify(rdAfterTypeRedo)}`);
  // Through autosave + SSE: undo, let the save round-trip, redo must still work.
  await sleep(1000);
  await pressLetter(4, "z", 90);
  await sleep(2000);
  const rdAfterSseUndo = await ev("window.__piWebNotes.getValue()");
  assert.ok(!rdAfterSseUndo.includes("FOURTH"), `⌘Z before autosave did not undo: ${JSON.stringify(rdAfterSseUndo)}`);
  await pressLetter(12, "Z", 90);
  await sleep(300);
  const rdAfterSseRedo = await ev("window.__piWebNotes.getValue()");
  assert.ok(rdAfterSseRedo.includes("FOURTH"), `⌘⇧Z after autosave/SSE did not redo: ${JSON.stringify(rdAfterSseRedo)}`);
  console.log("PASS  IR ⌘Z undo, ⌘Y redo, ⌘⇧Z redo (incl. inside undoDelay, caret move, redo invalidation, autosave)");

  // Cross-frame parent harness: pi-notes:ready + pi-notes:open -> pi-notes:open-result.
  const harnessSrc = `${baseUrl}/?note=${encodeURIComponent(linesRel)}&lines=11-12`;
  await cdp("Page.navigate", { url: `${mockPiWebUrl}/harness?src=${encodeURIComponent(harnessSrc)}` });
  for (let i = 0; i < 60; i++) {
    const r = await ev("Boolean(window.__ready)");
    if (r) break;
    await sleep(150);
  }
  const readyMsg = await ev("window.__ready");
  assert.ok(readyMsg && readyMsg.vaultRoot, `expected pi-notes:ready with vaultRoot, got: ${JSON.stringify(readyMsg)}`);
  const openOk = await ev(`window.__sendOpen({ relPath: ${JSON.stringify(linesRel)}, lines: "L11-L12" }, ${JSON.stringify(baseUrl)})`);
  assert.equal(openOk.data.ok, true);
  assert.equal(openOk.data.highlighted, 1);
  const openMiss = await ev(`window.__sendOpen({ relPath: "World-perspectives/Organization.md" }, ${JSON.stringify(baseUrl)})`);
  assert.equal(openMiss.data.ok, false);
  assert.equal(openMiss.data.status, 404);
  const openBad = await ev(`window.__sendOpen({ relPath: "../escape.md" }, ${JSON.stringify(baseUrl)})`);
  assert.equal(openBad.data.ok, false);
  assert.equal(openBad.data.reason, "invalid");
  const openExcl = await ev(`window.__sendOpen({ relPath: "pi-web-conversations/Secret.md" }, ${JSON.stringify(baseUrl)})`);
  assert.equal(openExcl.data.ok, false);
  assert.equal(openExcl.data.reason, "outside-vault");
  console.log("PASS  cross-frame postMessage bridge (ready, open ok, 404, invalid, excluded)");

  // Relative Markdown links in IR mode: exact encoded path + #L2 jump, dynamic moved-file
  // fallback, ambiguous disambiguation toast, and broken-link preservation.
  mkdirSync(join(vaultDir, "10 - Projects"), { recursive: true });
  const linkSourceOrig = [
    "# Links",
    "",
    "- [Target, note.md](Target%2C%20note.md#L3)",
    "- [Shifted.md](Shifted.md)",
    "- [Archived](../Archived%20tasks.md)",
    "- [Missing](Definitely%20missing.md)",
    "",
  ].join("\n");
  writeFileSync(join(vaultDir, "World-perspectives/Link Source.md"), linkSourceOrig, "utf8");
  writeFileSync(join(vaultDir, "World-perspectives/Target, note.md"), "# Target\n\nSecond line target\n", "utf8");
  writeFileSync(join(vaultDir, "10 - Projects/Shifted.md"), "# Shifted\n\nFound dynamically\n", "utf8");
  writeFileSync(join(vaultDir, "World-perspectives/Archived tasks.md"), "# WP archive\n", "utf8");
  writeFileSync(join(vaultDir, "10 - Projects/Archived tasks.md"), "# Projects archive\n", "utf8");

  await cdp("Page.navigate", { url: `${baseUrl}/?note=${encodeURIComponent("World-perspectives/Link Source.md")}` });
  for (let i = 0; i < 60; i++) {
    const p = await ev("window.__piWebNotes?.getState?.().activePath");
    if (p === "World-perspectives/Link Source.md") break;
    await sleep(150);
  }
  await sleep(300);

  const clickLinkByText = async (label) => {
    const clicked = await ev(`(() => {
      const nodes = [...document.querySelectorAll('.vditor-ir [data-type="a"]')];
      const node = nodes.find((n) => n.textContent.includes(${JSON.stringify(label)}));
      if (!node) return false;
      const target = node.querySelector('.vditor-ir__link') || node;
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    })()`);
    assert.equal(clicked, true, `could not find IR link containing ${label}`);
  };

  // 1. Exact relative link with encoded comma & space + #L3 line jump.
  await clickLinkByText("Target, note.md");
  for (let i = 0; i < 40; i++) {
    if ((await ev("window.__piWebNotes.getState().activePath")) === "World-perspectives/Target, note.md") break;
    await sleep(100);
  }
  assert.equal(await ev("window.__piWebNotes.getState().activePath"), "World-perspectives/Target, note.md");
  assert.ok((await ev("location.search")).includes("lines=3"), `expected lines=3 in URL search, got: ${await ev("location.search")}`);
  assert.equal(readFileSync(join(vaultDir, "World-perspectives/Link Source.md"), "utf8"), linkSourceOrig);

  // 2. Moved file fallback (note actually lives in `10 - Projects/Shifted.md`).
  await ev('window.__piWebNotes.openNote("World-perspectives/Link Source.md")');
  await sleep(250);
  await clickLinkByText("Shifted.md");
  for (let i = 0; i < 40; i++) {
    if ((await ev("window.__piWebNotes.getState().activePath")) === "10 - Projects/Shifted.md") break;
    await sleep(100);
  }
  assert.equal(await ev("window.__piWebNotes.getState().activePath"), "10 - Projects/Shifted.md");
  const movedToast = await ev('document.getElementById("toast")?.textContent || ""');
  assert.ok(movedToast.includes("Moved"), `expected Moved toast, got: ${JSON.stringify(movedToast)}`);

  // 3. Ambiguous missing link keeps active note open and renders disambiguation buttons.
  await ev('window.__piWebNotes.openNote("World-perspectives/Link Source.md")');
  await sleep(250);
  await clickLinkByText("Archived");
  await sleep(300);
  assert.equal(await ev("window.__piWebNotes.getState().activePath"), "World-perspectives/Link Source.md");
  const ambigBtns = await ev('[...document.querySelectorAll("#toast .toast-action")].map((b) => b.textContent)');
  assert.deepEqual(ambigBtns, ["10 - Projects/Archived tasks.md", "World-perspectives/Archived tasks.md"]);

  // 4. Genuinely missing link keeps active note open and shows Broken link toast.
  await clickLinkByText("Missing");
  await sleep(300);
  assert.equal(await ev("window.__piWebNotes.getState().activePath"), "World-perspectives/Link Source.md");
  const brokenToast = await ev('document.getElementById("toast")?.textContent || ""');
  assert.ok(brokenToast.includes("Broken link"), `expected Broken link toast, got: ${JSON.stringify(brokenToast)}`);
  console.log("PASS  relative Markdown links in IR (encoded+lines, moved fallback, ambiguous picker, broken link)");

  assert.deepEqual(external, [], `requests left this machine: ${external}`);
  assert.deepEqual(exceptions, [], `JS exceptions: ${exceptions}`);
  assert.deepEqual(consoleErr, [], `console errors: ${consoleErr}`);
  console.log("PASS  zero external requests, zero console errors, zero exceptions");

  ws.close();
} finally {
  await cleanup();
}
