import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { tooBusy, type Machine } from "../browser/machine.js";
import { MIN_BASELINE, MIN_LOAD } from "../browser/pace.js";
import { expectedJourneys, type Timeline } from "../phases.js";
import { isEvaluated } from "../run/runner.js";
import { percentile, type PhaseStats } from "../run/stats.js";
import { formatDuration } from "../util/duration.js";
import { paths, readJson } from "../util/paths.js";
import { baselineGroups } from "./baseline.js";
import { isSlower, mainPart } from "./statement.js";
import type { ReportData } from "./summarize.js";
import { human, secs as seconds } from "./summary.js";

/**
 * "Where to look first": hints from fixed rules, never a cause. The rules, their limits and the reasons are in
 * docs/hint-rules.md, which was written first: change both together. The verdict never reads any of this.
 */
export interface Hint {
  rule: Rule;
  title: string;
  /** The load machine was not measured, so it may be the reason itself. */
  weak: boolean;
  look: string;
  evidence: string;
  could_be: string;
  confirm: string;
}

export interface Hints {
  /** Said before any hint: load not reached, load machine too busy or not measured. */
  first: string[];
  hints: Hint[];
  /** Every request that failed in the whole run, with or without a hint; null when there is none. */
  failed: string | null;
  /** Why there is no hint; null when there is one. */
  none: string | null;
  /** Patterns that could not be judged. Never the same as "no problem". */
  not_enough: string[];
}

const RULES = ["errors", "connecting", "completed", "growing", "third_party", "writes", "one_api", "all_apis"] as const;
type Rule = (typeof RULES)[number];

const MAX_HINTS = 3;
const MIN_SAMPLES = 20;
const START_SAMPLES = 10;
const OVER_LIMIT_SHARE = 0.25;
const MIN_ERRORS = 5;
const MIN_ERROR_SHARE = 0.02;

/** One request of k6. Times in ms; `at` is when it was sent, in seconds since the start of the load. */
export interface Request {
  at: number;
  ms: number;
  blocked: number;
  opening: number;
  waiting: number;
  /** Method and path, without host and ids. */
  api: string;
  step: string;
  write: boolean;
  measured: boolean;
  status: number;
  code: number;
  error: string;
  /** k6 did not expect this status. A journey can tell k6 which other statuses it expects. */
  failed: boolean;
}

/** What hints need from a run besides the report data. */
export interface HintInput {
  requests: Request[];
  /** When each journey ended, in seconds. */
  ended: number[];
  /** Active k6 users over time. */
  users: { at: number; n: number }[];
  /** Users that k6 had made over time, active or not. */
  made: { at: number; n: number }[];
  /** Some requests in the file had no timing parts. */
  broken: boolean;
  timeline: Timeline;
  machine: (Machine & { phases?: Record<string, Machine> }) | null;
  /** k6 logged that it had no free user left. */
  no_free_users: boolean;
  /** The most users k6 may use; null when that is not one number (mixed tests, tests by users). */
  max_users: number | null;
}

