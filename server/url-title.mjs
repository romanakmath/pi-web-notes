import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import zlib from "node:zlib";
import { createTitleCache, extractHtmlTitle, hostnameFromUrl } from "../public/paste.js";

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 2048;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";

const IPV4_BLOCKED = [
  [0x00000000, 0xff000000], // 0.0.0.0/8
  [0x0a000000, 0xff000000], // 10.0.0.0/8
  [0x64400000, 0xffc00000], // 100.64.0.0/10 (CGNAT / Tailscale)
  [0x7f000000, 0xff000000], // 127.0.0.0/8
  [0xa9fe0000, 0xffff0000], // 169.254.0.0/16 (link-local / cloud metadata)
  [0xac100000, 0xfff00000], // 172.16.0.0/12
  [0xc0000000, 0xffffff00], // 192.0.0.0/24
  [0xc0000200, 0xffffff00], // 192.0.2.0/24
  [0xc0a80000, 0xffff0000], // 192.168.0.0/16
  [0xc6120000, 0xfffe0000], // 198.18.0.0/15
  [0xc6336400, 0xffffff00], // 198.51.100.0/24
  [0xcb007100, 0xffffff00], // 203.0.113.0/24
  [0xe0000000, 0xf0000000], // 224.0.0.0/4 (multicast)
  [0xf0000000, 0xf0000000], // 240.0.0.0/4 (reserved)
];

