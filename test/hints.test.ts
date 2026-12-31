import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initProject, paths, readJson, useProject } from "../src/util/paths.js";
import { buildTimeline } from "../src/phases.js";
import { Profile } from "../src/schema/profile.js";
import { runTest } from "../src/run/runner.js";
import { Stats } from "../src/run/stats.js";
import { summarize, type ReportData } from "../src/report/summarize.js";
import { renderSummaryHtml } from "../src/report/summary.js";
import { renderTechnicalHtml } from "../src/report/technical.js";

/** The rules behind these tests are in docs/hint-rules.md. */
const dir = mkdtempSync(join(tmpdir(), "perf-hints-"));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
initProject("demo", dir);
useProject("demo", dir);

type R = { ms?: number; status?: number; code?: number; error?: string; expected?: boolean; blocked?: number; opening?: number };
/** Request `i` of a call, sent `t` seconds after the start. */
type Answer = (t: number, i: number) => R;
const CALLS = { list: ["GET", "/api/items", "open_list"], detail: ["GET", "/api/items/481516", "open_item"], save: ["POST", "/api/items", "save_item"], stock: ["PUT", "/api/stock", "save_item"] } as const;
type Name = keyof typeof CALLS;
const LOAD = { test_type: "load", load: { journeys_per_minute: 60, duration: "2m" } };
const USERS = { test_type: "custom", custom: { unit: "users", start_at: 2, stages: [{ name: "low", duration: "1m", target: 2 }, { name: "up", duration: "10s", target: 8 }, { name: "high", duration: "1m", target: 8 }] } };
const T0 = Date.parse("2026-01-01T00:00:00Z");
let n = 0;

interface Run {
  profile?: any;
  calls?: Partial<Record<Name, Answer>>;
  /** Seconds at which journeys are sent; default: as planned. */
  sent?: number[];
  dropped?: number;
  /** When the journey sent at `t` ends; null: it never did. */
  ends?: (t: number) => number | null;
  users?: number;
  /** Users that k6 has made, at second `t`. */
  made?: (t: number) => number;
  log?: string;
  machine?: any;
  raw?: boolean;
  extra?: any[];
}

/** Writes the files k6 and the runner leave behind, and reads them the way the reports do. */
function run(o: Run = {}): ReportData {
  const id = `h-${++n}`, p: any = Profile.parse({ journey: "shop", environment: "demo", thresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 1, http_error_rate_max_percent: 99 }, browser_observation: { enabled: false }, ...(o.profile ?? LOAD) });
  const tl = buildTimeline(p), stats = new Stats(tl, p.load_tolerance), lines: string[] = [];
  const point = (metric: string, t: number, value: number, tags: Record<string, string> = {}) => {
    stats.add({ metric, t, value, tags });
    lines.push(JSON.stringify({ metric, type: "Point", data: { time: new Date(T0 + t * 1000).toISOString(), value, tags } }));
  };
  const sent = o.sent ?? Array.from({ length: tl.total_s }, (_, i) => i + 0.5);
  const calls = Object.entries(o.calls ?? { list: () => ({}), save: () => ({}) }) as [Name, Answer][];
  const events = sent.map((t, i) => ({ t, add: () => {
    point("journey_started", t, 1);
    for (const [name, answer] of calls) {
      const [method, path, step] = CALLS[name], { ms = 20, status = 200, code = 0, error = "", expected, blocked = 0, opening = 0 } = answer(t, i);
      const tags = { method, name: `${method} http://shop.local${path}?q=1`, step, kind: "measured", status: String(status), ...(code ? { error_code: String(code), error } : {}), ...(expected === undefined ? {} : { expected_response: String(expected) }) }, end = t + (blocked + ms) / 1000;
      for (const [m, v] of [["duration", ms], ["blocked", blocked], ["connecting", opening], ["tls_handshaking", 0], ["sending", 0], ["waiting", ms], ["receiving", 0], ["failed", status >= 200 && status < 400 ? 0 : 1]] as const) point(`http_req_${m}`, end, v, tags);
    }
    const end = o.ends ? o.ends(t) : t + 0.1;
    if (end !== null) point("business_success", end, 1);
  } }));
  events.forEach((e) => e.add());
  if (o.dropped) point("dropped_iterations", tl.total_s / 2, o.dropped);
  for (let t = 0; t < tl.total_s; t++) point("vus", t, o.users ?? (tl.unit === "users" ? (tl.phases.find((x) => t < x.end_s)?.rate_to ?? 0) : 1));
  for (let t = 0; t < tl.total_s; t++) point("vus_max", t, o.made?.(t) ?? 10);
  mkdirSync(paths.run(id), { recursive: true });
  const write = (f: string, v: unknown) => writeFileSync(paths.runFile(id, f), typeof v === "string" ? v : JSON.stringify(v));
  write("timeline.json", { ...tl, observe_phases: [] });
  write("profile.resolved.json", p);
  write("run-meta.json", { t0_ms: T0, state: "finished", k6_exit_code: 0, ended_early_s: null, base_url: "http://shop.local" });
  write("summary.json", { metrics: { business_success: { values: { rate: 1 }, thresholds: { "rate>=0.01": { ok: true } } } } });
  write("k6-options.json", { scenarios: { steady: { maxVUs: 10 } } });
  write("phases.json", tl.phases.map((x) => stats.phaseStats(x.name, undefined, true)));
  if (o.log) write("k6.log", o.log);
  if (o.machine !== null) write("machine.json", o.machine ?? { samples: 100, cpu_avg_percent: 20, cpu_max_percent: 40, peak_share: 0, memory_max_percent: 50 });
  if (o.raw !== false) write("k6.json", lines.join("\n") + "\n");
  return summarize(id);
}
const rules = (d: ReportData) => d.hints!.hints.map((h) => h.rule);
const slow = (ms = 1500): Answer => () => ({ ms });
const fine: Answer = () => ({});