// The same rule as for the calls of the browser (`mask` in chrome/split.ts): what looks like an id or follows a word like "token".
const odd = (x: string) => /[\d@%=;]|[A-Z]{8}|[bcdfghjklmnpqrstvwxz]{7}/.test(x) || x.length > 40 || (x.length >= 12 && (x.match(/[a-z][A-Z]/g) ?? []).length * 4 > x.length);
const SECRET = /token|secret|passw|invit|reset|verif|activat|confirm|magic|otp|session|api-?key|share|code/i;
export function apiName(name: string, method: string): string {
  const path = name.replace(/^[A-Z]+ /, "").replace(/^https?:\/\/[^/]*/i, "").replace(/[?#].*$/, "") || "/";
  return `${method} ${path.split("/").map((x, i, a) => (/^v\d+$/i.test(x) || (!odd(x) && !(x && SECRET.test(a[i - 1] ?? "")) && !(/[._]/.test(x) && /^(user|member|customer|account|profile)s?$/i.test(a[i - 1] ?? ""))) ? x : ":id")).join("/").slice(0, 60)}`;
}

/** Line by line: the file of a long test is larger than the longest string Node can hold. */
function* linesOf(file: string): Generator<string> {
  const fd = openSync(file, "r"), buf = Buffer.alloc(1 << 20), text = new StringDecoder("utf8");
  let rest = "";
  try {
    for (let n = readSync(fd, buf); n > 0; n = readSync(fd, buf)) {
      const lines = (rest + text.write(buf.subarray(0, n))).split("\n");
      rest = lines.pop()!;
      yield* lines;
    }
    if (rest) yield rest;
  } finally {
    closeSync(fd);
  }
}

const PARTS: Record<string, "blocked" | "connecting" | "tls" | "waiting"> = {
  http_req_blocked: "blocked", http_req_connecting: "connecting", http_req_tls_handshaking: "tls", http_req_waiting: "waiting",
};

/** Null when the run did not keep the raw data of k6. */
export function readHintInput(runId: string): HintInput | null {
  const file = paths.runFile(runId, "k6.json"), timeline = readJson<Timeline>(paths.runFile(runId, "timeline.json"));
  if (!existsSync(file) || !timeline) return null;
  const raw: { d: any; parts: Record<string, number> }[] = [];
  const ended: number[] = [], users: HintInput["users"] = [], made: HintInput["made"] = [];
  let zero: number | null = readJson(paths.runFile(runId, "run-meta.json"))?.t0_ms ?? null;
  for (const line of linesOf(file)) {
    if (!line.includes('"Point"')) continue;
    let j: any;
    try { j = JSON.parse(line); } catch { continue; } // the last line of a killed k6
    if (j.type !== "Point") continue;
    const at = Date.parse(j.data.time);
    zero ??= at;
    if (j.metric === "http_req_duration") raw.push({ d: j.data, parts: {} });
    else if (j.metric === "business_success") ended.push((at - zero) / 1000);
    else if (j.metric === "vus") users.push({ at: (at - zero) / 1000, n: j.data.value });
    else if (j.metric === "vus_max") made.push({ at: (at - zero) / 1000, n: j.data.value });
    else if (PARTS[j.metric] && raw.length) {
      // k6 writes all parts of one request right after its duration.
      const last = raw[raw.length - 1];
      if (last.d.time === j.data.time && last.d.tags?.name === j.data.tags?.name) last.parts[PARTS[j.metric]] = j.data.value;
    }
  }
  const whole = raw.filter((r) => Object.keys(r.parts).length === 4);
  const requests = whole.map(({ d, parts }): Request => {
    const t = d.tags ?? {}, method = String(t.method ?? "GET"), status = Number(t.status) || 0;
    return {
      at: (Date.parse(d.time) - zero! - d.value - parts.blocked) / 1000,
      ms: d.value, blocked: parts.blocked, opening: parts.connecting + parts.tls, waiting: parts.waiting,
      api: apiName(String(t.name ?? t.url ?? ""), method), step: t.pj ? `${t.pj}: ${t.step}` : String(t.step ?? ""),
      write: !["GET", "HEAD", "OPTIONS"].includes(method), measured: t.kind === "measured",
      status, code: Number(t.error_code) || 0, error: String(t.error ?? ""),
      failed: t.expected_response ? t.expected_response !== "true" : status < 200 || status >= 400,
    };
  }).sort((a, b) => a.at - b.at);
  const log = paths.runFile(runId, "k6.log");
  const scenarios = Object.values<any>(readJson(paths.runFile(runId, "k6-options.json"))?.scenarios ?? {});
  let no_free_users = false;
  if (existsSync(log)) for (const line of linesOf(log)) if (line.includes("Insufficient VUs")) { no_free_users = true; break; }
  return {
    requests, ended, users, made, broken: raw.length - whole.length > raw.length / 100, timeline,
    machine: readJson(paths.runFile(runId, "machine.json")) ?? null, no_free_users,
    max_users: !timeline.parts && scenarios.length && scenarios.every((s) => s.maxVUs) ? Math.max(...scenarios.map((s) => s.maxVUs)) : null,
  };
}

const timedOut = (r: Request) => r.code === 1050 || r.status === 504;
const reset = (r: Request) => r.failed && isReset(r);
const isReset = (r: Request) => [502, 503].includes(r.status) || [1201, 1220].includes(r.code) || (!r.status && /\bEOF\b|connection reset|forcibly closed|broken pipe/i.test(r.error));
const notOpened = (r: Request) => !r.status && ((r.code >= 1010 && r.code < 1050) || (r.code >= 1100 && r.code < 1200) || (r.code >= 1210 && r.code < 1220) || (r.code >= 1300 && r.code < 1400));
/** A quick error answer would make a call look fast. A timeout is a slow request, never missing data. */
const hasTime = (r: Request) => timedOut(r) || (r.status > 0 && r.status < 500);
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);
/** Windows measures an answer within one clock tick as 0. */
const secs = (ms: number | null) => (ms !== null && ms < 1 ? "under 1 ms" : seconds(ms));
const mid = (v: number[]) => percentile(v, 50) ?? 0;
const rose = (now: number, was: number) => now >= 2 * was && now >= was + 200;
const share = (n: number, of: number) => `${n} of ${of}`;
const list = (v: string[]) => (v.length < 2 ? v.join("") : `${v.slice(0, -1).join(", ")} and ${v.at(-1)}`);

interface Call {
  name: string;
  api: string;
  write: boolean;
  median: number;
  slow: boolean;
  /** Not slow and not failing. */
  fine: boolean;
  text: string;
}

/** What one rule says about one phase. `strength` picks the phase whose numbers are shown. */
type Finding = { state: "no" } | { state: "few"; why: string } | { state: "hit"; strength: number; title: string; look: string; evidence: string; could_be: string; confirm: string };
const no: Finding = { state: "no" };
const few = (why: string): Finding => ({ state: "few", why });

const NAMES: Record<Rule, string> = {
  errors: "HTTP 502, 503 or connection resets", connecting: "slow connecting", completed: "completed requests that do not follow the load", growing: "times that grow at constant load",
  third_party: "slow third-party calls", writes: "only writes slow", one_api: "one slow API", all_apis: "all APIs slow",
};
const SERVER_DATA = "Server data that is needed: CPU and memory of the app server, database load, lock waits and slow queries, and the server's own time per request, all for the time of the test.";

export function hintsOf(d: ReportData, input: HintInput | null): Hints {
  const out: Hints = { first: [], hints: [], failed: null, none: null, not_enough: [] };
  const stop = (none: string): Hints => ({ ...out, none });
  const evaluated = d.load.phases.filter(isEvaluated), missed = evaluated.filter((p) => !p.reached);
  for (const p of missed) out.first.push(`The planned load was not reached in ${human(p.name)}: ${sentText(d, p)}.`);
  if (!d.load.phases.length) return stop("No hint: no load was sent.");
  if (!input) return stop("No hint: request data was not saved.");
  if (input.broken || !input.requests.length) return stop("No hint: the request data of k6 is not complete.");

  const { requests: all, timeline: tl, machine } = input;
  const held = evaluated.filter((p) => p.target_from === p.target_to);
  out.failed = failedText(all, tl);
  const busy = [...new Set([...held, ...missed])].filter((p) => tooBusy(machine?.phases?.[p.name] ?? machine));
  if (busy.length) {
    out.first.push(`The load machine was too busy in ${list(busy.map((p) => human(p.name)))}, so it may have made the times longer itself.`);
    return stop("No server hint: with a load machine that was too busy, the times say nothing sure about the server.");
  }
  if (!machine) out.first.push("The load machine was not measured.");

  const start = startOf(all, tl);
  for (const p of missed) {
    const why = noServerHint(p, input, start);
    if (why) return stop(`No server hint, because the planned load was not reached and ${why}.`);
  }
  if (!held.length) return stop("Not enough data: no phase with a constant load ran to its end.");

  const limit: number | undefined = d.profile?.thresholds?.response_time?.p95_ms;
  const phases = held.map((p) => {
    // Tests with a fixed number of journeys end before their planned time.
    const end = tl.open_ended ? Math.min(p.end_s, (all.at(-1)?.at ?? 0) + 0.001) : p.end_s;
    const requests = all.filter((r) => r.at >= p.start_s && r.at < end);
    const failing = failingOf(requests);
    return { p, end, requests, failing, calls: callsOf(requests, start, limit, failing), when: `${human(p.name)} (${formatDuration(Math.round(p.start_s))} to ${formatDuration(Math.round(end))} after the start)` };
  });
  type Ph = (typeof phases)[number];

  const rules: Record<Rule, (x: Ph) => Finding> = {
    errors: ({ requests, when }) => {
      if (requests.length < MIN_SAMPLES) return few(`fewer than ${MIN_SAMPLES} requests in a phase`);
      const bad = requests.filter(reset);
      if (bad.length < MIN_ERRORS || bad.length < requests.length * MIN_ERROR_SHARE) return no;
      const kinds = count(bad.map((r) => (r.status ? `HTTP ${r.status}` : "connection reset"))), apis = count(bad.map((r) => r.api));
      return {
        state: "hit", strength: bad.length / requests.length, title: "Requests were refused or broken off",
        look: "The load balancer or proxy, and whether an app instance restarted or was full.",
        evidence: `${kinds} in ${when}: ${share(bad.length, requests.length)} requests, the first after ${formatDuration(Math.round(bad[0].at))}, the last after ${formatDuration(Math.round(bad.at(-1)!.at))}. By API: ${apis}.`,
        could_be: "a deployment or restart at that moment, a rate limit, a firewall or a network device.",
        confirm: "proxy and app logs in that time window, restarts, healthy instances, queue and connection limits.",
      };
    },
    connecting: ({ requests, calls, when }) => {
      const opened = requests.filter((r) => r.opening > 0).map((r) => r.opening), failed = requests.filter(notOpened).length;
      const manyFailed = failed >= MIN_ERRORS && failed >= requests.length * MIN_ERROR_SHARE;
      if (opened.length < MIN_SAMPLES && !manyFailed) return few(`fewer than ${MIN_SAMPLES} new connections in a phase`);
      const before = all.filter((r) => r.opening > 0 && r.at < tl.total_s / 4).slice(0, START_SAMPLES).map((r) => r.opening);
      const now = mid(opened), was = before.length >= 5 ? mid(before) : null;
      if (!(manyFailed || now >= 1000 || (was !== null && rose(now, was))) || calls.some((c) => c.slow)) return no;
      return {
        state: "hit", strength: now + failed, title: "Opening a connection is slow, but waiting for the server is not",
        look: "The network path, the TLS end point and the limit for new connections.",
        evidence: `${when}: ${opened.length} new connections took ${secs(now)} each (median)${was === null ? "" : `, ${secs(was)} at the start of the run`}${failed ? `, and ${failed} could not be opened` : ""}. No measured call was slow: ${calls.map((c) => c.text).join("; ") || "no call has enough times"}.`,
        could_be: "the network of the load machine, DNS, a proxy or VPN.",
        confirm: "connection counts at the load balancer, TLS and accept-queue metrics, the same test from another network.",
      };
    },
    completed: (x) => {
      const { p, end, calls, when } = x;
      const done = (a: number, b: number) => input.ended.filter((t) => t >= a && t < b).length;
      const text = { look: "Something with a fixed size in the app: workers, threads or a connection pool.", could_be: "a rate limit, full CPU on the server, a slow service behind it, too few users in k6.", confirm: "busy and waiting workers, pool use, queue length and server CPU in that time window." };
      const waits = () => `Waiting for the server was ${waitShare(x.requests)}% of the request time.`;
      if (tl.unit === "users") {
        const enough = (y: Ph) => y.end - y.p.start_s >= 30 && done(y.p.start_s, y.end) >= MIN_SAMPLES;
        const lower = phases.filter((y) => y.end <= p.start_s && p.target_to >= 1.25 * y.p.target_to && enough(y)).at(-1);
        if (!lower || end - p.start_s < 30) return few("it needs two load levels of at least 30 s in a test by users");
        const rate = (y: Ph) => (done(y.p.start_s, y.end) * 60) / (y.end - y.p.start_s);
        const load = p.target_to / lower.p.target_to - 1, [was, now] = [rate(lower), rate(x)], wait = (y: Ph) => mean(y.requests.filter(hasTime).map((r) => r.waiting));
        if (now / was - 1 >= load / 4 || wait(x) < 1.2 * wait(lower) || !calls.some((c) => c.slow)) return no;
        return { state: "hit", strength: load, title: "Completed journeys do not keep up with the load", ...text, evidence: `From ${human(lower.p.name)} to ${when} the users rose from ${lower.p.target_to} to ${p.target_to}, but completed journeys only from ${Math.round(was)} to ${Math.round(now)} per minute. ${waits()}` };
      }
      const half = p.start_s + (end - p.start_s) / 2, planned = expectedJourneys(tl, half, end);
      if (end - half < 30 || planned < MIN_SAMPLES) return few(`it needs ${MIN_SAMPLES} planned journeys in the second half of a phase, and at least 30 s`);
      const ended = done(half, end);
      if (ended >= 0.8 * planned || !calls.some((c) => c.slow)) return no;
      return { state: "hit", strength: 1 - ended / planned, title: "Completed journeys do not keep up with the load", ...text, evidence: `Second half of ${when}: ${Math.round(planned)} journeys were planned, only ${ended} were completed. ${waits()} Slow calls: ${calls.filter((c) => c.slow).map((c) => c.text).join("; ")}.` };
    },
    growing: ({ p, end, requests, when }) => {
      if (!p.reached) return few("a phase that did not reach its load has no constant load");
      if (end - p.start_s < 60) return few("no phase with a constant load lasts 60 s");
      const part = (end - p.start_s) / 4;
      let judged = false;
      const growing: { text: string; ratio: number }[] = [];
      for (const [name, rs] of grouped(requests.filter((r) => r.measured && hasTime(r)))) {
        const quarters = [0, 1, 2, 3].map((i) => rs.filter((r) => r.at >= p.start_s + i * part && (i === 3 || r.at < p.start_s + (i + 1) * part)).map((r) => r.ms));
        if (quarters.some((q) => q.length < START_SAMPLES)) continue;
        judged = true;
        const m = quarters.map(mid), steps = [1, 2, 3].map((i) => [m[i - 1], m[i]]);
        if (rose(m[3], m[0]) && steps.every(([a, b]) => b >= 0.9 * a) && steps.filter(([a, b]) => b >= 1.15 * a && b >= a + 50).length >= 2)
          growing.push({ text: `${name}: ${m.map((v) => secs(v)).join(", then ")}`, ratio: m[3] / Math.max(1, m[0]) });
      }
      if (!judged) return few(`fewer than ${START_SAMPLES} times of a call in each quarter of a phase`);
      if (!growing.length) return no;
      return {
        state: "hit", strength: Math.max(...growing.map((g) => g.ratio)), title: "Times keep growing although the load stays the same",
        look: "Something that fills up while the test runs: a queue, a table, memory, open connections.",
        evidence: `${when}, median in each quarter of that time: ${growing.map((g) => g.text).join("; ")}.`,
        could_be: "caches or data that grow because of the test itself, a background job, other load on the same server.",
        confirm: "memory and garbage collection, queue length, open connections and row counts over the same time.",
      };
    },
    third_party: ({ p, calls, when }) => {
      const rows = baselineGroups(d).filter((g) => g.phases.length === 1 && g.phases[0] === p.name).flatMap((g) => g.rows)
        .filter((r) => r.kind === "measured" && r.diff_ms !== null && r.base.parts && r.load.parts && r.base.samples >= MIN_BASELINE && r.load.samples >= MIN_LOAD);
      if (!rows.length) return few(`it needs browser steps with ${MIN_BASELINE} good times without load and ${MIN_LOAD} during load`);
      if (calls.some((c) => c.slow)) return no;
      const grew = rows.filter((r) => {
        const [b, l] = [r.base.parts!, r.load.parts!];
        return !r.uneven && isSlower(r.base.ms!, r.diff_ms!) && mainPart({ app: l.app - b.app, third: l.third - b.third, other: l.other - b.other }, r.diff_ms!)?.[0] === "third-party services";
      });
      if (!grew.length) return no;
      return {
        state: "hit", strength: Math.max(...grew.map((r) => r.diff_ms!)), title: "Only third-party calls became slow",
        look: "The outside service that this step calls.",
        evidence: `Browser steps in ${when}: ${grew.map((r) => `${human(r.id)} took ${secs(r.load.ms)} (${r.load.samples} journeys), without load ${secs(r.base.ms)} (${r.base.samples}); third-party time rose from ${secs(r.base.parts!.third)} to ${secs(r.load.parts!.third)}`).join("; ")}. No measured API call of k6 was slow there.`,
        could_be: "the internet connection of the load machine, a limit for the test account at that service.",
        confirm: "the status page and usage limits of the service, and the times of its calls in the browser.",
      };
    },
    writes: ({ calls, when }) => {
      const writes = calls.filter((c) => c.write), reads = calls.filter((c) => !c.write);
      if (!writes.length || !reads.length) return few(`it needs a write and a read with ${MIN_SAMPLES} times each`);
      if (!writes.every((c) => c.slow) || reads.some((c) => c.slow) || !reads.some((c) => c.fine)) return no;
      const single = new Set(writes.map((c) => c.api)).size === 1;
      return {
        state: "hit", strength: worst(writes), title: "Only writes are slow", look: `What happens only when data is saved (${list([...new Set(writes.map((c) => c.api))])}).`,
        evidence: `${when}: slow: ${writes.map((c) => c.text).join("; ")}. Fine: ${reads.filter((c) => c.fine).map((c) => c.text).join("; ")}.`,
        could_be: `a slow check, mail or outside call during the save${single ? "; or just this one API, because the journey has only one write call" : ""}.`,
        confirm: "database lock waits, slow write statements, index and disk times, calls made during a save.",
      };
    },
    one_api: (x) => {
      const { calls, when } = x, slow = calls.filter((c) => c.slow), fine = calls.filter((c) => c.fine);
      if (calls.length < 2) return few(`it needs two measured calls with ${MIN_SAMPLES} times each`);
      if (new Set(slow.map((c) => c.api)).size !== 1 || !fine.length || rules.writes(x).state === "hit") return no;
      return {
        state: "hit", strength: worst(slow), title: "One API is slow, the others are not", look: `The code and the queries of ${list(slow.map((c) => c.name))}.`,
        evidence: `${when}: slow: ${slow.map((c) => c.text).join("; ")}. Fine: ${fine.map((c) => c.text).join("; ")}.`,
        could_be: "larger answers or special test data for that call, a service that only this API uses.",
        confirm: "server traces and slow queries for that API, answer size, the same call by hand with the same data.",
      };
    },
    all_apis: ({ calls, when }) => {
      if (new Set(calls.map((c) => c.api)).size < 2) return few(`it needs calls of two APIs with ${MIN_SAMPLES} times each`);
      if (!calls.every((c) => c.slow)) return no;
      return {
        state: "hit", strength: worst(calls), title: "All APIs are slow together", look: "What all APIs share: server CPU and memory, the database, the proxy, the network.",
        evidence: `${when}: ${calls.map((c) => c.text).join("; ")}.`,
        could_be: "the network of the load machine, other traffic on the same server.",
        confirm: "CPU, memory and database load of the server in that time window, and server-side times of the same requests.",
      };
    },
  };

  for (const rule of RULES) {
    const found = phases.map((x) => ({ x, f: rules[rule](x) }));
    const hits = found.flatMap(({ x, f }) => (f.state === "hit" ? [{ x, f }] : [])).sort((a, b) => b.f.strength - a.f.strength);
    if (hits.length) {
      const { state, strength, evidence, ...text } = hits[0].f;
      const { failing } = hits[0].x;
      const failingText = failing.size ? ` Failing there: ${[...failing.values()].join("; ")}.` : "";
      const also = hits.slice(1).map((h) => human(h.x.p.name));
      out.hints.push({ rule, weak: !machine, ...text, evidence: `${evidence}${failingText}${also.length ? ` The same pattern in ${list(also)}.` : ""}` });
    } else if (found.every(({ f }) => f.state === "few")) out.not_enough.push(`${NAMES[rule]} (${(found[0].f as { why: string }).why})`);
  }
  out.hints = out.hints.slice(0, MAX_HINTS);
  if (!out.hints.length) {
    const slow = phases.flatMap((x) => x.calls.filter((c) => c.slow).map((c) => `${c.text} in ${human(x.p.name)}`));
    out.none = `No clear pattern. ${slow.length ? `Slow: ${slow.join("; ")}.` : `No measured call with enough requests was slow${out.failed ? "" : ", and no request failed"}.`} ${SERVER_DATA}`;
  }
  return out;
}

const worst = (calls: Call[]) => Math.max(...calls.filter((c) => c.slow).map((c) => c.median));
const waitShare = (rs: Request[]) => Math.round((100 * rs.reduce((a, r) => a + r.waiting, 0)) / Math.max(1, rs.reduce((a, r) => a + r.blocked + r.ms, 0)));
function count(names: string[]): string {
  const n = new Map<string, number>();
  for (const x of names) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([x, k]) => `${k}x ${x}`).join(", ");
}

