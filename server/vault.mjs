import {
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  statSync,
  lstatSync,
  realpathSync,
  readdirSync,
  mkdirSync,
  openSync,
  fsyncSync,
  closeSync,
  mkdtempSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, relative, resolve, dirname, extname, basename, isAbsolute } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  ALWAYS_EXCLUDED_NAMES,
  TOGGLE_HIDDEN_NAMES,
  NOTE_EXTENSIONS,
  ASSET_EXTENSIONS,
  MAX_NOTE_BYTES,
} from "./config.mjs";

export class VaultError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function isInsideRoot(candidate, rootReal) {
  const rel = relative(rootReal, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function hasExcludedSegment(relPath, { includeHidden = false } = {}) {
  const parts = relPath.split("/").filter(Boolean);
  for (const seg of parts) {
    if (ALWAYS_EXCLUDED_NAMES.has(seg)) return true;
    if (!includeHidden && TOGGLE_HIDDEN_NAMES.has(seg)) return true;
    if (seg.startsWith(".pi-notes-tmp-")) return true;
  }
  return false;
}

function normalizeRelInput(relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new VaultError(400, "path is required");
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    throw new VaultError(400, "invalid path");
  }
  if (isAbsolute(relPath)) {
    throw new VaultError(400, "path must be relative to vault");
  }
  const parts = relPath.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new VaultError(400, "invalid path segment");
  }
  return parts.join("/");
}

function detectEol(text) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (ch === 10) {
      lf++;
    }
  }
  if (cr > 0 || (crlf > 0 && lf > 0)) return "mixed";
  if (crlf > 0) return "crlf";
  return "lf";
}

function decodeUtf8Strict(buf) {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    return null;
  }
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const slice = hasBom ? buf.subarray(3) : buf;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(slice);
    return { text, hasBom, eol: detectEol(text) };
  } catch {
    return null;
  }
}

function extractTitle(relPath, content) {
  const name = basename(relPath).normalize("NFC");
  const stem = name.replace(/\.(md|markdown|txt)$/i, "");
  return stem || name;
}

