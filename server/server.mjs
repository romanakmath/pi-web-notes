import http from "node:http";
import { readFileSync, existsSync, statSync, watch, realpathSync } from "node:fs";
import { join, resolve, dirname, extname, relative, isAbsolute } from "node:path";
import {
  PUBLIC_DIR,
  VDITOR_DIST,
  CUSTOM_LUTE_FILE,
  VDITOR_ALLOW_PREFIXES,
  ALWAYS_EXCLUDED_NAMES,
  NOTE_EXTENSIONS,
  ASSET_EXTENSIONS,
  formatDisplayRoot,
  loadConfig,
} from "./config.mjs";
import { createVault, VaultError } from "./vault.mjs";
import { createPiWebClient, PiWebError } from "./piweb.mjs";
import { createUrlTitleFetcher, validateTargetUrl } from "./url-title.mjs";
import { createSyncStatusMonitor } from "./sync-status.mjs";
import { DEFAULT_MODEL_SPECS, parseInquiryAt, scanInquiries, removeSectionLines, removeSectionsLines } from "../public/inquiry.js";
import { ARCHIVE_TITLE, appendToArchive, archivePathFor, findTaskBlocks, removeTaskBlocks } from "../public/tasks.js";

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
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
};

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((res, rej) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        rej(new VaultError(413, "request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        res(text ? JSON.parse(text) : {});
      } catch {
        rej(new VaultError(400, "invalid JSON"));
      }
    });
    req.on("error", rej);
  });
}

function parseHostname(headerVal) {
  if (!headerVal) return "";
  const raw = String(headerVal).trim().toLowerCase();
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 0 ? raw.slice(1, end) : raw;
  }
  return raw.split(":")[0];
}

function isAllowedVditorPath(rel) {
  return VDITOR_ALLOW_PREFIXES.some((p) => (p.endsWith("/") ? rel.startsWith(p) : rel === p));
}

