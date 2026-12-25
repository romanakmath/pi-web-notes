/**
 * Optional Layer 2 offline module (decoupled & removable).
 * Provides:
 *   - Scoped Service Worker registration (`./sw.js?v=<vditorVersion>`)
 *   - Single IndexedDB store (`notes` mirror + `outbox` write queue)
 *   - Delta sync via GET /api/manifest + reconnect flush using baseSha256
 *
 * Deleting `offline.js` + `sw.js` and the single import in `app.js` leaves
 * Layer 1 completely intact.
 */
import * as api from "./api.js";

const DB_NAME = "pi-web-notes-offline";
const DB_VER = 1;
const STORE_NOTES = "notes";
const STORE_OUTBOX = "outbox";

function openDb() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        db.createObjectStore(STORE_NOTES, { keyPath: "path" });
      }
      if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
        db.createObjectStore(STORE_OUTBOX, { keyPath: "path" });
      }
    };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

function txDone(tx) {
  return new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error("IndexedDB aborted"));
  });
}

function reqPromise(req) {
  return new Promise((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

export function createOfflineLayer({ vditorVersion = "0", onStatus = () => {} } = {}) {
  let enabled = localStorage.getItem("pwn:offline") === "1";
  let dbPromise = null;
  let flushing = false;
  let swReg = null;

  const db = () => (dbPromise ??= openDb());

  async function registerSw() {
    if (!("serviceWorker" in navigator)) return;
    swReg = await navigator.serviceWorker.register(`./sw.js?v=${encodeURIComponent(vditorVersion)}`);
  }

  async function unregisterSw() {
    if (!("serviceWorker" in navigator)) return;
    const regs = await navigator.serviceWorker.getRegistrations();
    const base = new URL("./", document.baseURI).href;
    for (const r of regs) {
      if (r.scope === base || r.scope.startsWith(base)) await r.unregister();
    }
    swReg = null;
  }

  async function getCachedNote(path) {
    if (!enabled) return null;
    const d = await db();
    const tx = d.transaction(STORE_NOTES, "readonly");
    return (await reqPromise(tx.objectStore(STORE_NOTES).get(path))) || null;
  }

  async function putCachedNote(note) {
    if (!enabled || !note?.path) return;
    const d = await db();
    const tx = d.transaction(STORE_NOTES, "readwrite");
    tx.objectStore(STORE_NOTES).put({
      path: note.path,
      displayPath: note.displayPath || note.path.normalize("NFC"),
      title: note.title || note.path,
      content: note.content,
      sha256: note.sha256,
      mtimeMs: note.mtimeMs || Date.now(),
      updatedAt: Date.now(),
    });
    await txDone(tx);
  }

  async function queueSave({ path, content, baseSha256, baseContent }) {
    if (!enabled) return;
    const d = await db();
    const tx = d.transaction([STORE_OUTBOX, STORE_NOTES], "readwrite");
    tx.objectStore(STORE_OUTBOX).put({ path, content, baseSha256, baseContent, updatedAt: Date.now() });
    tx.objectStore(STORE_NOTES).put({
      path,
      content,
      sha256: baseSha256,
      mtimeMs: Date.now(),
      updatedAt: Date.now(),
    });
    await txDone(tx);
    onStatus({ queuedCount: await queuedCount() });
  }

  async function clearQueued(path) {
    if (!enabled) return;
    const d = await db();
    const tx = d.transaction(STORE_OUTBOX, "readwrite");
    tx.objectStore(STORE_OUTBOX).delete(path);
    await txDone(tx);
    onStatus({ queuedCount: await queuedCount() });
  }

  async function listQueuedPaths() {
    if (!enabled) return [];
    const d = await db();
    const tx = d.transaction(STORE_OUTBOX, "readonly");
    return (await reqPromise(tx.objectStore(STORE_OUTBOX).getAllKeys())) || [];
  }

  async function queuedCount() {
    return (await listQueuedPaths()).length;
  }

  async function syncManifest({ includeHidden = false } = {}) {
    if (!enabled) return { fetched: 0, total: 0 };
    const manifest = await api.getManifest({ includeHidden });
    const d = await db();
    const existing = await reqPromise(d.transaction(STORE_NOTES, "readonly").objectStore(STORE_NOTES).getAll());
    const byPath = new Map(existing.map((e) => [e.path, e]));
    let fetched = 0;
    for (const entry of manifest.entries) {
      const cached = byPath.get(entry.path);
      if (cached && cached.sha256 === entry.sha256) continue;
      const note = await api.readNote(entry.path);
      if (note.editable) {
        await putCachedNote(note);
        fetched++;
      }
    }
    return { fetched, total: manifest.entries.length };
  }

  async function flushOutbox({ onSaved, onConflict } = {}) {
    if (!enabled || flushing) return;
    flushing = true;
    try {
      const d = await db();
      const items = (await reqPromise(d.transaction(STORE_OUTBOX, "readonly").objectStore(STORE_OUTBOX).getAll())) || [];
      for (const item of items) {
        try {
          const res = await api.saveNote(item.path, item.content, item.baseSha256);
          await clearQueued(item.path);
          await putCachedNote({ path: item.path, content: item.content, sha256: res.sha256, mtimeMs: res.mtimeMs });
          onSaved?.(item, res);
        } catch (err) {
          if (err.status === 409) {
            onConflict?.(item, err.data);
          } else {
            // Still offline / transient error: keep in outbox for next reconnect.
            break;
          }
        }
      }
    } finally {
      flushing = false;
      onStatus({ queuedCount: await queuedCount() });
    }
  }

  async function setEnabled(next) {
    enabled = !!next;
    localStorage.setItem("pwn:offline", enabled ? "1" : "0");
    if (enabled) {
      await registerSw();
      syncManifest().catch(() => {});
    } else {
      await unregisterSw();
    }
    onStatus({ enabled, queuedCount: await queuedCount() });
    return enabled;
  }

  async function init() {
    if (enabled) {
      try {
        await registerSw();
      } catch (err) {
        console.warn("[pi-web-notes] SW register failed:", err);
      }
    }
    window.addEventListener("online", () => {
      flushOutbox().catch(() => {});
    });
    return { enabled, swActive: !!swReg };
  }

  return {
    isEnabled: () => enabled,
    init,
    setEnabled,
    getCachedNote,
    putCachedNote,
    queueSave,
    clearQueued,
    listQueuedPaths,
    queuedCount,
    syncManifest,
    flushOutbox,
  };
}
