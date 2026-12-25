import * as api from "./api.js";
import { createOfflineLayer } from "./offline.js";

const $ = (id) => document.getElementById(id);

const els = {
  app: $("app"),
  sidebarBackdrop: $("sidebar-backdrop"),
  sidebarToggle: $("sidebar-toggle"),
  searchInput: $("search-input"),
  searchClear: $("search-clear"),
  newNoteBtn: $("new-note-btn"),
  filterWp: $("filter-wp"),
  filterAll: $("filter-all"),
  folderSelect: $("folder-select"),
  hiddenToggle: $("hidden-toggle"),
  sortSelect: $("sort-select"),
  noteCount: $("note-count"),
  noteList: $("note-list"),
  noteTitle: $("note-title"),
  statusPill: $("status-pill"),
  outlineToggle: $("outline-toggle"),
  sendPiBtn: $("send-pi-btn"),
  menuBtn: $("menu-btn"),
  menuPop: $("menu-pop"),
  themeLabel: $("theme-label"),
  offlineLabel: $("offline-label"),
  banner: $("banner"),
  bannerText: $("banner-text"),
  bannerActions: $("banner-actions"),
  emptyState: $("empty-state"),
  editorWrap: $("editor-wrap"),
  toast: $("toast"),
};

const state = {
  config: null,
  notes: [],
  allNotes: [],
  folders: [],
  tags: [],
  filterFolder: "World-perspectives",
  includeHidden: false,
  sort: localStorage.getItem("pwn:sort") || "mtime",
  searchQuery: "",
  searchResults: null,
  activeNote: null, // { path, absPath, displayPath, title, sha256, baseContent, eol, editable }
  dirty: false,
  saving: false,
  loadingNote: false,
  mode: localStorage.getItem("pwn:mode") || "ir",
  outlineOpen: false,
  theme: localStorage.getItem("pwn:theme") || "auto",
  queuedPaths: new Set(),
  pendingConflict: null,
  saveTimer: null,
  searchTimer: null,
  toastTimer: null,
  vditor: null,
  vditorReady: false,
  imgObserver: null,
  sse: null,
};

let offline = null;

// ---------------- helpers ----------------

function isEmbedded() {
  return window.parent && window.parent !== window;
}

function parentOrigin() {
  if (!isEmbedded()) return null;
  try {
    return document.referrer ? new URL(document.referrer).origin : "*";
  } catch {
    return "*";
  }
}

function effectiveTheme() {
  if (state.theme === "light" || state.theme === "dark") return state.theme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme() {
  if (state.theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = state.theme;
  els.themeLabel.textContent = state.theme[0].toUpperCase() + state.theme.slice(1);
  if (state.vditor && state.vditorReady) {
    const t = effectiveTheme();
    const contentThemePath = new URL("vditor/dist/css/content-theme", document.baseURI).href;
    state.vditor.setTheme(t === "dark" ? "dark" : "classic", t === "dark" ? "dark" : "light", t === "dark" ? "native" : "github", contentThemePath);
  }
}

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { els.toast.hidden = true; }, 2400);
}

function setStatus(label, kind = "idle") {
  els.statusPill.textContent = label;
  els.statusPill.dataset.state = kind;
}