export function createNotesServer(overrides = {}) {
  const config = loadConfig(overrides);
  const primaryVault = createVault(config.vaultRoot);

  /** @type {{ id: string|null, vault: ReturnType<typeof createVault>, root: string }[]} */
  const vaultEntries = [{ id: null, vault: primaryVault, root: primaryVault.rootReal }];
  for (const spec of config.extraVaults) {
    let rootReal;
    try {
      rootReal = realpathSync(spec.root);
    } catch {
      throw new Error(`[pi-web-notes] extra vault root not found: ${spec.root}`);
    }
    if (!statSync(rootReal).isDirectory()) {
      throw new Error(`[pi-web-notes] extra vault root is not a directory: ${rootReal}`);
    }
    for (const e of vaultEntries) {
      const overlaps = (a, b) => a === b || relative(b, a) === "" || (!relative(a, b).startsWith("..") && !isAbsolute(relative(a, b)));
      if (overlaps(rootReal, e.root) || overlaps(e.root, rootReal)) {
        throw new Error(`[pi-web-notes] vault roots must not nest: ${rootReal} overlaps ${e.root}`);
      }
    }
    if (existsSync(join(primaryVault.rootReal, spec.id))) {
      throw new Error(`[pi-web-notes] vault id "${spec.id}" shadows a top-level entry in the primary vault`);
    }
    vaultEntries.push({ id: spec.id, vault: createVault(rootReal), root: rootReal });
  }
  const vault = primaryVault;
  const extraEntries = vaultEntries.filter((e) => e.id !== null);

  /** Routes a UI path (`<id>/<rel>` for extra vaults, bare `<rel>` for the primary) to its vault. */
  function routeVault(p) {
    const str = String(p ?? "");
    const slash = str.indexOf("/");
    const head = (slash >= 0 ? str.slice(0, slash) : str).normalize("NFC");
    const entry = extraEntries.find((e) => e.id === head);
    if (entry) {
      if (slash < 0 || slash === str.length - 1) throw new VaultError(400, "path is required");
      return { entry, rel: str.slice(slash + 1) };
    }
    return { entry: vaultEntries[0], rel: str };
  }

  // Invariant: every `path` crossing the API boundary is UI-relative — prefixed with
  // `<id>/` for extra vaults, bare for the primary. Helpers translate at the boundary.
  function withVaultPrefix(entry, result) {
    if (!entry.id || !result?.path) return result;
    return {
      ...result,
      path: `${entry.id}/${result.path}`,
      ...(result.displayPath ? { displayPath: `${entry.id}/${result.displayPath}` } : {}),
      ...(result.from ? { from: `${entry.id}/${result.from}` } : {}),
    };
  }

  function routedRead(path) {
    const { entry, rel } = routeVault(path);
    return withVaultPrefix(entry, entry.vault.readNote(rel));
  }

  async function routedWrite(path, content, baseSha256, opts = {}) {
    const { entry, rel } = routeVault(path);
    return withVaultPrefix(entry, await entry.vault.writeNote(rel, content, baseSha256, opts));
  }

  async function routedCreate(path, content) {
    const { entry, rel } = routeVault(path);
    return withVaultPrefix(entry, await entry.vault.createNote(rel, content));
  }

  function routedAsset(notePath, ref) {
    const { entry, rel } = routeVault(notePath);
    return entry.vault.resolveAsset(rel, ref);
  }

  // ---- merged (cross-vault) aggregate views ----

  function prefixEntry(id, n) {
    const displayPath = `${id}/${n.displayPath}`;
    const slash = displayPath.lastIndexOf("/");
    return {
      ...n,
      path: `${id}/${n.path}`,
      displayPath,
      folder: slash >= 0 ? displayPath.slice(0, slash) : id,
      topFolder: id,
    };
  }

  function sortMerged(notes, sort) {
    if (sort === "name") {
      notes.sort((a, b) => a.displayPath.localeCompare(b.displayPath, undefined, { sensitivity: "base" }));
    } else {
      notes.sort((a, b) => b.mtimeMs - a.mtimeMs || a.displayPath.localeCompare(b.displayPath));
    }
  }

  function listAllNotes({ includeHidden = false, folder = "", sort = "mtime" } = {}) {
    const all = [];
    for (const e of vaultEntries) {
      const { notes } = e.vault.listNotes({ includeHidden, folder: "" });
      all.push(...(e.id ? notes.map((n) => prefixEntry(e.id, n)) : notes));
    }
    let filtered = all;
    if (folder && folder !== "all") {
      const normFolder = folder.normalize("NFC");
      filtered = all.filter((n) => {
        const dp = n.displayPath;
        const slash = dp.lastIndexOf("/");
        return normFolder === "(root)" ? slash < 0 : dp === normFolder || dp.startsWith(normFolder + "/");
      });
    }
    sortMerged(filtered, sort);
    const folders = new Set(all.map((n) => n.topFolder));
    const sortedFolders = [...folders].sort((a, b) => {
      if (a === "World-perspectives") return -1;
      if (b === "World-perspectives") return 1;
      if (a === "(root)") return 1;
      if (b === "(root)") return -1;
      return a.localeCompare(b);
    });
    return { notes: filtered, folders: sortedFolders };
  }

  function buildAllManifest({ includeHidden = false } = {}) {
    const entries = [];
    for (const e of vaultEntries) {
      const { entries: part } = e.vault.buildManifest({ includeHidden });
      entries.push(...(e.id ? part.map((n) => prefixEntry(e.id, n)) : part));
    }
    entries.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
    return { generatedAt: Date.now(), count: entries.length, entries };
  }

  function listAllTags({ includeHidden = false } = {}) {
    const counts = new Map();
    for (const e of vaultEntries) {
      for (const { tag, count } of e.vault.listTags({ includeHidden })) {
        counts.set(tag, (counts.get(tag) || 0) + count);
      }
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  function searchAllNotes(query, { includeHidden = false, limit = 80 } = {}) {
    const results = [];
    for (const e of vaultEntries) {
      const { results: part } = e.vault.searchNotes(query, { includeHidden, limit: limit * vaultEntries.length });
      results.push(
        ...(e.id
          ? part.map((r) => ({
              ...r,
              path: `${e.id}/${r.path}`,
              displayPath: `${e.id}/${r.displayPath}`,
              folder: r.folder === "(root)" ? e.id : `${e.id}/${r.folder}`,
            }))
          : part),
      );
    }
    results.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
    return { results: results.slice(0, limit) };
  }

  const piweb = createPiWebClient({
    baseUrl: config.piWebUrl,
    envFile: config.piWebEnvFile,
    password: config.piWebPassword,
    timeoutMs: config.piWebTimeoutMs,
  });
  const fetchUrlTitle = overrides.urlTitleFetcher ?? createUrlTitleFetcher();
  const syncStatus = createSyncStatusMonitor({
    vaultRoot: config.vaultRoot,
    statusFile: config.syncStatusFile,
    peers: config.syncPeers,
    peerTimeoutMs: overrides.syncPeerTimeoutMs ?? 3000,
    peerCacheMs: overrides.syncPeerCacheMs ?? 30000,
    fetchImpl: overrides.syncFetchImpl ?? fetch,
    now: overrides.syncNow ?? (() => Date.now()),
  });
  const sseClients = new Set();
  const watchers = [];
  let debounceTimer = null;
  const changedPaths = new Set();

  function broadcast(event, payload) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function scheduleChange(rel) {
    changedPaths.add(rel);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const paths = [...changedPaths];
      changedPaths.clear();
      debounceTimer = null;
      broadcast("change", { paths, at: Date.now() });
    }, 180);
  }

  function startWatcher() {
    if (!config.watchVault) return;
    for (const e of vaultEntries) {
      try {
        const w = watch(e.root, { recursive: true }, (_eventType, filename) => {
          if (!filename) return;
          let rel = String(filename).replace(/\\/g, "/");
          if (e.id) rel = `${e.id}/${rel}`; // prefixed so clients match merged paths
          const segs = rel.split("/");
          if (segs.some((s) => ALWAYS_EXCLUDED_NAMES.has(s) || s.startsWith(".pi-notes-tmp-"))) return;
          scheduleChange(rel);
        });
        w.on("error", (err) => {
          console.warn("[pi-web-notes] watcher error:", err.message);
        });
        watchers.push(w);
      } catch (err) {
        console.warn("[pi-web-notes] recursive watch unavailable:", err.message);
      }
    }
  }

  const parentOriginSet = new Set(config.parentOrigins || config.frameAncestors.filter((o) => o !== "'self'"));

  function securityHeaders() {
    const fa = config.frameAncestors.join(" ");
    return {
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `frame-ancestors ${fa}`,
    };
  }

  function configCorsHeaders(req) {
    const origin = req.headers.origin;
    if (!origin || !parentOriginSet.has(origin)) return {};
    return {
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
    };
  }

  function checkHost(req) {
    const host = parseHostname(req.headers.host);
    if (!host || !config.allowedHosts.has(host)) {
      throw new VaultError(403, "disallowed host header");
    }
  }

  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return;
    try {
      const u = new URL(origin);
      if (!config.allowedHosts.has(u.hostname.toLowerCase())) {
        throw new VaultError(403, "disallowed origin");
      }
    } catch (err) {
      if (err instanceof VaultError) throw err;
      throw new VaultError(403, "invalid origin");
    }
  }

  function requireJsonPost(req) {
    checkOrigin(req);
    if (!String(req.headers["content-type"] || "").includes("application/json")) {
      throw new VaultError(415, "Content-Type must be application/json");
    }
  }

  async function dispatchTask(task, note, { claimedSessionIds = new Set(), getSessionSnapshot }) {
    const cwd = dirname(note.absPath);
    if (task.targetSessionId) {
      const snapshot = await getSessionSnapshot();
      const { sessionId, session, runningIds } = await piweb.resolveSessionRef(task.targetSessionId, snapshot);
      if (claimedSessionIds.has(sessionId)) {
        throw new PiWebError(409, `multiple follow-ups target the same session (#${sessionId.slice(0, 13)})`);
      }
      if (await piweb.isBusy(sessionId, runningIds)) {
        throw new PiWebError(409, `target session is busy (pi-web: #${sessionId.slice(0, 13)})`);
      }
      if (task.provider && task.model) {
        await piweb.setModel(sessionId, task.provider, task.model);
        if (task.thinking) await piweb.setThinkingLevel(sessionId, task.thinking);
      }
      const disposition = await piweb.prompt(sessionId, task.promptText);
      claimedSessionIds.add(sessionId);
      return {
        sessionId,
        sessionName: session?.name || task.sessionName,
        isFollowup: true,
        targetSessionId: task.targetSessionId,
        provider: task.provider,
        model: task.model,
        thinking: task.thinking,
        defaultThinking: task.defaultThinking,
        ignoredEffort: task.ignoredEffort,
        disposition,
        cwd: session?.cwd || cwd,
        removedHeading: task.rawHeading,
      };
    }

    const sessionId = await piweb.createSession({
      cwd,
      provider: task.provider,
      modelId: task.model,
      thinkingLevel: task.thinking,
    });
    if (task.sessionName) {
      try {
        await piweb.setSessionName(sessionId, task.sessionName);
      } catch (err) {
        console.warn(`[pi-web-notes] could not name session ${sessionId}:`, err.message);
      }
    }
    const disposition = await piweb.prompt(sessionId, task.promptText);
    return {
      sessionId,
      sessionName: task.sessionName,
      isFollowup: false,
      targetSessionId: null,
      provider: task.provider,
      model: task.model,
      thinking: task.thinking,
      defaultThinking: task.defaultThinking,
      ignoredEffort: task.ignoredEffort,
      disposition,
      cwd,
      removedHeading: task.rawHeading,
    };
  }

  function loadVerifiedEditableNote(body) {
    if (typeof body.baseSha256 !== "string" || !/^[0-9a-f]{64}$/.test(body.baseSha256)) {
      throw new VaultError(400, "baseSha256 must be a 64-char hex string");
    }
    const note = routedRead(body.path);
    if (!note.editable) {
      throw new VaultError(400, `note is read-only (${note.reason || "unsupported encoding"})`);
    }
    if (note.sha256 !== body.baseSha256) {
      throw new VaultError(409, "conflict: note changed on disk", {
        serverSha256: note.sha256,
        serverContent: note.content,
        serverMtimeMs: note.mtimeMs,
      });
    }
    return note;
  }

  const server = http.createServer(async (req, res) => {
    try {
      checkHost(req);
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = decodeURIComponent(url.pathname);
      const method = (req.method || "GET").toUpperCase();
      const sec = securityHeaders();

      if (method === "GET" && pathname === "/api/config") {
        return sendJson(
          res,
          200,
          {
            vaultRoot: vault.rootReal,
            displayRoot: formatDisplayRoot(vault.rootReal),
            roots: vaultEntries.map((e) => ({ id: e.id, root: e.root, primary: e.id === null })),
            vditorVersion: config.vditorVersion,
            luteVersion: config.luteVersion,
            excluded: [...ALWAYS_EXCLUDED_NAMES],
            toggleHidden: ["Trash", "@Trash", ".miaoyan-conflicts"],
            noteExtensions: [...NOTE_EXTENSIONS],
            assetExtensions: [...ASSET_EXTENSIONS],
            parentOrigins: [...parentOriginSet],
            inquiry: {
              triggerTag: config.inquiryTriggerTag,
              piWebUrl: config.piWebUrl,
              models: DEFAULT_MODEL_SPECS.map((m) => ({
                tag: m.tag,
                provider: m.provider,
                model: m.model,
                thinking: m.thinking,
                allowedThinking: m.allowedThinking,
              })),
            },
          },
          { ...sec, ...configCorsHeaders(req) },
        );
      }

      if (method === "GET" && pathname === "/api/sync-status") {
        const includePeers = url.searchParams.get("local") !== "1";
        const refresh = url.searchParams.get("refresh") === "1";
        const status = await syncStatus.getStatus({ includePeers, refresh });
        return sendJson(res, 200, status, sec);
      }

      if (method === "GET" && pathname === "/api/notes") {
        const includeHidden = url.searchParams.get("includeHidden") === "1";
        const folder = url.searchParams.get("folder") || "";
        const sort = url.searchParams.get("sort") === "name" ? "name" : "mtime";
        return sendJson(res, 200, listAllNotes({ includeHidden, folder, sort }), sec);
      }

      if (method === "GET" && pathname === "/api/manifest") {
        const includeHidden = url.searchParams.get("includeHidden") === "1";
        return sendJson(res, 200, buildAllManifest({ includeHidden }), sec);
      }

      if (method === "GET" && pathname === "/api/tags") {
        const includeHidden = url.searchParams.get("includeHidden") === "1";
        return sendJson(res, 200, { tags: listAllTags({ includeHidden }) }, sec);
      }

      if (method === "GET" && pathname === "/api/search") {
        const q = url.searchParams.get("q") || "";
        const includeHidden = url.searchParams.get("includeHidden") === "1";
        return sendJson(res, 200, searchAllNotes(q, { includeHidden }), sec);
      }

      if (method === "GET" && pathname === "/api/note") {
        const p = url.searchParams.get("path") || "";
        return sendJson(res, 200, routedRead(p), sec);
      }

      if (method === "POST" && pathname === "/api/note") {
        checkOrigin(req);
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
          throw new VaultError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        const result = await routedWrite(body.path, body.content, body.baseSha256, { force: body.force === true });
        return sendJson(res, 200, result, sec);
      }

      if (method === "POST" && pathname === "/api/note/new") {
        checkOrigin(req);
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
          throw new VaultError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        const result = await routedCreate(body.path, body.content ?? "");
        return sendJson(res, 201, result, sec);
      }

      if (method === "POST" && pathname === "/api/note/rename") {
        checkOrigin(req);
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
          throw new VaultError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        const fromRoute = routeVault(body.from);
        const toRoute = routeVault(body.to);
        if (fromRoute.entry !== toRoute.entry) {
          throw new VaultError(400, "cannot move notes between vaults");
        }
        const result = await fromRoute.entry.vault.renameNote(fromRoute.rel, toRoute.rel);
        return sendJson(res, 200, withVaultPrefix(fromRoute.entry, result), sec);
      }

      if (method === "POST" && pathname === "/api/note/merge") {
        checkOrigin(req);
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
          throw new VaultError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        return sendJson(res, 200, vault.threeWayMerge(body.baseContent, body.localContent, body.serverContent), sec);
      }

      if (method === "POST" && pathname === "/api/inquiry/send") {
        requireJsonPost(req);
        const body = await readJsonBody(req);
        const note = loadVerifiedEditableNote(body);
        const parsed = parseInquiryAt(note.content, {
          headingIndex: body.headingIndex,
          expectedHeading: body.expectedHeading,
          triggerTag: config.inquiryTriggerTag,
        });
        if (!parsed.ok) {
          throw new VaultError(parsed.status, parsed.error);
        }
        const { task } = parsed;
        let sessionSnapshot = null;
        const getSessionSnapshot = async () => {
          if (!sessionSnapshot) sessionSnapshot = await piweb.listSessions();
          return sessionSnapshot;
        };
        const dispatched = await dispatchTask(task, note, { getSessionSnapshot });

        const updatedContent = removeSectionLines(note.content, task.startLine, task.endLine);
        let noteUpdated = false;
        let noteError = null;
        let saved = null;
        try {
          saved = await routedWrite(note.path, updatedContent, note.sha256);
          noteUpdated = true;
        } catch (err) {
          noteError = err instanceof VaultError ? err.message : "failed to update note after sending";
          console.warn(`[pi-web-notes] inquiry sent (${dispatched.sessionId}) but note update failed:`, err.message);
        }

        return sendJson(
          res,
          200,
          {
            ok: true,
            ...dispatched,
            noteUpdated,
            noteError,
            ...(noteUpdated
              ? {
                  updatedContent,
                  sha256: saved.sha256,
                  mtimeMs: saved.mtimeMs,
                }
              : {}),
          },
          sec,
        );
      }

      if (method === "POST" && pathname === "/api/inquiry/send-all") {
        requireJsonPost(req);
        const body = await readJsonBody(req);
        const note = loadVerifiedEditableNote(body);
        const scan = scanInquiries(note.content, { triggerTag: config.inquiryTriggerTag });
        if (scan.tasks.length === 0) {
          return sendJson(
            res,
            200,
            { ok: true, mode: "all", sent: [], failed: [], issues: scan.issues, noteUpdated: false, noteError: null },
            sec,
          );
        }

        let sessionSnapshot = null;
        const getSessionSnapshot = async () => {
          if (!sessionSnapshot) sessionSnapshot = await piweb.listSessions();
          return sessionSnapshot;
        };
        const claimedSessionIds = new Set();
        const sent = [];
        const failed = [];
        const acceptedSpans = [];

        for (const task of scan.tasks) {
          try {
            const dispatched = await dispatchTask(task, note, { claimedSessionIds, getSessionSnapshot });
            sent.push(dispatched);
            acceptedSpans.push({ startLine: task.startLine, endLine: task.endLine });
          } catch (err) {
            failed.push({
              headingIndex: task.headingIndex,
              lineNumber: task.startLine + 1,
              rawHeading: task.rawHeading,
              error: err instanceof PiWebError || err instanceof VaultError ? err.message : String(err?.message || err),
            });
          }
        }

        let noteUpdated = false;
        let noteError = null;
        let updatedContent = note.content;
        let saved = null;
        if (acceptedSpans.length > 0) {
          updatedContent = removeSectionsLines(note.content, acceptedSpans);
          try {
            saved = await routedWrite(note.path, updatedContent, note.sha256);
            noteUpdated = true;
          } catch (err) {
            noteError = err instanceof VaultError ? err.message : "failed to update note after sending";
            console.warn("[pi-web-notes] send-all dispatched but note update failed:", err.message);
          }
        }

        return sendJson(
          res,
          200,
          {
            ok: true,
            mode: "all",
            sent,
            failed,
            issues: scan.issues,
            noteUpdated,
            noteError,
            ...(noteUpdated
              ? {
                  updatedContent,
                  sha256: saved.sha256,
                  mtimeMs: saved.mtimeMs,
                }
              : {}),
          },
          sec,
        );
      }

      if (method === "POST" && pathname === "/api/tasks/archive") {
        requireJsonPost(req);
        const body = await readJsonBody(req);
        const note = loadVerifiedEditableNote(body);
        const archivePath = archivePathFor(note.path);
        if (archivePath === note.path) {
          throw new VaultError(400, "this note is already the task archive");
        }
        const found = findTaskBlocks(note.content, { all: body.all === true, line: body.all === true ? null : body.line });
        if (!found.ok) {
          throw new VaultError(found.status, found.error);
        }

        // Read the archive before touching anything; a stale or read-only archive aborts with the note untouched.
        let existing = null;
        try {
          existing = routedRead(archivePath);
        } catch (err) {
          if (!(err instanceof VaultError) || err.status !== 404) throw err;
        }
        const base = {
          ok: true,
          archived: 0,
          path: note.path,
          archivePath,
          archiveCreated: !existing,
          archiveContent: existing?.content ?? null,
          archiveSha256: existing?.sha256 ?? null,
          archivePreviousContent: existing?.content ?? null,
          previousContent: note.content,
          updatedContent: note.content,
          sha256: note.sha256,
        };
        if (existing && !existing.editable) {
          throw new VaultError(400, `archive note is read-only (${existing.reason || "unsupported encoding"})`, { file: "archive" });
        }
        if (found.blocks.length === 0) {
          return sendJson(res, 200, base, sec);
        }

        // Archive first: if the note write fails below the tasks exist twice, never zero times.
        const archiveContent = appendToArchive(existing?.content, note.content, found.blocks);
        let archiveSaved;
        try {
          archiveSaved = existing
            ? await routedWrite(archivePath, archiveContent, existing.sha256)
            : await routedCreate(archivePath, archiveContent);
        } catch (err) {
          if (err instanceof VaultError) err.extra = { ...err.extra, file: "archive" };
          throw err;
        }

        const updatedContent = removeTaskBlocks(note.content, found.blocks);
        let saved;
        try {
          saved = await routedWrite(note.path, updatedContent, note.sha256);
        } catch (err) {
          try {
            await routedWrite(archivePath, existing ? existing.content : `${ARCHIVE_TITLE}\n\n`, archiveSaved.sha256);
          } catch (rollbackErr) {
            console.warn("[pi-web-notes] archive rollback failed:", rollbackErr.message);
          }
          if (err instanceof VaultError) err.extra = { ...err.extra, file: "note" };
          throw err;
        }

        return sendJson(
          res,
          200,
          {
            ...base,
            archived: found.blocks.length,
            archiveContent,
            archiveSha256: archiveSaved.sha256,
            updatedContent,
            sha256: saved.sha256,
          },
          sec,
        );
      }

      if (method === "POST" && pathname === "/api/url-title") {
        requireJsonPost(req);
        const body = await readJsonBody(req, 16 * 1024);
        let validated;
        try {
          validated = validateTargetUrl(body.url);
        } catch (err) {
          throw new VaultError(400, err.message);
        }
        const result = await fetchUrlTitle(validated.href);
        return sendJson(res, 200, result, sec);
      }

      if (method === "GET" && pathname === "/api/asset") {
        const note = url.searchParams.get("note") || "";
        const ref = url.searchParams.get("ref") || "";
        const asset = routedAsset(note, ref);
        res.writeHead(200, {
          "Content-Type": MIME[asset.ext] || "application/octet-stream",
          "Cache-Control": "private, max-age=300",
          ...sec,
        });
        res.end(readFileSync(asset.full));
        return;
      }

      if (method === "GET" && pathname === "/api/watch") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          ...sec,
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        const ping = setInterval(() => {
          try { res.write(": ping\n\n"); } catch { clearInterval(ping); }
        }, 25000);
        req.on("close", () => {
          clearInterval(ping);
          sseClients.delete(res);
        });
        return;
      }

      if (method === "GET" && pathname === "/lute/lute.min.js" && existsSync(CUSTOM_LUTE_FILE)) {
        res.writeHead(200, {
          "Content-Type": MIME[".js"],
          "Cache-Control": "no-cache",
          ...sec,
        });
        res.end(readFileSync(CUSTOM_LUTE_FILE));
        return;
      }

      if (method === "GET" && pathname.startsWith("/vditor/dist/")) {
        const rel = pathname.slice("/vditor/dist/".length);
        if (rel.includes("\0") || rel.includes("..") || !isAllowedVditorPath(rel)) {
          return sendJson(res, 404, { error: "asset not found" }, sec);
        }
        if (rel === "js/lute/lute.min.js" && existsSync(CUSTOM_LUTE_FILE)) {
          res.writeHead(200, {
            "Content-Type": MIME[".js"],
            "Cache-Control": "no-cache",
            ...sec,
          });
          res.end(readFileSync(CUSTOM_LUTE_FILE));
          return;
        }
        const full = resolve(VDITOR_DIST, rel);
        if (!relative(VDITOR_DIST, full).startsWith("..") && existsSync(full) && statSync(full).isFile()) {
          const isVersioned = url.searchParams.get("v") === config.vditorVersion;
          res.writeHead(200, {
            "Content-Type": MIME[extname(full).toLowerCase()] || "application/octet-stream",
            "Cache-Control": isVersioned ? "public, max-age=31536000, immutable" : "public, max-age=3600",
            ...sec,
          });
          res.end(readFileSync(full));
          return;
        }
        return sendJson(res, 404, { error: "asset not found" }, sec);
      }

      if (method === "GET") {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        if (rel.includes("\0") || rel.includes("..")) {
          return sendJson(res, 400, { error: "invalid path" }, sec);
        }
        const full = resolve(PUBLIC_DIR, rel);
        if (full.startsWith(PUBLIC_DIR + "/") && existsSync(full) && statSync(full).isFile()) {
          const ext = extname(full).toLowerCase();
          const cache = rel === "sw.js" ? "no-cache, must-revalidate" : "no-cache";
          res.writeHead(200, {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Cache-Control": cache,
            ...sec,
          });
          res.end(readFileSync(full));
          return;
        }
      }

      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      return sendJson(res, 404, { error: "not found" }, sec);
    } catch (err) {
      if (err instanceof VaultError || err instanceof PiWebError) {
        return sendJson(res, err.status, { error: err.message, ...err.extra }, securityHeaders());
      }
      console.error("[pi-web-notes] unhandled:", err);
      return sendJson(res, 500, { error: "internal error" });
    }
  });

  startWatcher();

  return {
    config,
    vault,
    vaults: vaultEntries,
    server,
    listen: () =>
      new Promise((res, rej) => {
        server.once("error", rej);
        server.listen(config.port, config.host, () => {
          server.removeListener("error", rej);
          const addr = server.address();
          res({ host: addr.address, port: addr.port });
        });
      }),
    close: () =>
      new Promise((res) => {
        if (debounceTimer) clearTimeout(debounceTimer);
        for (const c of sseClients) {
          try { c.end(); } catch {}
        }
        sseClients.clear();
        for (const w of watchers) {
          try { w.close(); } catch {}
        }
        server.close(() => res());
      }),
  };
}