describe("where to look first: the patterns", () => {
  it("one slow API: names the call, the phase, the numbers and the time window", () => {
    const d = run({ calls: { list: fine, detail: (t) => ({ ms: t > 30 ? 1500 : 20 }), save: fine } });
    expect(rules(d)).toEqual(["one_api"]);
    expect(d.hints!.hints[0].evidence).toMatch(/^Steady \(0s to 2m after the start\): slow: GET \/api\/items\/:id in Open Item: median 1\.5 s, p95 1\.5 s, 120 requests, 90 over the limit of 0\.8 s, 0\.02 s at the start of the run, 100% of the time spent waiting for the server\. Fine: /);
  });
  it("one of two writes slow is one API, not all writes; the only write slow says that both fit", () => {
    expect(rules(run({ calls: { list: fine, save: slow(), stock: fine } }))).toEqual(["one_api"]);
    const d = run({ calls: { list: fine, save: slow() } });
    expect(rules(d)).toEqual(["writes"]);
    expect(d.hints!.hints[0].could_be).toContain("only one write call");
    expect(run({ calls: { list: fine, save: slow(), stock: slow() } }).hints!.hints[0]).toMatchObject({ rule: "writes", could_be: expect.not.stringContaining("only one write call") });
  });
  it("all APIs slow together", () => {
    expect(rules(run({ calls: { list: slow(), save: slow() } }))).toEqual(["all_apis"]);
  });
  it("two of three slow, a read and a write: no pattern, but the report says what it saw", () => {
    const d = run({ calls: { list: slow(), detail: fine, save: slow() } });
    expect(rules(d)).toEqual([]);
    expect(d.hints!.none).toMatch(/^No clear pattern\. Slow: GET \/api\/items in Open List.*Server data that is needed: CPU and memory/);
  });
  it("times that keep growing, but not one jump, and not a rise that ends", () => {
    expect(rules(run({ calls: { list: (t) => ({ ms: 50 + t * 6 }), save: fine } }))[0]).toBe("growing");
    expect(rules(run({ calls: { list: (t) => ({ ms: t < 60 ? 50 : 700 }), save: fine } }))).not.toContain("growing");
    expect(rules(run({ calls: { list: (t) => ({ ms: t < 30 ? 50 : t < 90 ? 900 : 400 }), save: fine } }))).not.toContain("growing");
  });
  it("by rate: planned journeys that do not end; by users: more users, the same journeys", () => {
    const d = run({ calls: { list: (t) => ({ ms: 100 + t * 50 }), save: (t) => ({ ms: 100 + t * 50 }) }, ends: (t) => (t % 2 < 1 ? t + 1 : null) });
    expect(rules(d)).toEqual(["completed", "growing", "all_apis"]);
    expect(d.hints!.hints[0].evidence).toContain("60 journeys were planned, only 30 were completed");
    // Fewer journeys end, but nothing is slow: that is no sign of a full server.
    expect(rules(run({ ends: (t) => (t % 2 < 1 ? t + 1 : null) }))).toEqual([]);
    const users = (ms: number, high: number) => run({ profile: USERS, sent: [...Array.from({ length: 60 }, (_, i) => i), ...Array.from({ length: high }, (_, i) => 70 + (i * 60) / high)], calls: { list: (t) => ({ ms: t < 70 ? 300 : ms }), save: (t) => ({ ms: t < 70 ? 300 : ms }) } });
    expect(rules(users(1200, 62))[0]).toBe("completed");
    expect(users(1200, 62).hints!.hints[0].evidence).toContain("the users rose from 2 to 8, but completed journeys only from 60 to 62 per minute");
    expect(rules(users(900, 200))).toEqual(["all_apis"]);
  });
  it("502, 503 and resets; not a few of them, and not HTTP 500", () => {
    const every = (k: number, r: R): Answer => (_, i) => (i % k === 0 ? r : {});
    const d = run({ calls: { list: every(6, { status: 503, ms: 5 }), save: every(12, { status: 0, code: 1220, error: "read: connection reset by peer" }) } });
    expect(rules(d)).toEqual(["errors"]);
    expect(d.hints!.hints[0].evidence).toMatch(/20x HTTP 503, 10x connection reset in Steady.*30 of 240 requests.*20x GET \/api\/items, 10x POST \/api\/items/);
    expect(rules(run({ calls: { list: every(40, { status: 502 }), save: fine } }))).toEqual([]);
    const e500 = run({ calls: { list: fine, save: every(2, { status: 500, ms: 3 }) } });
    expect(rules(e500)).toEqual([]);
    expect(e500.hints!.failed).toContain("60x HTTP 500 at POST /api/items in Steady");
  });
  it("slow connecting with a normal server wait; not when the server is slow too", () => {
    const opening = (ms: number): Answer => (t) => ({ blocked: t < 20 ? 50 : ms, opening: t < 20 ? 50 : ms });
    expect(rules(run({ calls: { list: opening(900), save: fine } }))).toEqual(["connecting"]);
    expect(rules(run({ calls: { list: opening(60), save: fine } }))).toEqual([]);
    expect(rules(run({ calls: { list: opening(900), save: slow() } }))).toEqual(["writes"]);
    expect(rules(run({ calls: { list: (_, i) => (i % 10 ? {} : { status: 0, code: 1211, ms: 0, error: "dial: i/o timeout" }), save: fine } }))).toEqual(["connecting"]);
  });
  it("slow third-party calls come only from the browser steps", async () => {
    const { hintsOf, readHintInput } = await import("../src/report/hints.js");
    const step = (third: number, app = 100) => ({ id: "find_item", kind: "measured", result: "ok", started_at_ms: 1, ended_at_ms: 2, duration_ms: app + third + 50, app_api_ms: app, third_party_ms: third, other_ms: 50, app_calls: 1, third_party_calls: 1, start_phase: "steady", end_phase: "steady" });
    const journeys = (count: number, third: number, app?: number) => Array.from({ length: count }, (_, i) => ({ obs_id: `o-${i}`, status: "complete", success_condition_met: true, steps: [step(third, app)] }));
    const hints = (load: any[], calls?: Run["calls"]) => {
      const d = run({ calls });
      Object.assign(d, { browser_users: { users: 3, machine: null, baseline: null }, baseline: { taken_at: null, problem: null, incomplete: null, list: journeys(3, 40) } });
      d.observations.list = load;
      return hintsOf(d, readHintInput(d.run_id));
    };
    expect(hints(journeys(6, 2000)).hints.map((h) => h.rule)).toEqual(["third_party"]);
    expect(hints(journeys(6, 40, 2000)).hints).toEqual([]);
    expect(hints(journeys(6, 2000), { list: slow(), save: slow() }).hints.map((h) => h.rule)).toEqual(["all_apis"]);
    expect(hints(journeys(4, 2000)).not_enough.join()).toContain("slow third-party calls");
  });
  it("at most three hints", () => {
    const d = run({ calls: { list: (t, i) => (i % 5 ? { ms: 100 + t * 50 } : { status: 503 }), save: (t) => ({ ms: 100 + t * 50 }) }, ends: (t) => (t % 2 < 1 ? t + 1 : null) });
    expect(rules(d)).toEqual(["errors", "completed", "growing"]);
  });
});

