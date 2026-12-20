# local-search

A private, on-device replacement for Windows Search: ask in plain words, get the file back in under
a second. Nothing leaves the PC. Personal project; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

**Status: Sprint 4 done.** Built: index schema, extraction worker, field kit, query planner and
hybrid search, `lsd serve` (localhost API, background indexing), the search popup, learning from
which results you open, spelling variants, and receipt fields plus a category tree from a
background job. Commands: `pnpm lsd index | search | bench | serve | organize | why | testset
suggest | startup`. Decisions and results: [docs/DECISIONS.md](docs/DECISIONS.md).

## Layout

| Path | What |
|---|---|
| `packages/daemon` | Node/TypeScript daemon: schema, ingest pipeline, hybrid search, `lsd` CLI. |
| `packages/fieldkit` | Measurements: census and spikes S1–S7. |
| `worker` | Python extraction worker (PDF, docx, text, OCR). |
| `fixtures` | Synthetic corpus, retrieval queries, Laya facet labels, and the stress-set generator. All invented. |
| `reports` | Field kit and bench reports. Gitignored: they describe the PC and never leave it. |
| `ui` | Search popup: Tauri window on a global hotkey. See [ui/README.md](ui/README.md). |

## Develop

Development, models and measurements all happen on one Windows PC. Setup, daily use, the private
test set and benchmarking: [docs/SETUP.md](docs/SETUP.md).

```powershell
pnpm install
pnpm typecheck; pnpm test
cd worker; .venv\Scripts\python -m pytest -q
```

CI runs the tests on Windows and macOS on every push and builds the popup installer.

Never commit reports, the test set, the config or anything describing the PC's files; commit
messages and docs give aggregate numbers only.
