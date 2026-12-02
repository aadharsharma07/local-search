# Update from the PC: Visit 1 done, Sprint 2 done

> Written after Visit 1. Sprint 3 has since been built on the Mac; the API and open items below are
> updated to match. The Visit 2 steps are in [docs/FIELD-VISIT.md](docs/FIELD-VISIT.md).

Read this on the Mac before picking the project back up. Details and reasons are in
[docs/DECISIONS.md](docs/DECISIONS.md); the schedule is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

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

## Open items (for Visit 2)

- One image-only search in the private test set still misses: diagnose it with `lsd why`.
- The GPU-busy pause is unit-tested with a fake probe but hasn't been watched during a game.
- The private test set has 8 searches; Visit 2 grows it to 25 or more written by hand.
- Not yet run on Windows: the daemon at logon, the popup installer and hotkey, thumbnails, the
  schema v2 upgrade on the real index, and search harder with the real models.
- The field kit's own default roots and the daemon's config are separate files (`fieldkit.yaml`
  in the repo root, gitignored; `~/.local-search/config.yaml`).