describe("where to look first: failed requests", () => {
  const every = (k: number, r: R): Answer => (_, i) => (i % k === 0 ? r : {});
  it("a call that quickly fails is shown as failing with status and count, never as fine", () => {
    for (const status of [500, 429]) {
      const d = run({ calls: { list: fine, detail: slow(), save: every(4, { status, ms: 3 }) } });
      expect(rules(d)).toEqual(["one_api"]);
      const { evidence } = d.hints!.hints[0], [, calm, failing] = /Fine: (.*)\. Failing there: (.*)\.$/.exec(evidence)!;
      expect(calm).not.toContain("Save Item");
      expect(failing).toBe(`POST /api/items in Save Item: 30x HTTP ${status}, 30 of 120 requests`);
      for (const html of [renderSummaryHtml(d), renderTechnicalHtml(d)]) expect(html).toContain(`<b>Failed requests:</b> 30x HTTP ${status} at POST /api/items in Steady.`);
    }
  });
  it("fewer than 5, or fewer than 2%, do not make a call failing, but are listed", () => {
    const d = run({ calls: { list: fine, detail: slow(), save: every(30, { status: 500 }) } });
    expect(d.hints!.hints[0].evidence).toMatch(/Fine: .*Save Item/);
    expect(d.hints!.failed).toBe("4x HTTP 500 at POST /api/items in Steady.");
    const rate = { test_type: "load", load: { journeys_per_minute: 300, duration: "2m" } }, sent = Array.from({ length: 600 }, (_, i) => i / 5);
    expect(run({ profile: rate, sent, calls: { list: fine, detail: slow(), save: every(100, { status: 500 }) } }).hints!.hints[0].evidence).not.toContain("Failing");
  });
  it("without one read that is fine there is no hint about writes", () => {
    expect(rules(run({ calls: { list: every(4, { status: 500 }), save: slow() } }))).toEqual([]);
  });
  it("a status that the journey told k6 to expect is not failed", () => {
    for (const status of [404, 503]) {
      const d = run({ calls: { list: fine, detail: slow(), save: every(4, { status, expected: true }) } });
      expect(d.hints!.failed).toBeNull();
      expect(rules(d)).toEqual(["one_api"]);
      expect(d.hints!.hints[0].evidence).toMatch(/Fine: .*Save Item/);
    }
  });
  it("they are listed for every phase, also when no hint is allowed", () => {
    const d = run({ profile: { test_type: "load", load: { journeys_per_minute: 60, duration: "2m", warmup: "30s" } }, machine: { samples: 100, cpu_avg_percent: 92, cpu_max_percent: 100, peak_share: 0.5, memory_max_percent: 50 }, calls: { list: fine, save: every(4, { status: 500 }) } });
    expect(d.hints!.hints).toEqual([]);
    expect(d.hints!.failed).toBe("8x HTTP 500 at POST /api/items in Warmup; 30x HTTP 500 at POST /api/items in Steady.");
  });
});

