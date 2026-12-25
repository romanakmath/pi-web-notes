# pi-web-notes

Independent Vditor-based Markdown editor and vault browser for `~/Notes`, designed to run cleanly beside [`@agegr/pi-web`](https://github.com/agegr/pi-web) without coupling to pi-web releases.

## Architecture

- **Server (`127.0.0.1:30142`):** Node 24 (`node:http`, `node:fs`, `node:crypto`, zero web framework). Serves:
  - `public/` (vanilla ESM UI, relative URLs so `/` and `/notes/` both work identically)
  - Active subset of pinned `node_modules/vditor/dist/` (**10.10 MB raw / 2.98 MB gzip**, zero CDN requests)
  - Atomic note API (`baseSha256` compare-and-swap writes, `409 Conflict`, `git merge-file` 3-way merge, SSE `fs.watch`, `realpath` vault confinement, NFD-safe macOS filenames)
  - `POST /api/tasks/archive` — moves completed `- [x]` tasks into `Archived tasks.md` next to the note (archive written first, note second, so a failure can duplicate but never drop a task; `Undo` restores both files)
- **Vault scope:** all of `~/Notes` except `.git/`, `pi-web-conversations/`, `.trash/`, `.DS_Store`. `Trash/`, `@Trash/`, and `.miaoyan-conflicts/` are hidden behind the **Trash / Conflicts** toggle. Note extensions: `.md`, `.markdown`, `.txt`.
- **Integration with pi-web:** lives in `~/Dropbox/Code/pi-web-improvement/overlays/notes-drawer/` (~160 lines: toggle button + resizable `<iframe>` drawer + `postMessage` composer insert bridge). Updating `@agegr/pi-web` never touches this repo.
- **Layer 2 offline module (optional & removable):** `public/offline.js` + `public/sw.js` (off by default; toggle in `⋯ → Offline cache`). Uses a scoped Service Worker (cache-first only for `/vditor/dist/*`, network-first for app shell) plus one IndexedDB store (`notes` + `outbox`) synced via `GET /api/manifest` and `baseSha256`. Deleting `offline.js`, `sw.js`, and the import in `public/app.js` leaves Layer 1 intact.

## Commands

```bash
npm install
npm start                # http://127.0.0.1:30142/
npm test                 # unit + HTTP integration tests (temp vault only)
npm run e2e              # headless Edge CDP end-to-end tests (temp vault only)
node spike/vditor-roundtrip.mjs   # Phase 0 round-trip regression check on Vditor upgrades
```

## Completed-task archive

- **⌥A** (Alt+A) or `⋯ → Archive all done tasks` moves **every completed task** in the note into **`Archived tasks.md` in the same folder** (`10 - Projects/2025 Tasks.md` → `10 - Projects/Archived tasks.md`; created with a `# Archived tasks` title on first use). Open tasks, plain bullets, and tasks inside code blocks are never touched; a completed parent takes its whole sub-list with it (open children included, verbatim).
- **⌥⇧A** moves only the **completed task under the caret** — plus its indented sub-block (continuation lines, tables, images, nested items). The caret may sit on the task or on any of its continuation lines; the just-ticked checkbox keeps focus, so tick → ⌥⇧A works without clicking into the text.
- Tasks are found with the same rules Lute uses to render task items (`*`/`-`/`+`/`1.`, `[ ]`/`[x]`/`[X]`, fenced code skipped, 4-space indentation only inside lists), so the item under the caret maps 1:1 onto a Markdown line; the item's rendered text is verified against that line before anything moves.
- The toast offers **Open** (jump to the archive) and **Undo** (restores both files via the regular CAS API). The archive file is an ordinary note.

## LaunchAgent & optional phone access

```bash
bin/install-launchagent.sh     # installs & starts co.roman.pi-web-notes (:30142)
bin/tailscale-serve-notes.sh   # optional later: mounts /notes -> :30142 on Tailscale Serve
```

Environment variables (optional): `NOTES_HOST` (`127.0.0.1`), `NOTES_PORT` (`30142`), `NOTES_VAULT` (`~/Notes`), `NOTES_ALLOWED_HOSTS` (comma-separated extra hostnames, e.g. Tailscale MagicDNS).

## Security model

- Binds strictly to `127.0.0.1` (matches `pi-web`'s `tailnet only` model).
- Validates `Host` and mutating `Origin` headers; sets `Content-Security-Policy: frame-ancestors` for `'self'`, `127.0.0.1:30141`, `localhost:30141`, and configured Tailscale hosts.
- Rejects path traversal, null bytes, backslashes, excluded directories, and symlinks escaping `~/Notes`.
- If you enable `PI_WEB_PASSWORD` on `pi-web`, add matching auth in front of `/notes/` as well.

## Notes on Vditor 4.0.1

- Merely opening a note never triggers a save (`dirty` tracks real `input` events after `setValue`), so browsing causes zero `notes-git-sync` diff.
- On edit+save, Lute normalizes extra blank lines, trailing spaces, `- [x]`→`- [X]`, and GFM table column padding; YAML frontmatter, HTML comments, `[[wikilinks]]`, `#tags`, DE/RU text, KaTeX, and Mermaid are preserved.
- Relative preview images (e.g. `i/foo.png` inside `World-perspectives/Where to live book.md`) are rewritten visually on preview `<img>` nodes only — the Markdown source keeps its raw relative path.
