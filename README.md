# local-search

A private, on-device replacement for Windows Search: ask in plain words, get the file back in under
a second. Nothing leaves the PC. Personal project; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Install

1. Download **local-search-setup.exe** from the
   [latest release](https://github.com/aadharsharma07/local-search/releases/latest) and open it.
   The installer isn't signed yet, so Windows may say "Windows protected your PC": click
   **More info**, then **Run anyway**.
2. Pick the folders to search (keep the suggested ones, drag folders in, or paste their paths) and
   click **Get started**. The first start downloads a small search
   model (about 330 MB). You can search as soon as that is done, while your files are still being
   read.
3. Press **Alt+Space** at any time to search. Type what you remember: "dentist receipt last
   spring", "lease with the pet clause".

There is nothing else to install or configure. It starts with Windows, keeps itself running, and
pauses while you play games or run on battery. **Folders…** in the search window changes what is
searched, and its **Never search** tab leaves out file types, names, folders or single files. Uninstall it from Windows Settings; tick "Delete the application data" there to remove the
index and models too.

It searches PDF, Word (.docx), text and image files, including text inside photos and scans.

## Requirements

Windows 10 or 11 (64-bit) with 8 GB of RAM or more, and 1 to 6 GB of free disk space. A GPU is
optional: any recent NVIDIA, AMD or Intel one is used if present. The app reads the GPU and RAM and
picks the models that suit them. The larger optional ones download in the background:

| Tier | For | Background organizer | Search harder |
|---|---|---|---|
| `gpu-large` | 6 GB+ of GPU memory | Qwen3-4B | yes |
| `gpu-small` | 3–6 GB, or integrated graphics with 16 GB of RAM | Qwen3-1.7B | yes |
| `cpu` | no usable GPU, 16 GB of RAM | Qwen3-1.7B, slow | yes, slower |
| `minimal` | under 16 GB of RAM | off | off |

Search itself uses the same small embedder in every tier.

## How it is built

Index schema, extraction worker, query planner and hybrid search, a localhost daemon with background
indexing, the search popup, learning from which results you open, receipt fields and a category
tree. Decisions and results: [docs/DECISIONS.md](docs/DECISIONS.md).

## Layout

| Path | What |
|---|---|
| `packages/daemon` | Node/TypeScript daemon: schema, ingest pipeline, hybrid search, `lsd` CLI. |
| `packages/fieldkit` | Measurements: census and spikes S1–S7. |
| `worker` | Python extraction worker (PDF, docx, text, OCR). |
| `fixtures` | Synthetic corpus, retrieval queries, Laya facet labels, and the stress-set generator. All invented. |
| `reports` | Field kit and bench reports. Gitignored: they describe the PC and never leave it. |
| `ui` | Search popup: Tauri window on a global hotkey; starts the daemon. See [ui/README.md](ui/README.md). |
| `scripts` | Builds and checks the self-contained runtime inside the installer. |

## Develop

Developer setup from the repo, the private test set and benchmarking: [docs/SETUP.md](docs/SETUP.md).

```powershell
pnpm install
pnpm typecheck; pnpm test
cd worker; .venv\Scripts\python -m pytest -q
```

CI runs the tests on Windows and macOS on every push, and builds, installs and starts the installer.
To release: set `version` in `ui/src-tauri/tauri.conf.json`, then push a matching tag (`v0.2.0`).

Never commit reports, the test set, the config or anything describing the PC's files; commit
messages and docs give aggregate numbers only.

## Licence

[MIT](LICENSE). The installer also contains other open-source software; its licences are in
`THIRD-PARTY-NOTICES.txt` in the app's `runtime` folder. The AI models are downloaded on first run
under their own terms. The search model, EmbeddingGemma, is under the
[Gemma Terms of Use](https://ai.google.dev/gemma/terms).
