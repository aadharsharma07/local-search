# Decisions

What the measurements on the PC settled, and why. Reasons are kept qualitative on purpose: reports
stay on the PC (see [SETUP.md](SETUP.md)), so nothing here describes the machine or its files.

## Visit 1

### 1. Facets come from rules plus the query vector; Laya is dropped from the daemon
Laya was less accurate than rules plus the query vector on every facet, far slower than the
per-query budget on the CPU, and its GPU (DirectML) path failed. It got only a handful of topic
labels right that the rules missed, and when the two disagree there is no way to tell which is
right, so it isn't worth keeping even as a fallback for weak results. Rules plus the query vector
add almost nothing on top of the query embedding the search already computes.

- Sprint 2: build the planner on the S4b approach (`packages/daemon/src/planner/rules.ts` plus the
  vector part of `packages/fieldkit/src/spikes/s4b.ts`). Laya stays in the field kit for re-tests.

### 2. OCR: Windows OCR first, RapidOCR as the fallback
Both engines gave the same quality on sampled files; Windows OCR was much faster on images. This
is already the worker's engine order (`worker/src/lsworker/ocr.py`), so nothing changes.

### 3. Images without readable text are indexed by their metadata
Most images have little or no readable text. Instead of adding a captioning or image-embedding
model, every image gets a metadata page built from what is stored inside the file: format, size
and orientation, EXIF date taken, camera, description, Windows title/subject/keywords/comment,
and PNG text fields (title, description, software). No location. The EXIF date is stored as the
content date for time facets. The file and folder names are matched by the filename retriever,
which now also looks at the parent folder name.

### 4. Code files are not indexed in v1
They are counted by the census but skipped by ingest. Program, game and code-project folders were
already skipped by the walker; loose code files are now skipped too.

### 5. Indexing runs in a simple background queue
A first full index finishes in minutes, not overnight, so the idle-only/overnight design isn't
needed. Sprint 2 builds a background queue that runs at low priority and pauses while the GPU is
busy (games, video).

### 6. Models load once at daemon start and stay loaded
Loading a model takes a long time, while the models use a small share of the GPU's memory. The
daemon (`lsd serve`) loads the embedder at start and keeps it loaded, so no search waits on a load;
the reranker and expander load at start too, but only when switched on (see 8).

### 7. Keep embeddinggemma
On its own, Qwen3-Embedding found more of the test set's files than embeddinggemma, but only as
many as plain keyword search, and it embeds several times slower. In the hybrid search the misses
were not caused by the embedder, so the fast model stays. Revisit if a larger test set shows
misses only the vector list could fix.

### 8. Reranking and query expansion exist but are off
Reranking cost about twice its budget and expansion far more; in the bench every found file was
already first, and no miss was a wording problem. Both are built behind config switches
(`rerank`, `expand` in `~/.local-search/config.yaml`), load their models only when switched on,
and can be benched later without new code. Expansion runs only when the first results are weak.
(Sprint 3: both also run on request as "search harder", see below.)

### 9. Everything integration is dropped
The index is small enough that our own filename matching answers instantly, and Everything is a
separate app to install and keep running.

## Sprint 2 (from the Visit 1 bench)

The bench misses were foundation problems, not model problems:
- **Filler words** ("the", "my", "made") diluted matching. Query words are now weighted by how
  rare they are in the index, file names are split into parts and plurals match. No LLM: it would
  cost about a second per query for a job a small program does.
