import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVault, sha256Hex } from "../server/vault.mjs";

function makeTempVault() {
  const dir = mkdtempSync(join(tmpdir(), "pwn-vault-test-"));
  const outside = mkdtempSync(join(tmpdir(), "pwn-outside-"));
  writeFileSync(join(outside, "secret.md"), "TOP SECRET", "utf8");

  mkdirSync(join(dir, "World-perspectives/i"), { recursive: true });
  mkdirSync(join(dir, "pi-web-conversations/pi-web-threads"), { recursive: true });
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, "Trash"), { recursive: true });
  mkdirSync(join(dir, "@Trash"), { recursive: true });
  mkdirSync(join(dir, ".miaoyan-conflicts"), { recursive: true });
  mkdirSync(join(dir, "20 - Areas"), { recursive: true });

  const nfdName = "Über test.markdown".normalize("NFD");
  writeFileSync(join(dir, "World-perspectives", nfdName), "# Über\n\nHallo Welt #philosophy #русский\n", "utf8");
  writeFileSync(join(dir, "World-perspectives/Where.md"), "# Where\n\n![](i/pic.png)\n\nSee [[Über test]]\n", "utf8");
  writeFileSync(join(dir, "World-perspectives/i/pic.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  writeFileSync(join(dir, "20 - Areas/Plain.txt"), "hello world\n", "utf8");
  writeFileSync(join(dir, "20 - Areas/Crlf.md"), "line1\r\nline2\r\n", "utf8");
  writeFileSync(join(dir, "pi-web-conversations/pi-web-threads/dup.md"), "should never appear", "utf8");
  writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");
  writeFileSync(join(dir, "Trash/deleted.md"), "trashed note", "utf8");
  writeFileSync(join(dir, "@Trash/old.md"), "old trashed", "utf8");
  writeFileSync(join(dir, ".miaoyan-conflicts/conf.md"), "conflict note", "utf8");
  symlinkSync(join(outside, "secret.md"), join(dir, "World-perspectives/escape.md"));
  symlinkSync(join(outside, "secret.md"), join(dir, "World-perspectives/i/escape.png"));

  return {
    dir,
    outside,
    nfdName,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    },
  };
}

test("exclusions, hidden toggle, extensions, and symlink filtering", () => {
  const fx = makeTempVault();
  try {
    const v = createVault(fx.dir);
    const def = v.listNotes({ includeHidden: false });
    const paths = def.notes.map((n) => n.displayPath);
    assert.ok(paths.includes("World-perspectives/Über test.markdown"));
    assert.ok(paths.includes("World-perspectives/Where.md"));
    assert.ok(paths.includes("20 - Areas/Plain.txt"));
    assert.ok(!paths.some((p) => p.includes("pi-web-conversations")));
    assert.ok(!paths.some((p) => p.includes("Trash")));
    assert.ok(!paths.some((p) => p.includes(".miaoyan-conflicts")));
    assert.ok(!paths.some((p) => p.includes("escape")));
    assert.equal(def.folders[0], "World-perspectives");

    const withHidden = v.listNotes({ includeHidden: true });
    const hPaths = withHidden.notes.map((n) => n.displayPath);
    assert.ok(hPaths.includes("Trash/deleted.md"));
    assert.ok(hPaths.includes("@Trash/old.md"));
    assert.ok(hPaths.includes(".miaoyan-conflicts/conf.md"));
    assert.ok(!hPaths.some((p) => p.includes("pi-web-conversations")));
  } finally {
    fx.cleanup();
  }
});

test("NFD/NFC search, tags, and symlink escape rejection", () => {
  const fx = makeTempVault();
  try {
    const v = createVault(fx.dir);
    const res = v.searchNotes("Über".normalize("NFC"));
    assert.ok(res.results.some((r) => r.displayPath.includes("Über test.markdown")));
    assert.ok(!v.searchNotes("should never appear", { includeHidden: true }).results.length);
    assert.ok(!v.searchNotes("trashed note", { includeHidden: false }).results.length);
    assert.ok(v.searchNotes("trashed note", { includeHidden: true }).results.length === 1);

    const tags = v.listTags().map((t) => t.tag);
    assert.ok(tags.includes("philosophy"));
    assert.ok(tags.includes("русский"));

    assert.throws(() => v.readNote("World-perspectives/escape.md"), { status: 403 });
    assert.throws(() => v.readNote("../outside/secret.md"), { status: 400 });
    assert.throws(() => v.readNote("pi-web-conversations/pi-web-threads/dup.md"), { status: 403 });
    assert.throws(() => v.resolveAsset("World-perspectives/Where.md", "i/escape.png"), { status: 403 });
    const asset = v.resolveAsset("World-perspectives/Where.md", "i/pic.png");
    assert.equal(asset.ext, ".png");
  } finally {
    fx.cleanup();
  }
});

test("atomic baseSha256 CAS write, 409 conflict, CRLF preservation, and 3-way merge", async () => {
  const fx = makeTempVault();
  try {
    const v = createVault(fx.dir);
    const orig = v.readNote("World-perspectives/Where.md");
    const saved = await v.writeNote(orig.path, orig.content + "\nAdded\n", orig.sha256);
    assert.equal(saved.unchanged, false);
    assert.notEqual(saved.sha256, orig.sha256);

    // Stale baseSha256 must fail with 409 and never clobber.
    await assert.rejects(
      () => v.writeNote(orig.path, "CLOBBER", orig.sha256),
      (err) => err.status === 409 && err.extra.serverSha256 === saved.sha256,
    );
    assert.ok(readFileSync(join(fx.dir, orig.path), "utf8").includes("Added"));

    // Preserve pure CRLF line endings.
    const crlf = v.readNote("20 - Areas/Crlf.md");
    assert.equal(crlf.eol, "crlf");
    assert.equal(crlf.content, "line1\nline2\n");
    await v.writeNote(crlf.path, "line1\nline2-edit\n", crlf.sha256);
    assert.equal(readFileSync(join(fx.dir, crlf.path), "utf8"), "line1\r\nline2-edit\r\n");

    // 3-way merge (clean + conflicting)
    const clean = v.threeWayMerge("a\nb\nc\n", "a-local\nb\nc\n", "a\nb\nc-server\n");
    assert.equal(clean.hasConflicts, false);
    assert.equal(clean.merged, "a-local\nb\nc-server\n");

    const conf = v.threeWayMerge("a\nb\nc\n", "a-local\nb\nc\n", "a-server\nb\nc\n");
    assert.equal(conf.hasConflicts, true);
    assert.ok(conf.merged.includes("<<<<<<< local"));
  } finally {
    fx.cleanup();
  }
});

test("createNote, renameNote, and manifest checksums", async () => {
  const fx = makeTempVault();
  try {
    const v = createVault(fx.dir);
    const created = await v.createNote("World-perspectives/New note.md", "# Hi\n");
    assert.equal(created.sha256, sha256Hex(Buffer.from("# Hi\n")));
    await assert.rejects(() => v.createNote("World-perspectives/New note.md", "dup"), { status: 409 });

    const renamed = await v.renameNote(created.path, "20 - Areas/Moved note.md");
    assert.equal(renamed.displayPath, "20 - Areas/Moved note.md");
    const man = v.buildManifest();
    assert.ok(man.entries.some((e) => e.displayPath === "20 - Areas/Moved note.md" && e.sha256 === created.sha256));
  } finally {
    fx.cleanup();
  }
});
