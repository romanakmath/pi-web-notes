import http from "node:http";
import { readFileSync, existsSync, statSync, watch } from "node:fs";
import { join, resolve, extname, relative } from "node:path";
import {
  PUBLIC_DIR,
  VDITOR_DIST,
  VDITOR_ALLOW_PREFIXES,
  ALWAYS_EXCLUDED_NAMES,
  loadConfig,
} from "./config.mjs";
import { createVault, VaultError } from "./vault.mjs";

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
  const vault = createVault(config.vaultRoot);
  const sseClients = new Set();
  let watcher = null;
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

  function startWatcher() {
    if (!config.watchVault) return;
    try {
      watcher = watch(vault.rootReal, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const rel = String(filename).replace(/\\/g, "/");
        const segs = rel.split("/");
        if (segs.some((s) => ALWAYS_EXCLUDED_NAMES.has(s) || s.startsWith(".pi-notes-tmp-"))) return;
        changedPaths.add(rel);
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          const paths = [...changedPaths];
          changedPaths.clear();
          debounceTimer = null;
          broadcast("change", { paths, at: Date.now() });
        }, 180);
      });
      watcher.on("error", (err) => {
        console.warn("[pi-web-notes] watcher error:", err.message);
      });
    } catch (err) {
      console.warn("[pi-web-notes] recursive watch unavailable:", err.message);
    }
  }

  function securityHeaders() {
    const fa = config.frameAncestors.join(" ");
    return {
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `frame-ancestors ${fa}`,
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
            vditorVersion: config.vditorVersion,
            excluded: [...ALWAYS_EXCLUDED_NAMES],
            toggleHidden: ["Trash", "@Trash", ".miaoyan-conflicts"],
          },
          sec,
        );
      }

      if (method === "GET" && pathname === "/api/notes") {
        const includeHidden = url.searchParams.get("includeHidden") === "1";
        const folder = url.searchParams.get("folder") || "";
        const sort = url.searchParams.get("sort") === "name" ? "name" : "mtime";
        return sendJson(res, 200, vault.listNotes({ includeHidden, folder, sort }), sec);
      }

      if (method === "GET" && pathname === "/api/manifest") {
        const includeHidden = url.searchParams.get("includeHidden") === "1";
        return sendJson(res, 200, vault.buildManifest({ includeHidden }), sec);
      }

      if (method === "GET" && pathname === "/api/tags") {
        const includeHidden = url.searchParams.get("includeHidden") === "1";
        return sendJson(res, 200, { tags: vault.listTags({ includeHidden }) }, sec);
      }

      if (method === "GET" && pathname === "/api/search") {
        const q = url.searchParams.get("q") || "";
        const includeHidden = url.searchParams.get("includeHidden") === "1";
        return sendJson(res, 200, vault.searchNotes(q, { includeHidden }), sec);
      }

      if (method === "GET" && pathname === "/api/note") {
        const p = url.searchParams.get("path") || "";
        return sendJson(res, 200, vault.readNote(p), sec);
      }

      if (method === "POST" && pathname === "/api/note") {
        checkOrigin(req);
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
          throw new VaultError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        const result = await vault.writeNote(body.path, body.content, body.baseSha256, { force: body.force === true });
        return sendJson(res, 200, result, sec);
      }

      if (method === "POST" && pathname === "/api/note/new") {
        checkOrigin(req);
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
          throw new VaultError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        const result = await vault.createNote(body.path, body.content ?? "");
        return sendJson(res, 201, result, sec);
      }

      if (method === "POST" && pathname === "/api/note/rename") {
        checkOrigin(req);
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
          throw new VaultError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        const result = await vault.renameNote(body.from, body.to);
        return sendJson(res, 200, result, sec);
      }

      if (method === "POST" && pathname === "/api/note/merge") {
        checkOrigin(req);
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
          throw new VaultError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(req);
        return sendJson(res, 200, vault.threeWayMerge(body.baseContent, body.localContent, body.serverContent), sec);
      }

      if (method === "GET" && pathname === "/api/asset") {
        const note = url.searchParams.get("note") || "";
        const ref = url.searchParams.get("ref") || "";
        const asset = vault.resolveAsset(note, ref);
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

      if (method === "GET" && pathname.startsWith("/vditor/dist/")) {
        const rel = pathname.slice("/vditor/dist/".length);
        if (rel.includes("\0") || rel.includes("..") || !isAllowedVditorPath(rel)) {
          return sendJson(res, 404, { error: "asset not found" }, sec);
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
      if (err instanceof VaultError) {
        return sendJson(res, err.status, { error: err.message, ...err.extra });
      }
      console.error("[pi-web-notes] unhandled:", err);
      return sendJson(res, 500, { error: "internal error" });
    }
  });

  startWatcher();

  return {
    config,
    vault,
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
        try { watcher?.close(); } catch {}
        server.close(() => res());
      }),
  };
}
