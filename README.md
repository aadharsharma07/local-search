<div align="center">

<img src="ui/src-tauri/icons/128x128.png" width="96" alt="local-search icon">

# local-search

**Find any file on your PC by describing it.**<br>
Private AI search for Windows that runs entirely on your own computer.

[![Release](https://img.shields.io/github/v/release/aadharsharma07/local-search?label=release&color=2f5fd0)](https://github.com/aadharsharma07/local-search/releases/latest)
[![CI](https://github.com/aadharsharma07/local-search/actions/workflows/ci.yml/badge.svg)](https://github.com/aadharsharma07/local-search/actions/workflows/ci.yml)
[![Installer](https://github.com/aadharsharma07/local-search/actions/workflows/ui-build.yml/badge.svg)](https://github.com/aadharsharma07/local-search/actions/workflows/ui-build.yml)
![Windows 10 and 11](https://img.shields.io/badge/Windows-10%20%7C%2011-2f5fd0)
[![MIT licence](https://img.shields.io/badge/licence-MIT-2f5fd0)](LICENSE)

### [⬇ Download for Windows](https://github.com/aadharsharma07/local-search/releases/latest)

[Features](#features) · [Install](#install) · [Shortcuts](#shortcuts) · [How it works](#how-it-works) · [FAQ](#faq) · [Build from source](#build-from-source)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/search-dark.png">
  <img src="docs/images/search-light.png" width="760" alt="Searching for 'flight to vancouver confirmation code' finds a screenshot by the text inside it">
</picture>

<sub>The booking is a screenshot with a meaningless name. It was found by the text inside the picture. (Sample files.)</sub>

</div>

## Why

You remember what a file was about, not what it was called or exactly how it was worded.
local-search reads your documents, scans and screenshots, then finds them from the way you would
describe them:

- *what was my rent at the old apartment*
- *dentist receipt last spring*
- *how much was my electricity bill in January 2024*

No account, no cloud and no subscription. Your files never leave your PC.

## Features

- 🔎 **Search by meaning.** Describe the file in plain words. Exact names, words and codes work too.
- 🖼️ **Reads pictures and scans.** Finds text inside screenshots, photos and scanned PDFs.
- 📅 **Understands dates and amounts.** "Last spring", "three years ago" and "$84.12" all count.
- ⚡ **Instant.** Press <kbd>Alt</kbd>+<kbd>Space</kbd> anywhere and results appear as you type.
- 🔒 **Private.** The AI models run on your PC. There is no telemetry.
- 🧠 **Learns from you.** Files you open move up in similar searches later. That stays on your PC too.
- 🚫 **You choose what it reads.** Pick the folders, and list file types, names or folders to never search.
- 🎮 **Stays out of the way.** Indexing pauses while you play games or run on battery.
- 💻 **Fits your computer.** Picks models to suit your GPU and memory, and works without a GPU.

**File types:** PDF, Word (`.docx`), images (`.png`, `.jpg`, `.webp`, `.bmp`, `.tif`, `.gif`) and text
(`.txt`, `.md`, `.csv`, `.json`, `.log` and similar).

## Install

1. **Download** `local-search-setup.exe` from the
   [latest release](https://github.com/aadharsharma07/local-search/releases/latest) and open it.
2. **Choose your folders.** Keep the suggested ones, drag folders in, or paste a path.
3. **Click Get started.** It downloads a small search model once (about 330 MB). You can start
   searching after that, while your files are still being read.

Then press <kbd>Alt</kbd>+<kbd>Space</kbd> at any time. It starts with Windows and there is nothing
else to set up.

> [!NOTE]
> The installer isn't signed yet, so Windows may say "Windows protected your PC". Click
> **More info**, then **Run anyway**.

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/folders-dark.png">
        <img src="docs/images/folders-light.png" alt="Choosing which folders to search">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/never-search-dark.png">
        <img src="docs/images/never-search-light.png" alt="Listing file types, names and folders to never search">
      </picture>
    </td>
  </tr>
  <tr>
    <td align="center"><b>Search in:</b> the folders it reads</td>
    <td align="center"><b>Never search:</b> what it always leaves out</td>
  </tr>
</table>

To change either list later, click **Folders…** in the search window.

## Requirements

| | |
|---|---|
| **Windows** | 10 or 11, 64-bit |
| **Memory** | 8 GB or more |
| **Disk** | 1 to 6 GB free, depending on the models |
| **GPU** | Optional. Recent NVIDIA, AMD and Intel ones are used if present |

The app checks your PC and picks a tier by itself. Basic search uses the same model in every tier,
so a slower PC still gets the same results. The larger models are extras that download in the
background:

| Tier | Your PC | Sorts receipts and topics | Search harder |
|---|---|---|---|
| `gpu-large` | 6 GB or more of GPU memory | Qwen3-4B | yes |
| `gpu-small` | 3 to 6 GB, or integrated graphics with 16 GB of RAM | Qwen3-1.7B | yes |
| `cpu` | no usable GPU, 16 GB of RAM | Qwen3-1.7B, slow | yes, slower |
| `minimal` | under 16 GB of RAM | basic categories only | off |

## Shortcuts

| Key | What it does |
|---|---|
| <kbd>Alt</kbd>+<kbd>Space</kbd> | Open or close the search window |
| <kbd>↑</kbd> <kbd>↓</kbd> | Move through the results |
| <kbd>Enter</kbd> | Open the file |
| <kbd>Ctrl</kbd>+<kbd>Enter</kbd> | Show it in its folder |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | Search harder: slower and more thorough |
| <kbd>Ctrl</kbd>+<kbd>C</kbd> | Copy the file's path |
| <kbd>Esc</kbd> | Close |

## How it works

```mermaid
flowchart LR
  F[Your folders] --> X[Read text<br>OCR for pictures and scans]
  X --> I[(Index on your PC<br>words + meaning)]
  Q[What you type] --> P[Spot dates, amounts<br>and file types]
  P --> S[Search words, meaning<br>and file names together]
  I --> S
  S --> R[Ranked results]
  R -. files you open .-> S
```

1. **Reading.** A background worker extracts the text of each file. Scans and pictures go through
   Windows' own text recognition, with RapidOCR as the fallback.
2. **Indexing.** Text goes into one SQLite file, stored both as words (FTS5) and as meaning (vectors
   from EmbeddingGemma, in sqlite-vec).
3. **Searching.** Your words are matched by keyword, meaning and file name at once, and the lists are
   merged. Dates, amounts and file types you mention move matching files up.
4. **Searching harder.** <kbd>Shift</kbd>+<kbd>Enter</kbd> also has small language models rephrase your
   search and re-check the best results.

**Speed.** On our invented benchmark files, a typical search took about 20 ms with a GPU and 42 ms
without one, and the right file was in the top five 94% of the time (100% with search harder). That is
one PC and a small test set, so treat it as a guide. The method is in
[docs/DECISIONS.md](docs/DECISIONS.md).

**Built with** [Tauri](https://tauri.app), [Node.js](https://nodejs.org),
[SQLite](https://sqlite.org), [sqlite-vec](https://github.com/asg017/sqlite-vec),
[node-llama-cpp](https://github.com/withcatai/node-llama-cpp),
[PDFium](https://github.com/pypdfium2-team/pypdfium2) and
[RapidOCR](https://github.com/RapidAI/RapidOCR). More detail is in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## FAQ

<details>
<summary><b>Does anything get sent to the internet?</b></summary>

Your files, searches and index never leave your PC. The app goes online only to download its AI models
from Hugging Face. The installer may also fetch Microsoft's WebView2 if your PC doesn't have it.
</details>

<details>
<summary><b>Can it find a photo by what is in it, like "dog on a beach"?</b></summary>

Not yet. It finds pictures by the text in them, their name, folder and date.
</details>

<details>
<summary><b>Why can't it find one of my files?</b></summary>

- It may still be indexing. The bottom of the search window shows the progress.
- The file may be outside your chosen folders, or match something under **Never search**.
- OneDrive files that exist only in the cloud are skipped until they are downloaded to your PC.
- Hidden folders, installed programs and code projects are always skipped.
</details>

<details>
<summary><b>Will it slow my computer down?</b></summary>

The first pass over your files takes the most work, and it runs at low priority. It pauses while
another program is using the GPU heavily and while a laptop is on battery. After that, only new and
changed files are read.
</details>

<details>
<summary><b>Where is my data, and how do I remove it?</b></summary>

Everything is in `.local-search` in your user folder. To remove it all, uninstall local-search from
Windows Settings and tick **Delete the application data**. Your own files are never changed.
</details>

<details>
<summary><b>Is there a Mac or Linux version?</b></summary>

No, only Windows for now.
</details>

## Build from source

You need Node.js 24, Python 3.12 and the Visual Studio Build Tools.
[docs/SETUP.md](docs/SETUP.md) has the full steps. In short:

```powershell
git clone https://github.com/aadharsharma07/local-search.git
cd local-search
corepack enable
pnpm install
py -3.12 -m venv worker\.venv
worker\.venv\Scripts\python -m pip install -e "worker[ocr,windows,dev]"
pnpm lsd setup
```

| Path | What is in it |
|---|---|
| [`packages/daemon`](packages/daemon) | Background service: indexing, search, local API and the `lsd` command |
| [`worker`](worker) | Python worker that reads PDF, Word, text and image files |
| [`ui`](ui) | The search window (Tauri) |
| [`packages/fieldkit`](packages/fieldkit) | Experiments behind the model and OCR choices |
| [`fixtures`](fixtures) | Invented sample files and test searches |
| [`scripts`](scripts) | Builds and checks the installer |
| [`docs`](docs) | Architecture, decisions and developer setup |

## Contributing

Bug reports and ideas are welcome in [Issues](https://github.com/aadharsharma07/local-search/issues).
Please don't attach private files or logs that name them.

For code, run `pnpm typecheck` and `pnpm test` before opening a pull request. Never commit reports, test
sets, your config or anything else that describes the files on your PC.

<details>
<summary>Making a release</summary>

Set `version` in `ui/src-tauri/tauri.conf.json`, then push a matching tag such as `v0.2.0`. GitHub
Actions builds the installer, installs and tests it on a clean Windows machine, then publishes it.
</details>

## Licence

[MIT](LICENSE). The installer includes other open-source software, listed in
`THIRD-PARTY-NOTICES.txt` in the app's `runtime` folder. The AI models are downloaded separately under
their own terms. The search model, EmbeddingGemma, is covered by the
[Gemma Terms of Use](https://ai.google.dev/gemma/terms).