- **Dates were ignored.** A query planner reads time windows (dates, seasons, bare years, "or a
  little earlier"), recency ("latest", "original"), file type, screenshots and download origin,
  and adjusts the fused ranking. Nothing is filtered out; `lsd search --explain` shows each boost.
- **Ties in name matches** were broken by path length; equal matches now share a rank.
- **Extractor upgrades** now re-extract old text.

Result on the private test set: every in-scope search found in the top five (from half), at a
few tens of milliseconds per query. The rules were diagnosed on that same small set, so the
number is optimistic until more searches are added.

Sprint 2 also added `lsd serve` (models resident, localhost API with a token, background indexing
at low priority that pauses while the GPU is busy) and the daemon config file.

## Sprint 3

- **Search popup** (Tauri, Alt+Space): thumbnails, Enter opens, Ctrl+Enter shows in Explorer,
  Shift+Enter searches harder. Installer built by CI.
- **Learning from opens:** files opened for the same or a similar past search are added as a
  half-weight list in the fusion.
- **Search harder on demand:** expansion and reranking for one search; both models load on first
  use and unload after 10 idle minutes, so they cost no GPU memory until asked for.
- **Tools:** `lsd why` (why a file did or didn't come back), `lsd testset suggest` (test entries
  from opens, marked apart from hand-written ones), `lsd startup` (daemon at logon).

## Visit 2 (Sprint 3 on Windows)

Everything in Sprint 3 ran on Windows: schema v2 upgrade on the real index, the daemon at logon,
the popup installer and hotkey, thumbnails, opening files and folders, recording opens, and search
harder with the real models (first call ~12 s while the models load, then ~1 s; a plain search
stays in tens of milliseconds).

- **Fixed: Windows OCR reads nothing from sideways text** (a document photographed sideways with no
  EXIF orientation). When the upright pass yields fewer than three real words, it retries turned
  90° and 270° and keeps the best reading. This was the cause of the one image-only miss.
- **Bench on the hand-written set:** every search in the top five after the fix (from all but
  one), still only 8 searches. Feedback made no difference yet: only a few opens, none for a test
  search.
- **Generated stress set** (`fixtures/stress/`): invented files with known answers, all found. It
  was written together with its files, so it checks mechanics (OCR, metadata-only images, date
  look-alikes, download origin, skipped folders), not real-world recall.
- **Not yet seen: the GPU pause.** Only a browser game was tried, far below the threshold. The
  daemon's own GPU work was correctly ignored.
- **Remaining causes of weaker results:** a document's spelling differs from the search's
  (British/Canadian vs American), which keyword matching can't bridge; near-identical files in
  the same date window.

### Recommendations for Sprint 4

1. **Grow the hand-written test set first** (25+, at least 5 for images). Eight searches can't
   tell the options below apart; tune nothing against the generated set.
2. **Spelling variants:** a small, model-free British/Canadian ↔ American map in query terms
   (centre/center, colour/color, cheque/check, cancelled/canceled, organise/organize, …).
3. **Images beyond metadata: hold.** Add a captioning or image-embedding model only if the larger
   set shows misses on photos with no text; it costs GPU time and index size.
4. **Category tree and receipt fields: defer** until searches need them.
5. **Feedback weight: keep** until real use gives a signal.
6. **Search harder: keep.** It works and costs ~1 s once warm; whether it finds anything plain
   search misses is still to be measured.
7. **GPU pause:** check with a native GPU-heavy game.

## Sprint 4

The hand-written test set stayed at 8 searches; 12 generated searches were added for receipts
and documents found only by category (32 generated in all). Read the numbers below with that in
mind: the 8 real searches can't show a difference smaller than one search.

- **Spelling variants** (55 British/Canadian ↔ American pairs, stemmed, no suffix rules): the one
  real search that differed by spelling moved up; MRR on the hand-written set rose noticeably,
  recall unchanged.
- **`lsd bench --deep`**: search harder on every search against plain search. On the hand-written
  set one search ranked better, one worse, the rest the same, at about a second each. Keep it on
  request (Shift+Enter), not as a default.
- **Receipt fields** (`records`): a 4B model reads documents that look like receipts, invoices,
  bills or tax slips into type, vendor, date, total and currency, constrained to a JSON schema.
  The model guessed a currency the document never named, so a currency is now kept only when the
  document names it. Search treats type and vendor as name words and puts a receipt whose total
  is an amount in the query first.
- **Category tree**: ten seeded top-level categories, documents placed by their mean chunk vector,
  named sub-clusters rebuilt at most daily and stable across rebuilds. Photos with no readable
  text were placed at random, so documents with too little text or a weak match stay unplaced.
  Placement of real documents is still coarse (short notes can land in the wrong category).
  A boost for the query's nearest category was dropped: it hurt whenever placement was wrong and
  helped nowhere. Categories count only when a query names a category or cluster label.
- **Cost on the real index:** the first organize run takes about a minute and a half for the
  whole index; later runs only handle new documents, and clusters at most daily.

Results: on the generated set the bench is unchanged by receipt fields and categories (most of
those searches were already first: the embedder bridges "gym" to "fitness dues" by itself), and
the hand-written set is unchanged by them too (none of its searches asks for an amount, vendor
or category). They are kept because they cost nothing per search and the fields are useful in
the popup, but nothing yet shows they improve search.

### Recommendations

1. **Grow the hand-written test set**, with searches for amounts, vendors and kinds of document
   ("the gym receipt", "what I paid the vet"), before tuning receipts or categories further.
2. **Tighten the record candidate rule**: most candidates on the real index were not receipts
   (typed "Other"). Harmless for search, but each costs one model call.
3. **Show record fields in the popup** (vendor, date, total), which is where they pay off today.

## Generated test searches

`lsd testset generate` grows the test set with searches written by the local 4B model. Asked to be
vague, the model copies the file's words instead, so it works in two steps: describe the file, and
if that copies its name or opening words, rewrite without exactly those words; an echo check drops
whatever still copies. On the generated stress set these searches came out much harder than the
ones written alongside the files (lower recall and roughly half the MRR), so the check works.

They are kept apart (`from: "generated"`, their own bench line) and never count toward the quality
bar: a set written by the same kind of model that searches can't prove the search works for a
person. The quality bar stays on hand-written searches and searches made from real opens.


## Sprint 5: any Windows PC

Goal: someone with a different Windows PC clones the repo, runs `pnpm lsd setup`, and gets models
that fit their machine. Until now the model choice was hard-coded for one GPU size.

### Tiers from a hardware profile, not whichllm

whichllm (MIT) inspired this: detect the machine, then recommend models that fit. It isn't used
directly. It ranks chat models only, so it has nothing for the embedder or reranker. It is a separate
Python tool, and it fetches its model index online. node-llama-cpp, which already runs the models,
reports the GPU backend, the GPU memory and whether a given GGUF fits (from its header alone).
`lsd setup` uses that to pick one of four tested tiers:

| Tier | Chosen when | Organizer | Search harder |
|---|---|---|---|
| `gpu-large` | ≥ 6 GB of dedicated GPU memory, and the 4B fits fully | Qwen3-4B-Instruct-2507 | GPU |
| `gpu-small` | 3–6 GB, or integrated graphics with ≥ 16 GB of RAM | Qwen3-1.7B (thinking off) | GPU |
| `cpu` | no usable GPU (or < 3 GB), ≥ 16 GB of RAM | Qwen3-1.7B | CPU |
| `minimal` | < 16 GB of RAM | none | off |

- The embedder is the same in every tier, so search quality doesn't depend on the machine and an
  index stays valid. Only the background organizer (receipt fields, cluster names) and search harder
  change.
- The tier uses total GPU memory, not free memory, so a game running at startup doesn't downgrade it.
- Setup writes the tier into `config.yaml`. `models.tier: auto` re-picks at every daemon start.
- Records store the model that made them, so changing the organizer redoes them in the background.

### Smaller machines

- Background work pauses on battery (`pauseOnBattery`). The GPU-busy threshold is a setting
  (`gpuBusyPercent`), and tiers that run on the CPU skip the GPU check.
- CPU tiers index 3 files per slice instead of 10, so pauses and searches get in sooner. `/status`
  reports the tier, the pause reason and the indexing progress.
- `minimal` still places documents in top-level categories: that step uses stored vectors and no
  model.
- `daemon.log` is rotated at logon past 5 MB (one `.old` kept). It used to grow forever.

### Results (generated stress set, each tier forced on one PC with `--tier`)

| Tier | recall@5 | MRR | p50 | Search harder | Organize |
|---|---|---|---|---|---|
| `gpu-large` | 93.8% | 0.931 | 20 ms | 100%, p50 ≈ 1.0 s | ≈ 28 s |
| `gpu-small` | 93.8% | 0.931 | 20 ms | 100%, p50 ≈ 1.0 s | ≈ 20 s |
| `cpu` | 93.8% | 0.931 | 42 ms | 100%, p50 ≈ 3.8 s | ≈ 51 s |
| `minimal` | 93.8% | 0.931 | 22 ms | — | categories only |

Plain search is the same in every tier, as intended. On the CPU the search is about twice as slow,
still far inside the budget, and search harder is about four times slower.

**1.7B organizer against the 4B** (the 12 receipt-like documents in the stress set): they agree on
11 of 12 types, vendors and totals. The 4B called one gym bill a "Bill" where the 1.7B said
"Receipt". On one tax summary the 1.7B took a person's name as the vendor and the wrong total.
Where an invoice gave no date, the 1.7B made one up (wrong year) and the 4B left it blank. A rule
now drops a date whose year the document doesn't contain, the same as the existing currency rule,
and after it the dates agree on all 12. The 1.7B's cluster names are plainer ("invoice",
"experience") than the 4B's, but still usable. Search results don't change, because records and
clusters only add matches. So the 1.7B is good enough for the small tiers.