function extractTags(content) {
  const tags = new Set();
  // Match #tag outside URLs/headings; supports Latin, German umlauts, Cyrillic, digits, _ and -.
  const re = /(?:^|[\s,(])#([\p{L}][\p{L}\p{N}_/-]{1,48})/gu;
  let m;
  while ((m = re.exec(content)) !== null) {
    if (!/^[0-9a-f]{6}$/i.test(m[1])) tags.add(m[1]);
  }
  return tags;
}

export function createVault(vaultRoot) {
  const rootReal = realpathSync(vaultRoot);
  const queues = new Map();

  function withQueue(key, fn) {
    const prev = queues.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {}).finally(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    queues.set(key, tail);
    return run;
  }

  function resolveExisting(relPath, { includeHidden = true, allowDir = false } = {}) {
    const clean = normalizeRelInput(relPath);
    if (hasExcludedSegment(clean, { includeHidden })) {
      throw new VaultError(403, "path is excluded");
    }
    const full = resolve(rootReal, clean);
    if (!isInsideRoot(full, rootReal)) {
      throw new VaultError(403, "access denied");
    }
    let st;
    try {
      st = lstatSync(full);
    } catch {
      throw new VaultError(404, "not found");
    }
    let real;
    try {
      real = realpathSync(full);
    } catch {
      throw new VaultError(404, "not found");
    }
    if (!isInsideRoot(real, rootReal)) {
      throw new VaultError(403, "symlink escapes vault");
    }
    const realRel = relative(rootReal, real);
    if (hasExcludedSegment(realRel, { includeHidden })) {
      throw new VaultError(403, "path is excluded");
    }
    const finalStat = st.isSymbolicLink() ? statSync(real) : st;
    if (!allowDir && !finalStat.isFile()) {
      throw new VaultError(400, "not a file");
    }
    return { rel: clean, full: real, stat: finalStat };
  }

  function resolveNewParent(relPath, { includeHidden = true } = {}) {
    const clean = normalizeRelInput(relPath);
    if (hasExcludedSegment(clean, { includeHidden })) {
      throw new VaultError(403, "path is excluded");
    }
    const ext = extname(clean).toLowerCase();
    if (!NOTE_EXTENSIONS.has(ext)) {
      throw new VaultError(400, "unsupported note extension");
    }
    const full = resolve(rootReal, clean);
    if (!isInsideRoot(full, rootReal)) {
      throw new VaultError(403, "access denied");
    }
    const parent = dirname(full);
    mkdirSync(parent, { recursive: true });
    const parentReal = realpathSync(parent);
    if (parentReal !== rootReal && !isInsideRoot(parentReal, rootReal)) {
      throw new VaultError(403, "parent escapes vault");
    }
    const parentRel = relative(rootReal, parentReal);
    if (parentRel && hasExcludedSegment(parentRel, { includeHidden })) {
      throw new VaultError(403, "parent is excluded");
    }
    return { rel: clean, full: join(parentReal, basename(full)) };
  }

  function walkNotes({ includeHidden = false } = {}) {
    const items = [];
    const stack = [""];
    while (stack.length > 0) {
      const dirRel = stack.pop();
      const dirAbs = dirRel ? join(rootReal, dirRel) : rootReal;
      let entries;
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        const name = ent.name;
        if (ALWAYS_EXCLUDED_NAMES.has(name) || name.startsWith(".pi-notes-tmp-")) continue;
        if (!includeHidden && TOGGLE_HIDDEN_NAMES.has(name)) continue;
        const childRel = dirRel ? `${dirRel}/${name}` : name;
        const childAbs = join(dirAbs, name);
        if (ent.isSymbolicLink()) {
          // Only follow symlinks that stay inside the vault root.
          try {
            const real = realpathSync(childAbs);
            if (!isInsideRoot(real, rootReal)) continue;
            const st = statSync(real);
            if (st.isDirectory()) {
              if (!hasExcludedSegment(relative(rootReal, real), { includeHidden })) stack.push(childRel);
            } else if (st.isFile() && NOTE_EXTENSIONS.has(extname(name).toLowerCase())) {
              items.push({ rel: childRel, abs: real, stat: st });
            }
          } catch {
            continue;
          }
          continue;
        }
        if (ent.isDirectory()) {
          stack.push(childRel);
        } else if (ent.isFile() && NOTE_EXTENSIONS.has(extname(name).toLowerCase())) {
          try {
            items.push({ rel: childRel, abs: childAbs, stat: statSync(childAbs) });
          } catch {
            continue;
          }
        }
      }
    }
    return items;
  }

  function isHiddenBucket(rel) {
    return rel.split("/").some((seg) => TOGGLE_HIDDEN_NAMES.has(seg));
  }

  function listNotes({ includeHidden = false, folder = "", sort = "mtime" } = {}) {
    const normFolder = folder ? folder.normalize("NFC") : "";
    const raw = walkNotes({ includeHidden });
    const folders = new Set();
    const notes = [];
    for (const item of raw) {
      const displayPath = item.rel.normalize("NFC");
      const slash = displayPath.lastIndexOf("/");
      const topFolder = displayPath.includes("/") ? displayPath.split("/")[0] : "(root)";
      const dir = slash >= 0 ? displayPath.slice(0, slash) : "(root)";
      folders.add(topFolder);
      if (normFolder && normFolder !== "all") {
        if (normFolder === "(root)" ? slash >= 0 : !(displayPath === normFolder || displayPath.startsWith(normFolder + "/"))) {
          continue;
        }
      }
      notes.push({
        path: item.rel,
        absPath: item.abs,
        displayPath,
        title: extractTitle(item.rel, ""),
        folder: dir,
        topFolder,
        hidden: isHiddenBucket(item.rel),
        size: item.stat.size,
        mtimeMs: Math.trunc(item.stat.mtimeMs),
      });
    }
    if (sort === "name") {
      notes.sort((a, b) => a.displayPath.localeCompare(b.displayPath, undefined, { sensitivity: "base" }));
    } else {
      notes.sort((a, b) => b.mtimeMs - a.mtimeMs || a.displayPath.localeCompare(b.displayPath));
    }
    const sortedFolders = [...folders].sort((a, b) => {
      if (a === "World-perspectives") return -1;
      if (b === "World-perspectives") return 1;
      if (a === "(root)") return 1;
      if (b === "(root)") return -1;
      return a.localeCompare(b);
    });
    return { notes, folders: sortedFolders };
  }

  function buildManifest({ includeHidden = false } = {}) {
    const raw = walkNotes({ includeHidden });
    const entries = raw.map((item) => {
      const buf = readFileSync(item.abs);
      return {
        path: item.rel,
        displayPath: item.rel.normalize("NFC"),
        sha256: sha256Hex(buf),
        size: buf.length,
        mtimeMs: Math.trunc(item.stat.mtimeMs),
      };
    });
    entries.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
    return { generatedAt: Date.now(), count: entries.length, entries };
  }

  function listTags({ includeHidden = false } = {}) {
    const counts = new Map();
    for (const item of walkNotes({ includeHidden })) {
      if (item.stat.size > MAX_NOTE_BYTES) continue;
      const dec = decodeUtf8Strict(readFileSync(item.abs));
      if (!dec) continue;
      for (const tag of extractTags(dec.text)) {
        counts.set(tag, (counts.get(tag) || 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  function searchNotes(query, { includeHidden = false, limit = 80 } = {}) {
    const q = String(query || "").trim().normalize("NFC").toLowerCase();
    if (!q) return { results: [] };
    const results = [];
    for (const item of walkNotes({ includeHidden })) {
      const displayPath = item.rel.normalize("NFC");
      const pathHit = displayPath.toLowerCase().includes(q);
      let snippet = "";
      let contentHit = false;
      if (item.stat.size <= MAX_NOTE_BYTES) {
        try {
          const text = readFileSync(item.abs, "utf8");
          const norm = text.normalize("NFC");
          const idx = norm.toLowerCase().indexOf(q);
          if (idx >= 0) {
            contentHit = true;
            const start = Math.max(0, idx - 48);
            const end = Math.min(norm.length, idx + q.length + 72);
            snippet = norm.slice(start, end).replace(/\s+/g, " ").trim();
            if (start > 0) snippet = "…" + snippet;
            if (end < norm.length) snippet = snippet + "…";
          }
        } catch {
          // Skip unreadable files.
        }
      }
      if (pathHit || contentHit) {
        results.push({
          path: item.rel,
          displayPath,
          title: extractTitle(item.rel, ""),
          folder: displayPath.includes("/") ? displayPath.slice(0, displayPath.lastIndexOf("/")) : "(root)",
          mtimeMs: Math.trunc(item.stat.mtimeMs),
          score: pathHit ? 2 : 1,
          snippet,
        });
      }
    }
    results.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
    return { results: results.slice(0, limit) };
  }

  function readNote(relPath) {
    const info = resolveExisting(relPath, { includeHidden: true });
    if (info.stat.size > MAX_NOTE_BYTES) {
      throw new VaultError(413, "note exceeds 4 MiB limit");
    }
    const buf = readFileSync(info.full);
    const sha256 = sha256Hex(buf);
    const dec = decodeUtf8Strict(buf);
    if (!dec) {
      return {
        path: info.rel,
        absPath: info.full,
        displayPath: info.rel.normalize("NFC"),
        title: extractTitle(info.rel, ""),
        sha256,
        size: buf.length,
        mtimeMs: Math.trunc(info.stat.mtimeMs),
        editable: false,
        reason: "encoding",
        content: "",
      };
    }
    // Feed LF to Vditor while reporting original eol so writes preserve line endings.
    const normalized = dec.eol === "crlf" ? dec.text.replace(/\r\n/g, "\n") : dec.text;
    return {
      path: info.rel,
      absPath: info.full,
      displayPath: info.rel.normalize("NFC"),
      title: extractTitle(info.rel, ""),
      sha256,
      size: buf.length,
      mtimeMs: Math.trunc(info.stat.mtimeMs),
      editable: dec.eol !== "mixed",
      reason: dec.eol === "mixed" ? "lineEndings" : null,
      eol: dec.eol,
      hasBom: dec.hasBom,
      content: normalized,
    };
  }

  function writeAtomic(targetPath, buf, mode) {
    const dir = dirname(targetPath);
    const tmp = join(dir, `.pi-notes-tmp-${randomBytes(8).toString("hex")}`);
    let fd;
    try {
      fd = openSync(tmp, "wx", mode ?? 0o644);
      writeFileSync(fd, buf);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, targetPath);
    } catch (err) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  function encodeForDisk(content, originalBuf) {
    const dec = originalBuf ? decodeUtf8Strict(originalBuf) : null;
    let out = content.replace(/\r\n/g, "\n");
    if (out.includes("\r")) {
      throw new VaultError(400, "content contains stray CR characters");
    }
    if (dec?.eol === "crlf") out = out.replace(/\n/g, "\r\n");
    const body = Buffer.from(out, "utf8");
    return dec?.hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
  }

  async function writeNote(relPath, content, baseSha256, { force = false } = {}) {
    if (typeof content !== "string") throw new VaultError(400, "content must be a string");
    if (!force && (typeof baseSha256 !== "string" || !/^[0-9a-f]{64}$/.test(baseSha256))) {
      throw new VaultError(400, "baseSha256 must be a 64-char hex string");
    }
    const clean = normalizeRelInput(relPath);
    return withQueue(clean, async () => {
      const info = resolveExisting(clean, { includeHidden: true });
      if (!NOTE_EXTENSIONS.has(extname(info.rel).toLowerCase())) {
        throw new VaultError(400, "unsupported note extension");
      }
      const currentBuf = readFileSync(info.full);
      const currentSha = sha256Hex(currentBuf);
      if (!force && currentSha !== baseSha256) {
        const dec = decodeUtf8Strict(currentBuf);
        const serverContent = dec ? (dec.eol === "crlf" ? dec.text.replace(/\r\n/g, "\n") : dec.text) : "";
        throw new VaultError(409, "conflict: note changed on disk", {
          serverSha256: currentSha,
          serverContent,
          serverMtimeMs: Math.trunc(info.stat.mtimeMs),
        });
      }
      const nextBuf = encodeForDisk(content, currentBuf);
      if (nextBuf.length > MAX_NOTE_BYTES) {
        throw new VaultError(413, "note exceeds 4 MiB limit");
      }
      if (currentSha === sha256Hex(nextBuf)) {
        return {
          path: info.rel,
          sha256: currentSha,
          size: currentBuf.length,
          mtimeMs: Math.trunc(info.stat.mtimeMs),
          unchanged: true,
        };
      }
      writeAtomic(info.full, nextBuf, info.stat.mode & 0o777);
      const nextStat = statSync(info.full);
      return {
        path: info.rel,
        sha256: sha256Hex(nextBuf),
        size: nextBuf.length,
        mtimeMs: Math.trunc(nextStat.mtimeMs),
        unchanged: false,
      };
    });
  }

  async function createNote(relPath, content = "") {
    if (typeof content !== "string") throw new VaultError(400, "content must be a string");
    const target = resolveNewParent(relPath, { includeHidden: true });
    return withQueue(target.rel, async () => {
      if (existsSync(target.full)) {
        throw new VaultError(409, "note already exists");
      }
      const buf = encodeForDisk(content, null);
      if (buf.length > MAX_NOTE_BYTES) {
        throw new VaultError(413, "note exceeds 4 MiB limit");
      }
      writeAtomic(target.full, buf, 0o644);
      const st = statSync(target.full);
      return {
        path: relative(rootReal, realpathSync(target.full)),
        absPath: realpathSync(target.full),
        displayPath: relative(rootReal, realpathSync(target.full)).normalize("NFC"),
        sha256: sha256Hex(buf),
        size: buf.length,
        mtimeMs: Math.trunc(st.mtimeMs),
      };
    });
  }

  async function renameNote(fromRel, toRel) {
    const src = resolveExisting(fromRel, { includeHidden: true });
    if (!NOTE_EXTENSIONS.has(extname(src.rel).toLowerCase())) {
      throw new VaultError(400, "unsupported note extension");
    }
    const dst = resolveNewParent(toRel, { includeHidden: true });
    return withQueue(`${src.rel}->${dst.rel}`, async () => {
      if (existsSync(dst.full)) {
        throw new VaultError(409, "destination already exists");
      }
      renameSync(src.full, dst.full);
      const realDst = realpathSync(dst.full);
      const relDst = relative(rootReal, realDst);
      const st = statSync(realDst);
      return {
        from: src.rel,
        path: relDst,
        absPath: realDst,
        displayPath: relDst.normalize("NFC"),
        mtimeMs: Math.trunc(st.mtimeMs),
      };
    });
  }

  function resolveAsset(noteRel, ref) {
    if (typeof ref !== "string" || !ref.trim()) throw new VaultError(400, "ref required");
    if (ref.includes("\0") || /^https?:|^data:|^blob:/i.test(ref)) {
      throw new VaultError(400, "invalid asset ref");
    }
    let cleanRef = ref.split("?")[0].split("#")[0];
    try { cleanRef = decodeURIComponent(cleanRef); } catch {}
    const baseDir = noteRel ? dirname(resolveExisting(noteRel, { includeHidden: true }).full) : rootReal;
    const tryCandidates = [resolve(baseDir, cleanRef), resolve(rootReal, cleanRef.replace(/^\/+/, ""))];
    for (const cand of tryCandidates) {
      if (!isInsideRoot(cand, rootReal) || !existsSync(cand)) continue;
      const real = realpathSync(cand);
      if (!isInsideRoot(real, rootReal)) throw new VaultError(403, "symlink escapes vault");
      const rel = relative(rootReal, real);
      if (hasExcludedSegment(rel, { includeHidden: true })) throw new VaultError(403, "excluded path");
      const st = statSync(real);
      if (!st.isFile()) continue;
      const ext = extname(real).toLowerCase();
      if (!ASSET_EXTENSIONS.has(ext)) throw new VaultError(403, "unsupported asset type");
      return { full: real, ext, size: st.size };
    }
    throw new VaultError(404, "asset not found");
  }

  function threeWayMerge(baseContent, localContent, serverContent) {
    if (typeof baseContent !== "string" || typeof localContent !== "string" || typeof serverContent !== "string") {
      throw new VaultError(400, "baseContent, localContent, and serverContent are required");
    }
    const dir = mkdtempSync(join(tmpdir(), "pi-notes-merge-"));
    try {
      const fLocal = join(dir, "local.md");
      const fBase = join(dir, "base.md");
      const fServer = join(dir, "server.md");
      writeFileSync(fLocal, localContent.replace(/\r\n/g, "\n"), "utf8");
      writeFileSync(fBase, baseContent.replace(/\r\n/g, "\n"), "utf8");
      writeFileSync(fServer, serverContent.replace(/\r\n/g, "\n"), "utf8");
      const r = spawnSync("git", ["merge-file", "-p", "-L", "local", "-L", "base", "-L", "server", fLocal, fBase, fServer], {
        encoding: "utf8",
        maxBuffer: MAX_NOTE_BYTES * 2,
      });
      if (r.error) throw new VaultError(500, `git merge-file failed: ${r.error.message}`);
      if (r.status !== 0 && r.status !== 1 && r.status < 0) {
        throw new VaultError(500, r.stderr || "merge failed");
      }
      return { merged: r.stdout, hasConflicts: r.status > 0, conflictCount: r.status };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    rootReal,
    listNotes,
    buildManifest,
    listTags,
    searchNotes,
    readNote,
    writeNote,
    createNote,
    renameNote,
    resolveAsset,
    threeWayMerge,
  };
}
