import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Api,
  COMMIT_IDLE_MS,
  folderName,
  formatDate,
  formatSize,
  highlight,
  percent,
  Session,
  setupLine,
  statusLine,
  TYPE_DEBOUNCE_MS,
  typeLabel,
  type Hit,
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
  panel.hidden = !panelOpen;
  panel.replaceChildren(...content);
  input.disabled = panelOpen;
  settings.hidden = panelOpen;
  if (!panelOpen) input.focus();
}

/** Pick the folders to search. First run: also the welcome screen, whose button starts setup. */
function foldersPanel(info: SetupInfo, first: boolean, done: () => void) {
  const chosen = new Set(first ? info.defaults : info.roots);
  const all = [...new Set([...info.defaults, ...info.roots])];
  const rows = el("div", "folders");
  const problem = el("p", "problem");
  const go = button(first ? "Get started" : "Save", () => void save(), "primary");
  const draw = () => {
    rows.replaceChildren(
      ...all.map((p) => {
        const box = el("input", "");
        box.type = "checkbox";
        box.checked = chosen.has(p);
        box.onchange = () => {
          if (box.checked) chosen.add(p);
          else chosen.delete(p);
          go.disabled = !chosen.size;
        };
        const row = el("label", "", box, el("span", "fname", folderName(p)), el("span", "fpath", p));
        row.title = p;
        return row;
      }),
    );
    go.disabled = !chosen.size;
  };
  const add = button("Add a folder…", async () => {
    try {
      const p = await invoke<string | null>("pick_folder");
      if (!p) return;
      if (!all.includes(p)) all.push(p);
      chosen.add(p);
      draw();
    } catch (e) {
      problem.textContent = `Couldn't open the folder picker: ${String(e)}`;
    }
  });
  const save = async () => {
    go.disabled = true;
    try {
      await api!.chooseFolders([...chosen]);
      await invoke("allow_roots", { roots: [...chosen] });
      done();
    } catch (e) {
      console.warn(e);
      problem.textContent = "Couldn't save. Check that the folders still exist, then try again.";
      go.disabled = false;
    }
  };
  draw();
  const intro = first
    ? [
        el("h1", "", "Find any file by what's in it"),
        el("p", "", "Everything stays on this PC. Pick the folders to search; the first start downloads a small search model (about 330 MB). Extras of up to 4 GB, depending on your PC, follow in the background while you search."),
      ]
    : [el("h1", "", "Folders to search"), el("p", "", "Files in folders you turn off disappear from search. The files themselves aren't touched.")];
  const actions = el("div", "actions", go, add);
  if (!first) actions.append(button("Cancel", done));
  showPanel(...intro, rows, actions, problem);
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
      } else icon.textContent = typeLabel(f);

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
    const keep = shownFor === q ? hits[selected]?.files[0]?.id : undefined;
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
  }
  if (panelOpen) return;
  setNote("");
  input.focus();
  input.select();
  void refreshStatus();
  clearInterval(statusTimer);
  statusTimer = window.setInterval(() => void refreshStatus(), 3000);
}

void listen("popup://shown", () => void onShown());
void listen("popup://blur", () => {
  if (!opening && !panelOpen) void hide();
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
