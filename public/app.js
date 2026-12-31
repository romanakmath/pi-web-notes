import * as api from "./api.js";
import { createOfflineLayer } from "./offline.js";
import {
  DEFAULT_TRIGGER_TAG,
  DEFAULT_MODEL_SPECS,
  findHeadings,
  findHeadingIndexAtLine,
  normalizeHeadingForCompare,
  parseInquiryAt,
  scanInquiries,
} from "./inquiry.js";
import { ARCHIVE_TITLE, findTasks, taskTextMatches } from "./tasks.js";
import {
  cleanTitle,
  createTitleCache,
  extractInstantTitle,
  extractSingleUrl,
  formatMarkdownLink,
  hostnameFromUrl,
  shouldWrapSelection,
} from "./paste.js";
import {
  allowedParentOrigins,
  buildNoteUrl,
  extraVaultIds,
  findNoteLinkCandidates,
  formatLineRange,
  lineRangeToOffsets,
  newNotePromptLabel,
  normalizeOpenRequest,
  parseLineRange,
  primaryRootLabel,
  renameNotePromptLabel,
  resolveRelativeLink,
  selectInnermostLineMatches,
} from "./bridge.js";
import { createDictationController } from "./dictate.js";
import { formatSyncIssues } from "./sync-banner.js";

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
  dictateBtn: $("dictate-btn"),
  sendPiBtn: $("send-pi-btn"),
  menuBtn: $("menu-btn"),
  menuPop: $("menu-pop"),
  themeLabel: $("theme-label"),
  mobileToolbarLabel: $("mobile-toolbar-label"),
  offlineLabel: $("offline-label"),
  syncBanner: $("sync-banner"),
  syncBannerText: $("sync-banner-text"),
  syncBannerRetry: $("sync-banner-retry"),
  syncBannerDismiss: $("sync-banner-dismiss"),
  banner: $("banner"),
  bannerText: $("banner-text"),
  bannerActions: $("banner-actions"),
  emptyState: $("empty-state"),
  emptyStateMeta: $("empty-state-meta"),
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
  savePromise: null,
  sendingInquiry: false,
  archivingTasks: false,
  loadingNote: false,
  lineMapExact: false,
  mode: localStorage.getItem("pwn:mode") || "ir",
  outlineOpen: false,
  mobileToolbarOpen: localStorage.getItem("pwn:mobileToolbar") === "1",
  theme: localStorage.getItem("pwn:theme") || "auto",
  queuedPaths: new Set(),
  pendingConflict: null,
  syncTimer: null,
  syncDismissedKey: null,
  syncIssueKey: null,
  saveTimer: null,
  searchTimer: null,
  toastTimer: null,
  highlightTimer: null,
  bootPromise: null,
  vditor: null,
  vditorReady: false,
  editPending: false, // an edit was made but Vditor has not recorded it on its undo stack yet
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

function showToast(msg, { actions = [], duration = 2400 } = {}) {
  els.toast.replaceChildren();
  const span = document.createElement("span");
  span.className = "toast-msg";
  span.textContent = msg;
  els.toast.appendChild(span);
  for (const a of actions) {
    if (a.href) {
      const link = document.createElement("a");
      link.className = "toast-action";
      link.href = a.href;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = a.label;
      els.toast.appendChild(link);
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action";
      btn.textContent = a.label;
      btn.addEventListener("click", () => {
        els.toast.hidden = true;
        clearTimeout(state.toastTimer);
        a.onClick?.();
      });
      els.toast.appendChild(btn);
    }
  }
  els.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { els.toast.hidden = true; }, duration);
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

function renderSyncBanner(payload) {
  const issues = formatSyncIssues(payload);
  if (!issues.length) {
    state.syncIssueKey = null;
    state.syncDismissedKey = null;
    els.syncBanner.hidden = true;
    els.syncBannerText.textContent = "";
    delete els.syncBanner.dataset.severity;
    return;
  }
  const key = issues.map((i) => i.key).join("|");
  state.syncIssueKey = key;
  if (state.syncDismissedKey === key) {
    els.syncBanner.hidden = true;
    return;
  }
  const hasError = issues.some((i) => i.severity === "error");
  els.syncBanner.dataset.severity = hasError ? "error" : "warn";
  els.syncBannerText.textContent = issues.map((i) => i.text).join(" · ");
  els.syncBanner.hidden = false;
}