describe("where to look first: enough data, and honest words", () => {
  it("a healthy run and a run with a few slow answers get no hint", () => {
    for (const calls of [undefined, { list: fine, save: ((_, i) => ({ ms: i % 10 ? 300 : 3000 })) as Answer }]) {
      const d = run({ calls });
      expect(rules(d)).toEqual([]);
      expect(d.hints!.none).toMatch(/^No clear pattern\. No measured call/);
    }
  });
  it("a timeout is a slow request; a quick 5xx does not make a call look fast", () => {
    const d = run({ calls: { list: fine, save: (_, i) => (i % 3 ? {} : { ms: 30000, status: 0, code: 1050, error: "request timeout" }) } });
    expect(rules(d)).toEqual(["writes"]);
    expect(d.hints!.hints[0].evidence).toContain("40 over the limit of 0.8 s, 40 timed out");
    expect(rules(run({ calls: { list: fine, save: (_, i) => (i % 5 ? { status: 500, ms: 2 } : { ms: 1500 }) } }))).toEqual(["writes"]);
  });
  it("too few samples are named, never called fine", () => {
    const d = run({ profile: { test_type: "load", load: { journeys_per_minute: 10, duration: "1m" } }, sent: [3, 9, 15, 21, 27, 33, 39, 45, 51, 57], calls: { list: slow(), save: slow() } });
    expect(rules(d)).toEqual([]);
    for (const what of ["all APIs slow", "one slow API", "only writes slow", "times that grow", "slow connecting", "completed requests", "third-party"]) expect(d.hints!.not_enough.join("; ")).toContain(what);
  });
  it("never states a cause: a database lock is only something to check", () => {
    const d = run({ calls: { list: fine, save: slow() } });
    const { confirm, ...rest } = d.hints!.hints[0];
    expect(confirm).toContain("lock");
    expect(JSON.stringify(rest)).not.toMatch(/lock|database|caused|because of the/i);
  });
  it("ids, tokens and hosts of an address do not reach the report", async () => {
    const { apiName } = await import("../src/report/hints.js");
    expect(apiName("GET https://x.test/reset/abc?token=1", "GET")).toBe("GET /reset/:id");
    expect(apiName("GET /api/v1/orders/481516", "GET")).toBe("GET /api/v1/orders/:id");
    expect(JSON.stringify(run({ calls: { detail: slow(), list: fine } }).hints)).not.toMatch(/shop\.local|481516|q=1/);
  });
});

