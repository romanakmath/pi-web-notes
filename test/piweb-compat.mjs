#!/usr/bin/env node
/**
 * Read-only compatibility smoke test between pi-web-notes and a running pi-web
 * instance (e.g. after upgrading @agegr/pi-web). Never mutates sessions or notes.
 *
 *   npm run test:piweb
 *   PI_WEB_URL=http://127.0.0.1:30199 node test/piweb-compat.mjs --browser
 *
 * Flags:
 *   --browser        also verify the notes-drawer overlay in headless Edge (non-GET blocked)
 *   --skip-overlays  skip checking pi-web HTML/JS for the notes-drawer overlay
 *   --skip-notes     skip checking the pi-web-notes server's CSP frame-ancestors header
 */
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createPiWebClient } from "../server/piweb.mjs";

const PI_WEB_URL = (process.env.PI_WEB_URL || "http://127.0.0.1:30141").replace(/\/+$/, "");
const NOTES_URL = (process.env.PI_WEB_NOTES_URL || "http://127.0.0.1:30142").replace(/\/+$/, "");
const ENV_FILE = process.env.PI_WEB_ENV_FILE || join(homedir(), ".pi/agent/pi-web.env");
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const CDP_PORT = 9395;

const WITH_BROWSER = process.argv.includes("--browser");
const SKIP_OVERLAYS = process.argv.includes("--skip-overlays");
const SKIP_NOTES = process.argv.includes("--skip-notes");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  — ${detail}` : ""}`);
  if (!ok) failed += 1;
};

const client = createPiWebClient({ baseUrl: PI_WEB_URL, envFile: ENV_FILE });

// 1. pi-web HTTP API contracts used by pi-web-notes (read-only).
let sampleSessionId = null;
try {
  const snap = await client.listSessions();
  const validIds = snap.sessions.every((s) => s && typeof s.id === "string" && s.id.length > 0);
  check(Array.isArray(snap.sessions) && snap.runningIds instanceof Set && validIds, "GET /api/sessions contract", `sessions=${snap.sessions.length} running=${snap.runningIds.size}`);
  sampleSessionId = snap.sessions[0]?.id || null;

  if (sampleSessionId) {
    const prefix = sampleSessionId.replace(/-/g, "").slice(0, 8);
    const resolved = await client.resolveSessionRef(prefix, snap);
    check(resolved.sessionId === sampleSessionId, "resolveSessionRef round-trip", prefix);

    const busy = await client.isBusy(sampleSessionId, snap.runningIds);
    check(typeof busy === "boolean", "isBusy returns boolean", String(busy));

    const r = await fetch(`${PI_WEB_URL}/api/agent/${encodeURIComponent(sampleSessionId)}?systemPrompt=0`);
    const j = await r.json().catch(() => null);
    check(r.ok && typeof j?.running === "boolean", "GET /api/agent/:id?systemPrompt=0", `status=${r.status} keys=${j ? Object.keys(j).join(",") : "none"}`);
  } else {
    console.log("SKIP  session-specific API checks (no sessions on server)");
  }

  const browseRes = await fetch(`${PI_WEB_URL}/api/cwd/browse?path=${encodeURIComponent(homedir())}`);
  const browseJson = await browseRes.json().catch(() => null);
  check(browseRes.ok && Array.isArray(browseJson?.directories) && "path" in browseJson && "parentPath" in browseJson, "GET /api/cwd/browse contract", `status=${browseRes.status}`);
} catch (err) {
  check(false, "pi-web API reachability", err?.message || String(err));
}

// 2. notes-drawer overlay delivery (HTML tag + script).
if (!SKIP_OVERLAYS) {
  try {
    const html = await (await fetch(`${PI_WEB_URL}/`)).text();
    const hasTag = html.includes('<script src="/pi-web-notes-drawer.js" defer></script>');
    check(hasTag, "served index.html includes notes-drawer tag", hasTag ? "" : "needs overlay apply + pi-web restart");

    const jsRes = await fetch(`${PI_WEB_URL}/pi-web-notes-drawer.js`);
    const js = jsRes.ok ? await jsRes.text() : "";
    check(jsRes.ok && js.includes("__piWebNotesDrawer"), "overlay script /pi-web-notes-drawer.js served", `status=${jsRes.status}`);
  } catch (err) {
    check(false, "notes-drawer overlay fetch", err?.message || String(err));
  }
}

