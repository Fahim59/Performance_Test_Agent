import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import type { Environment } from "../schema/environment.js";
import type { K6Options } from "../mapping/k6.js";

export function k6Available(): { ok: boolean; version?: string } {
  const r = spawnSync("k6", ["version"], { encoding: "utf8", shell: process.platform === "win32" });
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
    ...process.env,
    ...l.env.variables,
    BASE_URL: l.env.base_url.replace(/\/$/, ""),
    PERF_OPTIONS: JSON.stringify(l.options),
    PERF_MODE: l.mode,
    PERF_RUN_ID: l.runId,
    PERF_SUMMARY_FILE: join(l.runDir, "summary.json"),
    K6_NO_USAGE_REPORT: "true",
  };
  const args = ["run", "--quiet", "--log-format=json", "--no-color", "--out", `json=${join(l.runDir, "k6.json")}`, l.script];
  const child = spawn("k6", args, { env, cwd: join(l.script, "..", ".."), stdio: ["ignore", "pipe", "pipe"] });
  const log = createWriteStream(join(l.runDir, "k6.log"));
  let buf = "";
  const handle = (chunk: Buffer) => {
    log.write(chunk);
    buf += chunk.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLog(parseLogLine(line));
    }
  };
  child.stdout!.on("data", handle);
  child.stderr!.on("data", handle);
  child.on("close", () => log.end());
  return child;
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