async function refreshSyncStatus({ refresh = false } = {}) {
  try {
    const status = await api.getSyncStatus({ refresh });
    renderSyncBanner(status);
  } catch {
    // Keep any existing sync banner visible on transient poll failure.
  }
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

function applyMobileToolbar() {
  els.app.classList.toggle("show-mobile-toolbar", state.mobileToolbarOpen);
  if (els.mobileToolbarLabel) {
    els.mobileToolbarLabel.textContent = state.mobileToolbarOpen ? "On" : "Off";
  }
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

    const lutePath = state.config?.luteVersion
      ? new URL(`lute/lute.min.js?v=${encodeURIComponent(state.config.luteVersion)}`, document.baseURI).href
      : undefined;
    const v = new window.Vditor("editor", {
      cdn,
      ...(lutePath ? { _lutePath: lutePath } : {}),
      mode,
      lang: "en_US",
      height: "100%",
      theme: t === "dark" ? "dark" : "classic",
      cache: { enable: false }, // single draft owner (never fight dirty flag or IndexedDB)
      link: {
        isOpen: false,
        click(el) {
          const raw = el?.tagName === "A" ? el.getAttribute("href") : el?.textContent;
          if (raw) openMarkdownLink(raw);
        },
      },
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
              const triggerTag = state.config?.inquiry?.triggerTag || DEFAULT_TRIGGER_TAG;
              const modelSpecs = state.config?.inquiry?.models || DEFAULT_MODEL_SPECS;
              const seen = new Set();
              const merged = [];
              for (const t of [triggerTag, ...modelSpecs.map((m) => m.tag)]) {
                const k = t.toLowerCase();
                if (seen.has(k)) continue;
                seen.add(k);
                merged.push({ tag: t, hint: t === triggerTag ? "send" : "model" });
              }
              for (const item of state.tags) {
                const k = item.tag.toLowerCase();
                if (seen.has(k)) continue;
                seen.add(k);
                merged.push({ tag: item.tag, hint: item.count });
              }
              return merged
                .filter((item) => !q || item.tag.toLowerCase().includes(q))
                .slice(0, 12)
                .map((item) => ({
                  value: `#${item.tag} `,
                  html: `#${escapeHtml(item.tag)} <small style="opacity:.6">(${escapeHtml(item.hint)})</small>`,
                }));
            },
          },
        ],
      },
      // Vditor records undo entries only on an 800ms debounce (undoDelay). An undo/redo key landing
      // inside that window acts on a stale stack and the pending edit is dropped, so flush it first.
      // Vditor binds redo only to ⌘Y / Ctrl+Y; ⌘⇧Z / Ctrl+Shift+Z is handled here.
      // Matched on `code` so it also works on non-Latin layouts (e.g. Russian) where `key` differs.
      keydown(event) {
        if (event.isComposing || event.altKey || event.metaKey === event.ctrlKey) return;
        const shift = event.shiftKey;
        const undoKey = event.code === "KeyZ" && !shift;
        const redoShiftZ = event.code === "KeyZ" && shift;
        const redoY = event.code === "KeyY" && !shift;
        if (!undoKey && !redoShiftZ && !redoY) return;
        flushPendingUndo(v.vditor);
        if (redoShiftZ) {
          event.preventDefault();
          v.vditor?.undo?.redo(v.vditor);
        }
        // ⌘Z and ⌘Y fall through to Vditor's own toolbar-hotkey handling.
      },
      input() {
        state.editPending = false; // runs in the same tick as Vditor's addToUndoStack (one debounce)
        if (state.loadingNote || !state.activeNote) return;
        state.lineMapExact = false;
        clearLineHighlight();
        markDirty();
      },
      after() {
        v.vditor?.lute?.SetHashtag?.(true);
        v.vditor?.lute?.SetDate?.(true);
        v.vditor?.lute?.SetSourceLine?.(true);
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

// Vditor debounces undo recording (and our input() callback) by undoDelay = 800ms. An edit inside
// that window is not on the undo stack yet, so an undo/redo key would run against a stale stack and
// the edit would be lost. Record it first; addToUndoStack is a no-op when nothing changed.
function flushPendingUndo(vditor) {
  if (!vditor?.undo || !state.editPending) return;
  vditor.undo.addToUndoStack(vditor);
  state.editPending = false;
}

function applyOutlineVisibility() {
  const show = state.outlineOpen && !isMobile();
  els.outlineToggle.classList.toggle("is-active", show);
  const el = document.querySelector("#editor .vditor-outline");
  if (el) el.style.display = show ? "block" : "none";
}

async function switchMode(mode) {
  if (mode === state.mode) return;
  const currentContent = state.vditorReady && state.activeNote
    ? (state.dirty ? state.vditor.getValue() : state.activeNote.baseContent)
    : null;
  state.mode = mode;
  localStorage.setItem("pwn:mode", mode);
  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.classList.toggle("is-active", btn.dataset.mode === mode);
  }
  await buildVditor(mode);
  if (state.activeNote && currentContent !== null) {
    const keepExact = !state.dirty;
    state.loadingNote = true;
    state.vditor.setValue(currentContent, true);
    state.lineMapExact = keepExact;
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

function clearLineHighlight() {
  clearTimeout(state.highlightTimer);
  state.highlightTimer = null;
  for (const el of document.querySelectorAll("#editor .pwn-line-highlight")) {
    el.classList.remove("pwn-line-highlight");
  }
}

function updateUrlForNote(relPath, lines = null) {
  try {
    const url = new URL(location.href);
    url.searchParams.set("note", relPath);
    const lineParam = formatLineRange(lines);
    if (lineParam) url.searchParams.set("lines", lineParam);
    else url.searchParams.delete("lines");
    history.replaceState(null, "", url.pathname + url.search);
  } catch {
    // ignore history errors in restricted contexts
  }
}

/**
 * Jumps to and briefly highlights a 1-based inclusive line range.
 * In IR/Rich mode this uses Lute's AST-derived `data-line-start` /
 * `data-line-end` attributes; in SV mode it uses exact textarea offsets.
 */
function jumpToLines(rawLines) {
  const range = parseLineRange(rawLines);
  if (!range || !state.vditorReady || !state.activeNote) return { jumped: false, highlighted: 0 };
  clearLineHighlight();

  if (state.mode === "sv") {
    const sv = document.querySelector("textarea.vditor-sv");
    if (!sv) return { jumped: false, highlighted: 0 };
    const offsets = lineRangeToOffsets(sv.value, range);
    if (!offsets) return { jumped: false, highlighted: 0 };
    sv.focus();
    sv.setSelectionRange(offsets.endOffset, offsets.endOffset);
    sv.setSelectionRange(offsets.startOffset, offsets.endOffset);
    if (offsets.clamped) {
      showToast(`Line ${range.start} is past end of note (${offsets.totalLines} lines)`);
    }
    return { jumped: true, highlighted: 1, clamped: offsets.clamped, startLine: offsets.startLine, endLine: offsets.endLine };
  }

  const selector = state.mode === "wysiwyg" ? ".vditor-wysiwyg pre.vditor-reset" : ".vditor-ir pre.vditor-reset";
  const resetRoot = document.querySelector(`#editor ${selector}`);
  if (!resetRoot) return { jumped: false, highlighted: 0 };

  const elsWithLines = [...resetRoot.querySelectorAll("[data-line-start][data-line-end]")];
  if (!elsWithLines.length) return { jumped: false, highlighted: 0 };

  const elToIndex = new Map();
  let maxLine = 0;
  for (let i = 0; i < elsWithLines.length; i++) {
    elToIndex.set(elsWithLines[i], i);
    const end = Number(elsWithLines[i].dataset.lineEnd) || Number(elsWithLines[i].dataset.lineStart) || 0;
    if (end > maxLine) maxLine = end;
  }

  const nodes = elsWithLines.map((el, index) => {
    const parentEl = el.parentElement?.closest("[data-line-start][data-line-end]") || null;
    return {
      index,
      parentIndex: parentEl && elToIndex.has(parentEl) ? elToIndex.get(parentEl) : -1,
      start: Number(el.dataset.lineStart),
      end: Number(el.dataset.lineEnd),
    };
  });

  const clamped = maxLine > 0 && range.start > maxLine;
  const effectiveRange = clamped ? { start: maxLine, end: maxLine } : range;
  const matchedIndices = selectInnermostLineMatches(nodes, effectiveRange);
  if (!matchedIndices.length) return { jumped: false, highlighted: 0, clamped };

  const matchedEls = matchedIndices.map((idx) => elsWithLines[idx]);
  for (const el of matchedEls) el.classList.add("pwn-line-highlight");
  matchedEls[0].scrollIntoView({ block: "center", behavior: "auto" });
  state.highlightTimer = setTimeout(clearLineHighlight, 3500);

  if (clamped) {
    showToast(`Line ${range.start} is past end of note (${maxLine} lines)`);
  }
  return { jumped: true, highlighted: matchedEls.length, clamped };
}

function waitNextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

function showMissingNoteState(path, err) {
  const display = path.normalize("NFC");
  const base = display.split("/").pop() || display;
  clearLineHighlight();
  state.activeNote = null;
  state.dirty = false;
  state.lineMapExact = false;
  clearTimeout(state.saveTimer);
  els.editorWrap.hidden = true;
  els.emptyState.hidden = false;
  els.noteTitle.textContent = base;
  els.noteTitle.title = display;
  if (err?.status === 404) {
    setStatus("Not found", "error");
    showBanner(`Not found: ${display}`);
  } else {
    setStatus("Error", "error");
    showBanner(`Could not open note: ${err?.message || "unknown error"}`);
  }
  renderNoteList();
}

async function openNote(path, { forceReload = false, lines = null, prefetchedNote = null } = {}) {
  const parsedLines = parseLineRange(lines);
  if (!forceReload && state.dirty && state.activeNote && state.activeNote.path !== path) {
    await saveCurrentNote();
  }
  clearBanner();

  if (!forceReload && state.activeNote && state.activeNote.path === path) {
    els.emptyState.hidden = true;
    els.editorWrap.hidden = false;
    updateUrlForNote(path, parsedLines);
    if (!parsedLines || !state.activeNote.editable) {
      return { ok: true, relPath: path, status: 200, highlighted: 0 };
    }
    if (state.dirty && state.mode !== "sv") {
      showToast("Unsaved edits — line position may differ", { duration: 3500 });
      return { ok: true, relPath: path, status: 200, highlighted: 0, dirtyWarning: true };
    }
    if (!state.lineMapExact && state.mode !== "sv") {
      state.loadingNote = true;
      state.vditor.setValue(state.activeNote.baseContent, true);
      state.lineMapExact = true;
      await waitNextFrame();
      rewritePreviewImages();
      state.loadingNote = false;
    } else {
      await waitNextFrame();
    }
    const jump = jumpToLines(parsedLines);
    return { ok: true, relPath: path, status: 200, highlighted: jump.highlighted, clamped: !!jump.clamped };
  }

  els.emptyState.hidden = true;
  els.editorWrap.hidden = false;
  if (!state.vditorReady) await buildVditor(state.mode);

  let note;
  try {
    note = prefetchedNote || (await api.readNote(path));
    await offline?.putCachedNote(note);
  } catch (err) {
    const cached = err?.status === 404 ? null : await offline?.getCachedNote(path);
    if (cached) {
      note = { ...cached, editable: true, absPath: cached.path, eol: "lf" };
      setStatus("Offline", "offline");
      showToast("Loaded from offline cache");
    } else {
      showMissingNoteState(path, err);
      return { ok: false, relPath: path, status: err?.status || 0, error: err?.message || "not found" };
    }
  }

  state.loadingNote = true;
  state.dirty = false;
  state.lineMapExact = false;
  clearTimeout(state.saveTimer);
  clearLineHighlight();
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
    state.lineMapExact = true;
    if (els.statusPill.dataset.state !== "offline") setStatus("Saved", "saved");
  }

  localStorage.setItem("pwn:lastNote", note.path);
  updateUrlForNote(note.path, parsedLines);
  renderNoteList();
  if (isEmbedded()) {
    window.parent.postMessage({ type: "pi-notes:active-note", path: state.activeNote.absPath, relPath: state.activeNote.path }, parentOrigin());
  }

  let jump = { highlighted: 0, clamped: false };
  if (parsedLines && state.activeNote.editable) {
    await waitNextFrame();
    rewritePreviewImages();
    jump = jumpToLines(parsedLines);
    setTimeout(() => {
      rewritePreviewImages();
      state.loadingNote = false;
    }, 80);
  } else {
    requestAnimationFrame(() => {
      rewritePreviewImages();
      setTimeout(() => {
        rewritePreviewImages();
        state.loadingNote = false;
      }, 80);
    });
  }
  return { ok: true, relPath: note.path, status: 200, highlighted: jump.highlighted, clamped: !!jump.clamped };
}

function extractEditorLinkHref(eventTarget) {
  const editor = $("editor");
  if (!editor || !eventTarget?.closest) return null;
  const anchor = eventTarget.closest("a[href]");
  if (anchor && editor.contains(anchor)) return anchor.getAttribute("href");
  const irLink = eventTarget.closest('.vditor-ir [data-type="a"]');
  if (irLink && editor.contains(irLink)) {
    return irLink.querySelector(":scope > .vditor-ir__marker--link")?.textContent || null;
  }
  return null;
}

async function resolveNoteLinkTarget(target) {
  if (state.activeNote && target.relPath.normalize("NFC") === state.activeNote.path.normalize("NFC")) {
    return { status: "same-note", relPath: state.activeNote.path };
  }
  try {
    const note = await api.readNote(target.relPath);
    return { status: "ok", relPath: note.path, displayPath: note.displayPath || note.path, moved: false, note };
  } catch (err) {
    if (err?.status !== 404) return { status: "error", error: err };
  }
  let notes = state.allNotes;
  try {
    const fresh = await api.listNotes({ includeHidden: state.includeHidden, folder: "all", sort: "name" });
    notes = fresh.notes || [];
    state.allNotes = notes;
  } catch {}
  const matches = findNoteLinkCandidates(target, notes, state.config);
  if (matches.length === 1) {
    return { status: "ok", relPath: matches[0].path, displayPath: matches[0].displayPath || matches[0].path, moved: true, note: null };
  }
  if (matches.length > 1) return { status: "ambiguous", matches };
  return { status: "missing" };
}

function showAmbiguousLinkToast(label, matches, lines, { newTab = false } = {}) {
  const shown = matches.slice(0, 4);
  const extra = matches.length - shown.length;
  const suffix = extra > 0 ? ` (+${extra} more)` : "";
  showToast(`Multiple matches for "${label}"${suffix}:`, {
    duration: 9000,
    actions: shown.map((m) =>
      newTab
        ? { label: m.displayPath || m.path, href: buildNoteUrl(m.path, lines, location.href) }
        : { label: m.displayPath || m.path, onClick: () => openNote(m.path, { lines }) },
    ),
  });
}

async function openMarkdownLink(rawHref, { newTab = false } = {}) {
  if (!state.activeNote) return;
  const target = resolveRelativeLink(rawHref, state.activeNote.path, state.config);
  if (target.kind === "anchor") return;
  if (target.kind === "external") {
    window.open(target.href, "_blank", "noopener");
    return;
  }
  if (target.kind === "asset") {
    window.open(target.url, "_blank", "noopener");
    return;
  }
  if (target.kind === "blocked") {
    showToast(`Blocked link (${target.reason}): ${target.attempted || rawHref}`, { duration: 4500 });
    return;
  }
  if (target.kind === "invalid") {
    showToast(`Invalid link path: ${target.attempted || rawHref}`, { duration: 4500 });
    return;
  }
  if (target.kind === "unsupported") {
    showToast(`Unsupported link target: ${target.relPath}`, { duration: 4500 });
    return;
  }

  const label = target.tailPath?.split("/").pop() || target.relPath;
  if (newTab) {
    const exactNfc = target.relPath.normalize("NFC");
    const knownExact =
      state.activeNote.path.normalize("NFC") === exactNfc ||
      state.allNotes.some((n) => n?.path?.normalize("NFC") === exactNfc);
    if (knownExact) {
      window.open(buildNoteUrl(target.relPath, target.lines, location.href), "_blank", "noopener");
      return;
    }
    const res = await resolveNoteLinkTarget(target);
    if (res.status === "ok" || res.status === "same-note") {
      const prefix = res.moved ? `Moved: ${res.displayPath}` : res.displayPath || res.relPath;
      showToast(prefix, {
        duration: 7000,
        actions: [{ label: "Open tab", href: buildNoteUrl(res.relPath, target.lines, location.href) }],
      });
    } else if (res.status === "ambiguous") {
      showAmbiguousLinkToast(label, res.matches, target.lines, { newTab: true });
    } else if (res.status === "missing") {
      showToast(`Broken link: ${target.relPath} (not found)`, { duration: 5000 });
    } else {
      showToast(`Cannot open link: ${res.error?.message || "error"}`, { duration: 4500 });
    }
    return;
  }

  const res = await resolveNoteLinkTarget(target);
  if (res.status === "same-note") {
    await openNote(res.relPath, { lines: target.lines });
  } else if (res.status === "ok") {
    await openNote(res.relPath, { lines: target.lines, prefetchedNote: res.note || null });
    if (res.moved) {
      showToast(`Moved → opened ${res.displayPath}`, { duration: 4500 });
    }
  } else if (res.status === "ambiguous") {
    showAmbiguousLinkToast(label, res.matches, target.lines);
  } else if (res.status === "missing") {
    showToast(`Broken link: ${target.relPath} (not found)`, { duration: 5000 });
  } else {
    showToast(`Cannot open link: ${res.error?.message || "error"}`, { duration: 4500 });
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
  if (!state.activeNote || !state.activeNote.editable) return false;
  if (state.savePromise) {
    await state.savePromise;
    if (!state.dirty && !force) return true;
  }
  clearTimeout(state.saveTimer);
  const target = state.activeNote;
  const content = state.vditor.getValue();
  if (!force && content === target.baseContent && !state.dirty) return true;

  let ok = false;
  state.saving = true;
  setStatus("Saving…", "idle");
  state.savePromise = (async () => {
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
      ok = true;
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
      state.savePromise = null;
    }
  })();
  await state.savePromise;
  return ok;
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
  const input = window.prompt(newNotePromptLabel(state.config), `${defaultDir}Untitled.md`);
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
  const next = window.prompt(
    renameNotePromptLabel(state.config, state.activeNote.displayPath),
    state.activeNote.displayPath,
  );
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

// ---------------- mdLM-style #llm_prompt inquiry dispatch ----------------

function isLocalHost() {
  return location.hostname === "127.0.0.1" || location.hostname === "localhost" || location.hostname === "[::1]";
}

function piWebSessionUrl(sessionId) {
  const encoded = encodeURIComponent(sessionId);
  if (isLocalHost()) {
    const base = (state.config?.inquiry?.piWebUrl || "http://127.0.0.1:30141").replace(/\/+$/, "");
    return `${base}/?session=${encoded}`;
  }
  return `${location.origin}/?session=${encoded}`;
}

function headingTextFromDom(el) {
  if (!el) return "";
  const clone = el.cloneNode(true);
  for (const m of clone.querySelectorAll(".vditor-ir__marker--heading, .vditor-ir__marker")) {
    m.remove();
  }
  return normalizeHeadingForCompare(clone.textContent || "");
}

function isInsideNestedBlock(el, resetRoot) {
  let cur = el.parentElement;
  while (cur && cur !== resetRoot) {
    if (cur.tagName === "BLOCKQUOTE" || cur.tagName === "PRE") return true;
    cur = cur.parentElement;
  }
  return false;
}

function getCursorHeading(markdown = state.vditorReady ? state.vditor.getValue() : "") {
  const editorRoot = document.getElementById("editor");
  if (!editorRoot) return null;

  const headings = findHeadings(markdown);
  if (state.mode === "sv") {
    const sv = editorRoot.querySelector("textarea.vditor-sv");
    if (!sv) return null;
    const source = sv.value.replace(/\r\n/g, "\n");
    const pos = Math.max(0, Math.min(sv.selectionStart ?? 0, source.length));
    const lineIdx = source.slice(0, pos).split("\n").length - 1;
    const svHeadings = findHeadings(source);
    const idx = findHeadingIndexAtLine(source, lineIdx);
    if (idx < 0 || !svHeadings[idx]) return null;
    return { headingIndex: idx, expectedHeading: svHeadings[idx].rawHeading };
  }

  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const selector = state.mode === "wysiwyg" ? ".vditor-wysiwyg pre.vditor-reset" : ".vditor-ir pre.vditor-reset";
  const resetRoot = editorRoot.querySelector(selector);
  if (!resetRoot || !resetRoot.contains(range.startContainer)) return null;

  const domHeadings = [...resetRoot.querySelectorAll("h1, h2, h3, h4, h5, h6")].filter(
    (h) => !isInsideNestedBlock(h, resetRoot),
  );
  if (!domHeadings.length) return null;

  let caretNode = range.startContainer.nodeType === Node.ELEMENT_NODE
    ? range.startContainer
    : range.startContainer.parentElement;
  let block = caretNode;
  while (block && block !== resetRoot && block.parentElement !== resetRoot) {
    block = block.parentElement;
  }

  let matchedDom = null;
  if (block && block !== resetRoot) {
    if (/^H[1-6]$/.test(block.tagName) && domHeadings.includes(block)) {
      matchedDom = block;
    } else {
      let cur = block.previousElementSibling;
      while (cur) {
        if (/^H[1-6]$/.test(cur.tagName) && domHeadings.includes(cur)) {
          matchedDom = cur;
          break;
        }
        cur = cur.previousElementSibling;
      }
    }
  } else if (caretNode === resetRoot) {
    const child = resetRoot.childNodes[Math.max(0, range.startOffset - 1)];
    if (child && child.nodeType === Node.ELEMENT_NODE) {
      let cur = child;
      while (cur) {
        if (/^H[1-6]$/.test(cur.tagName) && domHeadings.includes(cur)) {
          matchedDom = cur;
          break;
        }
        cur = cur.previousElementSibling;
      }
    }
  }

  if (!matchedDom) return null;
  const domIdx = domHeadings.indexOf(matchedDom);
  if (domIdx >= 0 && domHeadings.length === headings.length) {
    return { headingIndex: domIdx, expectedHeading: headings[domIdx].rawHeading };
  }

  const domLevel = Number(matchedDom.tagName[1]);
  const domText = headingTextFromDom(matchedDom);
  const candidates = headings.filter(
    (h) => h.level === domLevel && normalizeHeadingForCompare(h.rawTitle) === domText,
  );
  if (candidates.length === 1) {
    return { headingIndex: candidates[0].index, expectedHeading: candidates[0].rawHeading };
  }
  if (candidates.length > 1) {
    const sameIdx = domHeadings.slice(0, domIdx).filter(
      (h) => Number(h.tagName[1]) === domLevel && headingTextFromDom(h) === domText,
    ).length;
    const picked = candidates[Math.min(sameIdx, candidates.length - 1)];
    return { headingIndex: picked.index, expectedHeading: picked.rawHeading };
  }
  return null;
}

function replaceEditorContentClean(content, sha256) {
  state.loadingNote = true;
  state.activeNote.sha256 = sha256;
  state.activeNote.baseContent = content;
  state.dirty = false;
  clearTimeout(state.saveTimer);
  state.vditor.setValue(content, true);
  setStatus("Saved", "saved");
  requestAnimationFrame(() => {
    rewritePreviewImages();
    setTimeout(() => {
      rewritePreviewImages();
      state.loadingNote = false;
    }, 80);
  });
}

async function restoreRemovedInquiry(targetPath, preSendContent, expectedSha256) {
  if (!state.activeNote || state.activeNote.path !== targetPath) return;
  try {
    const res = await api.saveNote(targetPath, preSendContent, expectedSha256);
    if (state.activeNote?.path === targetPath) {
      replaceEditorContentClean(preSendContent, res.sha256);
      showToast("Restored section in note");
    }
  } catch (err) {
    showToast(`Undo failed: ${err.message}`, { duration: 5000 });
  }
}

function formatSentLabel(item) {
  const ignoredNote = item.ignoredEffort ? ` (ignored #${item.ignoredEffort}, using ${item.thinking})` : "";
  if (item.isFollowup) {
    const shortId = item.sessionId.slice(0, 8);
    const modelNote = item.model ? ` (${item.model} · ${item.thinking}${ignoredNote})` : "";
    return `Sent follow-up to #${shortId}${modelNote}`;
  }
  return `Sent to ${item.model} · ${item.thinking}${ignoredNote}`;
}

async function sendInquiryAtCursor() {
  if (!state.activeNote || !state.vditorReady) {
    showToast("Open a note first");
    return false;
  }
  if (!state.activeNote.editable) {
    showToast("Note is read-only");
    return false;
  }
  if (state.sendingInquiry) return false;

  const triggerTag = state.config?.inquiry?.triggerTag || DEFAULT_TRIGGER_TAG;
  const models = state.config?.inquiry?.models || DEFAULT_MODEL_SPECS;
  const markdown = state.vditor.getValue();
  const cursor = getCursorHeading(markdown);
  if (!cursor) {
    showToast(`Place the cursor inside a heading with #${triggerTag} and a model or #session_id tag`, { duration: 4000 });
    return false;
  }

  const preflight = parseInquiryAt(markdown, {
    headingIndex: cursor.headingIndex,
    expectedHeading: cursor.expectedHeading,
    triggerTag,
    models,
  });
  if (!preflight.ok) {
    showToast(preflight.error, { duration: 4500 });
    return false;
  }

  const target = state.activeNote;
  state.sendingInquiry = true;
  setStatus("Sending…", "idle");
  try {
    const savedOk = await saveCurrentNote();
    if (!savedOk || state.activeNote?.path !== target.path) {
      if (els.statusPill.dataset.state === "idle") setStatus("Save failed", "error");
      showToast("Could not save note before sending inquiry", { duration: 4500 });
      return false;
    }

    const preSendContent = state.activeNote.baseContent;
    const res = await api.sendInquiry({
      path: target.path,
      baseSha256: state.activeNote.sha256,
      headingIndex: cursor.headingIndex,
      expectedHeading: cursor.expectedHeading,
    });

    const sessionUrl = piWebSessionUrl(res.sessionId);
    const label = formatSentLabel(res);
    if (res.noteUpdated && state.activeNote?.path === target.path) {
      replaceEditorContentClean(res.updatedContent, res.sha256);
      showToast(label, {
        duration: 8000,
        actions: [
          { label: "Open", href: sessionUrl },
          { label: "Undo", onClick: () => restoreRemovedInquiry(target.path, preSendContent, res.sha256) },
        ],
      });
    } else {
      setStatus("Saved", "saved");
      showBanner(`${label}, but the note changed on disk so the section was kept.`, [
        { label: "Open in pi-web", primary: true, onClick: () => window.open(sessionUrl, "_blank", "noopener") },
        { label: "Dismiss", onClick: () => clearBanner() },
      ]);
    }
    return true;
  } catch (err) {
    setStatus("Error", "error");
    showToast(`Send failed: ${err.message}`, { duration: 5500 });
    return false;
  } finally {
    state.sendingInquiry = false;
  }
}

async function sendAllInquiries() {
  if (!state.activeNote || !state.vditorReady) {
    showToast("Open a note first");
    return false;
  }
  if (!state.activeNote.editable) {
    showToast("Note is read-only");
    return false;
  }
  if (state.sendingInquiry) return false;

  const triggerTag = state.config?.inquiry?.triggerTag || DEFAULT_TRIGGER_TAG;
  const models = state.config?.inquiry?.models || DEFAULT_MODEL_SPECS;
  const markdown = state.vditor.getValue();
  const preScan = scanInquiries(markdown, { triggerTag, models });
  if (preScan.tasks.length === 0) {
    if (preScan.issues.length > 0) {
      showBanner(`Skipped ${preScan.issues.length} #${triggerTag} heading(s): ${preScan.issues[0].error}`, [
        { label: "Dismiss", onClick: () => clearBanner() },
      ]);
      return false;
    }
    showToast(`No #${triggerTag} inquiries found in this note`, { duration: 3500 });
    return false;
  }

  const target = state.activeNote;
  state.sendingInquiry = true;
  setStatus("Sending…", "idle");
  try {
    const savedOk = await saveCurrentNote();
    if (!savedOk || state.activeNote?.path !== target.path) {
      if (els.statusPill.dataset.state === "idle") setStatus("Save failed", "error");
      showToast("Could not save note before sending inquiries", { duration: 4500 });
      return false;
    }

    const preSendContent = state.activeNote.baseContent;
    const res = await api.sendAllInquiries({
      path: target.path,
      baseSha256: state.activeNote.sha256,
    });

    const sent = res.sent || [];
    const skipped = [...(res.failed || []), ...(res.issues || [])];
    if (res.noteUpdated && state.activeNote?.path === target.path) {
      replaceEditorContentClean(res.updatedContent, res.sha256);
    } else {
      setStatus(skipped.length && !sent.length ? "Error" : "Saved", skipped.length && !sent.length ? "error" : "saved");
    }

    if (sent.length === 0 && skipped.length > 0) {
      showBanner(`Nothing sent — ${skipped.length} heading(s) skipped: ${skipped[0].error}`, [
        { label: "Dismiss", onClick: () => clearBanner() },
      ]);
      return false;
    }

    const summary = sent.length === 1
      ? formatSentLabel(sent[0])
      : `Sent ${sent.length} inquiries`;
    const skipNote = skipped.length > 0 ? ` · ${skipped.length} skipped` : "";
    const actions = [];
    if (sent.length === 1) {
      actions.push({ label: "Open", href: piWebSessionUrl(sent[0].sessionId) });
    }
    if (res.noteUpdated) {
      actions.push({ label: "Undo", onClick: () => restoreRemovedInquiry(target.path, preSendContent, res.sha256) });
    }
    showToast(`${summary}${skipNote}`, { duration: 8000, actions });

    if (sent.length > 0 && !res.noteUpdated) {
      showBanner(`${summary}, but the note changed on disk so sent sections were kept.`, [
        { label: "Dismiss", onClick: () => clearBanner() },
      ]);
    } else if (skipped.length > 0) {
      const detail = skipped.map((s) => s.error).join("; ");
      showBanner(`Sent ${sent.length}, kept ${skipped.length} skipped heading(s) in note: ${detail}`, [
        { label: "Dismiss", onClick: () => clearBanner() },
      ]);
    }
    return true;
  } catch (err) {
    setStatus("Error", "error");
    showToast(`Send all failed: ${err.message}`, { duration: 5500 });
    return false;
  } finally {
    state.sendingInquiry = false;
  }
}

// ---------------- completed-task archive (⌥A / ⌥⇧A) ----------------

function taskItemDomText(li) {
  const clone = li.cloneNode(true);
  for (const n of clone.querySelectorAll("ul, ol, table, img, input, pre, svg, .vditor-ir__preview, .vditor-ir__marker, .vditor-wysiwyg__preview")) {
    n.remove();
  }
  return clone.textContent || "";
}

/**
 * The task item an element belongs to. Vditor/Lute render every task as an `li`
 * whose checkbox input sits directly in the li (tight lists) or inside a <p>
 * wrapper (loose lists). The `vditor-task` class is NOT reliable (an empty "[X]"
 * followed by a table loses it), so the input is the marker.
 */
function taskItemOf(el) {
  const li = el?.closest?.("li") || null;
  if (!li) return null;
  const host = li.firstElementChild?.tagName === "P" ? li.firstElementChild : li;
  return host.querySelector(":scope > input[type=checkbox]") ? li : null;
}

/** Innermost task block containing a 0-based line, or null. */
function taskAtLine(tasks, lineIdx) {
  let hit = null;
  for (const t of tasks) {
    if (t.startLine <= lineIdx && lineIdx < t.endLine) hit = t;
  }
  return hit;
}

/**
 * Resolves the task under the caret to a Markdown line in the current note.
 * Vditor renders every task item in document order, so the n-th task item is
 * the n-th task line; the item's rendered text must also match that line before
 * anything is moved. Returns { line, task }, { error }, or null.
 */
function getCursorTask() {
  if (!state.vditorReady || !state.activeNote) return null;
  const tasks = findTasks(state.vditor.getValue());

  if (state.mode === "sv") {
    const sv = document.querySelector("textarea.vditor-sv");
    if (!sv) return null;
    const source = sv.value.replace(/\r\n/g, "\n");
    const pos = Math.max(0, Math.min(sv.selectionStart ?? 0, source.length));
    const hit = taskAtLine(tasks, source.slice(0, pos).split("\n").length - 1);
    if (!hit) return { error: "Cursor is not on a task" };
    if (hit.state !== "done") return { error: "Task is not completed yet" };
    return { line: hit.startLine, task: hit };
  }

  const editorRoot = document.getElementById("editor");
  const selector = state.mode === "wysiwyg" ? ".vditor-wysiwyg pre.vditor-reset" : ".vditor-ir pre.vditor-reset";
  const resetRoot = editorRoot?.querySelector(selector);
  if (!resetRoot) return null;

  let li = null;
  // A just-ticked checkbox keeps focus on its input: the clearest signal of which task is meant,
  // even if the browser left the caret somewhere else.
  const active = document.activeElement;
  if (active && active.tagName === "INPUT" && resetRoot.contains(active)) li = taskItemOf(active);
  const sel = window.getSelection();
  const range = !li && sel && sel.rangeCount > 0 && resetRoot.contains(sel.getRangeAt(0).startContainer) ? sel.getRangeAt(0) : null;
  if (range) {
    let node = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
    li = taskItemOf(node);
    if (!li && node === resetRoot) {
      // Caret between top-level blocks: take the task item at the end of the block before it.
      const child = resetRoot.childNodes[Math.max(0, range.startOffset - 1)];
      if (child?.nodeType === Node.ELEMENT_NODE) li = [...child.querySelectorAll("li")].map(taskItemOf).pop() || null;
    }
  }
  // Vditor's last known caret (after a toolbar click moved focus out of the editor).
  if (!li) {
    const saved = state.vditor?.vditor?.[state.mode]?.range;
    if (saved && resetRoot.contains(saved.startContainer)) {
      const node = saved.startContainer.nodeType === Node.ELEMENT_NODE ? saved.startContainer : saved.startContainer.parentElement;
      li = taskItemOf(node);
    }
  }
  if (!li || isInsideNestedBlock(li, resetRoot)) return { error: "Cursor is not on a task — click into the completed task" };

  // The editor root is itself a <pre>; only blockquotes/code *inside* it are excluded (Lute never
  // parses their content into tasks the Markdown finder would also see).
  const items = [...resetRoot.querySelectorAll("li")].map(taskItemOf).filter((el) => el && !isInsideNestedBlock(el, resetRoot));
  const task = tasks[items.indexOf(li)];
  if (!task) return { error: "Could not locate the task in the note" };
  if (!taskTextMatches(task.text, taskItemDomText(li))) {
    return { error: "Could not match the task under the cursor — use ⋯ → Archive all done tasks" };
  }
  if (task.state !== "done") return { error: "Task is not completed yet" };
  return { line: task.startLine, task };
}

async function archiveDoneTasks({ all = false } = {}) {
  if (!state.activeNote || !state.vditorReady) {
    showToast("Open a note first");
    return false;
  }
  if (!state.activeNote.editable) {
    showToast("Note is read-only");
    return false;
  }
  if (state.archivingTasks) return false;

  let line = null;
  if (!all) {
    const cursor = getCursorTask();
    if (!cursor || cursor.error) {
      showToast(cursor?.error || "Click into the completed task first", { duration: 4000 });
      return false;
    }
    line = cursor.line;
  }

  const target = state.activeNote;
  state.archivingTasks = true;
  setStatus("Archiving…", "idle");
  try {
    const savedOk = await saveCurrentNote();
    if (!savedOk || state.activeNote?.path !== target.path) {
      if (els.statusPill.dataset.state === "idle") setStatus("Save failed", "error");
      showToast("Could not save note before archiving", { duration: 4500 });
      return false;
    }

    const res = await api.archiveTasks({ path: target.path, baseSha256: state.activeNote.sha256, all, line });
    if (res.archived === 0) {
      setStatus("Saved", "saved");
      showToast(all ? "No completed tasks in this note" : "No completed task under the cursor");
      return false;
    }
    replaceEditorContentClean(res.updatedContent, res.sha256);
    refreshNotes();
    const what = res.archived === 1 ? "Archived 1 task" : `Archived ${res.archived} tasks`;
    showToast(`${what} → ${res.archivePath}`, {
      duration: 8000,
      actions: [
        { label: "Open", onClick: () => openNote(res.archivePath) },
        { label: "Undo", onClick: () => undoArchive(res) },
      ],
    });
    return true;
  } catch (err) {
    if (err.status === 409) {
      setStatus("Conflict", "conflict");
      if (err.data?.file === "note" && typeof err.data.serverContent === "string") {
        showConflictBanner(target, state.vditor.getValue(), err.data);
      } else {
        showToast(`Archive file changed on disk — retry: ${err.message}`, { duration: 5000 });
      }
    } else {
      setStatus("Error", "error");
      showToast(`Archive failed: ${err.message}`, { duration: 5000 });
    }
    return false;
  } finally {
    state.archivingTasks = false;
  }
}

async function undoArchive(res) {
  try {
    // Note first: if the archive restore fails the tasks exist twice, never zero times.
    const note = await api.saveNote(res.path, res.previousContent, res.sha256);
    await api.saveNote(res.archivePath, res.archivePreviousContent ?? `${ARCHIVE_TITLE}\n\n`, res.archiveSha256);
    if (state.activeNote?.path === res.path) replaceEditorContentClean(res.previousContent, note.sha256);
    else if (state.activeNote?.path === res.archivePath) await openNote(res.archivePath, { forceReload: true });
    refreshNotes();
    showToast(`Restored ${res.archived} task${res.archived === 1 ? "" : "s"} to the note`);
  } catch (err) {
    showToast(`Undo failed: ${err.message}`, { duration: 5000 });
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
    if (!state.activeNote || state.sendingInquiry || state.archivingTasks) return;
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

// ---------------- smart paste (⌘⇧V) ----------------

const pasteState = {
  inFlight: false,
  titleCache: createTitleCache(),
};

function getActiveEditorElement(mode = state.mode) {
  return state.vditor?.vditor?.[mode]?.element || null;
}

function saveEditorSelection(target) {
  if (!target) return null;
  if (typeof target.selectionStart === "number" && typeof target.selectionEnd === "number") {
    return { kind: "input", target, start: target.selectionStart, end: target.selectionEnd };
  }
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!target.contains(range.startContainer) || !target.contains(range.endContainer)) return null;
  return { kind: "dom", target, range: range.cloneRange() };
}

function restoreEditorSelection(saved) {
  if (!saved || !saved.target || !saved.target.isConnected) return false;
  saved.target.focus?.();
  if (saved.kind === "input") {
    saved.target.setSelectionRange(saved.start, saved.end);
    return true;
  }
  try {
    const sel = window.getSelection();
    if (!sel) return false;
    sel.removeAllRanges();
    sel.addRange(saved.range);
    return true;
  } catch {
    return false;
  }
}

function isOffsetInFencedCode(source, offset) {
  const before = String(source || "").slice(0, Math.max(0, offset));
  let fence = null;
  for (const line of before.split(/\r?\n/)) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (!m) continue;
    const marker = m[1];
    if (!fence) fence = marker;
    else if (marker[0] === fence[0] && marker.length >= fence.length && /^\s*$/.test(line.slice(m[0].length))) {
      fence = null;
    }
  }
  return fence !== null;
}

function isCursorInCode(mode, target) {
  if (!target) return false;
  if (mode === "sv") {
    if (typeof target.selectionStart === "number") {
      return isOffsetInFencedCode(target.value, target.selectionStart);
    }
    const sel = window.getSelection();
    const node = sel?.anchorNode;
    const el = node && target.contains(node) ? (node.nodeType === 3 ? node.parentElement : node) : null;
    return Boolean(el?.closest?.('[data-type="code-block"], [data-type="code-span"]'));
  }
  const sel = window.getSelection();
  const node = sel?.anchorNode;
  if (!node || !target.contains(node)) return false;
  const el = node.nodeType === 3 ? node.parentElement : node;
  return Boolean(el?.closest?.("code"));
}

async function readClipboardPayload() {
  if (navigator.clipboard?.read) {
    try {
      const items = await navigator.clipboard.read();
      let text = "";
      let html = "";
      let uriList = "";
      const files = [];
      for (const item of items) {
        if (!html && item.types.includes("text/html")) {
          html = await (await item.getType("text/html")).text();
        }
        if (!text && item.types.includes("text/plain")) {
          text = await (await item.getType("text/plain")).text();
        }
        if (!uriList && item.types.includes("text/uri-list")) {
          uriList = await (await item.getType("text/uri-list")).text();
        }
        for (const type of item.types) {
          if (type.startsWith("image/")) {
            const blob = await item.getType(type);
            const ext = type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
            files.push(new File([blob], `pasted.${ext}`, { type }));
          }
        }
      }
      return { ok: true, text, html, uriList, files };
    } catch {
      // Fall through to readText() when rich clipboard read is denied or unsupported.
    }
  }
  if (navigator.clipboard?.readText) {
    try {
      const text = await navigator.clipboard.readText();
      return { ok: true, text, html: "", uriList: "", files: [] };
    } catch (err) {
      return { ok: false, error: err };
    }
  }
  return { ok: false, error: new Error("Clipboard API unavailable") };
}

function dispatchSyntheticPaste(rootTarget, { text = "", html = "", files = [] } = {}) {
  if (!rootTarget || !rootTarget.isConnected) return false;
  const sel = window.getSelection();
  const anchor = sel?.anchorNode;
  const caretEl = anchor ? (anchor.nodeType === 3 ? anchor.parentElement : anchor) : null;
  const target = caretEl && rootTarget.contains(caretEl) ? caretEl : rootTarget;
  const dt = new DataTransfer();
  if (text) dt.setData("text/plain", text);
  if (html) dt.setData("text/html", html);
  for (const file of files) {
    dt.items.add(file);
  }
  const ev = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  });
  target.dispatchEvent(ev);
  return true;
}