A real second machine hasn't been tried; the tiers were simulated on this PC.

## Sprint 6: an installer for everyone

Sprint 5 stopped at "a developer clones the repo". In use that failed: the popup and the daemon were
separate programs, and when the logon script didn't run, the popup could only show a command.

- **One app owns everything.** The popup starts the daemon, starts it again if it stops, and ends it
  on quit. The daemon also ends itself if the popup disappears. The logon script is removed.
- **Everything is in the installer:** Node, the daemon as one file, native modules, Python with the
  worker and OCR at pinned versions, and the Visual C++ runtime. Vulkan covers NVIDIA, AMD and Intel;
  the CUDA build is left out because it alone would double the size.
- **Models are downloaded, not bundled.** The search model comes first, with progress, and search
  works right after it. The optional ones follow one at a time. Downloads resume and retry.
- **Nothing is read before the user agrees** to the folders on the first screen. Removing a folder
  later removes its files from search at once; an unplugged drive is still not treated as removed.
- **No signing yet,** so Windows warns on first open. A certificate costs money every year.
- CI installs the result on a clean Windows machine, starts it, kills the daemon to see it come back,
  updates over the running app and uninstalls it.

### MIT licence, so PDFium instead of PyMuPDF

PyMuPDF is AGPL, and its terms would have covered the whole installer. The worker now reads PDFs with
pypdfium2 (Apache/BSD). Compared on a private set of real PDFs, by totals only:

