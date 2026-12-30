import * as api from "./api.js";
import { newNotePromptLabel } from "./bridge.js";
import { createDictationController } from "./dictate.js";

const SAVE_DEBOUNCE_MS = 800;
const SEARCH_DEBOUNCE_MS = 180;
const NOTE_EXT_RE = /\.(md|markdown|txt)$/i;

const MIC_ICON_SVG =
  '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="9" y="2" width="6" height="11" rx="3"></rect>' +
  '<path d="M5 10v1a7 7 0 0 0 14 0v-1"></path>' +
  '<line x1="12" y1="18" x2="12" y2="22"></line>' +
  '<line x1="8" y1="22" x2="16" y2="22"></line></svg>';

const STOP_ICON_SVG =
  '<svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
  '<rect x="2.5" y="2.5" width="11" height="11" rx="2.5"></rect></svg>';

const els = {
  app: document.getElementById("app"),
  listView: document.getElementById("list-view"),
  editorView: document.getElementById("editor-view"),
  searchInput: document.getElementById("search-input"),
  searchClear: document.getElementById("search-clear"),
  newNoteBtn: document.getElementById("new-note-btn"),
  filterWp: document.getElementById("filter-wp"),
  filterAll: document.getElementById("filter-all"),
  folderSelect: document.getElementById("folder-select"),
  sortSelect: document.getElementById("sort-select"),
  noteCount: document.getElementById("note-count"),
  listBanner: document.getElementById("list-banner"),
  noteList: document.getElementById("note-list"),
  backBtn: document.getElementById("back-btn"),
  noteTitle: document.getElementById("note-title"),
  noteFolder: document.getElementById("note-folder"),
  statusPill: document.getElementById("status-pill"),
  menuBtn: document.getElementById("menu-btn"),
  menuPop: document.getElementById("menu-pop"),
  themeLabel: document.getElementById("theme-label"),
  dictateBtn: document.getElementById("dictate-btn"),
  editorBanner: document.getElementById("editor-banner"),
  editorBannerText: document.getElementById("editor-banner-text"),
  editorBannerActions: document.getElementById("editor-banner-actions"),
  editor: document.getElementById("note-editor"),
  toast: document.getElementById("toast"),
};

const state = {
  config: null,
  view: "list", // "list" | "editor"
  filterFolder: "World-perspectives",
  sort: localStorage.getItem("pwn:sort") === "name" ? "name" : "mtime",
  theme: localStorage.getItem("pwn:theme") || "auto",
  notes: [],
  folders: [],
  searchQuery: "",
  searchResults: null,
  activeNote: null, // { path, absPath, displayPath, title, sha256, editable, reason, savedContent }
  dirty: false,
  conflict: null, // { serverSha256, serverContent }
  listNeedsRefresh: false,
  lastError: null,
};

let saveTimer = null;
let savePromise = null;
let searchTimer = null;
let searchSeq = 0;
let toastTimer = null;
let dictateTarget = null;
let lastSel = { start: 0, end: 0 };

// ---------------- theme & viewport ----------------

function updateThemeColorMeta() {
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  if (!metas.length) return;
  const darkPreferred = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDark = state.theme === "dark" || (state.theme === "auto" && darkPreferred);
  const color = isDark ? "#14171d" : "#ffffff";
  for (const m of metas) {
    if (state.theme === "auto") {
      if (m.dataset.origMedia) m.setAttribute("media", m.dataset.origMedia);
      if (m.dataset.origContent) m.setAttribute("content", m.dataset.origContent);
    } else {
      if (!m.dataset.origMedia) m.dataset.origMedia = m.getAttribute("media") || "";
      if (!m.dataset.origContent) m.dataset.origContent = m.getAttribute("content") || "";
      m.removeAttribute("media");
      m.setAttribute("content", color);
    }
  }
}

