# Developer setup and measuring (any Windows PC)

**Only want to use it? Install the app instead: see the [README](../README.md#install).** This page is
for running from the repo, changing the code and measuring quality.

These steps work on any Windows 10/11 PC, with or without a GPU. `pnpm lsd setup` adapts the models
to the machine. Nothing about a PC or its files goes into the repo: reports, the private test set,
the config and the S5 review file stay local (`reports/` is gitignored). Only decisions written up
in general terms are committed ([DECISIONS.md](DECISIONS.md)).

## 1. One-time setup

Install, if missing:

- **Git**: https://git-scm.com/download/win
- **Node.js 24 LTS**: https://nodejs.org (the installer adds `corepack`)
- **Python 3.12**: from https://python.org (tick "Add python.exe to PATH"), or with `uv`:
  `uv python install 3.12`, then `uv venv --python 3.12 worker\.venv` below.
- **Visual Studio 2022 Build Tools** with the C++ workload *and* the ClangCL toolset.
  `better-sqlite3` 13 ships no Windows prebuilts, so `pnpm install` compiles it, and Node 24
  native builds use ClangCL. Without ClangCL the build fails with `MSB8020 ... ClangCL`.

  ```powershell
  winget install --id Microsoft.VisualStudio.2022.BuildTools -e --override "--wait --passive --norestart --add Microsoft.VisualStudio.Workload.VCTools --add Microsoft.VisualStudio.Component.VC.Llvm.Clang --add Microsoft.VisualStudio.Component.VC.Llvm.ClangToolset --includeRecommended"
  ```

Clone outside OneDrive (for example `$HOME\projects`): OneDrive would otherwise sync
`node_modules`, the venv and every model download.

```powershell
corepack enable
cd $HOME\projects
git clone https://github.com/aadharsharma07/local-search.git
cd local-search
pnpm install
py -3.12 -m venv worker\.venv
worker\.venv\Scripts\python -m pip install --upgrade pip
worker\.venv\Scripts\python -m pip install -e "worker[ocr,windows,dev]"
```

Then run setup. It is safe to run again at any time:

```powershell
pnpm lsd setup
```

1. **Install check:** Node, SQLite (better-sqlite3 and sqlite-vec), the Python worker and OCR.
   Anything broken is marked ✗ with the command that fixes it.
2. **Hardware and tier:** reads the GPU and RAM through llama.cpp, then picks a tier (table in the
   [README](../README.md#requirements)). It checks llama.cpp's own estimate of whether the 4B
   organizer fits on the GPU, and writes `models.tier` into `config.yaml`.
3. **Models:** shows what is missing and its size, then downloads it from Hugging Face to
   `%USERPROFILE%\.local-search\models`.
4. **Folders:** lists the folders it will index.
5. **Start at logon:** installs the hidden startup script.

`--yes` answers yes to every question. `--tier <name>` forces a tier, and `--tier auto` picks again
(for example after a GPU change). `pnpm lsd hardware` shows what was detected without changing
anything. Any command accepts `--tier` for one run, which is how the tiers are compared on one PC.

**Troubleshooting**

- *SQLite ✗ after `pnpm install`:* the Build Tools or the ClangCL toolset are missing (see above).
  Install them, run `pnpm install` again, then run setup again.
- *OCR ! "Windows OCR unavailable":* Settings → Time & language → Language & region. Add or update a
  language so it lists "Optical character recognition". Until then RapidOCR is used, which is
  slower.
- *GPU not used:* `pnpm lsd hardware` shows the reason. Up-to-date GPU drivers provide Vulkan; NVIDIA
  cards use CUDA when it is available. Without a GPU the `cpu` or `minimal` tier still searches at
  full quality. Only the background organizer and "search harder" are slower or off.
- *Laptop:* background work pauses on battery (`pauseOnBattery: false` turns this off) and while
  games use the GPU (`gpuBusyPercent`, default 30).

## 2. Develop and test

```powershell
pnpm typecheck; pnpm test
cd worker; .venv\Scripts\python -m pytest -q; cd ..
$env:LS_HEAVY_TESTS = "1"; pnpm --filter @local-search/daemon test   # OCR and pipeline tests
```

`--embedder hash` runs any `lsd` command without a model (keyword-level only). Regenerate the
committed fixtures with `worker\.venv\Scripts\python fixtures\generate.py`.

## 3. Run it day to day

```powershell
pnpm lsd startup install      # start the daemon hidden at logon (lsd setup does this too)
```

The daemon logs to `%USERPROFILE%\.local-search\daemon.log` (`Get-Content -Tail 20` reads it while
it runs). Past 5 MB it is moved to `daemon.log.old` at the next logon. `pnpm lsd startup remove`
undoes the startup script. `/status` on the API reports the tier, any pause (GPU or battery) and the
indexing progress.

**Popup:** install the app (see the [README](../README.md#install)). If a daemon from the repo is
already running, the app uses that one instead of its own; the first time the app runs its own
daemon it removes the startup script. The installer isn't signed, so Windows shows "Windows protected your PC": **More info → Run anyway**. Alt+Space opens
it; if that clashes with another app, set `hotkey:` (for example `Ctrl+Alt+Space`) in
`%USERPROFILE%\.local-search\config.yaml`, restart the daemon, and restart the popup from the Start
menu. Enter opens a result, Ctrl+Enter shows it in Explorer, Shift+Enter searches harder.

**Config** (`%USERPROFILE%\.local-search\config.yaml`, optional): `roots` (default: Documents,
Downloads, Desktop and Pictures, wherever Windows put them), extra `excludeDirs` (never
searched: names, `*` patterns, types like `.log`, full paths), `allow` (built-in entries to drop), `rerank`,
`expand`, `deepSearch`, `hotkey`, `port`, `models` (`tier`: auto, gpu-large, gpu-small, cpu or
minimal; `organizer`: a GGUF URI, or `off`), `gpuBusyPercent`, `pauseOnBattery`. Program, game and
code-project folders are skipped automatically.

## 4. The private test set

```powershell
pnpm fieldkit testset init                       # first time only
notepad $HOME\.local-search\testset.json
pnpm fieldkit testset check                      # must say "Ready"
```

Write searches you would really type, each with the file(s) that should come back, by hand and
without looking through the folders first (that biases the benchmark). Mix them:

- a few where you remember part of the file name,
- several described only by meaning ("my lease", "the chair receipt"),
- a few with time ("last summer"), a few for screenshots or scanned documents,
- at least five for images.

Paths can be absolute or relative to `root`. Optional fields: `"needs": "ocr"` or `"captions"`,
and a `facets` label for the S4/S4b spikes:

```json
{ "q": "the lease for my old apartment", "expected": ["Documents\\lease.pdf"],
  "facets": { "time": false, "origin": false, "type": "document", "content": "housing" } }
```

`type` is one of document, image, code, text, unspecified. `content` is one of finance, taxes,
housing, work, school, travel, code, art, recipes, health, personal.

`pnpm lsd testset suggest` turns results you opened from the popup into entries (asks for each);
they are marked as made from opens and reported apart from hand-written ones.

`pnpm lsd testset generate [-n 20] [--review]` has the local 4B model write searches for sampled
files, the way a person would half-remember them (searches that copy the file's name or opening
words are rewritten or dropped). They are marked as generated and get their own line in the bench:
useful for coverage and catching regressions, but they grade the system with its own kind of model,
so the quality bar is judged on hand-written searches and searches made from opens only. With
`--review`, rewriting a search in your own words makes it a hand-written entry.

## 5. Measure

```powershell
pnpm lsd index                     # bring the index up to date (the daemon does this too)
pnpm lsd bench                     # recall@5, MRR, latency on the test set
pnpm lsd bench --with-feedback     # judge only the "Written by hand" line
pnpm lsd bench --deep              # search harder on every search, against plain search
pnpm lsd why "<search>" "<file>"   # why a file did or didn't come back
pnpm lsd organize [--clusters]     # receipt fields and categories now (the daemon also runs it)
```

Reports go to `reports\` (gitignored). Back up `%USERPROFILE%\.local-search\index.sqlite` before
pulling a change that upgrades the schema.

**Generated stress set** (invented files, own index; checks mechanics, not real-world recall):

```powershell
worker\.venv\Scripts\python fixtures\stress\generate.py $HOME\.local-search\stress
pnpm lsd index --db $HOME\.local-search\stress\stress.sqlite --roots $HOME\.local-search\stress\files
pnpm lsd bench --db $HOME\.local-search\stress\stress.sqlite --testset $HOME\.local-search\stress\queries.json
```

**Field kit spikes** (model downloads on first run, ~6 GB plus 1.7 GB for Laya and ~2 GB for qmd):

```powershell
pnpm fieldkit run               # all spikes, one child process each
pnpm fieldkit s2                # one spike; --skip s6 to leave one out
```

By default the field kit scans the same four folders; `fieldkit.example.yaml` shows how to override
them in a gitignored `fieldkit.yaml`.

| Spike | Measures | Pass if | Decides |
|---|---|---|---|
| census | File counts, types, sizes, cloud-only files, download origins | info | Storage approach |
| s1 | Native libraries and the Python worker load | all load | Whether the stack works on Windows |
| s5 | Usable text from a sample of real files, per OCR engine; index size estimate | ≥90% usable | Default OCR engine |
| s2 | Embedding speed, first-index time, query embed and rerank latency on the GPU | first index ≤12 h, query embed ≤50 ms, rerank 10 snippets ≤400 ms | GPU settings, rerank size |
| s3 | recall@5 and MRR for three embedding models vs BM25 | info | Which embedding model |
| s4 | Laya facet accuracy and latency on CPU and DirectML | ≥85%, p50 ≤250 ms | Whether Laya runs per query |
| s4b | Rules + query-vector facet accuracy (near-zero extra cost) | ≥85% | The cheap alternative to Laya |
| s7 | Text generation speed for the 1.7B expansion model and a 4B general model | info | Expansion per query or only on weak results |
| s6 | qmd on the same files and queries | info | The baseline to beat |
| bench | recall@5, MRR and latency of our own index on your queries | info | Our starting point vs qmd |

Embedding, reranking and generation cost about 2 × model parameters × tokens, so this GPU does
tens of chunks per second, not hundreds: models stay off the per-query path unless the numbers say
they fit.
