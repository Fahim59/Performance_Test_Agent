import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { basename } from "node:path";

/**
 * Closes the Chrome processes a browser run left behind (k6 leaves them when it is killed). Ours are only those that
 * use the temporary profile folder made for this run, plus the processes they started. The user's own Chrome uses
 * another folder, so it can never be in the list. They are closed one by one, by process id.
 */
export interface Proc {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
  started: number;
}

const isChrome = (p: Proc) => /^(chrome|chromium|google chrome|headless_shell)[^/\\]*$/i.test(p.name);

export function ourProcesses(all: Proc[], profileDir: string): number[] {
  const mark = basename(profileDir).toLowerCase();
  // A short name would match too much; the run's folder always has a random part.
  if (!/^perf-browser-\w{6,}$/.test(mark)) return [];
  const ours = new Map(all.filter((p) => isChrome(p) && p.cmd.toLowerCase().includes(mark)).map((p) => [p.pid, p]));
  for (let n = -1; n !== ours.size; ) {
    n = ours.size;
    // A process id can be used again: a child is never older than its parent.
    for (const p of all) if (isChrome(p) && !ours.has(p.pid) && ours.has(p.ppid) && p.started >= ours.get(p.ppid)!.started) ours.set(p.pid, p);
  }
  return [...ours.keys()].filter((pid) => pid !== process.pid);
}

export function listProcesses(): Proc[] {
  if (process.platform === "win32") {
    const ps = "Get-CimInstance Win32_Process -Filter \"Name like 'chrom%' or Name like 'headless_shell%'\" | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; cmd=[string]$_.CommandLine; started=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } } | ConvertTo-Json -Compress";
    const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", maxBuffer: 64e6, windowsHide: true }).trim();
    return out ? [JSON.parse(out)].flat() : [];
  }
  const now = Date.now();
  return execFileSync("ps", ["-eo", "pid=,ppid=,etimes=,args="], { encoding: "utf8", maxBuffer: 64e6 }).split("\n").flatMap((l) => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(.*)$/);
    return m ? [{ pid: +m[1], ppid: +m[2], started: now - +m[3] * 1000, name: basename(m[4]), cmd: m[4] + m[5] }] : [];
  });
}

/** Closes what is left and removes the temporary profile. Returns how many processes had to be closed. */
export function cleanUp(profileDir: string, list: () => Proc[] = listProcesses, kill: (pid: number) => void = (pid) => process.kill(pid)): number {
  let closed = 0;
  for (const pid of ourProcesses(list(), profileDir)) {
    try {
      kill(pid);
      closed++;
    } catch {
      // It ended by itself, for example because its parent was closed first.
    }
  }
  try {
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    // Still in use for a moment: the folder is in the system's temp folder.
  }
  return closed;
}