const callName = (r: Request) => `${r.api} in ${human(r.step)}`;
function grouped(rs: Request[]): Map<string, Request[]> {
  const out = new Map<string, Request[]>();
  for (const r of rs) { const k = callName(r), v = out.get(k); if (v) v.push(r); else out.set(k, [r]); }
  return out;
}

const failure = (r: Request) => (r.status ? `HTTP ${r.status}` : timedOut(r) ? "timeout" : "no answer");

/** Measured calls with enough failed requests in a phase, also those with too few times to judge. */
function failingOf(rs: Request[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, v] of grouped(rs.filter((r) => r.measured))) {
    const bad = v.filter((r) => r.failed);
    if (bad.length >= MIN_ERRORS && bad.length >= v.length * MIN_ERROR_SHARE) out.set(name, `${name}: ${count(bad.map(failure))}, ${share(bad.length, v.length)} requests`);
  }
  return out;
}

/** All failed requests of the run, setup calls too, by the phase in which they were sent. */
function failedText(all: Request[], tl: Timeline): string | null {
  const bad = all.filter((r) => r.failed), place = (r: Request) => tl.phases.find((p) => r.at >= p.start_s && r.at < p.end_s)?.name;
  const parts = [...new Set(bad.map(place))].map((name) => `${count(bad.filter((r) => place(r) === name).map((r) => `${failure(r)} at ${r.api}`))} ${name === undefined ? "outside the planned phases" : `in ${human(name)}`}`);
  return parts.length ? `${parts.join("; ")}.` : null;
}

