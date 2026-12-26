import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  Api,
  COMMIT_IDLE_MS,
  coveredBy,
  folderName,
  formatDate,
  formatSize,
  highlight,
  pastedPaths,
  percent,
  Session,
  setupLine,
  statusLine,
  TYPE_DEBOUNCE_MS,
  typeLabel,
  type Hit,
  type HitFile,
  type SetupInfo,
} from "./logic.ts";
import "./style.css";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = $<HTMLInputElement>("q");
const list = $<HTMLUListElement>("results");
const status = $<HTMLDivElement>("status");
const note = $<HTMLDivElement>("note");
const panel = $<HTMLElement>("panel");
const settings = $<HTMLButtonElement>("settings");

let api: Api | null = null;
let session: Session | null = null;
let hits: Hit[] = [];
let selected = 0;
let shownFor = "";
let typing: number | undefined;
let idle: number | undefined;
let inflight: AbortController | null = null;
let statusTimer: number | undefined;
/** True while the setup or folders screen covers the search; clicking elsewhere then keeps it open. */
let panelOpen = false;
/** Set once the first start is over. Until then a lost focus must not hide a setup screen still on its way. */
let started = false;
let blurredEarly = false;

/** Read the port and token the daemon wrote, and let thumbnails load from the indexed folders. */
async function connect(): Promise<boolean> {
  try {
    const info = await invoke<{ port: number; token: string }>("daemon_info");
    // After a daemon restart the token changes: re-read it instead of failing every search.
    const reconnect = async () => {
      const i = await invoke<{ port: number; token: string }>("daemon_info");
      return { base: `http://127.0.0.1:${i.port}`, token: i.token };
    };
    api = new Api(`http://127.0.0.1:${info.port}`, info.token, undefined, reconnect);
    const cfg = await api.config();
    await invoke("allow_roots", { roots: cfg.roots });
    await invoke("set_hotkey", { hotkey: cfg.hotkey }).catch((e) => console.warn("hotkey", e));
    session = new Session(api);
    return true;
  } catch (e) {
    api = null;
    session = null;
    console.warn(e);
    return false;
  }
}

function setNote(text: string, error = false) {
  note.textContent = text;
  note.classList.toggle("error", error);
  note.hidden = !text;
}

async function refreshStatus() {
  if (!api) return;
  try {
    status.textContent = statusLine(await api.status());
  } catch {
    // Stopped or restarting: the app starts it again by itself, so just reconnect.
    status.textContent = "reconnecting…";
    api = null;
    void onShown();
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids);
  return e;
}

function button(text: string, onclick: () => void, cls = ""): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.onclick = onclick;
  return b;
}

/** Cover the search with a screen (setup, folders), or uncover it with null. */
function showPanel(...content: Node[]) {
  panelOpen = content.length > 0;
  if (panelOpen) blurredEarly = false;
  panel.className = "";
  document.body.classList.toggle("setup", panelOpen);
  panel.hidden = !panelOpen;
  panel.replaceChildren(...content);
  input.disabled = panelOpen;
  settings.hidden = panelOpen;
  if (!panelOpen) input.focus();
}

/** The folders screen on show, if any: what a drop onto the window adds to. */
let dropTarget: { hover: (on: boolean) => void; add: (paths: string[]) => Promise<void> } | null = null;

const FOLDER_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 5.5A1.5 1.5 0 0 1 3.5 4h4l2 2h7A1.5 1.5 0 0 1 18 7.5v7a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 2 14.5z" fill="currentColor"/></svg>';

