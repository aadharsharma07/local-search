# Search popup

A Tauri v2 window on a global hotkey (Alt+Space by default, `hotkey:` in
`~/.local-search/config.yaml`). It talks to `lsd serve` over the localhost API, using the port
and token the daemon writes to `~/.local-search/`.

| Key | Does |
|---|---|
| typing | Searches as you type (120 ms debounce). After 1.5 s idle the search is logged once. |
| ↑ / ↓ | Select a result |
| Enter / click | Open the file, report "open" |
| Ctrl+Enter / Ctrl+click | Show it in its folder, report "open_folder" |
| Shift+Enter | Search harder: expansion + rerank for this search (models load on first use) |
| Ctrl+C | Copy the selected result's path (when no text is selected in the box) |
| Esc / click elsewhere | Hide. A logged search with no open is reported as "none" |

Files open, and thumbnails load, only from the folders the daemon indexes (`GET /config`).

- `src/logic.ts`: API client, when a search is logged, feedback, display helpers (unit-tested,
  `test/logic.test.ts`).
- `src/main.ts`: the window (DOM, keys, Tauri calls).
- `src-tauri/src/lib.rs`: hotkey, tray icon (Search / Quit), single instance, start at logon
  (installed Windows builds only), and the `open_file` / `reveal_file` commands that check the path.

## Develop

Rust is needed once: `winget install Rustlang.Rustup` (it uses the Visual Studio Build Tools from
[docs/SETUP.md](../docs/SETUP.md)); WebView2 ships with Windows 11.

The installed app starts its own daemon (`src-tauri/src/daemon.rs`, `lsd app`). A dev build has none,
so run one: `pnpm lsd serve` in a terminal. If a daemon already has the port, both use that one. Quit the installed popup from its tray icon first (it is single-instance and uses
the same hotkey), then:

```powershell
pnpm --filter @local-search/ui tauri dev     # the window shows at start in dev
```

The Windows installer is built by CI (Actions → **installer** → artifact `local-search-setup`). To
build it yourself: `node scripts/build-runtime.mjs`, then `pnpm --filter @local-search/ui tauri
build --config src-tauri/tauri.release.conf.json`.
