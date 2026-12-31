import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNotesServer } from "../server/server.mjs";
import { loadSyncPeersFromConfigFile, parseSyncPeersSpec } from "../server/config.mjs";
import { createSyncStatusMonitor, readLocalSyncStatus } from "../server/sync-status.mjs";
import { DRIFT_BEHIND_AFTER_MS, STALE_CHECK_AFTER_MS, formatSyncIssues } from "../public/sync-banner.js";

function makeTempVault() {
  const dir = mkdtempSync(join(tmpdir(), "pwn-sync-test-"));
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, "World-perspectives"), { recursive: true });
  return dir;
}

test("readLocalSyncStatus handles missing, valid, malformed, and MERGE_HEAD override", () => {
  const dir = makeTempVault();
  try {
    assert.equal(readLocalSyncStatus(dir).state, "unknown");

    const statusFile = join(dir, ".git", "notes-sync-status.json");
    writeFileSync(
      statusFile,
      JSON.stringify({
        state: "ok",
        checkedAt: "2026-12-31T10:00:00Z",
        lastOkAt: "2026-12-31T10:00:00Z",
        behindCount: 0,
        aheadCount: 1,
        files: [],
        error: null,
        head: "abc1234",
        originHead: "abc1234",
      }),
      "utf8",
    );
    const ok = readLocalSyncStatus(dir);
    assert.equal(ok.state, "ok");
    assert.equal(ok.aheadCount, 1);

    // MERGE_HEAD overrides a stale ok status.
    writeFileSync(join(dir, ".git", "MERGE_HEAD"), "deadbeef\n", "utf8");
    const overridden = readLocalSyncStatus(dir);
    assert.equal(overridden.state, "conflict");
    assert.match(overridden.error || "", /MERGE_HEAD/);
    rmSync(join(dir, ".git", "MERGE_HEAD"));

    // Malformed JSON falls back safely.
    writeFileSync(statusFile, "{broken", "utf8");
    const bad = readLocalSyncStatus(dir);
    assert.equal(bad.state, "unknown");
    assert.match(bad.error || "", /Could not read sync status/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createSyncStatusMonitor fetches peers with ?local=1, caches, refreshes, and handles errors", async () => {
  const dir = makeTempVault();
  try {
    let calls = 0;
    let shouldFail = false;
    let currentTime = Date.parse("2026-12-31T10:00:00Z");
    const seenUrls = [];
    const monitor = createSyncStatusMonitor({
      vaultRoot: dir,
      peers: [{ name: "server", url: "https://peer.example/notes/api/sync-status" }],
      peerCacheMs: 30000,
      now: () => currentTime,
      fetchImpl: async (url) => {
        calls++;
        seenUrls.push(url);
        if (shouldFail) throw new Error("network down");
        return new Response(
          JSON.stringify({
            local: {
              state: "merge_failed",
              checkedAt: "2026-12-31T09:59:00Z",
              lastOkAt: "2026-12-31T09:50:00Z",
              since: "2026-12-31T09:53:00Z",
              behindCount: 4,
              files: ["World-perspectives/A.md"],
              error: "error: Your local changes would be overwritten\nsecret-junk",
              extraField: "should-be-dropped",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const first = await monitor.getStatus();
    assert.equal(calls, 1);
    assert.equal(seenUrls[0], "https://peer.example/notes/api/sync-status?local=1");
    assert.equal(first.peers[0].name, "server");
    assert.equal(first.peers[0].state, "merge_failed");
    assert.equal("url" in first.peers[0], false);
    assert.equal("extraField" in first.peers[0], false);
    assert.equal(first.peers[0].error, "error: Your local changes would be overwritten secret-junk");

    // Cached inside 30s window.
    currentTime += 5000;
    await monitor.getStatus();
    assert.equal(calls, 1);

    // Explicit refresh bypasses cache.
    shouldFail = true;
    const second = await monitor.getStatus({ refresh: true });
    assert.equal(calls, 2);
    assert.equal(second.peers[0].state, "unreachable");
    assert.equal(second.peers[0].error, "network down");
    assert.equal(second.peers[0].lastOkAt, "2026-12-31T09:50:00.000Z");

    // includePeers: false skips network calls.
    const localOnly = await monitor.getStatus({ includePeers: false });
    assert.equal(calls, 2);
    assert.deepEqual(localOnly.peers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config helpers parse syncPeers from env spec and JSON file", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwn-sync-cfg-"));
  try {
    const parsed = parseSyncPeersSpec("server=https://a.example/notes/api/sync-status,http://127.0.0.1:4000/api/sync-status");
    assert.deepEqual(parsed, [
      { name: "server", url: "https://a.example/notes/api/sync-status" },
      { name: "server", url: "http://127.0.0.1:4000/api/sync-status" },
    ]);
    assert.throws(() => parseSyncPeersSpec("ftp://bad.example/status"), /http or https/);

    const cfgPath = join(dir, "pi-web-notes.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ syncPeers: [{ name: "remote", url: "https://b.example/notes/api/sync-status" }] }),
      "utf8",
    );
    assert.deepEqual(loadSyncPeersFromConfigFile(cfgPath), [
      { name: "remote", url: "https://b.example/notes/api/sync-status" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/sync-status exposes local and peer status and respects ?local=1", async () => {
  const dir = makeTempVault();
  writeFileSync(
    join(dir, ".git", "notes-sync-status.json"),
    JSON.stringify({ state: "ok", checkedAt: "2026-12-31T10:00:00Z", lastOkAt: "2026-12-31T10:00:00Z" }),
    "utf8",
  );
  let peerCalls = 0;
  const app = createNotesServer({
    port: 0,
    vaultRoot: dir,
    watchVault: false,
    syncPeers: [{ name: "server", url: "https://peer.example/notes/api/sync-status" }],
    syncFetchImpl: async () => {
      peerCalls++;
      return new Response(JSON.stringify({ local: { state: "conflict", files: ["A.md"], error: "CONFLICT" } }), {
        status: 200,
      });
    },
  });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const localOnly = await (await fetch(`${base}/api/sync-status?local=1`)).json();
    assert.equal(localOnly.local.state, "ok");
    assert.deepEqual(localOnly.peers, []);
    assert.equal(peerCalls, 0);

    const full = await (await fetch(`${base}/api/sync-status`)).json();
    assert.equal(full.local.state, "ok");
    assert.equal(full.peers.length, 1);
    assert.equal(full.peers[0].state, "conflict");
    assert.equal(peerCalls, 1);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatSyncIssues renders clear plain-language warnings and stays silent when healthy", () => {
  const now = Date.parse("2026-12-31T10:30:00Z");
  assert.deepEqual(
    formatSyncIssues({ local: { state: "unknown" }, peers: [] }, now),
    [],
  );
  assert.deepEqual(
    formatSyncIssues(
      {
        local: { state: "ok", checkedAt: "2026-12-31T10:28:00Z", lastOkAt: "2026-12-31T10:28:00Z", behindCount: 0 },
        peers: [{ name: "server", state: "ok", checkedAt: "2026-12-31T10:29:00Z", lastOkAt: "2026-12-31T10:29:00Z", behindCount: 0 }],
      },
      now,
    ),
    [],
  );

  const conflict = formatSyncIssues(
    {
      local: { state: "ok", checkedAt: "2026-12-31T10:29:00Z", lastOkAt: "2026-12-31T10:29:00Z" },
      peers: [{ name: "server", state: "conflict", since: "2026-12-31T10:02:00Z", files: ["World-perspectives/Note.md"], error: "CONFLICT (content)" }],
    },
    now,
  );
  assert.equal(conflict.length, 1);
  assert.equal(conflict[0].severity, "error");
  assert.match(conflict[0].text, /Server sync conflict/);
  assert.match(conflict[0].text, /World-perspectives\/Note\.md/);
  assert.match(conflict[0].text, /CONFLICT \(content\)/);

  const behind = formatSyncIssues(
    {
      local: {
        state: "ok",
        checkedAt: new Date(now).toISOString(),
        lastOkAt: new Date(now - DRIFT_BEHIND_AFTER_MS - 1000).toISOString(),
        behindCount: 5,
      },
      peers: [],
    },
    now,
  );
  assert.equal(behind.length, 1);
  assert.equal(behind[0].severity, "warn");
  assert.match(behind[0].text, /5 updates behind/);

  const stale = formatSyncIssues(
    {
      local: {
        state: "ok",
        checkedAt: new Date(now - STALE_CHECK_AFTER_MS - 1000).toISOString(),
        lastOkAt: new Date(now - STALE_CHECK_AFTER_MS - 1000).toISOString(),
        behindCount: 0,
      },
      peers: [],
    },
    now,
  );
  assert.equal(stale.length, 1);
  assert.equal(stale[0].severity, "warn");
  assert.match(stale[0].text, /hasn't run since/);

  const mergeFailed = formatSyncIssues(
    { local: { state: "merge_failed", error: "Your local changes would be overwritten" }, peers: [] },
    now,
  );
  assert.equal(mergeFailed[0].severity, "error");
  assert.match(mergeFailed[0].text, /Local notes merge failed/);
});
