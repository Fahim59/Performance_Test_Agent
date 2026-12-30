import { spawn } from "node:child_process";
import { createWriteStream, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanOutput, redactor } from "../../lib/browser-core.js";
import { secretNames, type Environment } from "../schema/environment.js";
import { freePort, k6Env, stopK6 } from "../run/k6.js";
import { ensureDir, paths, readJson, writeJson } from "../util/paths.js";
import { sampleMachine, type Machine } from "./machine.js";
import type { Start } from "./pace.js";
import { cleanUp } from "./processes.js";

/**
 * The browser users: hidden Chromes driven by a k6 process of their own, so a crash on one side cannot spoil the other.
 * They do the steps of chrome-plan.json in the same folder. The runner writes one observation file per journey, in the
 * format the chrome-observer uses, so everything after that is the same for both.
 * Every user first does the steps before the one that creates data, once, one user after the other, and keeps its cache.
 * The journeys start with `go`.
 */
export interface FirstVisit {
  user: number;
  /** Until the start page was ready; null when it did not get ready or no step waits for it. */
  ms: number | null;
  /** The page was ready when the script first looked, so `ms` is the longest it can have been. */
  at_most: boolean;
  /** All steps of the visit. */
  total_ms: number | null;
  /** Downloaded from hosts that tell it. */
  kb: number | null;
  error: string | null;
  /** When the start page was ready, when each step ended, and when the visit was over. Missing in older runs. */
  ready_at_ms?: number;
  ended?: Record<string, number>;
  ended_at_ms?: number;
}

export interface BrowserUsersResult {
  driver: "k6_browser";
  users: number;
  planned: number;
  started: number;
  /** Starts left out because the user's journey before took longer than its minute. */
  skipped: string[];
  /** Planned journeys that neither started nor were skipped: the browser users ended early. */
  not_started: number;
  /** Results that could not be saved or read. With one missing, nobody knows whether that customer could finish. */
  lost: number;
  state: "finished" | "stopped" | "failed";
  /** Why the process did not do all its work, or null. */
  error: string | null;
  machine: Machine | null;
  web_vitals: Record<string, { med_ms: number; max_ms: number; count: number }>;
  /** Chrome processes that were left over and had to be closed. */
  closed_processes: number;
  /** Missing in runs from before the browser users kept their cache: those were first-time visitors in every journey. */
  first_visits?: FirstVisit[];
}

export interface BrowserUsers {
  /** All first visits are over (or the process is). Returns why one did not work, or null. */
  ready: Promise<string | null>;
  /** Start the journeys now, or counted from `t0_ms`. */
  go: (starts: Start[], t0_ms?: number) => void;
  visits: FirstVisit[];
  done: Promise<BrowserUsersResult>;
  /** End now. `why` is written into the journeys that were still running. */
  stop: (why: string) => void;
  live: () => string;
}

export interface BrowserUsersOptions {
  /** Folder under runs/ with the plan: the run, or its baseline. */
  folder: string;
  journey: string;
  env: Environment;
  users: number;
  phase: string;
  /** At least this long from one first visit's start to the next: users that start their journeys at different moments. */
  visit_every_s?: number;
  /** k6 ends the users this many seconds after the time for the first visits, whatever happens. */
  max_s: number;
  emit?: (event: string, data: Record<string, unknown>) => void;
  /** Tests only: another program in place of k6. */
  command?: string[];
}

/** "start page 2.4 s, all steps 9.0 s, 3.1 MB downloaded" for one first visit. */
export const visitText = (v: Omit<FirstVisit, "user">): string =>
  v.error ? `NOT DONE: ${v.error}` : `${v.ms === null ? "" : `start page ${v.at_most ? "at most " : ""}${(v.ms / 1000).toFixed(1)} s, `}all steps ${((v.total_ms ?? 0) / 1000).toFixed(1)} s${v.kb === null ? "" : `, ${sizeText(v.kb)} downloaded`}`;