describe("where to look first: missing data, a busy load machine and load that was not reached", () => {
  const busy = { samples: 100, cpu_avg_percent: 92, cpu_max_percent: 100, peak_share: 0.5, memory_max_percent: 50 };
  it("without k6.json there is no hint; without CPU data it is weak", () => {
    expect(run({ raw: false, calls: { list: slow(), save: slow() } }).hints).toMatchObject({ hints: [], none: "No hint: request data was not saved." });
    const d = run({ machine: null, calls: { list: slow(), save: slow() } });
    expect(d.hints).toMatchObject({ first: ["The load machine was not measured."], hints: [{ weak: true }] });
    expect(renderSummaryHtml(d)).toContain("weak hint");
  });
  it("a load machine that was too busy gets no server hint, also when only the phase was", () => {
    for (const machine of [busy, { ...busy, cpu_avg_percent: 20, peak_share: 0, phases: { steady: busy } }]) {
      const d = run({ machine, calls: { list: slow(), save: slow() } });
      expect(d.hints!.hints).toEqual([]);
      expect(d.hints!.first[0]).toContain("too busy in Steady");
    }
  });

  const half = Array.from({ length: 60 }, (_, i) => (i < 20 ? i : 20 + (i - 20) * 2.5));
  const short = (o: Run) => run({ sent: half, dropped: 60, users: 10, ends: (t) => t + 5, ...o });
  const waiting: Answer = (t) => ({ ms: t < 20 ? 100 : 5000 });
  it("says the load that was really sent first, then a hint when k6 ran out of users waiting for the server", () => {
    const d = short({ calls: { list: waiting, save: waiting } });
    expect(d.hints!.first).toEqual(["The planned load was not reached in Steady: 60 journeys per minute were planned, 30 were sent (50%), 60 were dropped."]);
    expect(rules(d)).toEqual(["completed", "all_apis"]);
    expect(rules(short({ users: 3, log: '{"level":"warning","msg":"Insufficient VUs, reached 10 active VUs"}', calls: { list: waiting, save: waiting } }))).toEqual(["completed", "all_apis"]);
  });
  it("also when k6 dropped journeys while it created extra users beyond the ready ones", () => {
    const d = short({ users: 3, made: (t) => (t < 60 ? 5 : 9), calls: { list: waiting, save: waiting } });
    expect(d.hints!.first[0]).toContain("not reached");
    expect(rules(d)).toEqual(["completed", "all_apis"]);
  });
  it("without a hint it says only what was measured, never that the server was fine", () => {
    for (const calls of [{ list: waiting, save: waiting }, { list: slow(900), save: slow(900) }]) expect(short({ users: 3, calls }).hints!.none).not.toMatch(/held it back|simply|fine|nothing shows/);
  });
  it("gives no server hint, and says why, when one condition fails", () => {
    const why = (o: Run) => { const d = short(o); expect(d.hints!.hints).toEqual([]); expect(d.hints!.first[0]).toContain("not reached"); return d.hints!.none; };
    expect(why({ users: 3, calls: { list: waiting, save: waiting } })).toContain("at most 3 were active, and it did not drop journeys while creating extra ones. The average wait for the server there was 3.37 s");
    expect(why({ calls: { list: slow(900), save: slow(900) } })).toContain("the average wait for the server did not rise clearly: 0.9 s in Steady, 0.9 s for the same calls at the start");
    expect(why({ calls: { list: (t) => ({ ms: t < 20 ? 100 : 900, blocked: t < 20 ? 10 : 2000, opening: 1 }), save: (t) => ({ ms: t < 20 ? 100 : 900, blocked: t < 20 ? 10 : 2000, opening: 1 }) } })).toContain("only 32% of the request time");
    expect(why({ calls: { list: (t) => ({ ms: t < 20 ? 100 : 2000, blocked: t < 20 ? 10 : 1500, opening: 1 }), save: (t) => ({ ms: t < 20 ? 100 : 2000, blocked: t < 20 ? 10 : 1500, opening: 1 }) } })).toContain("opening connections became slower too");
    expect(why({ users: 3, made: (t) => (t < 60 ? 5 : 9), calls: { list: slow(900), save: slow(900) } })).toContain("did not rise clearly");
    // Extra users without a dropped journey: nothing was lost while k6 created them.
    expect(why({ users: 3, dropped: 0, made: (t) => (t < 60 ? 5 : 9), calls: { list: waiting, save: waiting } })).toContain("did not drop journeys while creating extra ones");
    expect(why({ machine: busy, calls: { list: waiting, save: waiting } })).toContain("too busy");
  });
});

