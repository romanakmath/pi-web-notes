/* Scoped Service Worker for optional Layer 2 offline mode.
 * Cache-first ONLY for immutable Vditor assets (`/vditor/dist/*`),
 * network-first for app shell HTML/JS/CSS so dev reloads never go stale.
 */
const VER = new URL(self.location.href).searchParams.get("v") || "0";
const VDITOR_CACHE = `pwn-vditor-${VER}`;
const SHELL_CACHE = `pwn-shell-${VER}`;
const SHELL_FILES = ["./", "./index.html", "./styles.css", "./app.js", "./api.js", "./bridge.js", "./dictate.js", "./inquiry.js", "./paste.js", "./offline.js"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_FILES)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith("pwn-") && k !== VDITOR_CACHE && k !== SHELL_CACHE)
          .map((k) => caches.delete(k)),
      ),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes("/api/")) return;

  if (url.pathname.includes("/vditor/dist/") && !url.pathname.endsWith("/js/lute/lute.min.js")) {
    event.respondWith(
      caches.open(VDITOR_CACHE).then(async (cache) => {
        const hit = await cache.match(request, { ignoreSearch: true });
        if (hit) return hit;
        const res = await fetch(request);
        if (res.ok) cache.put(request, res.clone());
        return res;
      }),
    );
    return;
  }

  // Network-first for HTML/JS/CSS shell.
  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(request, clone));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (request.mode === "navigate") return caches.match("./index.html");
        return Response.error();
      }),
  );
});