export const sizeText = (kb: number): string => (kb >= 1000 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`);

/** Longest time for one first visit. When the first visits are not over in time, the browser users are ended: no download may run into the load. */
export const VISIT_MAX_S = 160;

/** The user's k6 settings must not reach this process: they could point it to a running Chrome or write raw metrics. */
export function browserEnv(from: NodeJS.ProcessEnv, profileDir: string, required: string[] = []): NodeJS.ProcessEnv {
  const kept = Object.entries(k6Env(from, required)).filter(([k]) => !/^K6_/i.test(k) || k.toUpperCase() === "K6_BROWSER_EXECUTABLE_PATH");
  return { ...Object.fromEntries(kept), K6_NO_USAGE_REPORT: "true", K6_BROWSER_HEADLESS: "true", TEMP: profileDir, TMP: profileDir, TMPDIR: profileDir };
}

export const browserScript = (journey: string): string =>
  [
    "// GENERATED by the runner. Do not edit; edit journeys/<name>/chrome.md and browser-login.js instead.",
    "import { browserOptions, browserUser } from '../../../../lib/browser-users.js';",
    "export { handleSummary } from '../../../../lib/browser-users.js';",
    `import { login } from '../../journeys/${journey}/browser-login.js';`,
    "export const options = browserOptions();",
    "export const user = browserUser(login, JSON.parse(open('./chrome-plan.json')));",
    "",
  ].join("\n");

export async function startBrowserUsers(o: BrowserUsersOptions): Promise<BrowserUsers> {
  const file = (f: string) => paths.runFile(o.folder, f);
  const observations = ensureDir(file("observations"));
  const emit = o.emit ?? (() => {});
  const profileDir = mkdtempSync(join(tmpdir(), "perf-browser-"));
  const variables = { ...o.env.variables, BASE_URL: o.env.base_url.replace(/\/$/, "") };
  const secrets = secretNames(o.env);
  // Everything written below goes through `hide`. It knows the passwords and, from PERF_SECRET, the tokens; both stay in memory.
  const known = secrets.map((k) => process.env[k] ?? "");
  let hide = redactor(known);
  const slash = (p: string) => p.replace(/\\/g, "/");
  writeFileSync(file("browser.k6.js"), browserScript(o.journey), "utf8");
  // k6 cannot read a file while it runs, so it asks here whose turn it is and who starts when.
  const visits: FirstVisit[] = [];
  let go: { t0_ms: number; starts: Start[] } | null = null;
  const visitError = () => { const v = visits.find((x) => x.error); return v ? `the first visit of user ${v.user} did not work: ${v.error}` : null; };
  // After a failed first visit nobody else gets a turn: a second refused sign-in could lock the account.
  let turn = 0, turnAt = 0;
  const mayVisit = (user: number) => {
    if (visitError() || user > visits.length + 1) return false;
    if (user > turn) {
      if (Date.now() - turnAt < (o.visit_every_s ?? 0) * 1000) return false;
      turn = user;
      turnAt = Date.now();
    }
    return true;
  };
  const gate: Server = createServer((q, r) => r.end(JSON.stringify({ visit: mayVisit(Number(q.url!.slice(1))), go })));
  await new Promise<void>((res, rej) => gate.once("error", rej).listen(0, "127.0.0.1", () => res()));
  const config = { users: o.users, gate: `http://127.0.0.1:${(gate.address() as AddressInfo).port}`, max_s: o.max_s + VISIT_MAX_S * o.users, env: [...Object.keys(variables), ...o.env.required_env_vars], secret_env: secrets, shots: slash(observations), summary: slash(file("browser-summary.json")) };

  const port = await freePort();
  const [bin, ...pre] = o.command ?? ["k6"];
  const child = spawn(bin, [...pre, "run", "--quiet", "--no-color", "--log-format=json", "--address", `127.0.0.1:${port}`, file("browser.k6.js")], {
    env: { ...browserEnv(process.env, profileDir, o.env.required_env_vars), ...variables, PERF_BROWSER: JSON.stringify(config) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let machine: ReturnType<typeof sampleMachine> | null = null;
  const log = createWriteStream(file("browser.log"));
  const stop = (why: string) => {
    if (stopWhy) return;
    stopWhy = why;
    void stopK6(child, port).then((k) => { killed = k; });
  };
  const open = new Map<string, { user: number; outputs: string[] }>();
  const skipped: string[] = [];
  let started = 0, finished = 0, lost = 0, stopWhy: string | null = null, refused: number | null = null, lastError: string | null = null, killed = false;

  const write = (id: string, end: { error: string | null; browser_gone?: boolean; screenshot?: string | null; kb?: number | null }) => {
    const j = open.get(id);
    if (!j) return;
    open.delete(id);
    finished++;
    const error = end.error && hide(end.error);
    try {
      writeJson(join(observations, `${id}.json`), {
        obs_id: id, run_id: o.folder, phase_requested: o.phase, mode: "k6_browser", user: j.user, outputs: j.outputs.map((x) => cleanOutput(x, hide)), error, screenshot: end.screenshot ? join(observations, `${id}.png`) : null,
        ...(end.browser_gone ? { browser_gone: true } : {}),
        ...(typeof end.kb === "number" ? { downloaded_kb: end.kb } : {}),
      });
    } catch (e) {
      lost++;
      lastError = `the result of ${id} could not be saved: ${hide((e as Error).message).slice(0, 200)}`;
      emit("browser_error", { message: lastError });
    }
    emit("browser_journey", { id, user: j.user, ok: !error && !j.outputs.some((x) => /"result":"(failed|timeout)"/.test(x)), error });
  };
  let visited = () => {};
  const onEvent = (e: any) => {
    if (e.ev === "visit") {
      const v: FirstVisit = { user: e.user, ms: e.ms ?? null, at_most: !!e.at_most, total_ms: e.total_ms ?? null, kb: e.kb ?? null, error: e.error ? hide(e.error) : null };
      emit("browser_first_visit", { ...v });
      visits.push({ ...v, ...(e.ready_at_ms ? { ready_at_ms: e.ready_at_ms, ended: e.ended ?? {} } : {}), ended_at_ms: Date.now() });
      if (v.error) stop(visitError()!);
      else if (visits.length === o.users) visited();
    } else if (e.ev === "start") open.set(e.id, { user: e.user, outputs: [] }), started++;
    else if (e.ev === "page" && /^[\w-]+$/.test(e.id)) {
      try { writeFileSync(join(observations, `${e.id}.page.txt`), hide(e.text), "utf8"); } catch { /* the step record is still there */ }
    } else if (e.ev === "out") open.get(e.id)?.outputs.push(e.out);
    else if (e.ev === "end") write(e.id, e);
    else if (e.ev === "skip") skipped.push(e.id), emit("browser_skip", { id: e.id, user: e.user });
    else if (e.ev === "refused") refused = e.status;
  };
  const reader = () => {
    let buf = "";
    return (chunk: string) => {
      buf += chunk;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        const line = buf.slice(0, i).trim();
        if (!line) continue;
        let j: any = null;
        try { j = JSON.parse(line); } catch { /* plain text */ }
        // k6 also logs what the page itself writes to its console. That can hold a token and is no error of ours.
        if (/^browser/.test(j?.source ?? "")) continue;
        const msg = String(j?.msg ?? line);
        if (line.includes("PERF_SECRET ")) {
          try { known.push(...JSON.parse(msg.slice(12))); } catch { /* cut: the k6 side has cleaned its own lines */ }
          hide = redactor(known);
          continue;
        }
        const ours = line.includes("PERF_BROWSER ");
        // k6 logs a failed request with its whole address; what follows the ? is never needed.
        log.write(hide(ours ? line : line.replace(/\?[^\s"\\]*/g, "?...")) + "\n");
        if (ours) {
          let e: any;
          try { e = JSON.parse(msg.slice(13)); } catch { lost++; continue; }
          onEvent(e);
        } else if (j?.level === "error" || j?.level === "fatal") lastError = hide(msg.replace(/\?[^\s"\\]*/g, "?...")).slice(0, 300);
      }
    };
  };
  child.stdout!.setEncoding("utf8").on("data", reader());
  child.stderr!.setEncoding("utf8").on("data", reader());

  const closed = new Promise<number | null>((r) => {
    child.once("error", (e) => ((lastError = e.message), r(null)));
    child.once("close", (c) => r(c));
  });
  const done = closed.then(async (code): Promise<BrowserUsersResult> => {
    const busy = machine?.stop() ?? null;
    gate.close();
    gate.closeAllConnections();
    const planned = go?.starts.length ?? 0;
    // Journeys without an end: the process went away under them.
    for (const id of [...open.keys()])
      write(id, stopWhy ? { error: `tooling: ${stopWhy}` } : refused ? { error: `tooling: the browser users ended because a sign-in was refused (HTTP ${refused})` } : { error: `tooling: the browser users' process ended in the middle of this journey${lastError ? ` (${lastError})` : ""}`, browser_gone: true });
    let closed_processes = 0;
    try { closed_processes = cleanUp(profileDir); } catch (e) { lastError ??= `could not look for left-over Chrome processes: ${(e as Error).message}`; }
    await new Promise<void>((r) => log.end(() => r()));
    const not_started = planned - started - skipped.length;
    const state = stopWhy ? "stopped" : code === 0 && !not_started && !lost ? "finished" : "failed";
    const result: BrowserUsersResult = {
      driver: "k6_browser", users: o.users, planned, started, skipped, not_started, lost, state,
      error: state === "finished" ? null : (stopWhy ?? (refused ? `the browser users' sign-in was refused (HTTP ${refused}); it was not tried again` : lost ? `${lost} result${lost === 1 ? "" : "s"} of the browser users could not be saved or read${lastError ? `: ${lastError}` : ""}` : `the browser users' process ended early (exit ${code})${lastError ? `: ${lastError}` : ""}`)),
      machine: busy, web_vitals: readJson(file("browser-summary.json")) ?? {}, closed_processes, first_visits: visits,
    };
    if (killed) result.error += "; it did not stop in time and was killed";
    try { writeJson(file("browser-users.json"), result); } catch (e) { emit("browser_error", { message: `browser-users.json could not be saved: ${(e as Error).message}` }); }
    return result;
  });

  let late: NodeJS.Timeout;
  const ready = Promise.race([
    new Promise<void>((r) => { visited = r; }),
    done.then(() => {}),
    new Promise<void>((r) => { late = setTimeout(() => { stop(`the first visits were not over after ${VISIT_MAX_S * o.users}s`); void done.then(() => r()); }, VISIT_MAX_S * o.users * 1000); }),
  ]).then(() => { clearTimeout(late); return visitError() ?? stopWhy ?? (visits.length < o.users ? `the browser users ended before their first visits were over${lastError ? `: ${lastError}` : ""}` : null); });

  return {
    ready,
    go: (starts, t0_ms = Date.now()) => {
      machine = sampleMachine();
      go = { t0_ms, starts };
    },
    visits,
    done,
    stop,
    live: () => !go ? `k6 browser: ${visits.length} of ${o.users} first visits done` : `k6 browser: ${open.size} running, ${finished} done${skipped.length ? `, ${skipped.length} skipped` : ""}, ${go.starts.length} planned`,
  };
}
