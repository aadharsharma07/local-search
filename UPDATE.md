# Update from the PC: Visit 2 done (Sprint 3 on Windows)

Read this on the Mac before picking the project back up. Details and reasons are in
[docs/DECISIONS.md](docs/DECISIONS.md); the schedule is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
The Visit 1 / Sprint 2 notes further down still apply.

## Visit 2 (2026-12-20)

Aggregate numbers only. Reports, the test set and config stay on the PC.

### What ran on Windows

| Area | Result |
|---|---|
| Schema v2 upgrade on the real index | Worked in place; bench unchanged by it. |
| `lsd startup install` | Worked. VBScript still runs on this Windows build; the daemon was listening ~4 s after the Startup script ran (run by hand, not via a real sign-out). Note: `daemon.log` is held open by `cmd` while it appends, so .NET `ReadAllText` can't open it; `Get-Content`/`tail` can. |
| Popup installer + Alt+Space | Worked once the installer was actually run (unsigned: More info → Run anyway). Alt+Space did not clash with anything here. |
| Thumbnails, Enter, Ctrl+Enter | All worked. |
| Feedback | `open` and `open_folder` both recorded. 3 opens in total this visit. |
| Search harder (Shift+Enter, real models) | Works, popup shows progress. Through the API: first call **12.4 s** (loads reranker + expander), then **1.0–1.2 s**; a normal search was 67 ms. |
| GPU pause | **Not observed.** The game used only ran in a browser (3D engine under 6%, threshold 30%), so there was nothing to pause for. The daemon's own embedding showed up on the *compute* engine and was correctly ignored. Still to verify with a native GPU-heavy game. |

### What broke and was fixed

- **Windows OCR reads nothing from sideways text** (e.g. a card photographed sideways with no EXIF
  orientation): `a5f9f05`. When the upright pass yields fewer than 3 real words, it retries turned
  90° and 270° and keeps the best reading. Windows-only test added. Extractor 0.3.0, so the daemon
  re-extracted the index in the background (a few minutes).

Also added: `40f2423`, a generated stress-test corpus (`fixtures/stress/generate.py`), see below.

### Benchmarks

| Set | Queries | recall@5 | MRR | p50 | p95 |
|---|---|---|---|---|---|
| Hand-written, before (after the schema upgrade) | 8 | 87.5% | 0.635 | 42 ms | 462 ms (cold first query) |
| Hand-written, after the OCR fix | 8 | 100% | 0.677 | 42 ms | 68 ms |
| Generated stress set (invented files) | 20 (9 images) | 100% | 0.975 | 20 ms | 39 ms |

- **The hand-written set did not grow** (still 8; 0 added from opens). A generated set was used
  instead. It was written together with its files, so it flatters the search: it shows the
  mechanics work on Windows (OCR, metadata-only images, date look-alikes, download origin, skipped
  program/game/code folders), not real-world recall.
- **With vs without feedback** (hand-written line): identical, 100% / 0.677. Only 3 opens, none for
  a test search, so there is no signal yet.

### Causes of misses (general terms)

- The image-only miss: **OCR found no text because the photo was sideways** (fixed), and **the
  document's spelling differs from the search's** (British/Canadian vs American), which keyword
  matching can't bridge; the vector list alone now gets it into the top 5, not to the top.
- Lower ranks (not misses): several near-identical files fall in the same date window, and one
  screenshot ranks behind a similar screenshot.
- In the generated set, an image with no text, no metadata and a meaningless name landed at #2
  only by chance (vector distance at noise level in a tiny corpus). On a real index it is unfindable.

### Recommendations for Sprint 4

1. **Grow the hand-written test set first** (25+, at least 5 for images). Eight searches can't
   distinguish the options below; tune nothing else against the generated set.
2. **Spelling variants:** a small, model-free British/Canadian ↔ American map in query terms
   (centre/center, colour/color, cheque/check, cancelled/canceled, organise/organize, …). Cheap and
   general.
3. **Images beyond metadata: hold.** The one real image miss was OCR orientation, now fixed. Decide
   on a captioning or image-embedding model only if the larger set shows misses on photos with no
   text, since it costs GPU time and index size.
4. **Category tree and receipt fields: defer.** No miss so far came from missing categories or
   amounts/vendors. Revisit when the larger set has searches that need them.
5. **Feedback weight: keep as is.** There is no signal yet; measure at Visit 3 after real use.
6. **Search harder: keep.** It works and costs ~1 s once warm. The 12 s cold load is the cost; the
   popup already shows progress. Whether it finds anything plain search misses is not measured
   yet: on the 8 searches plain search already finds everything.
7. **GPU pause:** verify with a native game at Visit 3.

### Left running

The daemon (Startup script) and the popup are running, so opens build up for Visit 3.

## Running the generated stress set

