/**
 * Thin HTTP client using relative paths so the app works identically at `/`
 * (http://127.0.0.1:30142/) and `/notes/` (Tailscale Serve).
 */
async function parseJson(res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export async function getConfig() {
  return parseJson(await fetch("./api/config", { cache: "no-store" }));
}

export async function getSyncStatus({ refresh = false } = {}) {
  const q = refresh ? "?refresh=1" : "";
  return parseJson(await fetch(`./api/sync-status${q}`, { cache: "no-store" }));
}

export async function listNotes({ includeHidden = false, folder = "", sort = "mtime" } = {}) {
  const q = new URLSearchParams();
  if (includeHidden) q.set("includeHidden", "1");
  if (folder) q.set("folder", folder);
  if (sort) q.set("sort", sort);
  return parseJson(await fetch(`./api/notes?${q}`, { cache: "no-store" }));
}

export async function searchNotes(query, { includeHidden = false } = {}) {
  const q = new URLSearchParams({ q: query });
  if (includeHidden) q.set("includeHidden", "1");
  return parseJson(await fetch(`./api/search?${q}`, { cache: "no-store" }));
}

export async function getTags({ includeHidden = false } = {}) {
  const q = new URLSearchParams();
  if (includeHidden) q.set("includeHidden", "1");
  return parseJson(await fetch(`./api/tags?${q}`, { cache: "no-store" }));
}

export async function getManifest({ includeHidden = false } = {}) {
  const q = new URLSearchParams();
  if (includeHidden) q.set("includeHidden", "1");
  return parseJson(await fetch(`./api/manifest?${q}`, { cache: "no-store" }));
}

export async function readNote(path) {
  const q = new URLSearchParams({ path });
  return parseJson(await fetch(`./api/note?${q}`, { cache: "no-store" }));
}

export async function saveNote(path, content, baseSha256, { force = false } = {}) {
  return parseJson(
    await fetch("./api/note", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, content, baseSha256, force }),
    }),
  );
}

export async function createNote(path, content = "") {
  return parseJson(
    await fetch("./api/note/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, content }),
    }),
  );
}

export async function renameNote(from, to) {
  return parseJson(
    await fetch("./api/note/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, to }),
    }),
  );
}

export async function mergeNote({ baseContent, localContent, serverContent }) {
  return parseJson(
    await fetch("./api/note/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseContent, localContent, serverContent }),
    }),
  );
}

export async function sendInquiry({ path, baseSha256, headingIndex, expectedHeading }) {
  return parseJson(
    await fetch("./api/inquiry/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, baseSha256, headingIndex, expectedHeading }),
    }),
  );
}

export async function sendAllInquiries({ path, baseSha256 }) {
  return parseJson(
    await fetch("./api/inquiry/send-all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, baseSha256 }),
    }),
  );
}

/** Moves completed tasks into "Archived tasks.md" next to the note. `line` targets the task under the caret. */
export async function archiveTasks({ path, baseSha256, all = false, line = null }) {
  return parseJson(
    await fetch("./api/tasks/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, baseSha256, all, line }),
    }),
  );
}

export async function fetchUrlTitle(url, { signal } = {}) {
  return parseJson(
    await fetch("./api/url-title", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
      signal,
    }),
  );
}
