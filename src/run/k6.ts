import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { cleanOutput, redactor } from "../../lib/browser-core.js";
import { secretNames, type Environment } from "../schema/environment.js";
import type { K6Options } from "../mapping/k6.js";

/** What k6 and Chrome need from the shell on Windows, macOS and Linux: programs, folders, screen, language, certificates, proxy. */
const SYSTEM = new Set(
  ("PATH PATHEXT SYSTEMROOT WINDIR SYSTEMDRIVE COMSPEC OS PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS TEMP TMP TMPDIR " +
    "USERPROFILE HOMEDRIVE HOMEPATH USERNAME APPDATA LOCALAPPDATA PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 " +
    "HOME USER LOGNAME SHELL LANG LANGUAGE TZ DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS LD_LIBRARY_PATH " +
    "FONTCONFIG_FILE FONTCONFIG_PATH SSL_CERT_FILE SSL_CERT_DIR HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY").split(" "),
);

/**
 * The part of the shell's environment that k6 may see: a journey script can read and send every variable it gets, so
 * other passwords and tokens of the user stay out. Names count in any case: Windows writes `Path`, Linux `https_proxy`.
 */
export function k6Env(from: NodeJS.ProcessEnv, required: string[] = []): NodeJS.ProcessEnv {
  const system = Object.entries(from).filter(([k]) => SYSTEM.has(k.toUpperCase()) || /^(K6|LC|XDG)_/i.test(k));
  return Object.fromEntries([...system, ...required.filter((k) => from[k] !== undefined).map((k) => [k, from[k]] as const)]);
}

export function k6Available(): { ok: boolean; version?: string } {
  // One command line: Node 24+ prints a security warning for a shell with separate arguments.
  const r = spawnSync("k6 version", { encoding: "utf8", shell: true, env: k6Env(process.env) });
  if (r.status !== 0) return { ok: false };
  return { ok: true, version: r.stdout.trim().split("\n")[0] };
}

export interface K6Launch {
  script: string;
  options: K6Options;
  env: Environment;
  runDir: string;
  mode: "load" | "validate" | "smoke";
  runId: string;
  /** Port of k6's own REST API, used by stopK6. */
  apiPort?: number;
  /** Tests only: another program in place of k6. */
  command?: string[];
}

export interface LogEvent {
  t0?: number;
  result?: { ok: boolean; result: unknown; failures: { check: string; evidence: unknown }[]; ms: number };
  error?: string;
}

/**
 * Start k6. Writes raw metrics to k6.json, logs to k6.log, summary to summary.json.
 * Load settings come only from PERF_OPTIONS (generated from the YAML profile).
 */
export function startK6(l: K6Launch, onLog: (e: LogEvent) => void): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    ...k6Env(process.env, l.env.required_env_vars),
    ...l.env.variables,
    BASE_URL: l.env.base_url.replace(/\/$/, ""),
    PERF_OPTIONS: JSON.stringify(l.options),
    PERF_MODE: l.mode,
    PERF_RUN_ID: l.runId,
    PERF_SUMMARY_FILE: join(l.runDir, "summary.json"),
    K6_NO_USAGE_REPORT: "true",
  };
  const args = ["run", "--quiet", "--log-format=json", "--no-color", "--out", `json=${join(l.runDir, "k6.json")}`, ...(l.apiPort ? ["--address", `127.0.0.1:${l.apiPort}`] : []), l.script];
  const [bin, ...pre] = l.command ?? ["k6"];
  const child = spawn(bin, [...pre, ...args], { env, cwd: join(l.script, "..", ".."), stdio: ["ignore", "pipe", "pipe"] });
  const hide = redactor(secretNames(l.env).map((k) => process.env[k] ?? ""));
  const log = createWriteStream(join(l.runDir, "k6.log"));
  let buf = "";
  // A script can log an answer or an address with the password in it: it never reaches a file.
  const take = (line: string) => {
    log.write(hide(line) + "\n");
    const e = parseLogLine(line);
    if (e.error) e.error = hide(e.error);
    if (e.result) e.result = JSON.parse(cleanOutput(JSON.stringify(e.result), hide));
    onLog(e);
  };
  const handle = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) take(line);
    }
  };
  child.stdout!.on("data", handle);
  child.stderr!.on("data", handle);
  child.on("close", () => log.end(hide(buf)));
  return child;
}

/** A free local port, so a stop can never reach another k6 process on the default port 6565. */
export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer().once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => res(port));
    });
  });
}

/**
 * End k6 through its REST API so it still writes summary.json; killing it on Windows loses the summary.
 * Kills it when the API does not answer or k6 is still running after `waitMs`. Resolves true when it had to kill.
 */
export async function stopK6(child: ChildProcess, apiPort: number, waitMs = 10_000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const closed = new Promise<boolean>((r) => child.once("close", () => r(true)));
  const timeout = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), waitMs)));
  const accepted = await fetch(`http://127.0.0.1:${apiPort}/v1/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: { type: "status", id: "default", attributes: { stopped: true } } }),
    signal: AbortSignal.timeout(Math.min(3000, waitMs)),
  }).then((r) => r.ok, () => false);
  const ended = accepted && (await Promise.race([closed, timeout]));
  clearTimeout(timer);
  if (ended || child.exitCode !== null) return false;
  return child.kill();
}

export function parseLogLine(line: string): LogEvent {
  let msg = line;
  let level = "info";
  try {
    const j = JSON.parse(line);
    msg = String(j.msg ?? "");
    level = String(j.level ?? "info");
  } catch {
    /* plain text line */
  }
  const t0 = msg.match(/^PERF_T0 (\d+)/);
  if (t0) return { t0: Number(t0[1]) };
  const r = msg.match(/^PERF_RESULT (.*)$/);
  if (r) {
    try {
      return { result: JSON.parse(r[1]) };
    } catch {
      return {};
    }
  }
  if (level === "error" || level === "fatal") return { error: msg };
  return {};
}
