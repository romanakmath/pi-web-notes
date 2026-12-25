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

const app = createNotesServer({ port: 0, vaultRoot: vaultDir });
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
      if (!u.startsWith(baseUrl) && !u.startsWith("data:") && !u.startsWith("blob:") && u !== "about:blank") external.push(u);
    } else if (m.method === "Runtime.exceptionThrown") {
      exceptions.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || ""));
    } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      consoleErr.push(m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
    }
  };
  const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ": " + (r.exceptionDetails.exception?.description || ""));
    return r.result.value;
  };

  await cdp("Network.enable");
  await cdp("Runtime.enable");
  await cdp("Page.navigate", { url: `${baseUrl}/` });
  for (let i = 0; i < 40; i++) {
    const ready = await ev("Boolean(window.__piWebNotes && document.querySelectorAll('#note-list li').length === 1)");
    if (ready) break;
    await sleep(150);
  }

  // Default filter shows only World-perspectives/Sample.md (Trash & pi-web-conversations hidden).
  const initialCount = await ev("document.querySelectorAll('#note-list li').length");
  assert.equal(initialCount, 1, "expected 1 note in default World-perspectives list");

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

  assert.deepEqual(external, [], `unexpected external requests: ${external}`);
  assert.deepEqual(exceptions, [], `JS exceptions: ${exceptions}`);
  assert.deepEqual(consoleErr, [], `console errors: ${consoleErr}`);
  console.log("PASS  zero external requests, zero console errors, zero exceptions");

  ws.close();
} finally {
  await cleanup();
}