function applyTheme() {
  if (state.theme === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", state.theme);
  const label = state.theme === "auto" ? "Auto" : state.theme === "dark" ? "Dark" : "Light";
  if (els.themeLabel) els.themeLabel.textContent = label;
  updateThemeColorMeta();
}

function syncVisualViewport() {
  const vv = window.visualViewport;
  if (!vv || (vv.scale && vv.scale > 1.01)) {
    els.app.style.top = "";
    els.app.style.height = "";
    return;
  }
  const shrunk = window.innerHeight - vv.height > 2 || Math.abs(vv.offsetTop) > 1;
  if (!shrunk) {
    els.app.style.top = "";
    els.app.style.height = "";
    return;
  }
  els.app.style.top = `${Math.max(0, Math.round(vv.offsetTop))}px`;
  els.app.style.height = `${Math.round(vv.height)}px`;
}

// ---------------- UI helpers ----------------

function showToast(msg, { duration = 2400 } = {}) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
    toastTimer = null;
  }, duration);
}

function setStatus(text, kind = "idle") {
  els.statusPill.textContent = text;
  els.statusPill.dataset.state = kind;
}

function showListBanner(msg) {
  els.listBanner.textContent = msg || "";
  els.listBanner.hidden = !msg;
}

function showEditorBanner(msg, actions = []) {
  if (!msg) {
    els.editorBanner.hidden = true;
    els.editorBannerText.textContent = "";
    els.editorBannerActions.replaceChildren();
    return;
  }
  els.editorBannerText.textContent = msg;
  els.editorBannerActions.replaceChildren();
  for (const a of actions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = a.label;
    btn.addEventListener("click", a.onClick);
    els.editorBannerActions.appendChild(btn);
  }
  els.editorBanner.hidden = false;
}

function showView(view) {
  state.view = view;
  els.listView.hidden = view !== "list";
  els.editorView.hidden = view !== "editor";
  els.menuPop.hidden = true;
  els.menuBtn.setAttribute("aria-expanded", "false");
  if (view === "list") {
    document.title = "Notes";
  } else if (state.activeNote) {
    document.title = state.activeNote.title;
  }
}