```sh
worker/.venv/bin/python fixtures/stress/generate.py ~/.local-search/stress     # Windows: worker\.venv\Scripts\python
pnpm lsd index --db ~/.local-search/stress/stress.sqlite --roots ~/.local-search/stress/files
pnpm lsd bench --db ~/.local-search/stress/stress.sqlite --testset ~/.local-search/stress/queries.json
```

Model-free on the Mac with `--embedder hash` on both commands.

## Catch up on the Mac

```sh
git pull
pnpm install                 # the daemon gained one dependency (yaml)
pnpm typecheck && pnpm test  # model-free; heavy tests still run only in CI or with LS_HEAVY_TESTS=1
(cd worker && .venv/bin/python -m pytest -q)
```

No worker reinstall is needed (editable install). Field kit reports are now gitignored and stay on
the PC, so `reports/` on the Mac only has its README.

## What Visit 1 decided

- **Facets:** model-free rules plus the query vector. Laya is out of the daemon (less accurate,
  far too slow, its GPU path failed); it stays in the field kit for re-tests.
- **OCR:** Windows OCR first, RapidOCR as fallback (already the worker's order).
- **Images without text:** indexed by metadata stored in the file (format, size, EXIF date and
  camera, description, Windows title/keywords, PNG text). No captioning model.
- **Code files:** not indexed in v1. Program, game and code-project folders are skipped entirely.
- **Embedder:** embeddinggemma stays (the bigger model wasn't worth being several times slower).
- **Reranking and query expansion:** built, but off by default (config switches).
- **Everything integration:** dropped.

## What Sprint 2 built

| Area | Where | What |
|---|---|---|
| Query terms | `packages/daemon/src/shared/text.ts` | Stemmed, filler-word-free terms weighted by rarity in the index; file names split into parts. |
| Planner | `packages/daemon/src/planner/index.ts` | Time windows (dates, seasons, bare years, "or a little earlier"), recency, type, screenshot, origin. |
| Ranking | `packages/daemon/src/search/index.ts` | `rankGroups()` fuses lists, then plan boosts (nothing filtered); optional expansion and rerank on top. Ties in name matches share a rank. |
| Re-extraction | `packages/daemon/src/ingest/index.ts` | Text from an older extractor version is re-extracted automatically. |
| Config | `~/.local-search/config.yaml` | `roots`, extra `excludeDirs`, `rerank`, `expand`, `port`. Optional; defaults work. |
| Daemon | `packages/daemon/src/serve.ts` | `lsd serve`: resident embedder, localhost API, background indexing (low priority, pauses while the GPU is busy, watches for file changes, hourly rescan). |

The bench on the PC improved a lot over the Visit 1 baseline and now beats the qmd baseline, at a
few tens of milliseconds per search. The test set is small and the fixes were diagnosed on it, so
treat that as optimistic.

## The daemon API (as of Sprint 3)

`lsd serve` listens on 127.0.0.1, port 7337 by default. The token is in `~/.local-search/token`,
sent as `Authorization: Bearer <token>`. The popup (`ui/`) is its only client.

- `GET /search?q=<text>&n=<1-50>&log=0|1&deep=0|1` → `{ q, ms, queryId, deep, hits: [{ paths, files, score, snippet, page, trace }] }`.
  `files` holds each path's id, name, folder, kind, date and size. Searches are logged only with
  `log=1` (the popup sends that once you stop typing or open a result), and then `queryId` is set.
  `deep=1` is search harder: query expansion and rerank for this search, models loaded on demand.
- `POST /feedback` `{ queryId, fileId, action: "open" | "open_folder" | "none", rank }` → `204`.
  Opens for similar past searches boost those files a little (`trace.opened`).
- `GET /status` → `{ files: { indexed, queued, … }, indexer: "idle" | "scanning" | "indexing" | "paused" | "off", deep }`
- `GET /config` → `{ roots, hotkey }`
- `POST /reindex` → `202`

On the Mac, run it without models against the fixtures only (otherwise it indexes the Mac's own
user folders):

```sh
mkdir -p ~/.local-search
printf 'roots:\n  - %s/fixtures/corpus\n' "$PWD" > ~/.local-search/config.yaml
pnpm lsd serve --embedder hash
```

## Open items (for Visit 3)

- Grow the private test set to 25+ hand-written searches (at least 5 for images); it is still 8.
- Watch the GPU-busy pause with a native GPU-heavy game (Visit 2 only had a browser game).
- Confirm the daemon starts at a real sign-in (Visit 2 ran the Startup script by hand).
- Bench with vs without feedback after real use, and whether search harder finds anything plain
  search misses.
- Spelling variants in query terms (recommendation 2 above).
- The field kit's own default roots and the daemon's config are separate files (`fieldkit.yaml`
  in the repo root, gitignored; `~/.local-search/config.yaml`).