/** Choose the folders to search. First run: also the welcome screen, whose button starts setup. */
function foldersPanel(info: SetupInfo, first: boolean, done: () => void) {
  let chosen = [...(first ? info.defaults : info.roots)];
  let ignore = [...info.ignore];
  let fresh: string[] = []; // just added: highlighted
  /** Which list is on show: the folders to search, or what to never search. */
  let tab: "search" | "never" = "search";
  const rows = el("ul", "folders");
  const suggestions = el("div", "suggestions");
  const message = el("p", "message");
  message.setAttribute("role", "status");
  const say = (text: string, problem = false) => {
    message.textContent = text;
    message.classList.toggle("problem", problem);
  };

  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const chip = (e: string) => {
    const name = /[\\/]/.test(e) ? folderName(e) : e;
    const x = button("×", () => {
      ignore = ignore.filter((i) => i !== e);
      say(`${name} can be searched again.`);
      draw();
      path.focus();
    }, "remove");
    x.title = `Allow ${name}`;
    x.setAttribute("aria-label", x.title);
    const c = el("span", fresh.includes(e) ? "entry fresh" : "entry", el("span", "ename", name), x);
    c.title = e;
    return c;
  };
  const neverList = () => {
    const builtIn = (e: string) => info.ignoreDefaults.some((d) => same(d, e));
    const mine = ignore.filter((e) => !builtIn(e));
    const usual = ignore.filter(builtIn);
    const group = (title: string, l: string[], empty: string) => el("li", "group", el("span", "gtitle", title), el("div", "entries", ...(l.length ? l.map(chip) : [empty])));
    return [
      group("Added by you", mine, "Nothing yet. Try .log, a folder name, or drop a file or folder here."),
      group("Default", usual, "None."),
    ];
  };

  const row = (p: string) => {
    const icon = el("span", "ficon");
    icon.innerHTML = FOLDER_ICON;
    const remove = button("×", () => {
      chosen = chosen.filter((c) => c !== p);
      say("");
      draw();
      path.focus();
    }, "remove");
    remove.title = `Don't search ${folderName(p)}`;
    remove.setAttribute("aria-label", remove.title);
    const li = el("li", fresh.includes(p) ? "fresh" : "", icon, el("span", "ftext", el("span", "fname", folderName(p)), el("span", "fpath", p)), remove);
    li.title = p;
    return li;
  };
  const draw = () => {
    const never = tab === "never";
    tabs.replaceChildren(
      ...(["search", "never"] as const).map((t) => {
        const b = button(t === "search" ? "Search in" : "Never search", () => show(t), "tab");
        b.append(el("span", "count", String(t === "search" ? chosen.length : ignore.length)));
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(t === tab));
        return b;
      }),
    );
    path.placeholder = never ? "Type .psd, a file or folder name, or a path. You can drop things here too" : "Paste a folder path, or drop folders anywhere here";
    path.setAttribute("aria-label", never ? "File type, name or path to never search" : "Folder path");
    veil.textContent = never ? "Drop to never search" : "Drop to add";
    go.disabled = !chosen.length;
    if (never) {
      const gone = info.ignoreDefaults.filter((d) => !ignore.some((i) => same(i, d)));
      rows.replaceChildren(...neverList());
      suggestions.replaceChildren(
        "Hidden folders, programs and code projects are always skipped.",
        ...(gone.length ? [button("Restore defaults", () => { ignore = [...ignore, ...gone]; say("Defaults restored."); draw(); }, "chip")] : []),
      );
      suggestions.hidden = false;
      return;
    }
    rows.replaceChildren(...(chosen.length ? chosen.map(row) : [el("li", "none", "No folders yet. Drop one here, or paste its path above.")]));
    const left = info.defaults.filter((d) => !coveredBy(d, chosen));
    suggestions.replaceChildren(...(left.length ? ["Suggested:", ...left.map((d) => button(`+ ${folderName(d)}`, () => void add([d]), "chip"))] : []));
    suggestions.hidden = !left.length;
  };
  const show = (t: typeof tab) => {
    tab = t;
    fresh = [];
    path.value = "";
    say("");
    draw();
    rows.scrollTop = 0;
    path.focus();
  };

  const addIgnored = async (texts: string[]): Promise<boolean> => {
    const problems: string[] = [];
    const added: string[] = [];
    let ok = true;
    for (const text of texts) {
      const r = await api!.checkIgnore(text).catch(() => ({ entry: undefined, problem: "Couldn't check that. Try again in a moment." }));
      const e = r.entry;
      // A folder chosen in the other list is always searched, so say so instead of adding a dud.
      const inUse = e && chosen.find((c) => (/[\\/]/.test(e) ? coveredBy(c, [e]) : same(folderName(c), e)));
      if (!e || inUse) {
        problems.push(inUse ? `${folderName(inUse)} is in your search folders. Remove it there instead.` : (r.problem ?? "Couldn't add that."));
        ok = false;
      } else if (ignore.some((i) => same(i, e))) problems.push(`${e} is already in the list.`);
      else {
        ignore = [...ignore, e];
        added.push(e);
      }
    }
    fresh = added;
    draw();
    rows.scrollTop = 0;
    const what = (e: string) => (/[\\/]/.test(e) ? folderName(e) : e.startsWith(".") ? `${e} files` : `anything named ${e}`);
    say(problems.join(" ") || (added.length === 1 ? `Never searching ${what(added[0]!)}.` : added.length ? `Added ${added.length} entries.` : ""), !ok);
    return ok;
  };

  /** Check and add folders, however they were given. Returns whether all of them were usable. */
  const add = async (paths: string[]): Promise<boolean> => {
    if (tab === "never") return addIgnored(paths);
    const problems: string[] = [];
    const added: string[] = [];
    let ok = true;
    for (const text of paths) {
      const r = await api!.findFolder(text).catch(() => ({ path: undefined, problem: "Couldn't check that folder. Try again in a moment." }));
      if (!r.path) {
        problems.push(r.problem ?? "Couldn't add that folder.");
        ok = false;
        continue;
      }
      const p = r.path;
      const parent = coveredBy(p, chosen);
      if (parent) {
        const [name, inside] = [folderName(p), folderName(parent)];
        problems.push(
          parent.length >= p.length ? `${name} is already in the list.` : `${name} is already searched, because it's inside ${inside}. To search only ${name}, remove ${inside} first.`,
        );
        continue;
      }
      chosen = [...chosen.filter((c) => !coveredBy(c, [p])), p]; // folders inside the new one are covered by it
      added.push(p);
    }
    fresh = added;
    draw();
    rows.lastElementChild?.scrollIntoView({ block: "nearest" });
    say(problems.join(" ") || (added.length === 1 ? `Added ${folderName(added[0]!)}.` : added.length ? `Added ${added.length} folders.` : ""), !ok);
    return ok;
  };

  const path = el("input", "path");
  path.type = "text";
  path.spellcheck = false;
  const tabs = el("div", "tabs");
  tabs.setAttribute("role", "tablist");
  const veil = el("div", "dropveil");
  const addTyped = async () => {
    if (await add([path.value])) path.value = "";
    path.focus();
  };
  path.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void addTyped();
    }
  };
  // A text box drops line breaks, so several copied paths would run together.
  path.onpaste = (e) => {
    const paths = pastedPaths(e.clipboardData?.getData("text") ?? "");
    if (paths.length < 2) return;
    e.preventDefault();
    void add(paths);
  };
  const browse = button("Browse…", async () => {
    try {
      const p = await invoke<string | null>("pick_folder");
      if (p) await add([p]);
    } catch (e) {
      say(`Couldn't open the folder picker: ${String(e)}`, true);
    }
  });

  const close = () => {
    dropTarget = null;
    done();
  };
  const go = button(first ? "Get started" : "Save", () => void save(), "primary");
  const save = async () => {
    // Don't lose a path that was pasted but not added yet.
    if (path.value.trim() && !(await add([path.value]))) return path.focus();
    go.disabled = true;
    try {
      await api!.chooseFolders(chosen, ignore);
      await invoke("allow_roots", { roots: chosen });
      close();
    } catch (e) {
      console.warn(e);
      say("Couldn't save. Check that the folders still exist, then try again.", true);
      go.disabled = false;
    }
  };

  draw();
  const actions = el("div", "actions", el("span", "hint", first ? "Next: a one-time download of about 330 MB. Up to 4 GB more follows in the background." : "Removing a folder only removes it from search. Your files aren't touched."));
  if (!first) actions.append(button("Cancel", close));
  actions.append(go);
  showPanel(
    el("h1", "", first ? "Find any file by what's in it" : "Folders to search"),
    el("p", "", first ? "Choose the folders to search. Everything stays on this PC." : "Choose where to search and what to leave out."),
    tabs,
    el("div", "addrow", path, button("Add", () => void addTyped()), browse),
    message,
    rows,
    suggestions,
    actions,
    veil,
  );
  panel.classList.add("choosing");
  dropTarget = { hover: (on) => void panel.classList.toggle("dropping", on), add: async (p) => void (await add(p)) };
  path.focus();
}