function formatRelTime(mtimeMs) {
  if (!mtimeMs) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d`;
  return new Date(mtimeMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function noteDirOf(displayPath) {
  const slash = displayPath.lastIndexOf("/");
  return slash >= 0 ? displayPath.slice(0, slash) : "(root)";
}

// ---------------- list & search ----------------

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

function renderFilterButtons() {
  els.filterWp.classList.toggle("is-active", state.filterFolder === "World-perspectives");
  els.filterAll.classList.toggle("is-active", state.filterFolder === "all");
  els.sortSelect.value = state.sort;
}

function renderNoteList() {
  const list = state.searchResults ?? state.notes;
  els.noteCount.textContent = state.searchResults
    ? `${list.length} match${list.length === 1 ? "" : "es"}`
    : `${list.length} note${list.length === 1 ? "" : "s"}${state.filterFolder === "all" ? "" : ` in ${state.filterFolder}`}`;

  const frag = document.createDocumentFragment();
  if (!list.length) {
    const empty = document.createElement("li");
    empty.className = "m-list-empty";
    empty.textContent = state.searchResults ? "No matching notes." : "No notes in this folder.";
    frag.appendChild(empty);
  } else {
    for (const n of list) {
      const li = document.createElement("li");
      li.className = "m-note-item";
      li.dataset.path = n.path;
      li.setAttribute("role", "option");

      const title = document.createElement("div");
      title.className = "m-note-item-title";
      title.textContent = n.title;
      li.appendChild(title);

      const sub = document.createElement("div");
      sub.className = "m-note-item-sub";
      const folder = document.createElement("span");
      folder.className = "m-note-item-folder";
      folder.textContent = n.folder || noteDirOf(n.displayPath || n.path);
      const time = document.createElement("span");
      time.className = "m-note-item-time";
      time.textContent = formatRelTime(n.mtimeMs);
      sub.append(folder, time);
      li.appendChild(sub);

      if (n.snippet) {
        const snip = document.createElement("div");
        snip.className = "m-note-item-snippet";
        snip.textContent = n.snippet;
        li.appendChild(snip);
      }

      li.addEventListener("click", () => {
        openNote(n.path, { pushHistory: true });
      });
      frag.appendChild(li);
    }
  }
  els.noteList.replaceChildren(frag);
}

async function refreshNotes() {
  try {
    const data = await api.listNotes({
      includeHidden: false,
      folder: state.filterFolder,
      sort: state.sort,
    });
    state.notes = data.notes || [];
    state.folders = data.folders || [];
    state.listNeedsRefresh = false;
    state.lastError = null;
    showListBanner("");
    renderFolderSelect();
    renderFilterButtons();
    renderNoteList();
  } catch (err) {
    state.lastError = err.message;
    showListBanner(`Failed to load notes: ${err.message}`);
    els.noteCount.textContent = "Error";
  }
}

async function runSearch(query) {
  const seq = ++searchSeq;
  const q = query.trim();
  state.searchQuery = q;
  if (!q) {
    state.searchResults = null;
    renderNoteList();
    return;
  }
  try {
    const data = await api.searchNotes(q, { includeHidden: false });
    if (seq !== searchSeq) return;
    state.searchResults = data.results || [];
    renderNoteList();
  } catch (err) {
    if (seq !== searchSeq) return;
    showToast(`Search failed: ${err.message}`);
  }
}

// ---------------- editor & saving ----------------

function clearSaveTimer() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}

function scheduleSave(delayMs = SAVE_DEBOUNCE_MS) {
  clearSaveTimer();
  if (!state.activeNote?.editable || state.conflict) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveCurrentNote();
  }, delayMs);
}

function rememberSelection() {
  if (!els.editor) return;
  lastSel = {
    start: typeof els.editor.selectionStart === "number" ? els.editor.selectionStart : els.editor.value.length,
    end: typeof els.editor.selectionEnd === "number" ? els.editor.selectionEnd : els.editor.value.length,
  };
}

function updateNoteUrl(notePath, { push = false } = {}) {
  const url = new URL(location.href);
  if (notePath) url.searchParams.set("note", notePath);
  else url.searchParams.delete("note");
  const nextHref = url.pathname + url.search + url.hash;
  if (push) history.pushState({ note: notePath || null }, "", nextHref);
  else history.replaceState({ note: notePath || null }, "", nextHref);
}

function showConflictBanner() {
  showEditorBanner("Note changed on disk. Choose how to resolve:", [
    {
      label: "Keep mine",
      onClick: async () => {
        const ok = await saveCurrentNote({ force: true });
        if (ok) showToast("Overwrote server version");
      },
    },
    {
      label: "Reload server",
      onClick: async () => {
        await reloadServerVersion();
      },
    },
    {
      label: "Save copy",
      onClick: async () => {
        await saveConflictCopy();
      },
    },
  ]);
}

async function reloadServerVersion() {
  const note = state.activeNote;
  if (!note) return;
  clearSaveTimer();
  try {
    let serverContent = state.conflict?.serverContent;
    let serverSha256 = state.conflict?.serverSha256;
    if (!serverSha256) {
      const fresh = await api.readNote(note.path);
      serverContent = fresh.content;
      serverSha256 = fresh.sha256;
      note.editable = fresh.editable;
      note.reason = fresh.reason;
    }
    note.sha256 = serverSha256;
    note.savedContent = serverContent;
    els.editor.value = serverContent;
    els.editor.readOnly = !note.editable;
    state.dirty = false;
    state.conflict = null;
    state.lastError = null;
    showEditorBanner("");
    setStatus(note.editable ? "Saved" : "Read-only", note.editable ? "saved" : "error");
    rememberSelection();
    showToast("Reloaded server version");
  } catch (err) {
    showToast(`Reload failed: ${err.message}`);
  }
}

async function saveConflictCopy() {
  const note = state.activeNote;
  if (!note) return;
  const content = els.editor.value;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dot = note.path.lastIndexOf(".");
  const copyPath = dot > note.path.lastIndexOf("/")
    ? `${note.path.slice(0, dot)}.conflict-${stamp}${note.path.slice(dot)}`
    : `${note.path}.conflict-${stamp}.md`;
  try {
    await api.createNote(copyPath, content);
    state.listNeedsRefresh = true;
    showToast(`Saved copy: ${copyPath}`, { duration: 3500 });
  } catch (err) {
    showToast(`Copy failed: ${err.message}`);
  }
}

async function saveCurrentNote({ force = false } = {}) {
  clearSaveTimer();
  const note = state.activeNote;
  if (!note || !note.editable) return true;
  if (state.conflict && !force) return false;

  if (savePromise) {
    await savePromise;
    if (state.activeNote !== note) return true;
    if (state.conflict && !force) return false;
    if (els.editor.value === note.savedContent) return true;
  }

  const content = els.editor.value;
  if (!force && content === note.savedContent) {
    state.dirty = false;
    setStatus("Saved", "saved");
    return true;
  }

  setStatus("Saving…", "saving");
  const targetNote = note;
  const run = (async () => {
    try {
      const res = await api.saveNote(targetNote.path, content, targetNote.sha256, { force });
      targetNote.sha256 = res.sha256;
      targetNote.savedContent = content;
      state.listNeedsRefresh = true;
      state.lastError = null;
      if (state.activeNote === targetNote) {
        state.conflict = null;
        showEditorBanner("");
        if (els.editor.value === content) {
          state.dirty = false;
          setStatus("Saved", "saved");
        } else {
          state.dirty = true;
          setStatus("Unsaved", "dirty");
          scheduleSave();
        }
      }
      return true;
    } catch (err) {
      if (state.activeNote !== targetNote) return false;
      state.lastError = err.message;
      if (err.status === 409) {
        state.conflict = {
          serverSha256: err.data?.serverSha256 || null,
          serverContent: err.data?.serverContent ?? "",
        };
        state.dirty = true;
        setStatus("Conflict", "error");
        showConflictBanner();
        return false;
      }
      state.dirty = true;
      setStatus("Save failed", "error");
      showToast(`Save failed: ${err.message}`, { duration: 3500 });
      return false;
    } finally {
      if (savePromise === run) savePromise = null;
    }
  })();

  savePromise = run;
  return run;
}

async function flushBeforeLeaving() {
  if (!state.activeNote || !state.dirty) return true;
  const ok = await saveCurrentNote();
  if (ok) return true;
  return window.confirm("Unsaved changes could not be saved. Leave this note anyway?");
}

async function openNote(path, { pushHistory = true, replaceHistory = false, focusEnd = false } = {}) {
  if (!path) return;
  if (state.activeNote && state.activeNote.path !== path && !(await flushBeforeLeaving())) {
    return;
  }
  clearSaveTimer();
  state.conflict = null;
  state.lastError = null;
  showEditorBanner("");

  try {
    const note = await api.readNote(path);
    state.activeNote = {
      path: note.path,
      absPath: note.absPath,
      displayPath: note.displayPath,
      title: note.title,
      sha256: note.sha256,
      editable: note.editable,
      reason: note.reason || null,
      savedContent: note.content,
    };
    state.dirty = false;
    els.noteTitle.textContent = note.title;
    els.noteFolder.textContent = noteDirOf(note.displayPath || note.path);
    els.editor.value = note.content;
    els.editor.readOnly = !note.editable;
    els.editor.scrollTop = 0;

    if (!note.editable) {
      setStatus("Read-only", "error");
      showEditorBanner(`This note is read-only (${note.reason || "unsupported encoding"}).`);
    } else {
      setStatus("Saved", "saved");
    }

    const end = note.content.length;
    lastSel = { start: end, end };
    showView("editor");
    if (pushHistory) updateNoteUrl(note.path, { push: true });
    else if (replaceHistory) updateNoteUrl(note.path, { push: false });

    if (focusEnd && note.editable) {
      els.editor.focus();
      els.editor.setSelectionRange(end, end);
    }
  } catch (err) {
    state.lastError = err.message;
    showToast(`Open failed: ${err.message}`, { duration: 3500 });
    if (state.view !== "editor") showView("list");
  }
}

async function goToList({ pushHistory = true } = {}) {
  if (!(await flushBeforeLeaving())) return;
  clearSaveTimer();
  state.activeNote = null;
  state.dirty = false;
  state.conflict = null;
  showEditorBanner("");
  showView("list");
  if (pushHistory) updateNoteUrl(null, { push: true });
  if (state.listNeedsRefresh || !state.notes.length) {
    refreshNotes();
    if (state.searchQuery) runSearch(state.searchQuery);
  }
}

async function createNewNoteFlow() {
  const defaultDir = state.filterFolder && state.filterFolder !== "all" && state.filterFolder !== "(root)"
    ? `${state.filterFolder}/`
    : "World-perspectives/";
  const input = window.prompt(newNotePromptLabel(state.config, { compact: true }), `${defaultDir}Untitled.md`);
  if (!input) return;
  let rel = input.trim();
  if (!rel) return;
  if (!NOTE_EXT_RE.test(rel)) rel += ".md";
  const heading = rel.split("/").pop().replace(NOTE_EXT_RE, "");
  try {
    const res = await api.createNote(rel, `# ${heading}\n\n`);
    state.listNeedsRefresh = true;
    await refreshNotes();
    await openNote(res.path, { pushHistory: true, focusEnd: true });
  } catch (err) {
    showToast(`Create failed: ${err.message}`, { duration: 3500 });
  }
}

