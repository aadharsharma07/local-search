# local-search

A private, on-device replacement for Windows Search: ask in plain words, get the file back in under
a second. Nothing leaves the PC. Personal project; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

**Status: Sprint 5 done.** Built: index schema, extraction worker, field kit, query planner and
hybrid search, `lsd serve` (localhost API, background indexing), the search popup, learning from
which results you open, spelling variants, receipt fields plus a category tree from a
background job, and `lsd setup`, which picks models to suit the PC it runs on. Commands: `pnpm lsd
setup | hardware | index | search | bench | serve | organize | why | testset | startup`. Decisions
and results: [docs/DECISIONS.md](docs/DECISIONS.md).

## Requirements

Any Windows 10 or 11 PC with 8 GB of RAM or more. A GPU is optional: NVIDIA (CUDA), AMD or Intel
(Vulkan), integrated graphics, or none. `pnpm lsd setup` checks the install and reads the GPU and
RAM. It then picks one of four model tiers, downloads that tier's models (0.3–4.5 GB) and starts the
daemon at logon:

| Tier | For | Background organizer | Search harder |
|---|---|---|---|
| `gpu-large` | 6 GB+ of GPU memory | Qwen3-4B | yes |
| `gpu-small` | 3–6 GB, or integrated graphics with 16 GB of RAM | Qwen3-1.7B | yes |
| `cpu` | no usable GPU, 16 GB of RAM | Qwen3-1.7B, slow | yes, slower |
| `minimal` | under 16 GB of RAM | off | off |

Search itself uses the same small embedder in every tier. Install steps: [docs/SETUP.md](docs/SETUP.md).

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

Setup, daily use, the private test set and benchmarking: [docs/SETUP.md](docs/SETUP.md).

```powershell
pnpm install
pnpm typecheck; pnpm test
cd worker; .venv\Scripts\python -m pytest -q
```

CI runs the tests on Windows and macOS on every push and builds the popup installer.

Never commit reports, the test set, the config or anything describing the PC's files; commit
messages and docs give aggregate numbers only.