/** Show first-run setup until searching works. Resolves once it does (at once on later runs). */
async function finishSetup(): Promise<void> {
  let line: HTMLElement | null = null;
  let bar: HTMLElement | null = null;
  for (;;) {
    const s = (await api!.status()).setup;
    if (!s || s.phase === "ready") break;
    if (s.phase === "welcome") {
      const info = await api!.setup();
      await new Promise<void>((r) => foldersPanel(info, true, r));
      continue;
    }
    // A normal start only loads the model for a few seconds; keyword search already works then.
    if (s.phase === "starting" && !line && !s.problem) break;
    if (!line || !bar) {
      line = el("p", "");
      bar = el("div", "fill");
      showPanel(el("h1", "", "Getting ready"), el("div", "bar", bar), line, el("p", "", "This happens once. You can close this window; press Alt+Space to come back."));
    }
    line.textContent = setupLine(s);
    line.className = s.problem ? "problem" : "";
    bar.style.width = `${s.phase === "downloading" ? percent(s.done, s.total) : 100}%`;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (panelOpen) showPanel();
}

const SLOW_START_MS = 45_000;

/** The app starts the daemon itself; wait for it, and offer a restart if it takes too long. */
async function waitForDaemon(): Promise<void> {
  const t0 = Date.now();
  for (let slow = false; !(await connect()); ) {
    if (!slow && Date.now() - t0 > 1_500) setNote("Starting search…");
    if (!slow && Date.now() - t0 > SLOW_START_MS) {
      slow = true;
      setNote("Search is taking longer than usual to start. ", true);
      note.append(button("Restart it", () => void invoke("restart_daemon")));
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  setNote("");
}

function render(q: string) {
  list.replaceChildren(
    ...hits.map((h, i) => {
      const f = h.files[0]!;
      const li = document.createElement("li");
      li.className = i === selected ? "sel" : "";
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === selected));

      const icon = document.createElement("div");
      icon.className = "icon";
      if (f.kind === "image") {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.decoding = "async";
        img.alt = "";
        img.src = convertFileSrc(f.path);
        img.onerror = () => img.replaceWith(document.createTextNode(typeLabel(f)));
        icon.append(img);
      } else {
        icon.textContent = typeLabel(f);
        if (f.ext.toLowerCase() === ".pdf") void showPage(icon, f);
      }

      const body = document.createElement("div");
      body.className = "body";
      const name = document.createElement("div");
      name.className = "name";
      for (const part of highlight(f.name, q)) name.append(part.hit ? mark(part.text) : part.text);
      const meta = document.createElement("div");
      meta.className = "meta";
      const dup = h.files.length > 1 ? ` · ${h.files.length} copies` : "";
      meta.textContent = `${f.folder} · ${formatDate(f.mtime)} · ${formatSize(f.size)}${h.page ? ` · p. ${h.page}` : ""}${dup}`;
      meta.title = f.path;
      body.append(name, meta);
      if (h.snippet) {
        const snip = document.createElement("div");
        snip.className = "snippet";
        for (const part of highlight(h.snippet, q)) snip.append(part.hit ? mark(part.text) : part.text);
        body.append(snip);
      }
      li.append(icon, body);
      li.onmousemove = () => select(i);
      li.onclick = (e) => void act(i, e.ctrlKey || e.metaKey ? "open_folder" : "open");
      return li;
    }),
  );
}

/** Swap a PDF's label for a picture of its first page's top, once drawn. */
async function showPage(icon: HTMLElement, f: HitFile) {
  const src = await api?.preview(f).catch(() => null);
  if (!src) return;
  const img = document.createElement("img");
  img.alt = typeLabel(f);
  img.src = src;
  icon.classList.add("page");
  icon.replaceChildren(img);
}

function mark(text: string) {
  const m = document.createElement("mark");
  m.textContent = text;
  return m;
}

function select(i: number) {
  if (i === selected || !hits.length) return;
  selected = Math.max(0, Math.min(hits.length - 1, i));
  [...list.children].forEach((el, j) => {
    el.className = j === selected ? "sel" : "";
    el.setAttribute("aria-selected", String(j === selected));
  });
  list.children[selected]?.scrollIntoView({ block: "nearest" });
}

async function runSearch(q: string, mode: "typing" | "commit" | "deep") {
  if (!api || !session) return;
  inflight?.abort();
  if (!q.trim()) {
    hits = [];
    shownFor = "";
    render(q);
    setNote("");
    return;
  }
  const ctl = (inflight = new AbortController());
  if (mode === "deep") setNote("Searching harder… (the first time loads two models)");
  try {
    const r = mode === "typing" ? await api.search(q, { signal: ctl.signal }) : await session.commit(q, mode === "deep");
    if (ctl.signal.aborted || input.value !== q) return;
    // Repeating a search keeps the selection; searching harder is asking for a new best result.
    const keep = mode !== "deep" && shownFor === q ? hits[selected]?.files[0]?.id : undefined;
    hits = r.hits;
    shownFor = q;
    const again = hits.findIndex((h) => h.files[0]?.id === keep);
    selected = again >= 0 ? again : 0;
    render(q);
    setNote(hits.length ? (mode === "deep" ? `Searched harder in ${r.ms} ms` : "") : "No matches.");
  } catch (e) {
    if ((e as Error).name === "AbortError") return;
    setNote(`Search failed: ${(e as Error).message}`, true);
  }
}

/** True while a result is being opened: the other app taking focus must not end the session. */
let opening = false;

async function act(i: number, action: "open" | "open_folder") {
  const h = hits[i];
  const f = h?.files[0];
  if (!h || !f || !session || opening) return;
  const q = input.value;
  opening = true;
  try {
    try {
      await invoke(action === "open" ? "open_file" : "reveal_file", { path: f.path });
    } catch (e) {
      return setNote(`Couldn't open: ${String(e)}`, true);
    }
    await session.act(q, f, i + 1, action).catch((e) => console.warn("feedback", e));
    await hide();
  } finally {
    opening = false;
  }
}

async function hide() {
  clearTimeout(typing);
  clearTimeout(idle);
  clearInterval(statusTimer);
  await session?.end().catch((e) => console.warn("feedback", e));
  await invoke("hide_popup");
}

input.addEventListener("input", () => {
  const q = input.value;
  clearTimeout(typing);
  clearTimeout(idle);
  typing = window.setTimeout(() => void runSearch(q, "typing"), TYPE_DEBOUNCE_MS);
  idle = window.setTimeout(() => {
    if (q.trim() && !session?.isCommitted(q)) void runSearch(q, "commit");
  }, COMMIT_IDLE_MS);
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    void hide();
  } else if (panelOpen) {
    return; // arrows and Enter belong to the screen on top
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    select(selected + 1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    select(selected - 1);
  } else if (e.key === "Enter" && e.shiftKey) {
    e.preventDefault();
    clearTimeout(typing);
    clearTimeout(idle);
    void runSearch(input.value, "deep");
  } else if (e.key === "Enter") {
    e.preventDefault();
    void act(selected, e.ctrlKey || e.metaKey ? "open_folder" : "open");
  } else if (e.key.toLowerCase() === "c" && (e.ctrlKey || e.metaKey) && input.selectionEnd === input.selectionStart) {
    // Ctrl+C with no text selected in the box copies the selected result's path.
    const p = hits[selected]?.files[0]?.path;
    if (p) {
      e.preventDefault();
      void navigator.clipboard.writeText(p).then(() => setNote("Path copied"));
    }
  }
});

let starting: Promise<void> | null = null;

/** Each time the hotkey shows the popup: reconnect if needed, select the text, refresh status. */
async function onShown() {
  if (starting) return starting;
  if (!api) {
    starting = (async () => {
      for (;;) {
        try {
          await waitForDaemon();
          return await finishSetup();
        } catch (e) {
          console.warn(e); // the daemon went away during setup: wait for the next one
          api = null;
        }
      }
    })();
    await starting.finally(() => (starting = null));
    started = true;
    // No setup was needed: do what the click elsewhere asked for.
    if (blurredEarly && !document.hasFocus()) return hide();
  }
  if (panelOpen) return;
  setNote("");
  input.focus();
  input.select();
  void refreshStatus();
  clearInterval(statusTimer);
  statusTimer = window.setInterval(() => void refreshStatus(), 3000);
}

void listen("popup://shown", () => {
  blurredEarly = false;
  void onShown();
});
void listen("popup://blur", () => {
  if (opening || panelOpen) return;
  if (started) void hide();
  else blurredEarly = true;
});
void getCurrentWebview().onDragDropEvent(({ payload: e }) => {
  dropTarget?.hover(e.type === "enter" || e.type === "over");
  if (e.type === "drop") void dropTarget?.add(e.paths);
});
settings.onclick = async () => {
  if (!api || panelOpen) return;
  try {
    foldersPanel(await api.setup(), false, () => {
      showPanel();
      void refreshStatus();
    });
  } catch (e) {
    console.warn(e);
    setNote("Folders can be changed here only in the installed app.", true);
  }
};
$<HTMLButtonElement>("close").onclick = () => void hide();
// Connect now, so the first hotkey press is instant and first-run setup is on screen when it shows.
void onShown();