// ---------------- dictation ----------------

function setDictateButtonState(next) {
  const btn = els.dictateBtn;
  btn.classList.toggle("is-listening", next === "listening");
  btn.classList.toggle("is-busy", next === "starting" || next === "transcribing");
  btn.disabled = next === "starting" || next === "transcribing";
  if (next === "listening") {
    btn.innerHTML = STOP_ICON_SVG;
    btn.setAttribute("aria-label", "Stop dictation");
    btn.title = "Stop and transcribe";
  } else if (next === "starting") {
    btn.innerHTML = MIC_ICON_SVG;
    btn.setAttribute("aria-label", "Starting microphone");
    btn.title = "Starting microphone";
  } else if (next === "transcribing") {
    btn.innerHTML = MIC_ICON_SVG;
    btn.setAttribute("aria-label", "Transcribing");
    btn.title = "Transcribing";
  } else {
    btn.innerHTML = MIC_ICON_SVG;
    btn.setAttribute("aria-label", "Dictate");
    btn.title = "Dictate into note";
  }
}

function insertTranscriptIntoNote(text) {
  const targetInfo = dictateTarget;
  dictateTarget = null;
  const note = state.activeNote;
  if (targetInfo && note?.editable && note.path === targetInfo.notePath) {
    const value = els.editor.value;
    const start = Math.max(0, Math.min(value.length, targetInfo.start));
    const end = Math.max(start, Math.min(value.length, targetInfo.end));
    const before = value.slice(0, start);
    const after = value.slice(end);
    const lead = before.length > 0 && !/[\s\n]$/.test(before) ? " " : "";
    const trail = after.length > 0 && !/^[\s\n]/.test(after) ? " " : "";
    const insert = `${lead}${text}${trail}`;
    els.editor.value = before + insert + after;
    const caret = start + lead.length + text.length;
    lastSel = { start: caret, end: caret };
    try {
      els.editor.setSelectionRange(caret, caret);
    } catch {}
    state.dirty = true;
    setStatus("Unsaved", "dirty");
    saveCurrentNote();
    showToast("Inserted dictation");
    return;
  }
  navigator.clipboard?.writeText(text).catch(() => {});
  showToast(`Dictation copied (note changed): ${text.slice(0, 80)}`, { duration: 4000 });
}