// 3. pi-web-notes CSP frame-ancestors header.
if (!SKIP_NOTES) {
  try {
    const res = await fetch(`${NOTES_URL}/`);
    const csp = res.headers.get("content-security-policy") || "";
    const ok = res.ok && csp.includes("frame-ancestors") && csp.includes("'self'") && csp.includes("http://127.0.0.1:30141") && csp.includes("http://localhost:30141");
    check(ok, "pi-web-notes CSP frame-ancestors", csp || `status=${res.status}`);
  } catch (err) {
    check(false, "pi-web-notes reachability", err?.message || String(err));
  }
}

// 4. Optional headless Edge read-only check of notes-drawer layout + composer insert.
if (WITH_BROWSER) {
  const profile = mkdtempSync(join(tmpdir(), "pwn-compat-edge-"));
  const edge = spawn(
    EDGE,
    ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--window-size=1400,900", "about:blank"],
    { stdio: "ignore" },
  );
  const die = () => {
    try { edge.kill("SIGKILL"); } catch {}
    spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  };
  process.on("exit", die);
  process.on("SIGINT", () => process.exit(130));

  try {
    let page;
    for (let i = 0; i < 40 && !page; i++) {
      await sleep(250);
      try { page = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === "page"); } catch {}
    }
    check(!!page, "headless Edge started");
    if (page) {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP websocket")); });
      let seq = 0;
      const pending = new Map();
      const exceptions = [];
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id && pending.has(m.id)) {
          const p = pending.get(m.id);
          pending.delete(m.id);
          m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
        } else if (m.method === "Fetch.requestPaused") {
          if (m.params.request.method !== "GET") send("Fetch.failRequest", { requestId: m.params.requestId, errorReason: "BlockedByClient" }).catch(() => {});
          else send("Fetch.continueRequest", { requestId: m.params.requestId }).catch(() => {});
        } else if (m.method === "Runtime.exceptionThrown") {
          exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
        }
      };
      const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
      const evalJs = async (expression) => {
        const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        return r.exceptionDetails ? { error: r.exceptionDetails.exception?.description || r.exceptionDetails.text } : r.result.value;
      };

      await send("Page.enable");
      await send("Runtime.enable");
      await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      const target = sampleSessionId ? `${PI_WEB_URL}/?session=${encodeURIComponent(sampleSessionId)}` : `${PI_WEB_URL}/`;
      await send("Page.navigate", { url: target });
      await sleep(3000);

      const res = await evalJs(`(() => {
        const d = window.__piWebNotesDrawer;
        const toggle = document.getElementById("pwnd-toggle");
        const drawer = document.getElementById("pwnd-drawer");
        if (!d || !toggle || !drawer) return { present: false };
        const bodyBefore = Math.round(document.body.getBoundingClientRect().width);
        toggle.click();
        const opened = d.isOpen() && drawer.classList.contains("is-open");
        const bodyOpen = Math.round(document.body.getBoundingClientRect().width);
        const padRight = document.documentElement.style.paddingRight;
        const inserted = d.insertIntoComposer("compat-test", "replace");
        const taVal = document.querySelector("textarea.chat-input-textarea")?.value || null;
        d.setOpen(false);
        const closed = !d.isOpen() && !drawer.classList.contains("is-open");
        return { present: true, opened, closed, bodyBefore, bodyOpen, padRight, inserted, taVal };
      })()`);
      const layoutOk = res?.present && res.opened && res.closed && res.bodyOpen < res.bodyBefore;
      check(layoutOk, "notes-drawer mounts, opens, docks, and closes", JSON.stringify(res));
      check(res?.inserted === true && res?.taVal === "compat-test", "insertIntoComposer updates pi-web textarea", JSON.stringify({ inserted: res?.inserted, taVal: res?.taVal }));
      check(exceptions.length === 0, "no uncaught page exceptions", exceptions.slice(0, 2).join(" | "));
      ws.close();
    }
  } finally {
    die();
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
