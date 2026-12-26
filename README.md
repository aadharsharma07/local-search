<div align="center">

<img src="ui/src-tauri/icons/128x128.png" width="96" alt="local-search icon">

# local-search

**Can't remember what the file was called? Search harder.**<br>
Describe it however you remember it, and AI running on your own PC works out which file you mean.

[![Release](https://img.shields.io/github/v/release/aadharsharma07/local-search?label=release&color=2f5fd0)](https://github.com/aadharsharma07/local-search/releases/latest)
[![CI](https://github.com/aadharsharma07/local-search/actions/workflows/ci.yml/badge.svg)](https://github.com/aadharsharma07/local-search/actions/workflows/ci.yml)
[![Installer](https://github.com/aadharsharma07/local-search/actions/workflows/ui-build.yml/badge.svg)](https://github.com/aadharsharma07/local-search/actions/workflows/ui-build.yml)
![Windows 10 and 11](https://img.shields.io/badge/Windows-10%20%7C%2011-2f5fd0)
[![MIT licence](https://img.shields.io/badge/licence-MIT-2f5fd0)](LICENSE)

### [⬇ Download for Windows](https://github.com/aadharsharma07/local-search/releases/latest)

[Search harder](#search-harder) · [Benchmarks](#benchmarks) · [Features](#features) · [Install](#install) · [Shortcuts](#shortcuts) · [How it works](#how-it-works) · [FAQ](#faq) · [Build from source](#build-from-source)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/harder-dark.png">
  <img src="docs/images/harder-light.png" width="760" alt="Search harder finds '2026-02-11 sync.md' for 'meeting where we agreed to get rid of the old import tool'">
</picture>

<sub>The note only says "decided to drop the legacy importer". Search harder still puts it first. (All files shown are made up.)</sub>

</div>

## Search harder

You rarely remember a file's name, or how it was worded. You remember roughly what it was about. Type
that, and results appear as you type. If the right file isn't at the top, press
<kbd>Shift</kbd>+<kbd>Enter</kbd>.

**Search harder** then does what you would do yourself, in about a second:

1. **Rephrases your search.** A small language model thinks of other ways the file might put it.
2. **Searches again** with each version, and combines the results.
3. **Reads the best matches** with a second model, and puts the one that really answers you first.

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/plain-dark.png">
        <img src="docs/images/plain-light.png" alt="Normal search puts the right note third">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/harder-dark.png">
        <img src="docs/images/harder-light.png" alt="Search harder puts the right note first">
      </picture>
    </td>
  </tr>
  <tr>
    <td align="center"><b>Normal search:</b> the right note is third</td>
    <td align="center"><b>Search harder:</b> it's first</td>
  </tr>
</table>

It all happens on your PC: no account, no cloud and no subscription. The models load when you first use
it, which takes a few seconds, and free their memory after ten idle minutes. It needs 16 GB of RAM, or a
GPU with 3 GB of memory or more ([details](#requirements)).

## Benchmarks

**Half-remembered searches.** 30 vague descriptions that avoid the file's own words, such as *"papers I
signed promising to keep company secrets"* for a non-disclosure agreement:

| | Right file first | In the top five | Typical time |
|---|---|---|---|
| Keywords only | 23% | 43% | 1 ms |
| local-search | 70% | 87% | 17 ms |
| **local-search + Search harder** | **90%** | **97%** | 1.0 s |

**Straightforward searches.** 32 searches like *"water bill from april"*:

| | Right file first | In the top five | Typical time |
|---|---|---|---|
| Keywords only | 72% | 75% | 1 ms |
| local-search | **91%** | 94% | 20 ms |
| local-search + Search harder | 84% | **100%** | 1.0 s |

So normal search is the better first try when you know what you're looking for. Search harder is for when
you don't, which is why it's one key away and not always on.

**Typical time by PC:**

| | GPU | No GPU |
|---|---|---|
| Normal search | 20 ms | 42 ms |
| Search harder | 1.0 s | 3.8 s |

<sub>Measured on one desktop PC with 87 invented files, so treat these as a guide. "Keywords only" is this
app's own keyword search with the AI turned off, not Windows Search. The files and searches are in
[`fixtures/stress`](fixtures/stress/generate.py), and the method is in
[docs/DECISIONS.md](docs/DECISIONS.md#benchmark-vague-searches).</sub>

## Features

- 🧭 **Search harder.** One key press for when you only half remember the file.
- 🔎 **Search by meaning.** Describe the file in plain words. Exact names, words and codes work too.
- 🖼️ **Reads pictures and scans.** Finds text inside screenshots, photos and scanned PDFs.
- 👀 **Shows a preview.** Results show a small picture of each photo and PDF, so you can spot the right one.
- 📅 **Understands dates and amounts.** "Last spring", "three years ago" and "$84.12" all count.
- ⚡ **Instant.** Press <kbd>Alt</kbd>+<kbd>Space</kbd> anywhere and results appear as you type.
- 🔒 **Private.** The AI models run on your PC. There is no telemetry.
- 🧠 **Learns from you.** Files you open move up in similar searches later. That stays on your PC too.
- 🚫 **You choose what it reads.** Pick the folders, and list file types, names or folders to never search.
- 🎮 **Stays out of the way.** Indexing pauses while you play games or run on battery.
- 💻 **Fits your computer.** Picks models to suit your GPU and memory, and works without a GPU.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/search-dark.png">
    <img src="docs/images/search-light.png" width="600" alt="A flight booking found by the text inside a screenshot">
  </picture><br>
  <sub>A flight booking, found by the text inside a screenshot.</sub>
</p>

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
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | **Search harder** |
| <kbd>↑</kbd> <kbd>↓</kbd> | Move through the results |
| <kbd>Enter</kbd> | Open the file |
| <kbd>Ctrl</kbd>+<kbd>Enter</kbd> | Show it in its folder |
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
  R == "Shift+Enter" ==> H[Search harder<br>rephrase, search again,<br>re-read the best matches]
  H ==> B[Best match first]
```

1. **Reading.** A background worker extracts the text of each file. Scans and pictures go through
   Windows' own text recognition, with RapidOCR as the fallback.
2. **Indexing.** Text goes into one SQLite file, stored both as words (FTS5) and as meaning (vectors
   from EmbeddingGemma, in sqlite-vec).
3. **Searching.** Your words are matched by keyword, meaning and file name at once, and the lists are
   merged. Dates, amounts and file types you mention move matching files up.
4. **Searching harder.** A 1.7B model writes other phrasings of your search. Their results are merged with
   the original's, which counts double, and a 0.6B Qwen3 reranker reorders the top five.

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
