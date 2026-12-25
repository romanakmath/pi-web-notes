#!/usr/bin/env node
/**
 * Phase 0 spike: test Vditor 4.0.1 offline self-hosting (zero CDN leaks),
 * load/render latency, outline rendering, and Markdown round-trip fidelity
 * against real read-only fixtures from ~/Notes + one synthetic edge-case note.
 */
import http from "node:http";
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname, resolve, dirname } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const VDITOR_DIST = resolve(HERE, "../node_modules/vditor/dist");
const NOTES_ROOT = "/Users/roman/Notes";
const EDGE = process.env.EDGE_BIN || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const CDP_PORT = 9389;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
};

// Locate NFD filename safely on macOS APFS.
const wpEntries = readdirSync(join(NOTES_ROOT, "World-perspectives"));
const naturName = wpEntries.find((n) => n.normalize("NFC").includes("Über die Natur des Gottes"));
if (!naturName) throw new Error("Could not find Über die Natur des Gottes fixture");

const SYNTHETIC = `---
title: Round-trip probe
tags: [philosophy, test]
updated: 2026-12-25
---

# Heading One

Paragraph with **bold**, *italic*, \`inline code\`, [[Pi global context map]], and #tag_one #русский.

German umlauts: Über Göttingen, Straße. Russian: Модель мира.

Inline math $E = mc^2$ and display math:

$$
\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}
$$

- [ ] Open task
- [x] Done task

| Col A | Col B |
| --- | --- |
| 1 | 2 |

<!-- mdlm:outbox -->
Draft prompt kept inside comment markers.
<!-- /mdlm:outbox -->

\`\`\`mermaid
graph LR
  A[Notes] --> B[Vditor]
\`\`\`
`;

const FIXTURES = [
  { id: "synthetic", label: "synthetic (frontmatter + comment + math + mermaid + wikilink + DE/RU)", content: SYNTHETIC },
  { id: "wikilinks", label: "World-perspectives/Pi global context map.md", path: "World-perspectives/Pi global context map.md" },
  { id: "mixed-lang", label: "World-perspectives/How to live by the rules of god, модель мира.md", path: "World-perspectives/How to live by the rules of god, модель мира.md" },
  { id: "katex", label: "World-perspectives/Diogenes.md", path: "World-perspectives/Diogenes.md" },
  { id: "images", label: "World-perspectives/Where to live book.md", path: "World-perspectives/Where to live book.md" },
  { id: "frontmatter-htmlc", label: "zz mdlm jump test.md", path: "zz mdlm jump test.md" },
  { id: "large-64k", label: "World-perspectives/Gnosis and my perspectives.md", path: "World-perspectives/Gnosis and my perspectives.md" },
  { id: "large-291k-nfd", label: `World-perspectives/${naturName} (291KB NFD .markdown)`, path: `World-perspectives/${naturName}` },
];

for (const f of FIXTURES) {
  if (f.path) f.content = readFileSync(join(NOTES_ROOT, f.path), "utf8");
}

