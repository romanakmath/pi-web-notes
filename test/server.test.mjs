import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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