/** The first requests of each call, when the run had only just begun. Calls that came too late or too rarely have none. */
function startOf(all: Request[], tl: Timeline): Map<string, Request[]> {
  const early = grouped(all.filter((r) => r.at < tl.total_s / 4 && hasTime(r)));
  return new Map([...early].filter(([, v]) => v.length >= START_SAMPLES).map(([k, v]) => [k, v.slice(0, START_SAMPLES)]));
}

/** The measured calls of a phase with enough times to judge. */
function callsOf(rs: Request[], start: Map<string, Request[]>, limit: number | undefined, failing: Map<string, string>): Call[] {
  return [...grouped(rs.filter((r) => r.measured && hasTime(r)))].filter(([, v]) => v.length >= MIN_SAMPLES).map(([name, v]) => {
    const ms = v.map((r) => r.ms), median = mid(ms), over = limit ? ms.filter((t) => t >= limit).length : 0, late = v.filter(timedOut).length;
    const first = start.get(name), was = first ? mid(first.map((r) => r.ms)) : null;
    const slow = over >= OVER_LIMIT_SHARE * v.length && over > 0 || (was !== null && rose(median, was));
    const text = `${name}: median ${secs(median)}, p95 ${secs(percentile(ms, 95))}, ${v.length} requests` +
      (slow ? `${limit ? `, ${over} over the limit of ${secs(limit)}` : ""}${late ? `, ${late} timed out` : ""}${was === null ? "" : `, ${secs(was)} at the start of the run`}, ${waitShare(v)}% of the time spent waiting for the server` : "");
    return { name, api: v[0].api, write: v[0].write, median, slow, fine: !slow && !failing.has(name), text };
  });
}