async function handleSmartPaste() {
  if (!state.activeNote?.editable || !state.vditorReady) return;
  const notePath = state.activeNote.path;
  const noteMode = state.mode;
  const editorEl = getActiveEditorElement(noteMode);
  if (!editorEl) return;

  const savedSelection = saveEditorSelection(editorEl);
  const selectionText = state.vditor.getSelection() || "";
  const inCode = isCursorInCode(noteMode, editorEl);

  const payload = await readClipboardPayload();
  if (!payload.ok) {
    showToast("Clipboard read blocked — allow clipboard permission or press ⌘V", { duration: 3500 });
    return;
  }
  if (state.activeNote?.path !== notePath || state.mode !== noteMode || !state.vditorReady) return;
  const currentEditor = getActiveEditorElement(noteMode);
  if (!currentEditor) return;

  if (inCode) {
    if (payload.text) {
      restoreEditorSelection(savedSelection);
      dispatchSyntheticPaste(currentEditor, { text: payload.text });
    }
    return;
  }

  const singleUrl = extractSingleUrl(payload);
  if (singleUrl) {
    restoreEditorSelection(savedSelection);
    if (shouldWrapSelection(selectionText)) {
      dispatchSyntheticPaste(currentEditor, { text: formatMarkdownLink(selectionText, singleUrl) });
      return;
    }
    const instant = extractInstantTitle(payload.html, singleUrl);
    if (instant) {
      pasteState.titleCache.set(singleUrl, instant);
      dispatchSyntheticPaste(currentEditor, { text: formatMarkdownLink(instant, singleUrl) });
      return;
    }
    const cached = pasteState.titleCache.get(singleUrl);
    if (cached) {
      dispatchSyntheticPaste(currentEditor, { text: formatMarkdownLink(cached, singleUrl) });
      return;
    }
    if (pasteState.inFlight) {
      showToast("Still fetching link title…", { duration: 1500 });
      return;
    }
    pasteState.inFlight = true;
    showToast(`🔗 ${hostnameFromUrl(singleUrl)}`, { duration: 3200 });
    let resolvedTitle = "";
    try {
      const res = await api.fetchUrlTitle(singleUrl);
      if (res?.title) {
        resolvedTitle = cleanTitle(res.title);
        if (resolvedTitle) pasteState.titleCache.set(singleUrl, resolvedTitle);
      }
    } catch {
      // Fall back to hostname so paste always completes cleanly.
    } finally {
      pasteState.inFlight = false;
    }
    if (state.activeNote?.path !== notePath || state.mode !== noteMode || !state.vditorReady) return;
    const liveEditor = getActiveEditorElement(noteMode);
    if (!liveEditor) return;
    restoreEditorSelection(savedSelection);
    dispatchSyntheticPaste(liveEditor, { text: formatMarkdownLink(resolvedTitle, singleUrl) });
    return;
  }

  restoreEditorSelection(savedSelection);
  if (payload.html && payload.html.trim()) {
    // Delegate rich HTML conversion directly to Vditor/Lute's own paste pipeline.
    dispatchSyntheticPaste(currentEditor, { html: payload.html, text: payload.text });
    return;
  }
  if (payload.text) {
    dispatchSyntheticPaste(currentEditor, { text: payload.text });
    return;
  }
  if (payload.files?.length) {
    dispatchSyntheticPaste(currentEditor, { files: payload.files });
  }
}