function ipv4ToInt(ip) {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function intToIpv4(n) {
  return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

function expandIpv6(ip) {
  let raw = ip.toLowerCase();
  const zoneIdx = raw.indexOf("%");
  if (zoneIdx >= 0) raw = raw.slice(0, zoneIdx);

  // Convert trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) to two hex groups.
  const lastColon = raw.lastIndexOf(":");
  if (lastColon >= 0 && raw.includes(".")) {
    const tail = raw.slice(lastColon + 1);
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    raw = `${raw.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = raw.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if ((halves.length === 2 && missing < 1) || (halves.length === 1 && left.length !== 8)) return null;

  const groups = [...left, ...Array(missing).fill("0"), ...right].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

export function isPrivateOrReservedIp(rawIp) {
  const ip = String(rawIp || "").trim().replace(/^\[|\]$/g, "");
  const kind = net.isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    return IPV4_BLOCKED.some(([netAddr, mask]) => ((n & mask) >>> 0) === (netAddr >>> 0));
  }
  if (kind === 6) {
    const g = expandIpv6(ip);
    if (!g) return true;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
    if (allZeroPrefix && g[5] === 0xffff) {
      return isPrivateOrReservedIp(intToIpv4((((g[6] << 16) >>> 0) + g[7]) >>> 0));
    }
    if (allZeroPrefix && g[5] === 0) {
      return isPrivateOrReservedIp(intToIpv4((((g[6] << 16) >>> 0) + g[7]) >>> 0));
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPrivateOrReservedIp(intToIpv4((((g[6] << 16) >>> 0) + g[7]) >>> 0)); // NAT64 well-known
    }
    if (g[0] === 0x2002) {
      return isPrivateOrReservedIp(intToIpv4((((g[1] << 16) >>> 0) + g[2]) >>> 0)); // 6to4
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
    return false;
  }
  return true;
}

export function validateTargetUrl(rawUrl) {
  if (typeof rawUrl !== "string") throw new Error("url must be a string");
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /\s/.test(trimmed)) {
    throw new Error("invalid URL");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("only http and https URLs are allowed");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with credentials are not allowed");
  }
  return parsed;
}

export async function resolveSafeAddress(hostname, lookupFn = dnsLookup) {
  const bare = String(hostname || "").replace(/^\[|\]$/g, "");
  const literalKind = net.isIP(bare);
  if (literalKind) {
    if (isPrivateOrReservedIp(bare)) return null;
    return { address: bare, family: literalKind };
  }
  let records;
  try {
    records = await lookupFn(bare, { all: true, verbatim: true });
  } catch {
    return null;
  }
  if (!Array.isArray(records) || records.length === 0) return null;
  for (const rec of records) {
    if (!rec?.address || isPrivateOrReservedIp(rec.address)) return null;
  }
  const picked = records[0];
  return { address: picked.address, family: picked.family || net.isIP(picked.address) };
}

function decoderForContentType(contentType) {
  const m = String(contentType || "").match(/charset\s*=\s*["']?([^;\s"']+)/i);
  const label = m ? m[1].trim().toLowerCase() : "utf-8";
  try {
    return new TextDecoder(label, { fatal: false });
  } catch {
    return new TextDecoder("utf-8", { fatal: false });
  }
}

function readTitleFromResponse(res, { maxBytes, signal }) {
  return new Promise((resolve) => {
    const contentType = String(res.headers["content-type"] || "").trim();
    if (contentType && !/^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)) {
      res.destroy();
      resolve({ title: null, source: "non-html" });
      return;
    }

    const encoding = String(res.headers["content-encoding"] || "").trim().toLowerCase();
    let stream = res;
    if (encoding === "gzip" || encoding === "x-gzip") {
      stream = res.pipe(zlib.createGunzip());
    } else if (encoding === "deflate") {
      stream = res.pipe(zlib.createInflate());
    } else if (encoding === "br") {
      stream = res.pipe(zlib.createBrotliDecompress());
    } else if (encoding && encoding !== "identity") {
      res.destroy();
      resolve({ title: null, source: "error" });
      return;
    }

    const decoder = decoderForContentType(contentType);
    let totalBytes = 0;
    let html = "";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      try { stream.destroy(); } catch {}
      if (stream !== res) {
        try { res.destroy(); } catch {}
      }
      resolve(result);
    };

    const onAbort = () => finish({ title: null, source: "timeout" });
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    const onError = () => finish({ title: null, source: "error" });
    res.on("error", onError);
    if (stream !== res) stream.on("error", onError);

    stream.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      const slice = totalBytes > maxBytes ? chunk.subarray(0, chunk.length - (totalBytes - maxBytes)) : chunk;
      html += decoder.decode(slice, { stream: totalBytes < maxBytes });

      if (/<\/title>/i.test(html) || /<\/head>/i.test(html)) {
        const title = extractHtmlTitle(html);
        finish({ title: title || null, source: title ? "fetch" : "empty" });
        return;
      }
      if (totalBytes >= maxBytes) {
        html += decoder.decode();
        const title = extractHtmlTitle(html);
        finish({ title: title || null, source: title ? "fetch" : "empty" });
      }
    });

    stream.on("end", () => {
      if (settled) return;
      html += decoder.decode();
      const title = extractHtmlTitle(html);
      finish({ title: title || null, source: title ? "fetch" : "empty" });
    });
  });
}

function requestOnce(targetUrl, address, { timeoutMs, maxBytes, signal }) {
  return new Promise((resolve) => {
    const mod = targetUrl.protocol === "https:" ? https : http;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const req = mod.request(
      targetUrl,
      {
        method: "GET",
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "Accept-Encoding": "gzip, deflate, br",
        },
        lookup: (_host, opts, cb) => {
          if (opts?.all) cb(null, [address]);
          else cb(null, address.address, address.family);
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          finish({ redirect: res.headers.location });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          finish({ title: null, source: `http-${status}` });
          return;
        }
        readTitleFromResponse(res, { maxBytes, signal }).then(finish);
      },
    );

    const onAbort = () => {
      req.destroy();
      finish({ title: null, source: "timeout" });
    };
    if (signal?.aborted) {
      req.destroy();
      finish({ title: null, source: "timeout" });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    req.on("timeout", () => {
      req.destroy();
      finish({ title: null, source: "timeout" });
    });
    req.on("error", () => finish({ title: null, source: "error" }));
    req.end();
  });
}

export function createUrlTitleFetcher({
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  lookupFn = dnsLookup,
  cache = createTitleCache(),
} = {}) {
  return async function fetchUrlTitle(rawUrl) {
    const initial = validateTargetUrl(rawUrl);
    const canonical = initial.href;
    const hostname = hostnameFromUrl(canonical);
    const cached = cache.get(canonical);
    if (cached) {
      return { url: rawUrl.trim(), title: cached, hostname, source: "cache" };
    }

    const deadline = Date.now() + timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let current = initial;
      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        if (controller.signal.aborted) {
          return { url: rawUrl.trim(), title: null, hostname, source: "timeout" };
        }
        const address = await resolveSafeAddress(current.hostname, lookupFn);
        if (!address) {
          return { url: rawUrl.trim(), title: null, hostname, source: "blocked" };
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0 || controller.signal.aborted) {
          return { url: rawUrl.trim(), title: null, hostname, source: "timeout" };
        }
        const res = await requestOnce(current, address, {
          timeoutMs: remainingMs,
          maxBytes,
          signal: controller.signal,
        });
        if (res.redirect) {
          if (hop === maxRedirects) {
            return { url: rawUrl.trim(), title: null, hostname, source: "error" };
          }
          try {
            current = validateTargetUrl(new URL(res.redirect, current).href);
          } catch {
            return { url: rawUrl.trim(), title: null, hostname, source: "blocked" };
          }
          continue;
        }
        if (res.title) {
          cache.set(canonical, res.title);
        }
        return { url: rawUrl.trim(), title: res.title || null, hostname, source: res.source || "empty" };
      }
      return { url: rawUrl.trim(), title: null, hostname, source: "error" };
    } finally {
      clearTimeout(timer);
    }
  };
}