function sentText(d: ReportData, p: PhaseStats): string {
  if (d.unit === "users") return `${p.target_users} users were planned, ${p.active_users ?? "an unknown number"} were active (${p.achieved_percent}%)${p.planned_iterations ? `, and ${p.started} of ${p.planned_iterations} journeys were started` : ""}`;
  const perMin = (n: number) => Math.round((n * 600) / (p.end_s - p.start_s)) / 10;
  return `${perMin(p.expected)} journeys per minute were planned, ${perMin(p.started)} were sent (${p.achieved_percent}%), ${p.dropped} were dropped`;
}

/** Why a phase that missed its load allows no hint about the server, or null when it does. */
function noServerHint(p: PhaseStats, input: HintInput, start: Map<string, Request[]>): string | null {
  const active = input.users.filter((u) => u.at >= p.start_s && u.at < p.end_s).reduce((m, u) => Math.max(m, u.n), 0);
  const at = human(p.name);
  const here = input.requests.filter((r) => r.at >= p.start_s && r.at < p.end_s);
  const ready = input.made[0]?.n ?? 0, made = input.made.filter((u) => u.at >= p.start_s && u.at < p.end_s).reduce((m, u) => Math.max(m, u.n), 0);
  const ranOut = input.no_free_users || (input.max_users !== null && active >= input.max_users);
  if (!ranOut && !(p.dropped > 0 && made > ready))
    return `k6 was not measured to be short of users in ${at}: at most ${active} were active, and it did not drop journeys while creating extra ones${here.length ? `. The average wait for the server there was ${secs(mean(here.map((r) => r.waiting)))}` : ""}`;
  if (waitShare(here) <= 50) return `waiting for the server was only ${waitShare(here)}% of the request time in ${at}`;
  const rs = here.filter((r) => hasTime(r) && start.has(callName(r)));
  if (rs.length < MIN_SAMPLES) return `there are too few requests to compare ${at} with the start of the run`;
  // The same calls in the same mix, so that a rarer call does not look like a change.
  const was = (part: (r: Request) => number) => mean(rs.map((r) => mean(start.get(callName(r))!.map(part))));
  const wait = [was((r) => r.waiting), mean(rs.map((r) => r.waiting))], open = [was((r) => r.blocked), mean(rs.map((r) => r.blocked))];
  if (!rose(wait[1], wait[0])) return `the average wait for the server did not rise clearly: ${secs(wait[1])} in ${at}, ${secs(wait[0])} for the same calls at the start of the run`;
  if (open[1] - open[0] > (wait[1] - wait[0]) / 4 || here.filter(notOpened).length > here.length / 10) return `opening connections became slower too in ${at}, so the network may be the reason`;
  return null;
}

export function hintsHtml(h: Hints | undefined, esc: (s: string) => string): string {
  if (!h) return "";
  const li = (label: string, text: string) => `<li><b>${label}:</b> ${esc(text)}</li>`;
  return `<h2>Where to look first</h2>` +
    h.first.map((t) => `<p><b>${esc(t)}</b></p>`).join("") +
    (h.none ? `<p>${esc(h.none)}</p>` : `<p class="note">Hints from fixed rules, the most specific first. They say where to look, not what the cause is, and they do not change the result.</p>`) +
    h.hints.map((x, i) => `<p><b>${i + 1}. ${esc(x.title)}</b>${x.weak ? " (weak hint: the load machine was not measured)" : ""}</p><ul>${li("Look at", x.look)}${li("Evidence", x.evidence)}${li("Could also be", x.could_be)}${li("To confirm, check", x.confirm)}</ul>`).join("") +
    (h.failed ? `<p><b>Failed requests:</b> ${esc(h.failed)}</p>` : "") +
    (h.not_enough.length ? `<p class="note">Not enough data to judge: ${esc(h.not_enough.join("; "))}.</p>` : "");
}
