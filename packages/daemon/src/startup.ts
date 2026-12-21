// Start `lsd serve` hidden at Windows logon: a small VBScript in the user's Startup folder.
// No admin rights, no Scheduled Task, and removing the file undoes it. The daemon lowers its own
// priority and logs to ~/.local-search/daemon.log.

import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STARTUP_FILE = "local-search-daemon.vbs";

/** The user's Startup folder (shell:startup). */
export function startupDir(env: NodeJS.ProcessEnv = process.env): string {
  if (!env.APPDATA) throw new Error("APPDATA is not set: lsd startup only works on Windows");
  return join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

/** Above this size the log is moved to daemon.log.old at the next logon (one old copy is kept). */
export const LOG_MAX_BYTES = 5 * 1024 * 1024;

/**
 * VBScript that runs `pnpm lsd serve` in the repo with no window, appending output to a log. The
 * log is rotated here, before cmd opens it: while the daemon runs, cmd holds it open and Windows
 * won't rename it.
 */
export function startupScript(repoRoot: string, logFile: string, maxBytes = LOG_MAX_BYTES): string {
  const cmd = `cmd /c cd /d "${repoRoot}" && pnpm lsd serve >> "${logFile}" 2>&1`;
  const vbs = (s: string) => s.replace(/"/g, '""');
  return [
    "' Starts the local-search daemon at logon. Remove with: pnpm lsd startup remove",
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    `logFile = "${vbs(logFile)}"`,
    "On Error Resume Next",
    "If fso.FileExists(logFile) Then",
    `  If fso.GetFile(logFile).Size > ${maxBytes} Then`,
    '    fso.CopyFile logFile, logFile & ".old", True',
    "    fso.DeleteFile logFile",
    "  End If",
    "End If",
    "On Error GoTo 0",
    `CreateObject("WScript.Shell").Run "${vbs(cmd)}", 0, False`,
    "",
  ].join("\r\n");
}

export function installStartup(repoRoot: string, dataDir: string, dir = startupDir()): string {
  const file = join(dir, STARTUP_FILE);
  writeFileSync(file, startupScript(repoRoot, join(dataDir, "daemon.log")));
  return file;
}

export function removeStartup(dir = startupDir()): boolean {
  const file = join(dir, STARTUP_FILE);
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}