function formatDate(ms) {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function clearBanner() {
  els.banner.hidden = true;
  els.bannerText.textContent = "";
  els.bannerActions.replaceChildren();
  state.pendingConflict = null;
}

function showBanner(text, actions = []) {
  els.bannerText.textContent = text;
  els.bannerActions.replaceChildren();
  for (const a of actions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `btn btn-sm${a.primary ? " btn-primary" : ""}`;
    btn.textContent = a.label;
    btn.addEventListener("click", a.onClick);
    els.bannerActions.appendChild(btn);
  }
  els.banner.hidden = false;
}

function isMobile() {
  return window.innerWidth < 960;
}

function setSidebarCollapsed(collapsed) {
  els.app.classList.toggle("sidebar-collapsed", collapsed);
  els.sidebarBackdrop.hidden = collapsed || !isMobile();
}

// ---------------- lossless relative image resolver ----------------

function rewritePreviewImages() {
  if (!state.activeNote) return;
  const root = document.querySelector("#editor");
  if (!root) return;
  const notePath = state.activeNote.path;
  // Only rewrite visual preview <img> tags; markdown source markers keep the raw relative path.
  const imgs = root.querySelectorAll(".vditor-ir img, .vditor-wysiwyg img, .vditor-preview img");
  for (const img of imgs) {
    const raw = img.getAttribute("data-pwn-raw-src") || img.getAttribute("src") || "";
    if (!raw || /^(https?:|data:|blob:|\.\/api\/asset|\/api\/asset)/i.test(raw)) continue;
    img.setAttribute("data-pwn-raw-src", raw);
    const resolved = `./api/asset?note=${encodeURIComponent(notePath)}&ref=${encodeURIComponent(raw)}`;
    if (img.getAttribute("src") !== resolved) img.setAttribute("src", resolved);
  }
}

function installImageObserver() {
  if (state.imgObserver) state.imgObserver.disconnect();
  const root = document.querySelector("#editor");
  if (!root) return;
  state.imgObserver = new MutationObserver(() => rewritePreviewImages());
  state.imgObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
}

// ---------------- Vditor lifecycle ----------------

function buildVditor(mode) {
  return new Promise((resolve, reject) => {
    const cdn = new URL("vditor", document.baseURI).href.replace(/\/$/, "");
    const t = effectiveTheme();
    if (state.vditor) {
      try { state.vditor.destroy(); } catch {}
      state.vditor = null;
      state.vditorReady = false;
    }
    $("editor").innerHTML = "";

    const v = new window.Vditor("editor", {
      cdn,
      mode,
      lang: "en_US",
      height: "100%",
      theme: t === "dark" ? "dark" : "classic",
      cache: { enable: false }, // single draft owner (never fight dirty flag or IndexedDB)
      outline: { enable: state.outlineOpen && !isMobile(), position: "right" },
      preview: {
        math: { engine: "KaTeX" },
        hljs: { style: t === "dark" ? "native" : "github" },
        theme: {
          current: t === "dark" ? "dark" : "light",
          path: `${cdn}/dist/css/content-theme`,
        },
      },
      toolbar: [
        "headings", "bold", "italic", "strike", "link", "|",
        "list", "ordered-list", "check", "quote", "code", "inline-code", "table", "|",
        "undo", "redo", "|", "outline", "export",
      ],
      hint: {
        delay: 120,
        extend: [
          {
            key: "[[",
            hint(val) {
              const q = val.trim().normalize("NFC").toLowerCase();
              return state.allNotes
                .filter((n) => !q || n.title.toLowerCase().includes(q) || n.displayPath.toLowerCase().includes(q))
                .slice(0, 12)
                .map((n) => ({ value: `[[${n.title}]]`, html: `<span>${escapeHtml(n.title)}</span> <small style="opacity:.6">${escapeHtml(n.folder)}</small>` }));
            },
          },
          {
            key: "#",
            hint(val) {
              const q = val.trim().toLowerCase();
              return state.tags
                .filter((item) => !q || item.tag.toLowerCase().includes(q))
                .slice(0, 12)
                .map((item) => ({ value: `#${item.tag} `, html: `#${escapeHtml(item.tag)} <small style="opacity:.6">(${item.count})</small>` }));
            },
          },
        ],
      },
      input() {
        if (state.loadingNote || !state.activeNote) return;
        markDirty();
      },
      after() {
        state.vditor = v;
        state.vditorReady = true;
        installImageObserver();
        applyOutlineVisibility();
        resolve(v);
      },
    });
    setTimeout(() => {
      if (!state.vditorReady) reject(new Error("Vditor init timed out"));
    }, 10000);
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function applyOutlineVisibility() {
  const show = state.outlineOpen && !isMobile();
  els.outlineToggle.classList.toggle("is-active", show);
  const el = document.querySelector("#editor .vditor-outline");
  if (el) el.style.display = show ? "block" : "none";
}

async function switchMode(mode) {
  if (mode === state.mode) return;
  const currentContent = state.vditorReady && state.activeNote ? state.vditor.getValue() : null;
  state.mode = mode;
  localStorage.setItem("pwn:mode", mode);
  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.classList.toggle("is-active", btn.dataset.mode === mode);
  }
  await buildVditor(mode);
  if (state.activeNote && currentContent !== null) {
    state.loadingNote = true;
    state.vditor.setValue(currentContent, true);
    requestAnimationFrame(() => {
      rewritePreviewImages();
      state.loadingNote = false;
    });
  }
}

// ---------------- notes list & search ----------------

async function refreshNotes() {
  try {
    const data = await api.listNotes({
      includeHidden: state.includeHidden,
      folder: state.filterFolder,
      sort: state.sort,
    });
    state.notes = data.notes;
    state.folders = data.folders;
    if (!state.filterFolder || state.filterFolder === "all") {
      state.allNotes = data.notes;
    } else {
      api.listNotes({ includeHidden: state.includeHidden, folder: "all", sort: "name" })
        .then((all) => { state.allNotes = all.notes; })
        .catch(() => {});
    }
    renderFolderSelect();
    renderNoteList();
  } catch (err) {
    showToast(`Failed to list notes: ${err.message}`);
  }
}

async function refreshTags() {
  try {
    const data = await api.getTags({ includeHidden: state.includeHidden });
    state.tags = data.tags || [];
  } catch {}
}

function renderFolderSelect() {
  const prev = els.folderSelect.value;
  els.folderSelect.replaceChildren();
  const def = document.createElement("option");
  def.value = "";
  def.textContent = "Folder…";
  els.folderSelect.appendChild(def);
  for (const f of state.folders) {
    const opt = document.createElement("option");
    opt.value = f;
    opt.textContent = f;
    els.folderSelect.appendChild(opt);
  }
  if (state.filterFolder && state.filterFolder !== "all" && state.filterFolder !== "World-perspectives") {
    els.folderSelect.value = state.filterFolder;
  } else {
    els.folderSelect.value = state.folders.includes(prev) ? prev : "";
  }
}

function renderNoteList() {
  const list = state.searchResults ?? state.notes;
  els.noteCount.textContent = state.searchResults
    ? `${list.length} match${list.length === 1 ? "" : "es"}`
    : `${list.length} note${list.length === 1 ? "" : "s"}${state.filterFolder === "all" ? "" : ` in ${state.filterFolder}`}`;

  const frag = document.createDocumentFragment();
  for (const n of list) {
    const li = document.createElement("li");
    li.className = `note-item${state.activeNote?.path === n.path ? " is-active" : ""}`;
    li.dataset.path = n.path;
    li.setAttribute("role", "option");

    const title = document.createElement("div");
    title.className = "note-item-title";
    const span = document.createElement("span");
    span.textContent = n.title;
    span.style.overflow = "hidden";
    span.style.textOverflow = "ellipsis";
    title.appendChild(span);

    if (n.hidden) {
      const b = document.createElement("span");
      b.className = "badge";
      b.textContent = "hidden";
      title.appendChild(b);
    }
    if (state.queuedPaths.has(n.path)) {
      const b = document.createElement("span");
      b.className = "badge badge-queued";
      b.textContent = "queued";
      title.appendChild(b);
    }

    const sub = document.createElement("div");
    sub.className = "note-item-sub";
    const folder = document.createElement("span");
    folder.className = "note-item-folder";
    folder.textContent = n.folder;
    const date = document.createElement("span");
    date.textContent = formatDate(n.mtimeMs);
    sub.append(folder, date);

    li.append(title, sub);
    if (n.snippet) {
      const sn = document.createElement("div");
      sn.className = "note-item-snippet";
      sn.textContent = n.snippet;
      li.appendChild(sn);
    }
    li.addEventListener("click", () => {
      openNote(n.path);
      if (isMobile()) setSidebarCollapsed(true);
    });
    frag.appendChild(li);
  }
  els.noteList.replaceChildren(frag);
}

// ---------------- open / save / conflict ----------------

async function openNote(path, { forceReload = false } = {}) {
  if (!forceReload && state.dirty && state.activeNote && state.activeNote.path !== path) {
    await saveCurrentNote();
  }
  clearBanner();
  els.emptyState.hidden = true;
  els.editorWrap.hidden = false;
  if (!state.vditorReady) await buildVditor(state.mode);

  let note;
  try {
    note = await api.readNote(path);
    await offline?.putCachedNote(note);
  } catch (err) {
    const cached = await offline?.getCachedNote(path);
    if (cached) {
      note = { ...cached, editable: true, absPath: cached.path, eol: "lf" };
      setStatus("Offline", "offline");
      showToast("Loaded from offline cache");
    } else {
      setStatus("Error", "error");
      showBanner(`Could not open note: ${err.message}`);
      return;
    }
  }

  state.loadingNote = true;
  state.dirty = false;
  clearTimeout(state.saveTimer);
  state.activeNote = {
    path: note.path,
    absPath: note.absPath || note.path,
    displayPath: note.displayPath || note.path.normalize("NFC"),
    title: note.title || note.path,
    sha256: note.sha256,
    baseContent: note.content,
    eol: note.eol || "lf",
    editable: note.editable !== false,
  };
  els.noteTitle.textContent = state.activeNote.title;
  els.noteTitle.title = `${state.activeNote.displayPath} (click to rename)`;

  if (!state.activeNote.editable) {
    state.vditor.disabled();
    state.vditor.setValue("", true);
    showBanner(`Read-only: cannot edit (${note.reason || "unsupported encoding or mixed line endings"}).`);
    setStatus("Read-only", "idle");
  } else {
    state.vditor.enable();
    state.vditor.setValue(note.content, true);
    if (els.statusPill.dataset.state !== "offline") setStatus("Saved", "saved");
  }

  requestAnimationFrame(() => {
    rewritePreviewImages();
    setTimeout(() => {
      rewritePreviewImages();
      state.loadingNote = false;
    }, 80);
  });

  localStorage.setItem("pwn:lastNote", note.path);
  renderNoteList();
  if (isEmbedded()) {
    window.parent.postMessage({ type: "pi-notes:active-note", path: state.activeNote.absPath, relPath: state.activeNote.path }, parentOrigin());
  }
}

function markDirty() {
  state.dirty = true;
  const q = state.queuedPaths.size;
  setStatus(q ? `Unsaved (${q} queued)` : "Unsaved", "dirty");
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => { saveCurrentNote(); }, 900);
}

async function saveCurrentNote({ force = false } = {}) {
  if (!state.activeNote || !state.activeNote.editable || state.saving) return;
  clearTimeout(state.saveTimer);
  const target = state.activeNote;
  const content = state.vditor.getValue();
  if (!force && content === target.baseContent && !state.dirty) return;

  state.saving = true;
  setStatus("Saving…", "idle");
  try {
    const res = await api.saveNote(target.path, content, target.sha256, { force });
    if (state.activeNote?.path === target.path) {
      state.activeNote.sha256 = res.sha256;
      state.activeNote.baseContent = content;
      state.dirty = false;
      clearBanner();
      setStatus("Saved", "saved");
    }
    await offline?.clearQueued(target.path);
    await offline?.putCachedNote({ path: target.path, content, sha256: res.sha256, mtimeMs: res.mtimeMs });
  } catch (err) {
    if (err.status === 409) {
      setStatus("Conflict", "conflict");
      showConflictBanner(target, content, err.data);
    } else if (offline?.isEnabled()) {
      await offline.queueSave({
        path: target.path,
        content,
        baseSha256: target.sha256,
        baseContent: target.baseContent,
      });
      setStatus(`Offline (${(await offline.queuedCount())})`, "offline");
    } else {
      setStatus("Save failed", "error");
      showBanner(`Save failed: ${err.message}`, [
        { label: "Retry", primary: true, onClick: () => saveCurrentNote() },
      ]);
    }
  } finally {
    state.saving = false;
  }
}

function showConflictBanner(target, localContent, serverData) {
  state.pendingConflict = { target, localContent, serverData };
  showBanner("This note changed on disk while you were editing.", [
    {
      label: "3-way merge",
      primary: true,
      onClick: async () => {
        try {
          const merged = await api.mergeNote({
            baseContent: target.baseContent,
            localContent,
            serverContent: serverData.serverContent,
          });
          state.loadingNote = true;
          state.vditor.setValue(merged.merged, true);
          state.activeNote.sha256 = serverData.serverSha256;
          state.activeNote.baseContent = serverData.serverContent;
          state.dirty = true;
          requestAnimationFrame(() => { state.loadingNote = false; });
          clearBanner();
          if (merged.hasConflicts) {
            showBanner(`Merged with ${merged.conflictCount} conflict marker(s) — review before saving.`);
            setStatus("Review merge", "conflict");
          } else {
            await saveCurrentNote();
            showToast("Cleanly 3-way merged and saved");
          }
        } catch (err) {
          showToast(`Merge failed: ${err.message}`);
        }
      },
    },
    {
      label: "Load server",
      onClick: () => openNote(target.path, { forceReload: true }),
    },
    {
      label: "Overwrite",
      onClick: () => saveCurrentNote({ force: true }),
    },
    {
      label: "Save conflict copy",
      onClick: () => saveConflictCopy(target.path, localContent),
    },
  ]);
}

async function saveConflictCopy(origPath = state.activeNote?.path, content = state.vditor?.getValue()) {
  if (!origPath || typeof content !== "string") return;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dot = origPath.lastIndexOf(".");
  const copyPath = dot > origPath.lastIndexOf("/")
    ? `${origPath.slice(0, dot)}.conflict-${stamp}${origPath.slice(dot)}`
    : `${origPath}.conflict-${stamp}.md`;
  try {
    await api.createNote(copyPath, content);
    showToast(`Saved copy: ${copyPath}`);
    refreshNotes();
  } catch (err) {
    showToast(`Copy failed: ${err.message}`);
  }
}

async function createNewNoteFlow() {
  const defaultDir = state.filterFolder && state.filterFolder !== "all" && state.filterFolder !== "(root)"
    ? `${state.filterFolder}/`
    : "World-perspectives/";
  const input = window.prompt("New note path (relative to ~/Notes):", `${defaultDir}Untitled.md`);
  if (!input) return;
  let rel = input.trim();
  if (!/\.(md|markdown|txt)$/i.test(rel)) rel += ".md";
  try {
    const res = await api.createNote(rel, `# ${rel.split("/").pop().replace(/\.(md|markdown|txt)$/i, "")}\n\n`);
    await refreshNotes();
    await openNote(res.path);
  } catch (err) {
    showToast(`Create failed: ${err.message}`);
  }
}

async function renameNoteFlow() {
  if (!state.activeNote) return;
  const next = window.prompt("Rename / move note (relative to ~/Notes):", state.activeNote.displayPath);
  if (!next || next.trim() === state.activeNote.displayPath) return;
  try {
    if (state.dirty) await saveCurrentNote();
    const res = await api.renameNote(state.activeNote.path, next.trim());
    await refreshNotes();
    await openNote(res.path);
    showToast("Note renamed");
  } catch (err) {
    showToast(`Rename failed: ${err.message}`);
  }
}

// ---------------- pi-web dynamic bridge ----------------

function sendToPi({ forceRef = false } = {}) {
  if (!state.activeNote) {
    showToast("Open a note first");
    return;
  }
  const sel = !forceRef && state.vditorReady ? (state.vditor.getSelection() || "").trim() : "";
  const ref = `@${state.activeNote.absPath}`;
  const text = sel ? `${ref}\n\n${sel}` : ref;
  if (isEmbedded()) {
    window.parent.postMessage({ type: "pi-notes:insert", text, mode: "append" }, parentOrigin());
    showToast(sel ? "Inserted selection + @path into pi" : "Inserted @path into pi");
  } else {
    navigator.clipboard?.writeText(text).then(
      () => showToast(`Copied: ${text.slice(0, 60)}`),
      () => window.prompt("Copy reference:", text),
    );
  }
}

// ---------------- SSE watch ----------------

function connectWatch() {
  try { state.sse?.close(); } catch {}
  const sse = new EventSource("./api/watch");
  state.sse = sse;
  sse.addEventListener("change", async (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch { return; }
    const paths = data.paths || [];
    refreshNotes();
    if (!state.activeNote) return;
    const activeNfc = state.activeNote.path.normalize("NFC");
    const hit = paths.some((p) => p === state.activeNote.path || p.normalize("NFC") === activeNfc);
    if (!hit) return;
    try {
      const fresh = await api.readNote(state.activeNote.path);
      if (fresh.sha256 === state.activeNote.sha256) return;
      if (!state.dirty) {
        await openNote(state.activeNote.path, { forceReload: true });
        showToast("Reloaded external change");
      } else {
        setStatus("Conflict", "conflict");
        showConflictBanner(state.activeNote, state.vditor.getValue(), {
          serverSha256: fresh.sha256,
          serverContent: fresh.content,
          serverMtimeMs: fresh.mtimeMs,
        });
      }
    } catch {}
  });
}

// ---------------- wire UI ----------------

function wireEvents() {
  els.sidebarToggle.addEventListener("click", () => {
    setSidebarCollapsed(!els.app.classList.contains("sidebar-collapsed"));
  });
  els.sidebarBackdrop.addEventListener("click", () => setSidebarCollapsed(true));
  els.newNoteBtn.addEventListener("click", createNewNoteFlow);
  els.noteTitle.addEventListener("click", renameNoteFlow);
  els.sendPiBtn.addEventListener("click", () => sendToPi());

  els.outlineToggle.addEventListener("click", () => {
    state.outlineOpen = !state.outlineOpen;
    applyOutlineVisibility();
  });

  els.filterWp.addEventListener("click", () => {
    state.filterFolder = "World-perspectives";
    els.filterWp.classList.add("is-active");
    els.filterAll.classList.remove("is-active");
    els.folderSelect.value = "";
    refreshNotes();
  });
  els.filterAll.addEventListener("click", () => {
    state.filterFolder = "all";
    els.filterAll.classList.add("is-active");
    els.filterWp.classList.remove("is-active");
    els.folderSelect.value = "";
    refreshNotes();
  });
  els.folderSelect.addEventListener("change", () => {
    if (!els.folderSelect.value) return;
    state.filterFolder = els.folderSelect.value;
    els.filterWp.classList.toggle("is-active", state.filterFolder === "World-perspectives");
    els.filterAll.classList.remove("is-active");
    refreshNotes();
  });

  els.hiddenToggle.addEventListener("change", () => {
    state.includeHidden = els.hiddenToggle.checked;
    refreshNotes();
    refreshTags();
  });
  els.sortSelect.value = state.sort;
  els.sortSelect.addEventListener("change", () => {
    state.sort = els.sortSelect.value;
    localStorage.setItem("pwn:sort", state.sort);
    refreshNotes();
  });

  els.searchInput.addEventListener("input", () => {
    const q = els.searchInput.value;
    els.searchClear.hidden = !q;
    state.searchQuery = q;
    clearTimeout(state.searchTimer);
    if (!q.trim()) {
      state.searchResults = null;
      renderNoteList();
      return;
    }
    state.searchTimer = setTimeout(async () => {
      try {
        const res = await api.searchNotes(q, { includeHidden: state.includeHidden });
        if (state.searchQuery !== q) return;
        state.searchResults = res.results;
        renderNoteList();
      } catch (err) {
        showToast(`Search failed: ${err.message}`);
      }
    }, 150);
  });
  els.searchClear.addEventListener("click", () => {
    els.searchInput.value = "";
    els.searchClear.hidden = true;
    state.searchQuery = "";
    state.searchResults = null;
    renderNoteList();
    els.searchInput.focus();
  });

  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.classList.toggle("is-active", btn.dataset.mode === state.mode);
    btn.addEventListener("click", () => switchMode(btn.dataset.mode));
  }

  els.menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = els.menuPop.hidden;
    els.menuPop.hidden = !open;
    els.menuBtn.setAttribute("aria-expanded", String(open));
  });
  document.addEventListener("click", () => {
    els.menuPop.hidden = true;
    els.menuBtn.setAttribute("aria-expanded", "false");
  });
  els.menuPop.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    els.menuPop.hidden = true;
    const action = btn.dataset.action;
    if (action === "send-ref") sendToPi({ forceRef: true });
    else if (action === "copy-path") {
      if (!state.activeNote) return;
      await navigator.clipboard?.writeText(state.activeNote.absPath);
      showToast("Copied absolute path");
    } else if (action === "save-conflict-copy") saveConflictCopy();
    else if (action === "rename") renameNoteFlow();
    else if (action === "toggle-theme") {
      const order = ["auto", "light", "dark"];
      state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
      localStorage.setItem("pwn:theme", state.theme);
      applyTheme();
    } else if (action === "toggle-offline") {
      const next = await offline.setEnabled(!offline.isEnabled());
      els.offlineLabel.textContent = next ? "On" : "Off";
      showToast(next ? "Offline cache enabled (syncing vault…)" : "Offline cache disabled");
    } else if (action === "popout") {
      window.open(location.href, "_blank", "noopener");
    }
  });

  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveCurrentNote();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (els.app.classList.contains("sidebar-collapsed")) setSidebarCollapsed(false);
      els.searchInput.focus();
      els.searchInput.select();
      return;
    }
    if (e.key === "Escape") {
      if (!els.menuPop.hidden) {
        els.menuPop.hidden = true;
      } else if (isMobile() && !els.app.classList.contains("sidebar-collapsed")) {
        setSidebarCollapsed(true);
      } else if (isEmbedded()) {
        window.parent.postMessage({ type: "pi-notes:close" }, parentOrigin());
      }
    }
  });

  window.addEventListener("resize", applyOutlineVisibility);
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  window.addEventListener("focus", () => {
    offline?.flushOutbox({
      onSaved: (item, res) => {
        if (state.activeNote?.path === item.path) state.activeNote.sha256 = res.sha256;
        showToast(`Synced offline edit: ${item.path}`);
      },
      onConflict: (item, data) => {
        if (state.activeNote?.path === item.path) {
          showConflictBanner(state.activeNote, item.content, data);
        }
      },
    }).catch(() => {});
  });
}