describe("where to look first: in the reports", () => {
  it("both reports show it, escaped, and the verdict does not move", () => {
    const calls = { list: fine, save: slow() };
    const d = run({ calls }), without = run({ calls, raw: false });
    for (const html of [renderSummaryHtml(d), renderTechnicalHtml(d)]) {
      expect(html).toContain("<h2>Where to look first</h2>");
      for (const part of ["Look at:", "Evidence:", "Could also be:", "To confirm, check:", "Only writes are slow"]) expect(html).toContain(part);
    }
    expect(d.verdict_proposal).toEqual(without.verdict_proposal);
    d.hints!.hints[0].evidence = "<script>x</script>";
    expect(renderSummaryHtml(d) + renderTechnicalHtml(d)).not.toContain("<script>x");
  });
  it("the runner measures the load machine also without browser users", async () => {
    const profile: any = Profile.parse({ ...LOAD, load: { journeys_per_minute: 60, duration: "70s" }, journey: "shop", environment: "demo", thresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99, http_error_rate_max_percent: 1 }, browser_observation: { enabled: false } });
    mkdirSync(join(dir, "demo", "journeys", "shop"), { recursive: true });
    writeFileSync(paths.journeyK6("shop"), "// not read by the stand-in for k6\n");
    const env = { name: "demo", type: "test", base_url: "http://127.0.0.1:1", health_check: [], max_journeys_per_minute: 100, required_env_vars: [], variables: {} };
    await runTest({ profile, env, timeline: buildTimeline(profile), observePhases: [], warnings: [] } as any, "h-machine", { k6: [process.execPath, resolve("test/fakes/k6.cjs"), "load"] });
    const m = readJson<any>(paths.runFile("h-machine", "machine.json"));
    expect(m).toMatchObject({ cpu_avg_percent: expect.any(Number), memory_max_percent: expect.any(Number) });
    expect(Object.keys(m.phases)).toEqual(["steady"]);
  }, 20_000);
  it("the rules in the docs name every limit the code uses", () => {
    const doc = readFileSync(resolve("docs/hint-rules.md"), "utf8");
    for (const limit of ["at least 25% of its times", "at least 20 times there", "first 10 requests", "at least 5 such requests, and at least 2%", "fewer than 80% of the planned"]) expect(doc).toContain(limit);
  });
});