- No file failed that worked before, and no page moved between "has text" and "needs OCR".
- 99.6% of words are the same on average. Four very short files differ by more than 5%.
- Real test set, PDFs re-extracted: hand-written searches unchanged (recall@5 100%, MRR 0.598).
- The bundle is about 100 MB smaller, because PyMuPDF brought other packages along.

PDFium needed one correction. It starts a new line whenever a PDF repositions its text, even inside a
word, while its other text call drops those breaks and glues words together. `_pdf_text()` checks each
break against the letter positions.

The extractor version is unchanged on purpose: the text is equivalent, and a new version would make
every install redo OCR on all its images. Existing PDFs keep the text they have.

`scripts/licenses.mjs` writes `THIRD-PARTY-NOTICES.txt` into the installer and stops the build if a
package is GPL, AGPL or has no licence. The models are not in the installer; they are downloaded under
their own terms, and the search model (EmbeddingGemma) is under Google's Gemma terms, not MIT.

## Benchmark: vague searches

The generated stress set's own searches are too easy to judge search harder: plain search already puts
nine in ten first. `fixtures/stress/generate.py` now also writes `vague.json`: 30 searches for the same
invented files, worded the way someone half remembers them. They were fixed before the first run.

| Searches | Mode | First | Top 5 | MRR | p50 |
|---|---|---|---|---|---|
| Vague (30) | keywords only | 23.3% | 43.3% | 0.324 | 1 ms |
| Vague (30) | plain | 70.0% | 86.7% | 0.799 | 17 ms |
| Vague (30) | search harder | 90.0% | 96.7% | 0.927 | 1.0 s |
| Easy (32) | keywords only | 71.9% | 75.0% | 0.745 | 1 ms |
| Easy (32) | plain | 90.6% | 93.8% | 0.931 | 20 ms |
| Easy (32) | search harder | 84.4% | 100% | 0.905 | 1.0 s |

- Search harder clearly helps when the wording is vague. On easy searches it finds the last few files but
  sometimes moves a correct first result down, so it stays on request.
- "Keywords only" is plain search without the embedder, not Windows Search.
- One PC, invented files, and both written by the project, so this is a guide, not real-world accuracy. On
  the small hand-written set of real searches it made no overall difference (Sprint 4).

To repeat plain against search harder, generate and index the set as described in the script, then run
`pnpm lsd bench --deep --db <out-dir>/stress.sqlite --testset <out-dir>/vague.json`.

Searching harder now also selects the new first result. It used to keep the earlier selection, so Enter
could open the file it had just ranked lower.