const dictator = createDictationController({
  onState: (next) => {
    setDictateButtonState(next);
    if (next === "listening") showToast("● Listening… tap mic again to stop", { duration: 60000 });
    else if (next === "transcribing") showToast("Transcribing…", { duration: 60000 });
  },
  onTranscript: insertTranscriptIntoNote,
  onError: (err) => {
    dictateTarget = null;
    showToast(`Dictation: ${err?.message || err}`, { duration: 3500 });
  },
});

// ---------------- events ----------------

function wireEvents() {
  els.newNoteBtn.addEventListener("click", createNewNoteFlow);

  els.filterWp.addEventListener("click", () => {
    state.filterFolder = "World-perspectives";
    els.folderSelect.value = "";
    refreshNotes();
  });
  els.filterAll.addEventListener("click", () => {
    state.filterFolder = "all";
    els.folderSelect.value = "";
    refreshNotes();
  });
  els.folderSelect.addEventListener("change", () => {
    state.filterFolder = els.folderSelect.value || "World-perspectives";
    refreshNotes();
  });
  els.sortSelect.addEventListener("change", () => {
    state.sort = els.sortSelect.value === "name" ? "name" : "mtime";
    localStorage.setItem("pwn:sort", state.sort);
    refreshNotes();
  });

  els.searchInput.addEventListener("input", () => {
    const val = els.searchInput.value;
    els.searchClear.hidden = !val;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(val), SEARCH_DEBOUNCE_MS);
  });
  els.searchClear.addEventListener("click", () => {
    els.searchInput.value = "";
    els.searchClear.hidden = true;
    searchSeq += 1;
    state.searchQuery = "";
    state.searchResults = null;
    renderNoteList();
    els.searchInput.focus();
  });

  els.backBtn.addEventListener("click", () => goToList({ pushHistory: true }));

  els.editor.addEventListener("input", () => {
    rememberSelection();
    if (!state.activeNote?.editable) return;
    if (els.editor.value === state.activeNote.savedContent && !state.conflict) {
      clearSaveTimer();
      state.dirty = false;
      setStatus("Saved", "saved");
      return;
    }
    state.dirty = true;
    if (!state.conflict) {
      setStatus("Unsaved", "dirty");
      scheduleSave();
    }
  });
  for (const ev of ["click", "keyup", "select", "blur"]) {
    els.editor.addEventListener(ev, rememberSelection);
  }

  els.dictateBtn.addEventListener("mousedown", (e) => e.preventDefault());
  els.dictateBtn.addEventListener("click", () => {
    if (dictator.getState() === "idle") {
      if (!state.activeNote?.editable) {
        showToast("Note is read-only");
        return;
      }
      if (document.activeElement === els.editor) rememberSelection();
      dictateTarget = {
        notePath: state.activeNote.path,
        start: lastSel.start,
        end: lastSel.end,
      };
    }
    dictator.toggle();
  });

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
    els.menuBtn.setAttribute("aria-expanded", "false");
    const action = btn.dataset.action;
    if (action === "save-now") {
      const ok = await saveCurrentNote();
      if (ok && state.activeNote?.editable) showToast("Saved");
    } else if (action === "full-editor") {
      if (!(await flushBeforeLeaving())) return;
      const target = state.activeNote ? `./?note=${encodeURIComponent(state.activeNote.path)}` : "./";
      location.href = target;
    } else if (action === "copy-path") {
      if (!state.activeNote) return;
      const abs = state.activeNote.absPath;
      navigator.clipboard?.writeText(abs).then(
        () => showToast("Copied path"),
        () => window.prompt("Copy path:", abs),
      );
    } else if (action === "toggle-theme") {
      const order = ["auto", "light", "dark"];
      state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
      localStorage.setItem("pwn:theme", state.theme);
      applyTheme();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && state.dirty && !state.conflict) {
      saveCurrentNote();
    }
  });
  window.addEventListener("pagehide", () => {
    if (state.dirty && !state.conflict) saveCurrentNote();
  });
  window.addEventListener("popstate", () => {
    const noteParam = new URLSearchParams(location.search).get("note");
    if (noteParam) openNote(noteParam, { pushHistory: false });
    else goToList({ pushHistory: false });
  });
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveCurrentNote();
    } else if (e.key === "Escape" && !els.menuPop.hidden) {
      els.menuPop.hidden = true;
      els.menuBtn.setAttribute("aria-expanded", "false");
    }
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncVisualViewport, { passive: true });
    window.visualViewport.addEventListener("scroll", syncVisualViewport, { passive: true });
  }
  window.addEventListener("resize", syncVisualViewport, { passive: true });
}

// ---------------- boot ----------------

async function boot() {
  applyTheme();
  syncVisualViewport();
  wireEvents();
  renderFilterButtons();

  window.__piWebNotesMobile = {
    getState: () => ({
      view: state.view,
      activePath: state.activeNote?.path || null,
      dirty: state.dirty,
      conflict: Boolean(state.conflict),
      saving: Boolean(savePromise),
      noteCount: state.notes.length,
      filterFolder: state.filterFolder,
      lastError: state.lastError,
    }),
    openNote,
    saveCurrentNote,
  };

  const configPromise = api.getConfig().then((cfg) => { state.config = cfg; }).catch(() => {});
  const paramNote = new URLSearchParams(location.search).get("note");
  if (paramNote) {
    await Promise.all([configPromise, openNote(paramNote, { pushHistory: false, replaceHistory: true })]);
    refreshNotes();
  } else {
    await Promise.all([configPromise, refreshNotes()]);
  }
}

boot();