const MIC_ICON_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="9" y="2" width="6" height="11" rx="3"></rect>' +
  '<path d="M5 10v1a7 7 0 0 0 14 0v-1"></path>' +
  '<line x1="12" y1="18" x2="12" y2="22"></line>' +
  '<line x1="8" y1="22" x2="16" y2="22"></line></svg>';
const STOP_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
  '<rect x="2.5" y="2.5" width="11" height="11" rx="2.5"></rect></svg>';

let dictateTarget = null;

function setDictateButtonState(next) {
  const btn = els.dictateBtn;
  if (!btn) return;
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

function focusEditorEnd(target) {
  if (!target || !target.isConnected) return;
  target.focus?.();
  if (typeof target.selectionStart === "number" && typeof target.value === "string") {
    const end = target.value.length;
    target.setSelectionRange(end, end);
    return;
  }
  try {
    const range = document.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  } catch {}
}

function insertTranscriptIntoNote(text) {
  const targetInfo = dictateTarget;
  dictateTarget = null;
  if (
    targetInfo &&
    state.activeNote?.editable &&
    state.vditorReady &&
    state.activeNote.path === targetInfo.notePath &&
    state.mode === targetInfo.noteMode
  ) {
    const editorEl = getActiveEditorElement(targetInfo.noteMode);
    if (editorEl) {
      if (!restoreEditorSelection(targetInfo.selection)) {
        focusEditorEnd(editorEl);
      }
      dispatchSyntheticPaste(editorEl, { text });
      showToast("Inserted dictation");
      return;
    }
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

function wireEvents() {
  els.sidebarToggle.addEventListener("click", () => {
    setSidebarCollapsed(!els.app.classList.contains("sidebar-collapsed"));
  });
  els.sidebarBackdrop.addEventListener("click", () => setSidebarCollapsed(true));
  els.newNoteBtn.addEventListener("click", createNewNoteFlow);
  els.noteTitle.addEventListener("click", renameNoteFlow);
  const editorEl = $("editor");
  if (editorEl) {
    const onEditorNewTabLink = (e) => {
      if (e.defaultPrevented || e.shiftKey || e.altKey) return;
      if (e.type === "click" && (!((e.metaKey || e.ctrlKey) && e.button === 0))) return;
      if (e.type === "auxclick" && e.button !== 1) return;
      const raw = extractEditorLinkHref(e.target);
      if (!raw) return;
      e.preventDefault();
      e.stopPropagation();
      openMarkdownLink(raw, { newTab: true });
    };
    editorEl.addEventListener("click", onEditorNewTabLink, true);
    editorEl.addEventListener("auxclick", onEditorNewTabLink, true);
  }
  if (els.dictateBtn) {
    els.dictateBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
    els.dictateBtn.addEventListener("click", () => {
      if (dictator.getState() === "idle") {
        if (!state.activeNote?.editable || !state.vditorReady) {
          showToast("Open an editable note first");
          return;
        }
        const editorEl = getActiveEditorElement(state.mode);
        dictateTarget = {
          notePath: state.activeNote.path,
          noteMode: state.mode,
          selection: saveEditorSelection(editorEl),
        };
      }
      dictator.toggle();
    });
  }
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

  // Raw DOM input fires on every edit at once (Vditor's own recording is debounced by 800ms).
  $("editor").addEventListener("input", () => { state.editPending = true; }, true);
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
    if (action === "send-inquiry") sendInquiryAtCursor();
    else if (action === "send-all-inquiries") sendAllInquiries();
    else if (action === "archive-task") archiveDoneTasks();
    else if (action === "archive-all-tasks") archiveDoneTasks({ all: true });
    else if (action === "send-ref") sendToPi({ forceRef: true });
    else if (action === "copy-path") {
      if (!state.activeNote) return;
      await navigator.clipboard?.writeText(state.activeNote.absPath);
      showToast("Copied absolute path");
    } else if (action === "save-conflict-copy") saveConflictCopy();
    else if (action === "rename") renameNoteFlow();
    else if (action === "toggle-mobile-toolbar") {
      state.mobileToolbarOpen = !state.mobileToolbarOpen;
      localStorage.setItem("pwn:mobileToolbar", state.mobileToolbarOpen ? "1" : "0");
      applyMobileToolbar();
    } else if (action === "toggle-theme") {
      const order = ["auto", "light", "dark"];
      state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
      localStorage.setItem("pwn:theme", state.theme);
      applyTheme();
    } else if (action === "toggle-offline") {
      const next = await offline.setEnabled(!offline.isEnabled());
      els.offlineLabel.textContent = next ? "On" : "Off";
      showToast(next ? "Offline cache enabled (syncing vault…)" : "Offline cache disabled");
    } else if (action === "mobile-view") {
      if (state.dirty && !(await saveCurrentNote())) {
        if (!window.confirm("Unsaved changes could not be saved. Switch to Mobile view anyway?")) return;
      }
      location.href = state.activeNote ? `./m.html?note=${encodeURIComponent(state.activeNote.path)}` : "./m.html";
    } else if (action === "popout") {
      window.open(location.href, "_blank", "noopener");
    }
  });

  window.addEventListener("keydown", (e) => {
    // ⌥A archives every completed task in the note; ⌥⇧A only the completed task under the caret.
    if (
      !e.isComposing && e.altKey && !e.metaKey && !e.ctrlKey &&
      (e.code === "KeyA" || e.key === "å" || e.key === "Å" || e.key.toLowerCase() === "a") &&
      state.activeNote && state.vditorReady
    ) {
      const active = document.activeElement;
      const editorRoot = document.getElementById("editor");
      if (active && active !== document.body && !editorRoot?.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) {
        return; // let ⌥A type "å" into the search box
      }
      e.preventDefault();
      e.stopPropagation();
      archiveDoneTasks({ all: !e.shiftKey });
      return;
    }
    if (
      !e.isComposing && e.shiftKey && !e.altKey && (e.metaKey !== e.ctrlKey) &&
      (e.code === "KeyV" || e.key.toLowerCase() === "v") &&
      state.activeNote?.editable && state.vditorReady
    ) {
      const active = document.activeElement;
      const editorRoot = document.getElementById("editor");
      if (active && active !== document.body && !editorRoot?.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) {
        return;
      }
      if (editorRoot && (editorRoot.contains(document.activeElement) || editorRoot.contains(window.getSelection()?.anchorNode || null))) {
        e.preventDefault();
        e.stopPropagation();
        handleSmartPaste();
        return;
      }
    }
    if (!e.isComposing && e.shiftKey && e.key === "Enter" && (e.metaKey !== e.ctrlKey)) {
      const editorRoot = document.getElementById("editor");
      if (state.activeNote && editorRoot && (editorRoot.contains(document.activeElement) || editorRoot.contains(window.getSelection()?.anchorNode || null))) {
        e.preventDefault();
        e.stopPropagation();
        if (e.ctrlKey) sendAllInquiries();
        else sendInquiryAtCursor();
        return;
      }
    }
  }, true);

  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "s") {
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

  window.addEventListener("message", async (e) => {
    if (!isEmbedded() || e.source !== window.parent) return;
    const msg = e.data;
    if (!msg || typeof msg !== "object" || msg.type !== "pi-notes:open") return;
    if (state.bootPromise) await state.bootPromise;
    if (!allowedParentOrigins(state.config, location.origin).has(e.origin)) return;

    const norm = normalizeOpenRequest(msg, state.config);
    if (!norm.ok) {
      window.parent.postMessage(
        {
          type: "pi-notes:open-result",
          requestId: msg.requestId ?? null,
          ok: false,
          reason: norm.reason,
          error: norm.error,
        },
        e.origin,
      );
      return;
    }
    const result = await openNote(norm.relPath, { lines: norm.lines });
    window.parent.postMessage(
      {
        type: "pi-notes:open-result",
        requestId: msg.requestId ?? null,
        ...result,
      },
      e.origin,
    );
  });

  els.syncBannerRetry?.addEventListener("click", () => {
    state.syncDismissedKey = null;
    refreshSyncStatus({ refresh: true });
  });
  els.syncBannerDismiss?.addEventListener("click", () => {
    state.syncDismissedKey = state.syncIssueKey;
    els.syncBanner.hidden = true;
  });
  window.addEventListener("resize", applyOutlineVisibility);
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  window.addEventListener("focus", () => {
    refreshSyncStatus();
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

function renderEmptyStateMeta() {
  const el = els.emptyStateMeta;
  if (!el || !state.config) return;
  const makeCode = (text) => {
    const c = document.createElement("code");
    c.textContent = text;
    return c;
  };
  el.replaceChildren();
  el.append("All of ", makeCode(primaryRootLabel(state.config)));
  for (const id of extraVaultIds(state.config)) {
    el.append(" + ", makeCode(id));
  }
  const visibleExcluded = (state.config.excluded || []).filter((name) => !name.startsWith("."));
  if (visibleExcluded.length) {
    el.append(" except ");
    visibleExcluded.forEach((name, idx) => {
      if (idx > 0) el.append(", ");
      el.append(makeCode(`${name}/`));
    });
  }
  el.append(". Trash & conflicts are behind the toggle.");
}

async function boot() {
  applyTheme();
  applyMobileToolbar();
  if (isMobile()) setSidebarCollapsed(true);
  wireEvents();

  try {
    state.config = await api.getConfig();
    renderEmptyStateMeta();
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
  refreshSyncStatus();
  if (state.syncTimer) clearInterval(state.syncTimer);
  state.syncTimer = setInterval(() => { refreshSyncStatus(); }, 60000);

  const last = localStorage.getItem("pwn:lastNote");
  const params = new URLSearchParams(location.search);
  const paramNote = params.get("note");
  const paramLines = parseLineRange(params.get("lines"));
  const initial = paramNote || last || null;

  // Expose minimal handle for read-only verification scripts.
  window.__piWebNotes = {
    getState: () => ({
      activePath: state.activeNote?.path || null,
      dirty: state.dirty,
      lineMapExact: state.lineMapExact,
      mode: state.mode,
      vditorReady: state.vditorReady,
      noteCount: state.notes.length,
      includeHidden: state.includeHidden,
    }),
    getValue: () => (state.vditorReady ? state.vditor.getValue() : ""),
    openNote,
    jumpToLines,
    saveCurrentNote,
    getCursorHeading,
    sendInquiryAtCursor,
    sendAllInquiries,
    getCursorTask,
    archiveDoneTasks,
  };

  if (initial) await openNote(initial, { lines: paramNote ? paramLines : null });
  if (isEmbedded()) {
    window.parent.postMessage({ type: "pi-notes:ready", vaultRoot: state.config?.vaultRoot || null }, parentOrigin());
  }
}

state.bootPromise = boot();
