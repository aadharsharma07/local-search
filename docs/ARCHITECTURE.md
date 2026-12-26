# Architecture

The full blueprint, with diagrams, is published at
https://claude.ai/artifact/KQ2fc5BmZG7iT2JMT54Qcz (private to the owner). This file is the short
version that lives next to the code.

## Scope (v1)

- Personal tool for any Windows 10/11 PC. Built and tuned on a mid-range desktop with an 8 GB GPU;
  `lsd setup` picks a model tier per machine (GPU, small GPU, CPU-only, minimal; see `models.ts`).
- Job: find the file. Ranked results in ≤300 ms for filename-like queries, ≤700 ms for semantic ones.
- Indexes PDF, docx, txt/md and images (OCR text, plus metadata stored in the image). Not code,
  email, audio, video, archives or cloud-only files, and not program, game or code-project folders.
- Quality bar: recall@5 ≥ 85% on the private test set, beating Windows Search and qmd.

## Processes

- **Node daemon** (`packages/daemon`): the only owner of `index.sqlite` and of all models, which
  it loads once at start and keeps loaded. Serves a localhost API with a random token. Runs ingest
  (a low-priority background queue that pauses while the GPU is busy), the organize job after
  each indexing pass (receipt fields and categories, with a 4B model loaded only while it has
  work), and queries.
- **Python extraction worker** (`worker/`): JSON lines over stdio, one file per request. No database
  access. The daemon times out, kills and restarts it on poison files.
- **Search popup** (`ui/`): Tauri window on a global hotkey (Alt+Space by default). Talks to the
  daemon's API, shows image thumbnails, opens files or their folder, and reports which result was
  opened. Starts at logon with a tray icon; `lsd startup install` does the same for the daemon.
- **Platform layer**: Windows adapter (Zone.Identifier, cloud placeholder attributes, Windows OCR,
  known-folder redirection). A macOS adapter remains so CI can run the tests on macOS.

## Data

One SQLite file: FTS5 for keywords, sqlite-vec for vectors. Text, chunks and vectors are keyed by
content hash. An embedding fingerprint in `meta` flags vectors stale when the model, prompt format
or chunk settings change. Schema: `packages/daemon/src/db/migrations.ts`.

## Query path

Decisions and their reasons are in [DECISIONS.md](DECISIONS.md).

1. **Plan** (`packages/daemon/src/planner`): match terms (stemmed, filler removed, weighted by
   rarity in the index, in every British/American spelling), a time window, recency, file type,
   screenshot, origin and money amounts. Model-free.
2. **Retrieve**: keyword (FTS5/BM25), vector (embeddinggemma, the only resident model) and
   file/folder name lists (a receipt's type and vendor count as name words), receipts whose total
   is an amount in the query, files in a category or cluster whose label matches (half weight, no
   top-rank bonus), and files opened for the same or a similar past search (half weight), fused
   with RRF.
3. **Adjust** by the plan: time fit from the content date or modified time, newest/oldest first
   among close matches, small type/screenshot/origin boosts. Nothing is filtered.
4. **Search harder, on request** (Shift+Enter in the popup): query expansion fused with the
   original at 2x weight, then reranking of the top five. Both models load on first use and unload
   after 10 idle minutes. Config switches can also turn them on for every search (off by default).

## Daemon API

`lsd serve` listens on 127.0.0.1, port 7337 by default. The token is in `~/.local-search/token`,
sent as `Authorization: Bearer <token>`. The popup (`ui/`) is its only client.

- `GET /search?q=<text>&n=<1-50>&log=0|1&deep=0|1` → `{ q, ms, queryId, deep, hits: [{ paths, files, score, snippet, page, trace }] }`.
  `files` holds each path's id, name, folder, kind, date and size. Searches are logged only with
  `log=1` (the popup sends that once you stop typing or open a result), and then `queryId` is set.
  `deep=1` is search harder: query expansion and rerank for this search, models loaded on demand.
- `POST /setup/folder` `{ path }` → `{ path }` or `{ problem }` (installed app only): checks a typed,
  pasted or dropped folder without saving it. `POST /setup/ignore` `{ text }` → `{ entry }` or
  `{ problem }` does the same for the never-search list (types, names, paths).
- `POST /feedback` `{ queryId, fileId, action: "open" | "open_folder" | "none", rank }` → `204`.
  Opens for similar past searches boost those files a little (`trace.opened`).
- `GET /status` → `{ files: { indexed, queued, … }, indexer: "idle" | "scanning" | "indexing" | "paused" | "off", deep }`
- `GET /preview?id=<file id>` → `{ image }`: a PDF's first page as a small `data:` URL, or null. Drawn on
  demand by a second worker process and kept in memory only; cloud-only files are never drawn.
- `GET /config` → `{ roots, hotkey }`
- `POST /reindex` → `202`

## History and next

| Stage | Work |
|---|---|
| Sprint 1 (done) | Schema, worker, field kit (S1–S7, S4b), `lsd index / search / bench`, CI dry run |
| Visit 1 (done) | Field kit and first bench on the PC. Decided: embedder, OCR engine, facet routing, expansion, rerank size |
| Sprint 2 (done) | Query planner (dates, recency, type, origin); rarity-weighted terms; re-extract on upgrades; `lsd serve` with background index queue, resident embedder and localhost API; rerank/expansion switches (off). Everything integration dropped |
| Sprint 3 (done) | Tauri popup (Windows installer from CI); feedback from opens feeds ranking; search harder on demand; `lsd why`, `lsd testset suggest`, `lsd startup` |
| Visit 2 (done) | Sprint 3 run on Windows; sideways-text OCR fix; stress-test set; recommendations in [DECISIONS.md](DECISIONS.md) |
| Sprint 4 (done) | Spelling variants; `lsd bench --deep`; receipt fields and a category tree from a background organize job (`lsd organize`); amount matching; more generated searches |
| Sprint 5 (done) | Any Windows PC: hardware profile, model tiers, `lsd setup` and `lsd hardware`, battery pause, log rotation |
| Sprint 6 (done) | Installer for everyone: bundled Node, Python and OCR; the popup starts and restarts the daemon; first-run setup and folder choice in the window; releases from tags |
| Next | Grow the hand-written test set; see the results in [DECISIONS.md](DECISIONS.md) |

## Development model

All development, model runs and measurements happen on the one Windows PC ([SETUP.md](SETUP.md)).
CI runs the tests on Windows and macOS on every push and builds the popup installer. Reports, the
test set and the config stay on the PC; only decisions written up in general terms are committed.