// ---------------- boot ----------------

async function boot() {
  applyTheme();
  if (isMobile()) setSidebarCollapsed(true);
  wireEvents();

  try {
    state.config = await api.getConfig();
  } catch (err) {
    showBanner(`Server unreachable: ${err.message}`);
  }

  offline = createOfflineLayer({
    vditorVersion: state.config?.vditorVersion || "0",
    onStatus: async ({ enabled, queuedCount }) => {
      if (typeof enabled === "boolean") els.offlineLabel.textContent = enabled ? "On" : "Off";
      state.queuedPaths = new Set(await offline.listQueuedPaths());
      renderNoteList();
      if (typeof queuedCount === "number" && queuedCount > 0 && !state.dirty) {
        setStatus(`Offline (${queuedCount})`, "offline");
      }
    },
  });
  const offState = await offline.init();
  els.offlineLabel.textContent = offState.enabled ? "On" : "Off";

  await Promise.all([refreshNotes(), refreshTags()]);
  connectWatch();

  const last = localStorage.getItem("pwn:lastNote");
  const paramNote = new URLSearchParams(location.search).get("note");
  const initial = paramNote || last || null;
  if (initial) openNote(initial);

  // Expose minimal handle for read-only verification scripts.
  window.__piWebNotes = {
    getState: () => ({
      activePath: state.activeNote?.path || null,
      dirty: state.dirty,
      mode: state.mode,
      vditorReady: state.vditorReady,
      noteCount: state.notes.length,
      includeHidden: state.includeHidden,
    }),
    getValue: () => (state.vditorReady ? state.vditor.getValue() : ""),
    openNote,
    saveCurrentNote,
  };
}

boot();