const localRequests = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const pathname = decodeURIComponent(url.pathname);
  localRequests.push(pathname);

  if (pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="stylesheet" href="/vditor/dist/index.css" />
  <style>html,body{margin:0;height:100%;font-family:system-ui,sans-serif}#editor{height:100vh}</style>
</head>
<body>
  <div id="editor"></div>
  <script src="/vditor/dist/index.min.js"></script>
  <script>
    window.__spike = { ready: false, error: null, vditor: null, initMs: 0 };
    const t0 = performance.now();
    try {
      const v = new Vditor("editor", {
        cdn: location.origin + "/vditor",
        mode: "ir",
        lang: "en_US",
        height: "100%",
        cache: { enable: false },
        outline: { enable: true, position: "left" },
        preview: { math: { engine: "KaTeX" } },
        after() {
          window.__spike.initMs = Math.round(performance.now() - t0);
          window.__spike.ready = true;
        }
      });
      window.__spike.vditor = v;
    } catch (e) {
      window.__spike.error = String(e && e.stack || e);
    }
  </script>
</body>
</html>`);
    return;
  }

  if (pathname.startsWith("/vditor/dist/")) {
    const rel = pathname.slice("/vditor/dist/".length);
    const full = resolve(VDITOR_DIST, rel);
    if (!full.startsWith(VDITOR_DIST + "/") || !existsSync(full)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[extname(full).toLowerCase()] || "application/octet-stream" });
    res.end(readFileSync(full));
    return;
  }

  if (pathname.startsWith("/i/")) {
    const full = resolve(join(NOTES_ROOT, "World-perspectives"), pathname.slice(1));
    if (existsSync(full)) {
      res.writeHead(200, { "Content-Type": MIME[extname(full).toLowerCase()] || "application/octet-stream" });
      res.end(readFileSync(full));
      return;
    }
  }

  res.writeHead(404);
  res.end("not found");
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

const profile = mkdtempSync(join(tmpdir(), "piweb-notes-spike-"));
const workDir = mkdtempSync(join(tmpdir(), "piweb-notes-diff-"));
const edge = spawn(
  EDGE,
  [
    "--headless=new",
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-extensions",
    "--window-size=1400,900",
    "about:blank",
  ],
  { stdio: "ignore" },
);

const cleanup = () => {
  try { edge.kill("SIGKILL"); } catch {}
  spawnSync("pkill", ["-f", `--user-data-dir=${profile}`]);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  try { rmSync(workDir, { recursive: true, force: true }); } catch {}
  try { server.close(); } catch {}
};
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

function diffSummary(id, a, b) {
  if (a === b) return { identical: true, added: 0, removed: 0, sample: "" };
  const fa = join(workDir, `${id}.orig.md`);
  const fb = join(workDir, `${id}.after.md`);
  writeFileSync(fa, a, "utf8");
  writeFileSync(fb, b, "utf8");
  const r = spawnSync("git", ["diff", "--no-index", "--unified=1", "--", fa, fb], { encoding: "utf8" });
  const lines = (r.stdout || "").split("\n");
  let added = 0, removed = 0;
  const hunks = [];
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
    if (hunks.length < 22 && (line.startsWith("@@") || line.startsWith("+") || line.startsWith("-"))) {
      hunks.push(line.slice(0, 140));
    }
  }
  return { identical: false, added, removed, sample: hunks.join("\n    ") };
}

try {
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      page = list.find((t) => t.type === "page");
    } catch {}
  }
  if (!page) throw new Error("headless Edge did not start");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error("CDP websocket failed"));
  });

  let seq = 0;
  const pending = new Map();
  const externalUrls = [];
  const failedUrls = [];
  const consoleErrors = [];
  const exceptions = [];

  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    } else if (m.method === "Network.requestWillBeSent") {
      const u = m.params.request.url;
      if (!u.startsWith(baseUrl) && !u.startsWith("data:") && !u.startsWith("blob:") && u !== "about:blank") {
        externalUrls.push(u);
      }
    } else if (m.method === "Network.responseReceived") {
      if (m.params.response.status >= 400) {
        failedUrls.push(`${m.params.response.status} ${m.params.response.url}`);
      }
    } else if (m.method === "Runtime.exceptionThrown") {
      exceptions.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || "").slice(0, 200));
    } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      consoleErrors.push(m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
    }
  };

  const cdp = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ": " + (r.exceptionDetails.exception?.description || ""));
    return r.result.value;
  };

  await cdp("Network.enable");
  await cdp("Runtime.enable");
  await cdp("Page.enable");
  await cdp("Page.navigate", { url: baseUrl + "/" });

  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    await sleep(200);
    const st = await evalJs("({ready: window.__spike?.ready, error: window.__spike?.error, initMs: window.__spike?.initMs})");
    if (st?.error) throw new Error("Vditor init error: " + st.error);
    if (st?.ready) {
      ready = true;
      console.log(`Vditor init: ${st.initMs} ms`);
    }
  }
  if (!ready) throw new Error("Vditor did not become ready in 12s");

  console.log("\n=== Round-trip results (mode: ir) ===");
  for (const f of FIXTURES) {
    const res = await evalJs(`(async () => {
      const v = window.__spike.vditor;
      const input = ${JSON.stringify(f.content)};
      const t0 = performance.now();
      v.setValue(input, true);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      await new Promise(r => setTimeout(r, 400));
      const loadMs = Math.round(performance.now() - t0);
      const afterLoad = v.getValue();
      const outlineItems = document.querySelectorAll('.vditor-outline__content li').length;
      const hasKatex = !!document.querySelector('.vditor-ir .katex');
      const hasMermaid = !!document.querySelector('.vditor-ir [data-type="code-block"] svg, .language-mermaid svg');
      const imgCount = document.querySelectorAll('.vditor-ir img').length;
      return { loadMs, afterLoad, outlineItems, hasKatex, hasMermaid, imgCount };
    })()`);

    const d = diffSummary(f.id, f.content, res.afterLoad);
    console.log(`\n[${f.id}] ${f.label}`);
    console.log(`  size: ${Buffer.byteLength(f.content)} B -> ${Buffer.byteLength(res.afterLoad)} B | setValue+settle: ${res.loadMs} ms | outline: ${res.outlineItems} | katex: ${res.hasKatex} | mermaidSvg: ${res.hasMermaid} | imgs: ${res.imgCount}`);
    console.log(`  identical: ${d.identical} (+${d.added} / -${d.removed} lines)`);
    if (!d.identical) console.log(`  sample diff:\n    ${d.sample}`);
  }

  // Also test real edit in IR mode on synthetic fixture
  const editTest = await evalJs(`(async () => {
    const v = window.__spike.vditor;
    v.setValue(${JSON.stringify(SYNTHETIC)}, true);
    await new Promise(r => setTimeout(r, 250));
    v.insertValue("\\n\\nPROBE_LINE\\n", false);
    await new Promise(r => setTimeout(r, 150));
    const val = v.getValue();
    return {
      hasProbe: val.includes("PROBE_LINE"),
      hasFrontmatter: val.startsWith("---\\n"),
      hasComment: val.includes("<!-- mdlm:outbox -->"),
      hasWikilink: val.includes("[[Pi global context map]]"),
      tail: val.slice(-80),
    };
  })()`);
  console.log("\n=== Edit test (synthetic, insertValue) ===", editTest);

  // Mobile viewport sanity check (390x844)
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const mobile = await evalJs(`({
    innerWidth: window.innerWidth,
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
    editorW: document.getElementById('editor').getBoundingClientRect().width,
    toolbarWrap: document.querySelector('.vditor-toolbar')?.scrollWidth > document.querySelector('.vditor-toolbar')?.clientWidth,
    outlineVisible: getComputedStyle(document.querySelector('.vditor-outline')).display !== 'none',
  })`);
  console.log("\n=== Mobile viewport (390x844) ===", mobile);

  console.log("\n=== Network & runtime hygiene ===");
  console.log("External/CDN URLs:", externalUrls.length ? externalUrls : "NONE (100% offline-clean)");
  console.log("Failed local URLs (>=400):", failedUrls.length ? failedUrls : "NONE");
  console.log("Console errors:", consoleErrors.length ? consoleErrors : "NONE");
  console.log("Exceptions:", exceptions.length ? exceptions : "NONE");
  console.log("Unique /vditor/dist paths loaded:", [...new Set(localRequests.filter((p) => p.startsWith("/vditor/dist/")))].sort());

  ws.close();
} finally {
  cleanup();
}
