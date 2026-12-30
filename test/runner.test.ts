import { Environment, healthCheckUrl, secretNames } from "../src/schema/environment.js";
import { validationStatus, precheckInputs, staleInputs } from "../src/precheck.js";
import type { ValidationVerdict } from "../src/run/smoke.js";
import { afterAll, describe, it, expect } from "vitest";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, utimesSync, cpSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import { paths, useProject, initProject, projectContents, removeProject, projectFile, projectRoot, readJson } from "../src/util/paths.js";
import { Profile, profileName, observedJourney } from "../src/schema/profile.js";
import { validateYamlText } from "../src/schema/load.js";
import { smokeOptions, toK6Options, vuSizing, mixedScript } from "../src/mapping/k6.js";
import { buildTimeline, expectedJourneys, resolveObservePhases, phaseAt, phasesRun, defaultObservePhases } from "../src/phases.js";
import { parseDuration } from "../src/util/duration.js";
import { Stats } from "../src/run/stats.js";
import { baselineJourneys, baselineTime, notARun, prepareBaseline, readBaseline, runBlocked, takeBaseline } from "../src/baseline.js";
import { baselineCells, baselineGroups, baselineNotes, notableRows, takenAt } from "../src/report/baseline.js";
import { writeChromePlan } from "../src/chrome/write.js";
import { summarize, proposeVerdict, TOOLING, finalVerdict, stuckAt, type ReportData } from "../src/report/summarize.js";
import { firstVisitTexts, visitorText, waits } from "../src/report/browser.js";
import { compareRuns } from "../src/report/compare.js";
import { loadReached, runTest, summarizeObservation } from "../src/run/runner.js";
import { baselineStarts, isK6Browser, journeysPerPhase, plannedJourneys, starts, startsInLoad } from "../src/browser/pace.js";
import { approveBrowserLogin, browserLoginMissing, browserLoginStatus } from "../src/browser/login.js";
import { cleanUp, ourProcesses, type Proc } from "../src/browser/processes.js";
import { judgeMachine, sampleMachine, tooBusy } from "../src/browser/machine.js";
import { browserEnv, startBrowserUsers } from "../src/browser/users.js";
import { cleanOutput, firstVisit, firstVisitPlan, isGone, FILES_JS, PAGE_TEXT_JS, keepEvidence, redactor, runJourney, secretValues, signIn, signedInJs } from "../lib/browser-core.js";
import { formatEvent, silenceMs, statusLine } from "../src/run/watch.js";
import { customerStatement, statement, statementLines, PART_MIN_PERCENT, SLOWER_MIN_MS, SLOWER_MIN_PERCENT, STATEMENT_TITLE } from "../src/report/statement.js";
import { latencies, secs, thresholdRow, renderSummaryHtml, splitCells, callCells, hasSplit } from "../src/report/summary.js";
import { renderTechnicalHtml } from "../src/report/technical.js";
import { observationSentence, renderMarkdown } from "../src/report/render.js";
import { phaseResults, phaseRows } from "../src/report/phases.js";
import { k6Available, k6Env, parseLogLine, startK6, stopK6, freePort } from "../src/run/k6.js";
import { buildChromePlan } from "../src/chrome/plan.js";
import { appHosts, serverText } from "../src/chrome/split.js";
import { PAGE_PROPERTY, installJs } from "../src/chrome/page.js";
import { estimateChromeTime, fitProblems } from "../src/chrome/fit.js";
import { boundRanges, measuredTime, stepRange, stepTime } from "../src/chrome/duration.js";
import { lintChromeSteps, lintK6Script, lintK6Warnings, loadBundle, loadChromeSteps, planLine, shortPhases, type Bundle } from "../src/validate.js";
import { assembleObservation, keepScreenshot, readObservations } from "../src/chrome/observation.js";
import { ChromeSteps } from "../src/schema/journey.js";

/** Limit for a test that starts a process or a server: slow on a busy CI machine. Other tests keep the 5 s of vitest. */
const PROCESS_MS = 20_000;

/** Temp folders of this suite: remembered, and only these are removed when it ends. */
const tempDirs: string[] = [];
const tempDir = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d; };
afterAll(() => { for (const d of tempDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const projectsDir = tempDir("perf-projects-");
initProject("demo", projectsDir);
useProject("demo", projectsDir);

const tpl = (t: string) =>
  readFileSync(`templates/profiles/${t}.yaml`, "utf8").replace("journey: CHANGE_ME", "journey: demo").replace("environment: CHANGE_ME", "environment: env");

/** The load template as a human changes it for Claude in Chrome. */
const inClaude = (y: string) =>
  y.replace("driver: k6_browser", "driver: claude_in_chrome").replace(/^ *browser_users:.*\n/m, "").replace("  # journeys_per_phase: 1", "  journeys_per_phase: 1").replace("# baseline_journeys: 3", "baseline_journeys: 1");

const mixedTpl = () =>
  readFileSync("templates/profiles/mixed.yaml", "utf8")
    .replace("name: CHANGE_ME", "name: shop_mix")
    .replace("environment: CHANGE_ME", "environment: env")
    .replace("journey: CHANGE_ME_1,", "journey: browse,")
    .replace("journey: CHANGE_ME_2,", "journey: checkout,")
    .replace("  journey: CHANGE_ME_2", "  journey: checkout");

/** Load template with the `load:` block replaced. */
const loadWith = (block: string) => tpl("load").replace(/^load:\n[\s\S]*?(?=^# Phases)/m, `load:\n${block}\n`);

const parse = (text: string) => {
  const r = validateYamlText(text, Profile);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.value;
};

describe("durations", () => {
  it("parses friendly durations", () => {
    expect(parseDuration("30s")).toBe(30);
    expect(parseDuration("2m")).toBe(120);
    expect(parseDuration("1m30s")).toBe(90);
    expect(parseDuration(45)).toBe(45);
    expect(() => parseDuration("two minutes")).toThrow();
  });
});

describe("projects", () => {
  it("selects only an existing, named project and keeps the previous one on error", () => {
    expect(() => useProject(undefined, projectsDir)).toThrow("missing --project <name>. Projects: demo");
    expect(() => useProject("other", projectsDir)).toThrow('unknown project "other"');
    expect(() => useProject("..", projectsDir)).toThrow("unknown project");
    expect(paths.run("r1")).toBe(join(projectsDir, "demo", "runs", "r1"));
  });
  it("init-project creates the files to fill in, never overwrites, rejects path names", () => {
    expect(existsSync(paths.environment("demo"))).toBe(true);
    expect(() => initProject("demo", projectsDir)).toThrow("already exists");
    expect(() => initProject("../x", projectsDir)).toThrow("usage");
  });
  it("remove-project deletes only the named, confirmed project, and never during a test", () => {
    const dir = tempDir("perf-remove-");
    for (const n of ["shop", "shop2"]) initProject(n, dir);
    const run = join(dir, "shop", "runs", "r1");
    mkdirSync(run, { recursive: true });
    const status = join(run, "status.json");
    writeFileSync(status, '{"state":"running"}');
    expect(projectContents("shop", dir).find((c) => c.entry === "runs/")).toMatchObject({ files: 1, bytes: 19 });

    for (const confirm of [undefined, "", "shop2", "SHOP"]) expect(() => removeProject("shop", confirm, dir)).toThrow("nothing deleted");
    for (const bad of ["..", ".", "", "shop/runs", "other"]) expect(() => removeProject(bad, bad, dir)).toThrow("nothing deleted");
    expect(() => removeProject("shop", "shop", dir)).toThrow("a test is running");
    expect(existsSync(status)).toBe(true);

    utimesSync(status, new Date(0), new Date(0)); // a crashed run must not block removal forever
    removeProject("shop", "shop", dir);
    expect(readdirSync(dir)).toEqual(["shop2"]);
    expect(projectContents("shop2", dir).length).toBeGreaterThan(0);
  });
  it("profile paths stay inside the selected project", () => {
    const f = join(projectRoot(), "profiles", "a", "load.yaml");
    expect(projectFile("profiles/a/load.yaml")).toBe(f);
    expect(projectFile(f)).toBe(f);
    expect(() => projectFile(join(projectsDir, "other", "profiles", "a", "load.yaml"))).toThrow("not inside project");
  });
});

describe("templates", () => {
  for (const t of ["load", "stress", "spike", "custom"]) it(`${t} template is valid once journey/env are set`, () => expect(parse(tpl(t)).test_type).toBe(t));
  it("mixed template is valid once name/env/journeys are set", () => expect(parse(mixedTpl()).test_type).toBe("mixed"));
  it("mixed template placeholders fail validation until edited", () => {
    const r = validateYamlText(readFileSync("templates/profiles/mixed.yaml", "utf8").replace("environment: CHANGE_ME", "environment: env"), Profile);
    expect(r.ok).toBe(false);
  });
});

describe("defaults", () => {
  it("fills every nested default when a profile leaves the sections out", () => {
    const p = parse("test_type: load\njourney: demo\nenvironment: env\nload: { journeys_per_minute: 10, duration: 1m }\nthresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99 }");
    expect(p.load_tolerance).toEqual({ min_achieved_percent: 90, max_dropped_percent: 5 });
    expect(p.virtual_users).toEqual({ expected_journey_seconds: 5 });
    expect(p.browser_observation).toEqual({ enabled: true, driver: "claude_in_chrome", browser_users: 3, journeys_per_phase: 1, baseline_journeys: 1, max_wait_for_result: 30, max_steps: 20, settle: 30, slow_without_load: { step_seconds: 1, page_seconds: 2.5 } });
    expect(p.live_summary_every).toBe(30);
    const e = Environment.parse({ name: "e", type: "test", base_url: "https://x.test", max_journeys_per_minute: 1 });
    expect(e.health_check).toEqual([{ path: "/", expect_status: 200, timeout_seconds: 10 }]);
  });
});

describe("friendly errors", () => {
  it("names a missing value and a value of the wrong type differently", () => {
    const msg = (load: string) => {
      const r = validateYamlText(tpl("spike").replace(/peak_rate: \d+/, load), Profile);
      return r.ok ? "" : r.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    };
    expect(msg("")).toContain("spike.peak_rate: required value is missing");
    expect(msg("peak_rate: fast")).toContain("peak_rate must be a whole number");
  });
  it("points at typos with a suggestion and a line number", () => {
    const r = validateYamlText(tpl("load").replace("journeys_per_minute: 30", "journey_per_minute: 30"), Profile);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const typo = r.errors.find((e) => e.message.includes("journey_per_minute"));
    expect(typo?.message).toContain('did you mean "journeys_per_minute"');
    expect(typo?.line).toBeGreaterThan(5);
  });
  it("rejects fractional rates and bad durations", () => {
    const r = validateYamlText(tpl("load").replace("journeys_per_minute: 30", "journeys_per_minute: 2.5").replace("duration: 5m", "duration: five"), Profile);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.path)).toEqual(expect.arrayContaining(["load.journeys_per_minute", "load.duration"]));
  });
  it("rejects unknown test_type", () => {
    const r = validateYamlText(tpl("load").replace("test_type: load", "test_type: soak"), Profile);
    expect(r.ok).toBe(false);
  });
});

describe("load mapping", () => {
  const p = parse(tpl("load"));
  const o = toK6Options(p, "r1");
  it("uses constant-arrival-rate for steady, ramping for warmup", () => {
    expect(o.scenarios.steady).toMatchObject({ executor: "constant-arrival-rate", rate: 30, timeUnit: "1m", duration: "300s", startTime: "30s" });
    expect(o.scenarios.warmup).toMatchObject({ executor: "ramping-arrival-rate", startRate: 0, stages: [{ duration: "30s", target: 30 }] });
  });
  it("maps thresholds", () => {
    expect(o.thresholds["http_req_duration{kind:measured}"]).toEqual(["p(95)<800", "p(99)<1500"]);
    expect(o.thresholds.business_success).toEqual(["rate>=0.99"]);
    expect(o.thresholds.http_req_failed).toEqual(["rate<=0.01"]);
  });
  it("sizes VUs from peak rate x journey time", () => {
    expect(vuSizing(p, buildTimeline(p))).toEqual({ preAllocatedVUs: 4, maxVUs: 10 });
  });
});

describe("stress mapping", () => {
  const p = parse(tpl("stress"));
  const tl = buildTimeline(p);
  it("builds steps up to max_rate with ramps between", () => {
    expect(tl.phases.filter((x) => x.name.startsWith("step_")).map((x) => x.rate_to)).toEqual([10, 20, 30, 40, 50, 60]);
    expect(tl.phases[1]).toMatchObject({ name: "ramp_to_step_2", kind: "ramp", rate_from: 10, rate_to: 20 });
    expect(tl.total_s).toBe(6 * 120 + 5 * 10);
  });
  it("uses ramping-arrival-rate", () => {
    const s = toK6Options(p, "r").scenarios.stress as any;
    expect(s.executor).toBe("ramping-arrival-rate");
    expect(s.startRate).toBe(10);
    expect(s.stages.slice(0, 3)).toEqual([{ duration: "120s", target: 10 }, { duration: "10s", target: 20 }, { duration: "120s", target: 20 }]);
  });
  it("resolves aliases", () => {
    expect(resolveObservePhases(tl, ["first_step", "last_step", "bogus"])).toEqual({ phases: ["step_1", "step_6"], unknown: ["bogus"] });
  });
});

describe("spike mapping", () => {
  const p = parse(tpl("spike"));
  const tl = buildTimeline(p);
  it("has normal, ramp_up, peak, ramp_down, recovery", () => {
    expect(tl.phases.map((x) => x.name)).toEqual(["normal", "ramp_up", "peak", "ramp_down", "recovery"]);
    expect((toK6Options(p, "r").scenarios.spike as any).stages).toEqual([
      { duration: "120s", target: 10 },
      { duration: "20s", target: 60 },
      { duration: "120s", target: 60 },
      { duration: "20s", target: 10 },
      { duration: "120s", target: 10 },
    ]);
  });
  it("integrates expected journeys over ramps", () => {
    expect(expectedJourneys(tl, 0, 60)).toBeCloseTo(10);
    expect(expectedJourneys(tl, 120, 140)).toBeCloseTo(((10 + 60) / 2) * (20 / 60));
    expect(phaseAt(tl, 150)?.name).toBe("peak");
  });
});

describe("reachability", () => {
  const p = parse(tpl("load").replace("  warmup: 30s", ""));
  const tl = buildTimeline(p);
  it("flags load not reached below tolerance", () => {
    const s = new Stats(tl, p.load_tolerance);
    for (let i = 0; i < 25; i++) s.add({ metric: "journey_started", t: i * 2.4, value: 1, tags: {} });
    const w = s.window(0, 60);
    expect(w.achieved_percent).toBeCloseTo(83.3, 0);
    expect(w.reached).toBe(false);
    for (let i = 0; i < 4; i++) s.add({ metric: "journey_started", t: 59, value: 1, tags: {} });
    expect(s.window(0, 60).reached).toBe(true);
  });
  it("the last phase includes journeys that time out after it ended, an earlier phase does not", () => {
    const tl = buildTimeline(parse(tpl("spike")));
    const s = new Stats(tl, { min_achieved_percent: 90, max_dropped_percent: 5 });
    const late = tl.total_s + 25;
    s.add({ metric: "http_req_duration", t: late, value: 30000, tags: { kind: "measured" } });
    s.add({ metric: "business_success", t: late, value: 0, tags: {} });
    s.add({ metric: "http_req_failed", t: late, value: 1, tags: {} });
    expect(s.phaseStats("recovery")).toMatchObject({ business_failed: 1, http_failed: 1, p95_ms: 30000 });
    expect(s.phaseStats("peak")).toMatchObject({ business_failed: 0, http_failed: 0, p95_ms: null });
  });
  it("only measured requests count for latency", () => {
    const s = new Stats(tl, p.load_tolerance);
    s.add({ metric: "http_req_duration", t: 1, value: 100, tags: { kind: "measured" } });
    s.add({ metric: "http_req_duration", t: 1, value: 9000, tags: { kind: "setup" } });
    expect(s.window(0, 10).p95_ms).toBe(100);
  });
});

describe("log parsing", () => {
  it("reads T0 and results from k6 json logs", () => {
    expect(parseLogLine('{"level":"info","msg":"PERF_T0 1700000000000","source":"console"}').t0).toBe(1700000000000);
    expect(parseLogLine('{"level":"info","msg":"PERF_RESULT {\\"ok\\":true,\\"result\\":1,\\"failures\\":[],\\"ms\\":5}"}').result?.ok).toBe(true);
  });
});

describe("verdict proposal", () => {
  const base = (): ReportData =>
    ({
      state: "finished",
      k6_exit_code: 0,
      test_type: "load",
      thresholds: [{ metric: "business_success", rule: "rate>=0.99", ok: true, actual: "100%" }],
      load: { phases: [{ name: "steady", reached: true, achieved_percent: 99, dropped_percent: 0 }] },
      observations: { planned_phases: ["steady"], total: 1, complete: 1, incomplete: 0, skipped: [], browser_limit_s: null, worst_measured_s: 1, list: [{ obs_id: "o", status: "complete" }] },
    }) as any;
  it("says why when the journey script stopped the run", () => {
    const v = proposeVerdict({ ...base(), state: "failed", k6_exit_code: 108, k6_errors: ["login refused"] });
    expect(v.verdict).toBe("INCONCLUSIVE");
    expect(v.reasons.join("; ")).toContain("stopped the run: login refused");
  });
  it("PASS when everything holds", () => expect(proposeVerdict(base()).verdict).toBe("PASS"));
  it("PASS with a note when a browser journey ran outside the phase it was planned for", () => {
    const d = base();
    d.observations.list = [{ obs_id: "peak-1", status: "complete", phase_requested: "peak", phases_spanned: ["ramp_down", "recovery"] } as any];
    const v = proposeVerdict(d);
    expect(v.verdict).toBe("PASS");
    expect(v.reasons.join("; ")).toContain("browser not fully measured in peak: observation peak-1 ran in ramp_down and recovery");
    d.thresholds[0].ok = false;
    expect(proposeVerdict(d).verdict).toBe("FAIL");
  });
  it("PASS when the browser journey stayed inside its phase", () => {
    const d = base();
    d.observations.list = [{ obs_id: "steady-1", status: "complete", phase_requested: "steady", phases_spanned: ["steady"] } as any];
    expect(proposeVerdict(d).verdict).toBe("PASS");
  });
  it("INCONCLUSIVE when load not reached, even if thresholds pass", () => {
    const d = base();
    d.load.phases[0].reached = false;
    expect(proposeVerdict(d).verdict).toBe("INCONCLUSIVE");
  });
  it("FAIL on threshold or incomplete observation", () => {
    const d = base();
    d.thresholds[0].ok = false;
    expect(proposeVerdict(d).verdict).toBe("FAIL");
    const e = base();
    (e.observations.list[0] as any).status = "incomplete";
    expect(proposeVerdict(e).verdict).toBe("FAIL");
  });
  const phase = (name: string, target: number, o = {}) => ({
    name, target_from: target, target_to: target, reached: true, achieved_percent: 100, dropped_percent: 0,
    avg_ms: 100, p95_ms: 200, p99_ms: 300, measured_total: 200, business_total: 100, business_failed: 0, http_total: 200, http_failed: 0, ...o,
  });
  const limits = { thresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99, http_error_rate_max_percent: 1 } };
  const stress = (...phases: unknown[]) => Object.assign(base(), { test_type: "stress", profile: limits, load: { phases } }) as ReportData;
  it("FAIL when a threshold broke and the load was not reached: a collapsed system is not 'unknown'", () => {
    const d = base();
    d.load.phases[0].reached = false;
    d.thresholds[0].ok = false;
    expect(proposeVerdict(d).verdict).toBe("FAIL");
  });
  it("FAIL when one step breaks a limit that the whole run hides, and names the capacity", () => {
    const v = proposeVerdict(stress(phase("step_1", 60), phase("step_2", 120), phase("step_3", 180, { p95_ms: 1200 })));
    expect(v.verdict).toBe("FAIL");
    expect(v.reasons.join("; ")).toContain("limit broken in step_3: p95 1200ms (limit 800ms)");
    expect(v.reasons.join("; ")).toContain("held up to step_2 (120/min); first broken at step_3 (180/min)");
    expect(proposeVerdict(stress(phase("step_1", 60, { business_failed: 3 }))).verdict).toBe("FAIL");
  });
  it("names no capacity when a higher step held after a lower one broke", () => {
    const r = proposeVerdict(stress(phase("step_1", 60), phase("step_2", 120, { p95_ms: 1200 }), phase("step_3", 180), phase("step_4", 240, { p95_ms: 1200 }))).reasons.join("; ");
    expect(r).toContain("no clear capacity. Limits or load broke at step_2 (120/min), step_4 (240/min), but higher steps up to step_3 (180/min) held");
    expect(r).not.toContain("held up to");
  });
  it("notes a browser step that passed but took longer than its max wait", () => {
    const d = base();
    const rec = JSON.stringify({ id: "open", result: "ok", started_at_ms: 1, ended_at_ms: 22584, duration_ms: 22583, success: true });
    const plan = { mode: "observe", steps: [{ n: 1, id: "open", kind: "measured", do: "", commits: false, max_wait_ms: 20000 }] } as any;
    d.observations.list = [{ ...assembleObservation({ obs_id: "s-1", phase_requested: "steady", outputs: [rec] }, plan), phases_spanned: ["steady"] } as any];
    const v = proposeVerdict(d);
    expect(v.verdict).toBe("PASS");
    expect(v.reasons.join("; ")).toContain("browser step open in s-1 took 22.6s, over its 20s max wait");
    // A page open that is only known as a range is not over its max wait when it may have been fast.
    Object.assign(d.observations.list[0].steps[0], { duration_ms: null, duration_range_ms: [300, 22583], nav: { first_paint_ms: 300 } });
    expect(proposeVerdict(d).reasons.join("; ")).not.toContain("max wait");
  });
  it("per-phase limits skip ramps, tiny samples and a single failure", () => {
    const v = proposeVerdict(stress(phase("step_1", 60, { p95_ms: 1200, measured_total: 10, business_total: 5, business_failed: 1 }), phase("ramp_to_step_2", 120, { target_from: 60, p95_ms: 1200 }), phase("step_2", 120)));
    expect(v.verdict).toBe("PASS");
    expect(v.reasons.join("; ")).toContain("no breaking point found up to step_2");
  });
  it("shows a 100% success rule as 100%, not 1%", () => {
    expect(thresholdRow({ metric: "business_success", rule: "rate>=1", ok: true, actual: "" })[1]).toBe("At least 100%");
    expect(thresholdRow({ metric: "business_success", rule: "rate>=0.995", ok: true, actual: "" })[1]).toBe("At least 99.5%");
  });
  it("words fit any journey, and a fast answer is not shown as 0 s", () => {
    expect(thresholdRow({ metric: "business_success", rule: "rate>=1", ok: true, actual: "" })[0]).toBe("Journeys completed correctly");
    expect([0, 0.04, 1.46, 9.96, 10, 800].map(secs)).toEqual(["0 s", "under 0.1 ms", "1.5 ms", "10 ms", "0.01 s", "0.8 s"]);
  });
  it("latencies have one decimal at most", () => {
    expect(latencies({ avg_ms: 0.2721, p95_ms: 1.0083, p99_ms: null } as any)).toBe("0.3 / 1 / -");
  });
  it("live lines use the local time of the run id", () => {
    expect(formatEvent({ event: "k6_error", at: new Date(2026, 0, 2, 3, 4, 5).toISOString(), message: "x" })).toBe("03:04:05 K6_ERROR x");
  });
  it("INCONCLUSIVE when k6 did not finish", () => {
    const d = base();
    d.state = "failed";
    expect(proposeVerdict(d).verdict).toBe("INCONCLUSIVE");
  });
});

describe("load options B, C, D (virtual users)", () => {
  it("B: users + duration -> constant-vus, warmup -> ramping-vus", () => {
    const p = parse(loadWith("  users: 20\n  duration: 5m\n  warmup: 30s"));
    const o = toK6Options(p, "r");
    expect(o.scenarios.warmup).toMatchObject({ executor: "ramping-vus", startVUs: 0, stages: [{ duration: "30s", target: 20 }] });
    expect(o.scenarios.steady).toMatchObject({ executor: "constant-vus", vus: 20, duration: "300s", startTime: "30s" });
    expect(buildTimeline(p)).toMatchObject({ unit: "users", peak_rate: 20, total_s: 330 });
  });
  it("C: users + iterations -> shared-iterations with default max_duration 10m", () => {
    const p = parse(loadWith("  users: 20\n  iterations: 500"));
    expect(toK6Options(p, "r").scenarios.steady).toMatchObject({ executor: "shared-iterations", vus: 20, iterations: 500, maxDuration: "600s" });
    expect(buildTimeline(p)).toMatchObject({ iterations: 500, open_ended: true, total_s: 600 });
  });
  it("D: users + iterations_per_user -> per-vu-iterations", () => {
    const p = parse(loadWith("  users: 4\n  iterations_per_user: 25\n  max_duration: 2m"));
    expect(toK6Options(p, "r").scenarios.steady).toMatchObject({ executor: "per-vu-iterations", vus: 4, iterations: 25, maxDuration: "120s" });
    expect(buildTimeline(p).iterations).toBe(100);
  });
  it("rejects mixed-up combinations with a clear message", () => {
    const msgs = (block: string) => {
      const r = validateYamlText(loadWith(block), Profile);
      return r.ok ? [] : r.errors.map((e) => e.message);
    };
    expect(msgs("  journeys_per_minute: 10\n  users: 5\n  duration: 1m").join()).toContain("exactly ONE of journeys_per_minute");
    expect(msgs("  users: 5\n  duration: 1m\n  iterations: 10").join()).toContain("exactly ONE of duration, iterations");
    expect(msgs("  users: 5\n  iterations: 10\n  warmup: 10s").join()).toContain("warmup works only with a duration");
    expect(msgs("  journeys_per_minute: 10\n  iterations: 10").join()).toContain("iterations work only with users");
  });
  it("users reachability compares active VUs with target", () => {
    const p = parse(loadWith("  users: 10\n  duration: 1m"));
    const s = new Stats(buildTimeline(p), p.load_tolerance);
    for (let t = 0; t < 30; t++) s.add({ metric: "vus", t, value: 10, tags: {} });
    expect(s.window(0, 30)).toMatchObject({ reached: true, active_users: 10, target_users: 10 });
    const s2 = new Stats(buildTimeline(p), p.load_tolerance);
    for (let t = 0; t < 30; t++) s2.add({ metric: "vus", t, value: 6, tags: {} });
    expect(s2.window(0, 30).reached).toBe(false);
  });
  it("iteration modes are reached only if every planned journey started", () => {
    const p = parse(loadWith("  users: 2\n  iterations: 10\n  max_duration: 1m"));
    const s = new Stats(buildTimeline(p), p.load_tolerance);
    for (let t = 0; t < 9; t++) s.add({ metric: "vus", t, value: 2, tags: {} }), s.add({ metric: "journey_started", t, value: 1, tags: {} });
    expect(s.phaseStats("steady")).toMatchObject({ reached: false, planned_iterations: 10, started: 9 });
    s.add({ metric: "journey_started", t: 9, value: 1, tags: {} });
    expect(s.phaseStats("steady").reached).toBe(true);
  });
  it("iteration runs that end before k6 samples `vus` are judged on journeys alone", () => {
    const p = parse(loadWith("  users: 3\n  iterations: 30"));
    const s = new Stats(buildTimeline(p), p.load_tolerance);
    for (let i = 0; i < 30; i++) s.add({ metric: "journey_started", t: i / 100, value: 1, tags: {} });
    expect(s.phaseStats("steady")).toMatchObject({ reached: true, achieved_percent: 100, active_users: null });
  });
});

describe("custom stages", () => {
  it("rate unit -> one ramping-arrival-rate with named phases", () => {
    const p = parse(tpl("custom"));
    const tl = buildTimeline(p);
    expect(tl.phases.map((x) => x.name)).toEqual(["ramp_up", "hold", "ramp_up_2", "hold_2", "ramp_down"]);
    const s = toK6Options(p, "r").scenarios.custom as any;
    expect(s).toMatchObject({ executor: "ramping-arrival-rate", startRate: 0, timeUnit: "1m" });
    expect(s.stages[0]).toEqual({ duration: "120s", target: 30 });
    expect(defaultObservePhases(tl, "custom")).toEqual(["hold_2"]);
  });
  it("users unit -> ramping-vus", () => {
    const p = parse(tpl("custom").replace("unit: journeys_per_minute", "unit: users"));
    expect(toK6Options(p, "r").scenarios.custom).toMatchObject({ executor: "ramping-vus", startVUs: 0 });
  });
  it("unnamed stages get stage_N; duplicate names are rejected", () => {
    const base = tpl("custom").replace(/  stages:\n[\s\S]*?(?=\n# Phases)/, "  stages:\n    - { duration: 1m, target: 5 }\n    - { duration: 1m, target: 5 }");
    expect(buildTimeline(parse(base)).phases.map((x) => x.name)).toEqual(["stage_1", "stage_2"]);
    const dup = tpl("custom").replace("name: hold_2,", "name: hold,   ");
    expect(validateYamlText(dup, Profile).ok).toBe(false);
  });
});

describe("mixed journeys", () => {
  const p = parse(mixedTpl());
  const o = toK6Options(p, "r");
  it("one warmup + steady scenario per journey, tagged and exec'd separately", () => {
    expect(Object.keys(o.scenarios)).toEqual(["browse_warmup", "browse_steady", "checkout_warmup", "checkout_steady"]);
    expect(o.scenarios.checkout_steady).toMatchObject({ executor: "constant-arrival-rate", rate: 18, exec: "j_checkout", tags: { pj: "checkout" } });
  });
  it("thresholds apply to the mix and to every journey", () => {
    expect(o.thresholds["http_req_duration{kind:measured,pj:browse}"]).toEqual(o.thresholds["http_req_duration{kind:measured}"]);
    expect(o.thresholds["business_success{pj:checkout}"]).toBeDefined();
  });
  it("generated entry script imports each journey", () => {
    const js = mixedScript(p);
    expect(js).toContain("import { journey as j_browse } from '../../journeys/browse/k6.js';");
    expect(js).toContain("export { j_browse, j_checkout };");
  });
  it("timeline sums journeys; names and observed journey resolve", () => {
    const tl = buildTimeline(p);
    expect(tl.peak_rate).toBe(60);
    expect(tl.parts?.map((x) => x.timeline.peak_rate)).toEqual([42, 18]);
    expect([profileName(p), observedJourney(p)]).toEqual(["shop_mix", "checkout"]);
  });
  it("the mix is reached only if every journey reached its own rate", () => {
    const tl = buildTimeline(p);
    const s = new Stats(tl, p.load_tolerance);
    // steady starts at 30s; 60s window: browse expects 42, checkout 18
    for (let i = 0; i < 42; i++) s.add({ metric: "journey_started", t: 30 + i, value: 1, tags: { pj: "browse" } });
    for (let i = 0; i < 10; i++) s.add({ metric: "journey_started", t: 30 + i, value: 1, tags: { pj: "checkout" } });
    expect(s.window(30, 90, "browse").reached).toBe(true);
    expect(s.window(30, 90, "checkout").reached).toBe(false);
    expect(s.window(30, 90).reached).toBe(false);
  });
  it("rejects mixing users and journeys_per_minute, and duplicates", () => {
    const bad = mixedTpl().replace("journey: checkout, journeys_per_minute: 18", "journey: checkout, users: 5");
    expect(validateYamlText(bad, Profile).ok).toBe(false);
    const dup = mixedTpl().replace("journey: checkout,", "journey: browse,");
    expect(validateYamlText(dup, Profile).ok).toBe(false);
  });
});

describe("evaluation rules added after the first demo run", () => {
  const base = (): ReportData =>
    ({
      state: "finished",
      k6_exit_code: 0,
      test_type: "load",
      thresholds: [{ metric: "business_success", rule: "rate>=0.99", ok: true, actual: "100%" }],
      load: { phases: [{ name: "warmup", reached: false, achieved_percent: 50, dropped_percent: 0 }, { name: "steady", reached: true, achieved_percent: 104, dropped_percent: 0 }] },
      observations: { planned_phases: ["steady"], total: 1, complete: 1, incomplete: 0, skipped: [], browser_limit_s: null, worst_measured_s: 1, list: [{ obs_id: "o", status: "complete" }] },
    }) as any;
  it("warmup never decides load reachability", () => expect(proposeVerdict(base()).verdict).toBe("PASS"));
  it("a tooling-caused incomplete observation is INCONCLUSIVE, not FAIL", () => {
    const d = base();
    d.observations.list[0] = { obs_id: "o", status: "incomplete", failure_cause: "tooling", error: "Detached while handling command" } as any;
    const v = proposeVerdict(d);
    expect(v.verdict).toBe("INCONCLUSIVE");
    expect(v.reasons.join(" ")).toContain("tooling");
  });
  it("every error the observer marks as tooling counts as tooling; a missing page result does not", () => {
    expect(TOOLING.test('tooling: Failed to execute JavaScript: CDP sendCommand "Runtime.evaluate" timed out after 45000ms')).toBe(true);
    expect(TOOLING.test("expected result not visible within 30s")).toBe(false);
  });
  it("small windows get one journey of slack", () => {
    const p = parse(tpl("load").replace("  warmup: 30s", ""));
    const s = new Stats(buildTimeline(p), p.load_tolerance);
    s.add({ metric: "journey_started", t: 1, value: 1, tags: {} });
    expect(s.window(0, 4).reached).toBe(true); // expected 2, started 1
  });
});

// ---- Chrome plan: generated page JS executed against a tiny fake DOM --------------------------------------
type FakeEl = { text?: string; value?: string; tag?: string; onClick?: () => void; visible?: boolean };
function fakePage(els: Record<string, FakeEl>, bodyText: () => string) {
  const store = new Map<string, string>();
  const mk = (sel: string, e: FakeEl) => ({
    sel,
    get innerText() { return e.text ?? ""; },
    get value() { return e.value ?? ""; },
    tagName: e.tag ?? "BUTTON",
    children: [] as unknown[],
    get offsetWidth() { return e.visible === false ? 0 : 1; },
    offsetHeight: 1,
    getClientRects: () => [1],
    click: () => e.onClick?.(),
    focus: () => {}, blur: () => {}, dispatchEvent: () => true,
    _e: e,
  });
  const all = () => Object.entries(els).map(([k, e]) => mk(k, e));
  class HTMLInputElement {}
  Object.defineProperty(HTMLInputElement.prototype, "value", { set(this: any, v: string) { this._e.value = v; }, configurable: true });
  const g = globalThis as any;
  g.HTMLInputElement = HTMLInputElement; g.HTMLTextAreaElement = HTMLInputElement;
  g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)), removeItem: (k: string) => void store.delete(k) };
  g.location = { href: "https://x.test/create", origin: "https://x.test", pathname: "/create" };
  g.document = {
    get body() { return { innerText: bodyText() }; },
    querySelector: (sel: string) => all().find((e) => e.sel === sel) ?? null,
    querySelectorAll: (sel: string) => (sel === "body *" ? all() : all().filter((e) => sel.split(",").map((x) => x.trim()).includes(e.sel) || e.sel.startsWith(sel + "#"))),
  };
  delete g[PAGE_PROPERTY]; // a new page
  g.requestAnimationFrame = (f: () => void) => setTimeout(f, 5);
  g.MutationObserver = class { constructor(public cb: () => void) {} observe() { g.__changed = this.cb; } disconnect() { g.__changed = undefined; } };
  return store;
}
const controlSteps = (steps: object[]) => ({ journey: "c", start_url: "{{base_url}}/controls.html", stop_rule: "stop", success: { selector: "h1" }, steps: steps.map((s) => ({ kind: "measured", do: "x", max_wait: "3s", ...s })) });
const controls = (steps: object[], base = "https://x.test") => buildChromePlan(ChromeSteps.parse(controlSteps(steps)), base, 3, 50);
/** Run the plan like the observer (every javascript item, in order), keep the outputs verbatim, assemble like the runner. */
async function runOutputs(plan: ReturnType<typeof buildChromePlan>): Promise<string[]> {
  const outputs: string[] = [];
  for (const chunk of plan.chunks)
    for (const item of chunk) if (item.name === "javascript_tool") outputs.push(String(await new Function(`return (async () => ${item.input.text as string})()`)()));
  return outputs;
}
async function runChunks(plan: ReturnType<typeof buildChromePlan>): Promise<any> {
  const outputs = await runOutputs(plan);
  for (const o of outputs) expect(o.length).toBeLessThan(1000);
  return assembleObservation({ obs_id: "t", outputs }, plan);
}

describe("chrome plan", () => {
  const base = (steps: unknown[], success: Record<string, unknown> = { text: "Done" }) =>
    ChromeSteps.parse({ journey: "demo", start_url: "{{base_url}}/create", stop_rule: "stop", success, steps });
  const typeName = { id: "name", kind: "measured", do: "type name", action: "type", selector: "#n", value: "PERF {{run_id}} {{uid}}", expect_selector: "#n" };

  it("substitutes run_id and data, resolves {{uid}} in the page, and refuses unknown placeholders", () => {
    const cs = base([typeName, { id: "phone", kind: "measured", do: "phone", action: "type", selector: "#p", value: "{{data.phone}}", expect_selector: "#p" }]);
    const plan = buildChromePlan(cs, "https://x.test/", 30, 50, { dataRow: { phone: "555-0101" }, runId: "run-1" });
    const text = JSON.stringify(plan.chunks);
    expect(text).toContain("555-0101");
    expect(text).toContain('type:[\\"#n\\",\\"PERF run-1 {{uid}}\\"]');
    expect(text).not.toMatch(/\{\{\s*(run_id|data\.phone|base_url)\s*\}\}/);
    expect(() => buildChromePlan(cs, "https://x.test", 30, 50, { runId: "r" })).toThrow(/unresolved placeholder \{\{data\.phone\}\}.*test_data\.file/);
    const bad = base([typeName]);
    bad.start_url = "{{base_url}}/{{uid}}";
    expect(() => buildChromePlan(bad, "https://x.test", 30, 50)).toThrow(/unresolved placeholder \{\{uid\}\}/);
  });

  it("runs a journey in few batch calls: open start URL + reset first, collect last", () => {
    const steps = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, kind: "measured", do: `s${i}`, action: "none", expect_text: "x" }));
    const plan = buildChromePlan(base(steps), "https://x.test", 30, 50, { runId: "r" });
    expect(plan.chunks).toHaveLength(2);
    expect(plan.chunks[0].slice(0, 3).map((b) => b.name)).toEqual(["navigate", "computer", "javascript_tool"]);
    expect(plan.chunks[0][0].input.url).toBe("https://x.test/create");
    expect(String(plan.chunks[1].at(-1)!.input.text)).toContain("summary: true");
    expect(plan.chunks.flat().filter((b) => b.name === "javascript_tool")).toHaveLength(1 + 20 + 4 + 1); // begin, steps, time splits (5 steps each), summary
    expect(plan.steps.map((s) => s.n)).toEqual(steps.map((_, i) => i + 1));
  });

  it("no browser call ends between a step and one that needs what it left open", () => {
    const callsOf = (n: number, joined: number[], start = "{{base_url}}/create") => {
      const cs = base(Array.from({ length: n }, (_, i) => ({ id: `s${i}`, kind: "measured", do: "x", ...(i === 0 && start !== "{{base_url}}/create" ? { action: "navigate", url: start } : { action: "none" }), expect_text: "x", ...(joined.includes(i) ? { with_previous: true } : {}) })));
      return buildChromePlan(cs, "https://x.test", 30, 50, { runId: "r" }).chunks.map((c) => c.flatMap((b) => String(b.input.text ?? "").match(/\.step\(\{n:(\d+)/)?.[1] ?? []).map((x) => Number(x) - 1));
    };
    const sizes = (c: number[][]) => c.map((x) => x.length);
    expect(sizes(callsOf(24, []))).toEqual([12, 12]);
    expect(sizes(callsOf(24, [8, 10, 12, 14, 15, 17]))).toEqual([13, 11]); // finish what is open: still two calls
    expect(sizes(callsOf(24, [10, 11, 12, 13, 14, 15]))).toEqual([9, 12, 3]); // too long to finish: the group starts the next call
    expect(sizes(callsOf(16, Array.from({ length: 15 }, (_, i) => i + 1)))).toEqual([16]); // all belong together
    for (const joined of [[12], [11, 12, 13], [12, 13, 14, 23], [10, 11, 12, 13, 14, 22]]) {
      const c = callsOf(24, joined);
      expect(c.flat()).toEqual(Array.from({ length: 24 }, (_, i) => i)); // every step once, in order
      for (const first of c.map((x) => x[0])) expect(joined).not.toContain(first);
    }
  });
  it("refuses a navigate step to another origin (step records live in the site's sessionStorage)", () => {
    const cs = base([{ id: "o", kind: "measured", do: "o", action: "navigate", url: "https://other.test/x", expect_text: "x" }]);
    expect(() => buildChromePlan(cs, "https://x.test", 30, 50)).toThrow(/another origin/);
  });

  it("observe: steps run in order, a failure stops the rest as not_run, collect builds the observation", async () => {
    let saved = false;
    fakePage({ "#n": { tag: "INPUT" }, "#save": { text: "Save", onClick: () => (saved = true) } }, () => (saved ? "Done" : "Form"));
    const cs = base([
      typeName,
      { id: "open_status", kind: "measured", do: "open", action: "click", text: "Select Status", expect_text: "x", max_wait: "1s" },
      { id: "save", kind: "measured", do: "save", action: "click", text: "Save", commits: true, expect_text: "Done" },
    ]);
    const obs = await runChunks(buildChromePlan(cs, "https://x.test", 1, 50, { runId: "r" }));
    expect(obs.status).toBe("incomplete");
    expect(obs.steps.map((s: any) => s.result)).toEqual(["ok", "failed", "not_run"]);
    expect(obs.steps[1].error).toBe('click target not found: "Select Status"');
    expect(obs.error).toBe('click target not found: "Select Status"');
    expect(saved).toBe(false);
  });

  it("observe: a complete journey reports success and the business result of the last step", async () => {
    let saved = false;
    const els: Record<string, FakeEl> = { "#n": { tag: "INPUT" }, "#save": { text: "Save", onClick: () => (saved = true) } };
    fakePage(els, () => (saved ? `Done ${els["#n"].value}` : "Form"));
    const cs = base([typeName, { id: "save", kind: "measured", do: "save", action: "click", text: "Save", commits: true, expect_text: "Done" }], { text: "Done", capture_js: "document.body.innerText" });
    const obs = await runChunks(buildChromePlan(cs, "https://x.test", 1, 50, { runId: "run-9" }));
    expect(obs.status).toBe("complete");
    expect(obs.success_condition_met).toBe(true);
    expect(obs.business_result).toMatch(/^Done PERF run-9 run-9-/);
    expect(obs.steps.every((s: any) => s.duration_ms >= 0 && s.started_at_ms > 0)).toBe(true);
  });

  it("click with text falls back to any element with exactly that text (e.g. a span used as a dropdown)", async () => {
    let opened = false;
    fakePage({ "span.p-select-label": { text: "Select status", onClick: () => (opened = true) } }, () => (opened ? "In stock" : ""));
    const cs = base([{ id: "open", kind: "measured", do: "open", action: "click", text: "Select status", expect_text: "In stock" }], { text: "In stock" });
    const obs = await runChunks(buildChromePlan(cs, "https://x.test", 1, 50));
    expect(obs.status).toBe("complete");
  });

  it("dry-run: ends before the first commits step and records every failing step", async () => {
    let saved = false;
    fakePage({ "#n": { tag: "INPUT" }, "#save": { text: "Save", onClick: () => (saved = true) } }, () => "Form");
    const cs = base([
      { id: "bad1", kind: "measured", do: "b1", action: "click", text: "Nope 1", expect_text: "x" },
      typeName,
      { id: "bad2", kind: "measured", do: "b2", action: "click", selector: "#missing", expect_text: "x" },
      { id: "save", kind: "measured", do: "save", action: "click", text: "Save", commits: true, expect_text: "Done" },
      { id: "after", kind: "setup", do: "after", action: "none", expect_text: "Done" },
    ]);
    const plan = buildChromePlan(cs, "https://x.test", 1, 50, { mode: "dry-run" });
    expect(plan.stopped_before).toBe("save");
    expect(plan.steps.map((s) => s.id)).toEqual(["bad1", "name", "bad2"]);
    const obs = await runChunks(plan);
    expect(obs.dry_run).toBe(true);
    expect(obs.failed_steps).toEqual(["bad1", "bad2"]);
    expect(obs.steps[1].result).toBe("ok");
    expect(saved).toBe(false);
  });

  it("page text with a token leaves the page without it, and normal text stays as it is", () => {
    const redact = new Function(`${installJs(["x.test"]).split("\n").find((l) => l.startsWith("const redact ="))}; return redact;`)() as (t: string) => string;
    for (const t of ['Loaded {"access_token":"FAKEb5Bv73pXt","items":1}', '{"error":"token FAKEe6Ec64rWt was refused"}', "Authorization: Bearer FAKEh4Hw82nYtQQ failed", "Basic RkFLRTpGQUtFOTk5OTk= refused", "got eyJGQUtF.RkFLRQ.FAKE here", "password: FAKEpw12345", '{"clientSecret": "FAKEonlyletters', "api_key FAKE-99-88-77"]) {
      expect(redact(t), t).toContain("[redacted]");
      expect(redact(t), t).not.toMatch(/FAKE|RkFL/);
    }
    for (const t of ["token was refused", "Basic plan-2024 saved", "Reset password", "Password must have 8 characters", "PERF TEST add_item-load-20261229-200843-mc1x saved", '{"id":"ORD-20261229","status":"Token expired"}', "Session 20261229 started"]) expect(redact(t)).toBe(t);
  });
  it("page output never carries step descriptions and redacts cookie/query-like text", async () => {
    fakePage({ "#x": { text: "X" } }, () => "session=abc123; theme=dark; see /p?token=secret now");
    const cs = base([
      { id: "open", kind: "measured", do: "Click it (role=combobox; label span)", action: "click", selector: "#x", expect_text: "never there", max_wait: "1s" },
    ]);
    const plan = buildChromePlan(cs, "https://x.test", 1, 50);
    const outputs = await runOutputs(plan);
    const all = outputs.join(" | ");
    expect(all).not.toContain("role=combobox");
    expect(all).not.toContain("abc123");
    expect(all).not.toContain("token=secret");
    expect(all).toContain("[redacted]");
    const obs = assembleObservation({ obs_id: "t", outputs }, plan);
    expect(obs.steps[0]).toMatchObject({ id: "open", result: "timeout" });
    expect(obs.steps[0].expected).toBeUndefined();
  });

  it("opens the start URL once when step 1 navigates there (a second navigation detached the debugger)", () => {
    const cs = base([{ id: "open", kind: "measured", do: "open", action: "navigate", url: "{{base_url}}/create", expect_text: "x" }, typeName]);
    const first = buildChromePlan(cs, "https://x.test", 30, 50).chunks[0];
    expect(first.filter((b) => b.name === "navigate")).toHaveLength(1);
    expect(first.slice(0, 4).map((b) => b.name)).toEqual(["navigate", "computer", "javascript_tool", "javascript_tool"]);
    expect(String(first[2].input.text)).toContain("journey start");
  });

  it("assembles from verbatim outputs: a lost or cut output leaves that step not_run; recovery records fill in", async () => {
    fakePage({ "#n": { tag: "INPUT" } }, () => "Form");
    const cs = base([typeName, { id: "wait", kind: "measured", do: "w", action: "none", expect_text: "Form" }], { text: "Form" });
    const plan = buildChromePlan(cs, "https://x.test", 1, 50, { runId: "r" });
    const outputs = await runOutputs(plan);
    const cut = outputs.map((o) => (o.includes('"id":"wait"') ? o.slice(0, 40) : o));
    const partial = assembleObservation({ obs_id: "t", outputs: cut }, plan);
    expect(partial.status).toBe("incomplete");
    expect(partial.steps.map((s) => s.result)).toEqual(["ok", "not_run"]);
    const recovered = String(await new Function(`return (async () => ${plan.collect.input.text as string})()`)());
    const full = assembleObservation({ obs_id: "t", outputs: [...cut, recovered] }, plan);
    expect(full.status).toBe("complete");
    expect(full.success_condition_met).toBe(true);
    const tooling = assembleObservation({ obs_id: "t", outputs, error: "tooling: Debugger is not attached" }, plan);
    expect(tooling.status).toBe("incomplete");
    expect(tooling.error).toMatch(/^tooling:/);
  });

  it("lint warns about a vanished confirmation as final success, navigates on clicks, and missing commits", () => {
    const cs = base(
      [
        { id: "save", kind: "measured", do: "save", action: "click", text: "Save", navigates: true, expect_text: "Item saved" },
        { id: "list", kind: "setup", do: "list", action: "none", expect_text: "Showing 1 to 1 of 1 items" },
      ],
      { text: "Item saved" },
    );
    const rec = { actions: [{ id: "save", name: "s", kind: "measured", apis: [{ method: "POST", path: "/api/items", expect_status: 200 }] }], test_data: { unique_per_iteration: false, columns: [] } } as any;
    const { errors, warnings } = lintChromeSteps(cs, rec);
    expect(errors).toEqual([]);
    expect(warnings.join("\n")).toMatch(/may be gone by then/);
    expect(warnings.join("\n")).toMatch(/step save has navigates: true/);
    expect(warnings.join("\n")).toMatch(/no Chrome step has commits: true.*POST \/api\/items/);
  });
});

describe("shared page script", () => {
  const g = globalThis as any;
  const steps = (...list: Record<string, unknown>[]) => ChromeSteps.parse({ journey: "demo", start_url: "{{base_url}}/create", stop_rule: "stop", success: { text: "Done" }, steps: list.map((s, i) => ({ id: `s${i + 1}`, kind: "measured", do: "x", action: "none", expect_text: "Done", max_wait: "1s", ...s })) });
  const texts = (p: ReturnType<typeof buildChromePlan>) => p.chunks.flat().filter((i) => i.name === "javascript_tool").map((i) => String(i.input.text));
  const isInstall = (t: string) => t.includes("Object.defineProperty(G,");
  const exec = (t: string) => new Function(`return (async () => ${t})()`)();

  it("adds one non-enumerable property to the page and nothing else, also when it runs twice", () => {
    const oldFetch = g.fetch;
    fakePage({}, () => "");
    const before = Object.getOwnPropertyNames(g).sort();
    try {
      new Function(installJs(["x.test"]))();
      const script = g[PAGE_PROPERTY], wrapped = g.fetch;
      expect(Object.getOwnPropertyNames(g).filter((k) => !before.includes(k))).toEqual([PAGE_PROPERTY]);
      expect(Object.keys(g)).not.toContain(PAGE_PROPERTY);
      new Function(installJs(["x.test"]))();
      expect(g[PAGE_PROPERTY]).toBe(script);
      expect(g.fetch).toBe(wrapped); // the calls are not noted twice
    } finally { g.fetch = oldFetch; delete g[PAGE_PROPERTY]; }
  });
  it("is sent once, and again only for a step that opens a new document; every other step is one short line", () => {
    const plan = buildChromePlan(steps({ action: "navigate", url: "{{base_url}}/create" }, { action: "click", selector: "#a" }, { action: "click", text: "Go", navigates: true }, { action: "type", selector: "#n", value: "{{uid}}" }, { action: "navigate", url: "{{base_url}}/list" }), "https://x.test", 30, 50, { runId: "r" });
    const t = texts(plan);
    expect(t.map(isInstall)).toEqual([true, false, false, false, true, false, true, false, false]); // start, s1, s2, click of s3, s3, s4, s5, splits, summary
    for (const line of t.filter((x) => !isInstall(x)).slice(0, -1)) expect(line.length).toBeLessThan(400);
    expect(JSON.stringify(plan.chunks)).not.toContain("// ");
  });
  it("missing when a step runs: a tool error that names the step, no app failure and no pass", async () => {
    let clicked = false;
    fakePage({ "#a": { text: "a", onClick: () => { clicked = true; } } }, () => "Done");
    for (const mode of ["observe", "dry-run"] as const) {
      clicked = false;
      const plan = buildChromePlan(steps({}, { action: "click", selector: "#a" }, {}), "https://x.test", 1, 50, { mode });
      const outputs: string[] = [];
      for (const t of texts(plan)) { if (t.includes('id:"s2"')) delete g[PAGE_PROPERTY]; outputs.push(String(await exec(t))); }
      const o = assembleObservation({ obs_id: "t", outputs }, plan);
      expect(clicked).toBe(false);
      expect(o).toMatchObject({ status: "incomplete", success_condition_met: false });
      expect(o.error).toMatch(/^tooling: the test script was no longer in the page at step s2,.*navigates: true/);
      expect(o.steps.map((s) => s.result)).toEqual(["ok", "not_run", "not_run"]);
      expect(stuckAt(o as any)).toBeUndefined();
    }
  });
  it("missing once: a later page load that brings the script back does not go on with the journey", async () => {
    fakePage({}, () => "Done");
    const plan = buildChromePlan(steps({}, {}, { action: "navigate", url: "{{base_url}}/list" }), "https://x.test", 1, 50);
    const outputs: string[] = [];
    for (const t of texts(plan)) { if (t.includes('id:"s2"')) delete g[PAGE_PROPERTY]; outputs.push(String(await exec(t))); }
    expect(assembleObservation({ obs_id: "t", outputs }, plan).steps.map((s) => s.result)).toEqual(["ok", "not_run", "not_run"]);
  });
  it("a step that failed before the script was lost is still the app's failure", async () => {
    fakePage({}, () => "Form");
    const plan = buildChromePlan(steps({ max_wait: "100ms" }, {}), "https://x.test", 1, 50);
    const outputs: string[] = [];
    for (const t of texts(plan)) { if (t.includes('id:"s2"')) delete g[PAGE_PROPERTY]; outputs.push(String(await exec(t))); }
    expect(stuckAt(assembleObservation({ obs_id: "t", outputs }, plan) as any)).toMatchObject({ id: "s1", result: "timeout" });
  });
});

describe("does the Chrome journey fit into its phase", () => {
  const load = (hold: string, more = "") => { const y = parse(inClaude(tpl("load")).replace(/duration: .*/, `duration: ${hold}`).replace("journeys_per_phase: 1", `journeys_per_phase: 1${more}`)); const timeline = buildTimeline(y); return { profile: y, timeline, observePhases: ["steady"] }; };
  const time = (journey_s: number) => ({ setup_s: 60, journey_s, source: "baseline" as const });
  it("must end 30 s before the phase does, and says how long the phase needs to be", () => {
    const b = load("5m"), settle = b.profile.browser_observation.settle; // go-ahead after settle + 3 s
    expect(fitProblems(b, time(300 - 30 - settle - 3 - 60))).toEqual([]);
    const [p] = fitProblems(b, time(300 - 30 - settle - 3 - 60 + 1));
    expect(p).toMatch(/^phase "steady" lasts 5m, but its Chrome observation would end about 271s after the phase starts \(measured in the baseline\) and must end at least 30s before/);
    expect(p).toContain("needs to last at least 5m10s");
    expect(fitProblems(load("5m10s"), time(300 - 30 - settle - 3 - 60 + 1))).toEqual([]); // the length it names is enough
  });
  it("counts every journey of the phase", () => {
    const b = load("5m");
    b.profile.browser_observation.journeys_per_phase = 3;
    expect(fitProblems(b, time(15))).toEqual([]);
    expect(fitProblems(b, time(20))).toHaveLength(1);
  });
  it("the estimate matches real journeys of this tool at most 10% too short, at most 30% too long", () => {
    // Characters per browser call, steps, then the measured seconds: go-ahead to first step + first step to last.
    const real: [number[], number, number][] = [[[17170,4102], 21, 84], [[18194,16377,9709], 20, 118], [[18538,16721,17393], 23, 176], [[18460,16721,17393], 23, 147], [[18536,16721,17393], 23, 164], [[18536,16721,17393], 23, 150], [[26445,17059,30874], 24, 228], [[26445,17059,30874], 24, 198], [[18462,16721,17393], 23, 179], [[18462,16721,17393], 23, 156], [[18462,16721,17393], 23, 143], [[18540,16721,17393], 23, 153], [[18540,16721,17393], 23, 167], [[25113,16737,25829], 23, 205], [[26636,17397,27671], 23, 212], [[26449,17059,30874], 24, 192], [[54376,44794,42916], 24, 334]];
    for (const [calls, steps, seconds] of real) {
      const e = estimateChromeTime({ steps: Array(steps), chunks: calls.map((n) => [{ name: "x", input: { t: "x".repeat(n - 31) } }]) } as any);
      const off = (e.setup_s + e.journey_s) / seconds;
      expect(off).toBeGreaterThan(0.9);
      expect(off).toBeLessThan(1.3);
    }
  });
});

describe("API and browser time per step", () => {
  const APP = "https://api.test", THIRD = "https://geo.other";
  /** A page whose buttons run `actions`; `call` is a fetch that takes ms (null = never finishes) and is listed like Chrome does. */
  function page(actions: Record<string, (call: (url: string, ms: number | null) => Promise<void>, show: (t: string) => void) => void>, preloaded = 0) {
    const g = globalThis as any;
    delete g[PAGE_PROPERTY];
    let text = "";
    const entries: any[] = Array.from({ length: preloaded }, (_, i) => ({ initiatorType: "img", name: `https://x.test/${i}.png`, startTime: performance.now() - 1, duration: 1 }));
    const real = performance;
    const perf = { now: () => real.now(), timeOrigin: real.timeOrigin, getEntriesByType: (t: string) => (t === "resource" ? entries : []) };
    const oldFetch = g.fetch;
    Object.defineProperty(g, "performance", { value: perf, configurable: true, writable: true });
    g.fetch = (url: string, ms: number | null) => {
      if ((ms as unknown) === "raw") return g.__raw; // an answer Chrome does not list
      const startTime = real.now();
      return ms === null ? new Promise(() => {}) : new Promise<void>((r) => setTimeout(() => { entries.push({ initiatorType: "fetch", name: url, startTime, duration: real.now() - startTime }); r(); }, ms));
    };
    const call = (url: string, ms: number | null) => (globalThis as any).fetch(url, ms);
    fakePage(Object.fromEntries(Object.entries(actions).map(([k, f]) => [`#${k}`, { text: k, onClick: () => f(call, (t) => (text += t)) }])), () => text);
    return () => { Object.defineProperty(g, "performance", { value: real, configurable: true, writable: true }); g.fetch = oldFetch; delete g[PAGE_PROPERTY]; };
  }
  const run = async (actions: Parameters<typeof page>[0], preloaded = 0) => {
    const restore = page(actions, preloaded);
    try {
      const steps = Object.keys(actions).map((k) => ({ id: k, kind: "measured", do: k, action: "click", selector: `#${k}`, expect_text: `${k}-done`, max_wait: "1s" }));
      const cs = ChromeSteps.parse({ journey: "demo", start_url: "{{base_url}}/create", stop_rule: "stop", success: { text: "done" }, steps });
      const obs = await runChunks(buildChromePlan(cs, "https://x.test", 1, 50, { appHosts: ["x.test", "api.test"] }));
      for (const s of obs.steps) if (s.other_ms !== undefined) expect(s.app_api_ms + s.third_party_ms + s.other_ms).toBe(s.duration_ms);
      return obs.steps;
    } finally { restore(); }
  };
  const near = (v: number, want: number) => { expect(v).toBeGreaterThanOrEqual(want - 15); expect(v).toBeLessThan(want + 90); };

  it("slow API: app time, with path masked and without its query", async () => {
    const [s] = await run({ a: (call, show) => void call(`${APP}/api/items/123/parts?token=secret`, 300).then(() => show("a-done")) });
    near(s.app_api_ms, 300);
    expect(s).toMatchObject({ third_party_ms: 0, app_calls: 1, third_party_calls: 0, slowest_call: { path: "/api/items/:id/parts", party: "app" } });
  });
  it("slow third party: not counted as app time", async () => {
    const [s] = await run({ a: (call, show) => void call(`${THIRD}/api/price`, 300).then(() => show("a-done")) });
    near(s.third_party_ms, 300);
    expect(s).toMatchObject({ app_api_ms: 0, slowest_call: { path: "/api/price", party: "third party" } });
  });
  it("heavy JavaScript: browser and other", async () => {
    const [s] = await run({ a: (_, show) => { const end = Date.now() + 300; while (Date.now() < end); show("a-done"); } });
    near(s.other_ms, 300);
    expect(s).toMatchObject({ app_api_ms: 0, third_party_ms: 0, app_calls: 0, slowest_call: null });
  });
  it("parallel calls: overlapping time counts once, and as app time when both parties overlap", async () => {
    const [s] = await run({ a: (call, show) => void Promise.all([call(`${APP}/one`, 300), call(`${APP}/two`, 280), call(`${THIRD}/geo`, 500)]).then(() => show("a-done")) });
    near(s.app_api_ms, 300);
    near(s.third_party_ms, 200);
    expect(s).toMatchObject({ app_calls: 2, third_party_calls: 1, slowest_call: { path: "/geo", party: "third party" } });
  });
  it("late call: its part inside each step is counted once it has finished", async () => {
    const [a, b] = await run({
      a: (call, show) => { void call(`${APP}/late`, 400).then(() => show("b-done")); setTimeout(() => show("a-done"), 150); },
      b: () => {},
    });
    near(a.app_api_ms, a.duration_ms);
    expect(a.app_calls).toBe(1);
    near(a.app_api_ms + (b.started_at_ms - a.ended_at_ms) + b.app_api_ms, 400); // the time between two steps belongs to neither
  });
  it("a call that ends after a timed-out step is still counted, not unknown", async () => {
    const [s] = await run({ a: (call) => void call(`${APP}/slow`, 1500) });
    expect(s.result).toBe("timeout");
    near(s.app_api_ms, s.duration_ms);
  });
  it("pending call: unknown for the step it was running in, not for steps before it", async () => {
    const [a, b] = await run({ a: (_, show) => show("a-done"), b: (call, show) => { void call(`${APP}/hang`, null); setTimeout(() => show("b-done"), 100); } });
    expect(a.split_unknown).toBeUndefined();
    expect(b.split_unknown).toBe("a call never finished");
    expect(b.other_ms).toBeUndefined();
  }, 10_000);
  it("a finished fetch whose body the app never read is not listed by Chrome: counted until its answer, not pending", async () => {
    const answer = (ms: number, bodyUsed: boolean) => new Promise((r) => setTimeout(() => r({ bodyUsed }), ms));
    const [a, b] = await run({
      a: (_, show) => { const g = globalThis as any; g.__raw = answer(300, false); void g.fetch(`${APP}/unread`, "raw").then(() => show("a-done")); },
      b: (_, show) => { const g = globalThis as any; g.__raw = answer(50, true); void g.fetch(`${APP}/downloading`, "raw").then(() => show("b-done")); },
    });
    near(a.app_api_ms, 300);
    expect(a).toMatchObject({ app_calls: 1, slowest_call: { path: "/unread", party: "app" } });
    expect(b.split_unknown).toBe("a call never finished"); // its body is still being read
  }, 10_000);
  it("full buffer: unknown for a step during the gap, known again after it", async () => {
    const restore = page({ a: () => {} }, 250);
    try {
      const plan = buildChromePlan(ChromeSteps.parse({ journey: "demo", start_url: "{{base_url}}/create", stop_rule: "stop", success: { text: "x" }, steps: [{ id: "a", kind: "measured", do: "a", action: "none", expect_text: "x" }] }), "https://x.test", 1, 50);
      const js = plan.chunks.flat().filter((i) => i.name === "javascript_tool").map((i) => String(i.input.text));
      const exec = (t: string) => new Function(`return (async () => ${t})()`)();
      await new Promise((r) => setTimeout(r, 30));
      await exec(js[0]);
      const now = Date.now();
      sessionStorage.setItem("perf_obs", JSON.stringify([{ id: "a", result: "ok", started_at_ms: now - 20, ended_at_ms: now + 5, duration_ms: 25 }]));
      expect(JSON.parse(await exec(js.at(-2)!))).toEqual({ splits: [["a", "buffer"]] });
      sessionStorage.setItem("perf_obs", JSON.stringify([{ id: "a", result: "ok", started_at_ms: now + 10, ended_at_ms: now + 20, duration_ms: 10 }]));
      expect(JSON.parse(await exec(js.at(-2)!))).toEqual({ splits: [["a", 0, 0, 10, 0, 0]] });
    } finally { restore(); }
  });
  it("long paths and ids keep every output under 1000 characters", async () => {
    const id = (i: number) => `step_with_a_very_long_name_number_${"x".repeat(60)}_${i}`;
    const steps = await run(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [id(i), (call: any, show: any) => void call(`${APP}/${"segment/".repeat(20)}`, 20).then(() => show(`${id(i)}-done`))])));
    expect(steps.every((s: any) => s.app_calls === 1 && s.slowest_call.ms >= 0)).toBe(true); // runChunks checks the length
  });
  it("slowest call: the one that ran longest inside the step, not a longer one that only touched it; carried over is marked", async () => {
    const [a, b] = await run({
      a: (call, show) => { void call(`${APP}/save`, 250).then(() => { void call(`${APP}/list`, 600); setTimeout(() => show("a-done"), 20); }); },
      b: (call, show) => void call(`${APP}/quick`, 130).then(() => show("b-done")),
    });
    expect(a.slowest_call).toMatchObject({ path: "/save", carried: false });
    expect(a.carried_calls).toBe(0);
    expect(b).toMatchObject({ app_calls: 2, carried_calls: 1, slowest_call: { path: "/list", carried: true } });
    expect(b.slowest_call.in_step_ms).toBeLessThan(b.slowest_call.ms);
    expect(callCells(b)[0]).toBe("2 + 0, 1 carried over");
    expect(callCells(b)[1]).toMatch(/^GET \/list \d+ ms in this step, \d+ ms in all \(app, carried over\)$/);
  });
  it("shows the HTTP method, and says so when it is not known", async () => {
    const g = globalThis as any;
    const [s] = await run({ a: (_, show) => { g.__raw = new Promise((r) => setTimeout(() => r({ bodyUsed: false }), 150)); void g.fetch({ url: `${APP}/orders`, method: "post" }, "raw").then(() => show("a-done")); } });
    expect(s.slowest_call).toMatchObject({ path: "/orders", method: "POST" });
    expect(callCells({ ...s, slowest_call: { ...s.slowest_call, method: "" } })[1]).toContain("(method not known) /orders");
    // A record from before the method was noted.
    const old = assembleObservation({ obs_id: "o", outputs: [JSON.stringify({ id: "x", result: "ok", duration_ms: 900 }), '{"splits":[["x",800,0,100,2,0,"/orders",773,1]]}'] }, undefined).steps[0];
    expect(callCells(old)).toEqual(["2 + 0", "/orders 773 ms (app)"]);
  });
  // ---- what the server did while a step waited in vain
  type Show = (t: string) => void;
  /** A fetch that Chrome does not list; `r` is its answer, an Error its failure. */
  const raw = (url: string, r: object | Error, ms = 20, method = "GET") => { const g = globalThis as any; g.__raw = new Promise((ok, no) => setTimeout(() => (r instanceof Error ? no(r) : ok(r)), ms)); void g.fetch({ url, method }, "raw").catch(() => {}); };
  const stuckOn = async (act: (call: any, show: Show) => void) => { const [s] = await run({ a: act }); expect(s.result).toBe("timeout"); return serverText(s.server); };
  it("stuck step: the call answered, with an error, never finished, or there was none", async () => {
    expect(await stuckOn(() => raw(`${APP}/api/items?token=abc`, { status: 200, bodyUsed: false }))).toBe("GET /api/items answered with HTTP 200, but the page did not show the result");
    expect(await stuckOn(() => raw(`${APP}/api/items/77`, { status: 422, bodyUsed: false }, 20, "post"))).toBe("POST /api/items/:id answered with HTTP 422");
    expect(await stuckOn((call) => void call(`${APP}/api/items`, null))).toBe("GET /api/items never finished: there was no answer when the time was over");
    expect(await stuckOn(() => {})).toBe("no API call was seen in this step");
  }, 40_000);
  it("stuck step: an answer without its end, a broken connection and a last-moment answer are not called normal", async () => {
    expect(await stuckOn(() => raw(`${APP}/list`, { status: 200, bodyUsed: true }))).toBe("GET /list began to answer with HTTP 200, but the answer never finished");
    expect(await stuckOn(() => raw(`${APP}/list`, new TypeError("Failed to fetch")))).toBe("GET /list ended without an answer the page could read (connection failed, cancelled or blocked by the browser)");
    expect(await stuckOn(() => raw(`${APP}/list`, { status: 200, bodyUsed: false }, 850))).toContain("answered with HTTP 200 only just before the time limit");
  }, 40_000);
  it("stuck step: several calls. All fine: said for all. Otherwise it is not clear which one matters", async () => {
    const ok = { status: 200, bodyUsed: false };
    expect(await stuckOn(() => { raw(`${APP}/save`, ok, 20, "POST"); setTimeout(() => raw(`${APP}/list`, ok), 60); })).toBe("all 2 app API calls answered without an HTTP error (the last: GET /list, HTTP 200), but the page did not show the result");
    expect(await stuckOn(() => { raw(`${APP}/save`, { status: 500, bodyUsed: false }, 20, "POST"); setTimeout(() => raw(`${APP}/list`, ok), 60); })).toBe("2 API calls ran and it is not clear which one matters: the last, GET /list, answered with HTTP 200; before it, POST /save answered with HTTP 500");
    // A third-party call counts only when it went wrong, or when the app made none.
    expect(await stuckOn(() => { raw(`${APP}/save`, ok); setTimeout(() => raw(`${THIRD}/track`, ok), 60); })).toMatch(/^GET \/save answered with HTTP 200/);
    expect(await stuckOn((call) => { raw(`${APP}/save`, ok); setTimeout(() => void call(`${THIRD}/geo`, null), 60); })).toMatch(/^2 API calls ran and it is not clear.*GET \/geo \(third party\), never finished/);
    expect(await stuckOn(() => raw(`${THIRD}/geo`, ok))).toMatch(/^GET \/geo \(third party\) answered with HTTP 200/);
  }, 40_000);
  it("stuck step: a call of the step before counts only while it was still open, and says so", async () => {
    const [, b] = await run({ a: (_, show) => { raw(`${APP}/first`, { status: 500, bodyUsed: false }); setTimeout(() => show("a-done"), 150); }, b: () => {} });
    expect(serverText(b.server)).toBe("no API call was seen in this step");
    const [, d] = await run({ a: (call, show) => { void call(`${APP}/first`, null); show("a-done"); }, b: () => {} });
    expect(serverText(d.server)).toBe("GET /first (begun in an earlier step) never finished: there was no answer when the time was over");
  }, 40_000);
  it("stuck step: an app with a fetch of its own may hide an open call, and that is said", async () => {
    const at = performance, late = (name: string) => () => setTimeout(() => (globalThis as any).performance.getEntriesByType("resource").push({ initiatorType: "fetch", name, startTime: at.now(), duration: 5, responseStatus: 200 }), 30);
    expect(await stuckOn(late(`${APP}/own`))).toBe("/own answered with HTTP 200, but the page did not show the result; whether another call was still open is not known");
  }, 20_000);
  it("stuck step: no id, token, e-mail or query in the path; a step that worked or could not act has no such fact", async () => {
    const path = async (p: string) => /GET (\S+)/.exec((await stuckOn(() => raw(`${APP}${p}`, { status: 200, bodyUsed: false })))!)![1];
    expect(await path("/users/a@b.co/reset-password/AbCdEfGh?code=xyz#frag")).toBe("/users/:id/reset-password/:id");
    expect(await path("/files/aBcDeFgHiJkLmN/orderStatusHistory")).toBe("/files/:id/orderStatusHistory");
    expect(await path("/users/john.doe/orders/ABCDEFGHJK")).toBe("/users/:id/orders/:id");
    expect(await path("/share/abcdef/kdjfhgkdjfhg/data.json")).toBe("/share/:id/:id/data.json");
    const [ok] = await run({ a: (_, show) => show("a-done") });
    expect(ok.server).toBeUndefined();
  }, 40_000);
  it("stuck step: a long page text gives way, so the output is not cut", async () => {
    const [s] = await run({ a: (_, show) => { show("\"long\" ".repeat(80)); raw(`${APP}/${"segment/".repeat(9)}`, { status: 500, bodyUsed: false }); raw(`${APP}/${"another/".repeat(9)}`, { status: 500, bodyUsed: false }); } });
    expect(serverText(s.server)).toContain("not clear which one matters"); // runChunks checks the length
    expect(s.evidence.length).toBeGreaterThan(50);
  }, 20_000);
  it("a record that is not as expected, or has none, gives no fact", () => {
    for (const v of [undefined, null, "x", {}, { n: 1 }, { n: 1, calls: [] }, { n: 1, calls: [["GET"]] }]) expect(serverText(v)).toBeNull();
    expect(serverText({ n: 1, bad: 1, calls: [["<b>", "/a?token=1", 1, "a", 500, 0, 0]] })).toBe("(path left out) answered with HTTP 500");
    expect(serverText({ n: 0, blind: 1, calls: [] })).toBe("no finished API call was seen; whether one was still open is not known");
    expect(serverText({ why: "page" })).toContain("did not open in that time");
    expect(serverText({ why: "frozen" })).toContain("not known what the server answered");
  });
  it("names no cause for a step under 100 ms", () => {
    const s: any = { duration_ms: 99, app_api_ms: 99, third_party_ms: 0, other_ms: 0, app_calls: 7, third_party_calls: 0, carried_calls: 7, slowest_call: { path: "/x", ms: 1257, party: "app", method: "GET", in_step_ms: 99, carried: true } };
    expect(splitCells(s)).toEqual(["-", "-", "too short"]);
    expect(callCells(s)).toEqual(["7 + 0, 7 carried over", "-"]);
    expect(splitCells({ ...s, duration_ms: 100 })[0]).toBe("99 ms");
  });
  it("a call that throws at once: the app sees the error, and it is not a call that never finished", () => {
    const g = globalThis as any, oldFetch = g.fetch, oldX = g.XMLHttpRequest, boom = new Error("not opened");
    delete g[PAGE_PROPERTY];
    try {
      g.location = { href: "https://x.test/" };
      g.fetch = () => { throw boom; };
      g.XMLHttpRequest = class { open() {} addEventListener() {} send() { throw boom; } };
      new Function(installJs(["x.test"]))();
      const x = new g.XMLHttpRequest();
      x.open("GET", "/a");
      expect(() => x.send()).toThrow(boom);
      expect(() => g.fetch("/b")).toThrow(boom);
      expect(g[PAGE_PROPERTY].calls().pending).toEqual([]);
    } finally { g.fetch = oldFetch; g.XMLHttpRequest = oldX; delete g[PAGE_PROPERTY]; }
  });
  it("a failed fetch the app ignores still raises unhandledrejection; one it handles does not", async () => {
    const g = globalThis as any, oldFetch = g.fetch, old = process.listeners("unhandledRejection"), seen: [unknown, unknown][] = [];
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", (reason, p) => void seen.push([reason, p]));
    const boom = new TypeError("Failed to fetch"), answer = { bodyUsed: false };
    delete g[PAGE_PROPERTY];
    try {
      g.location = { href: "https://x.test/" };
      g.fetch = (u: string) => (u.endsWith("ok") ? Promise.resolve(answer) : Promise.reject(boom));
      new Function(installJs(["x.test"]))();
      expect(await g.fetch("/ok")).toBe(answer);
      expect(await g.fetch("/handled").catch((e: unknown) => e)).toBe(boom);
      const ignored = g.fetch("/ignored");
      await new Promise((r) => setTimeout(r, 20));
      expect(seen).toEqual([[boom, ignored]]);
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const l of old) process.on("unhandledRejection", l);
      g.fetch = oldFetch;
      delete g[PAGE_PROPERTY];
    }
  });
  it("app hosts are base_url and the URLs in variables", () =>
    expect(appHosts({ base_url: "https://web.test/", variables: { API_BASE_URL: "https://api.test:8443/x", REGION: "us" } })).toEqual(["web.test", "api.test:8443"]));
  it("old observation files load, and reports leave the split out", () => {
    const step = { id: "save", kind: "measured", result: "ok", started_at_ms: 1, ended_at_ms: 901, duration_ms: 900 };
    const old = assembleObservation({ obs_id: "o", outputs: [JSON.stringify(step)] }, undefined);
    expect(old.steps[0]).toMatchObject({ id: "save", duration_ms: 900 });
    expect(old.steps[0].other_ms).toBeUndefined();
    expect(assembleObservation({ obs_id: "o", steps: [step] }, undefined).steps[0]).toEqual(step);
    expect(hasSplit(old.steps)).toBe(false);
    expect(splitCells(old.steps[0])).toEqual(["-", "-", "-"]);
    expect(splitCells({ ...step, app_api_ms: 700, third_party_ms: 0, other_ms: 200 } as any)).toEqual(["700 ms", "0 ms", "200 ms"]);
    expect(splitCells({ ...step, split_unknown: "a call never finished" } as any)[2]).toBe("unknown (a call never finished)");
  });
});

describe("end of a step and tab state", () => {
  const g = globalThis as any;
  const plan = (max = "1s") => buildChromePlan(ChromeSteps.parse({ journey: "demo", start_url: "{{base_url}}/create", stop_rule: "stop", success: { text: "Done" }, steps: [{ id: "a", kind: "measured", do: "a", action: "click", selector: "#a", expect_text: "Done", max_wait: max }] }), "https://x.test", 2, 50);
  const step = async (act: (show: () => void) => void, prepare = () => {}, max?: string) => {
    let text = "";
    fakePage({ "#a": { text: "a", onClick: () => act(() => { text = "Done"; }) } }, () => text);
    prepare();
    return (await runChunks(plan(max))).steps[0];
  };
  /** performance with a visibility history, relative to now. */
  const history = async (es: [string, number][], f: () => Promise<any>) => {
    const real = performance, t = real.now();
    Object.defineProperty(g, "performance", { configurable: true, writable: true, value: { now: () => real.now(), timeOrigin: real.timeOrigin, getEntriesByType: (k: string) => (k === "visibility-state" ? es.map(([name, ms]) => ({ name, startTime: t + ms })) : []) } });
    try { return await f(); } finally { Object.defineProperty(g, "performance", { value: real, configurable: true, writable: true }); }
  };

  it("ends when the page changes, not at the next timer tick", async () => {
    const s = await step((show) => setTimeout(() => { show(); g.__changed(); }, 30));
    expect(s).toMatchObject({ result: "ok", t_end_source: "change" });
    expect(s.duration_ms).toBeLessThan(80);
  });
  it("a result that is no page change is still found, by the timer", async () => {
    const s = await step((show) => setTimeout(show, 30));
    expect(s).toMatchObject({ result: "ok", t_end_source: "poll" });
    expect(s.duration_ms).toBeLessThan(250);
  });
  it("no result: times out at max wait even when the page keeps changing", async () => {
    let t: any;
    const s = await step(() => { t = setInterval(() => g.__changed?.(), 5); }, undefined, "300ms");
    clearInterval(t);
    expect(s.result).toBe("timeout");
    expect(s.duration_ms).toBeGreaterThanOrEqual(290);
    expect(s.duration_ms).toBeLessThan(600);
  });
  it("a page with many changes is not looked at on each of them", async () => {
    let looks = 0, changes = 0, on = false, t: any;
    fakePage({ "#a": { text: "a", onClick: () => { on = true; t = setInterval(() => { for (let i = 0; i < 50; i++) { changes++; g.__changed?.(); } }, 1); } } }, () => { if (on) { looks++; const e = performance.now() + 3; while (performance.now() < e); } return ""; });
    await runChunks(plan("500ms"));
    clearInterval(t);
    expect(changes).toBeGreaterThan(500);
    expect(looks).toBeLessThan(30); // 3 ms per look, then at least 27 ms rest
  });
  it("looking takes at most about a tenth of the time, also when one look is slow", async () => {
    let spent = 0, on = false;
    fakePage({ "#a": { text: "a", onClick: () => { on = true; } } }, () => { if (on) { const e = performance.now() + 40; while (performance.now() < e); spent += 40; } return ""; });
    const t = setInterval(() => g.__changed?.(), 5);
    const s = (await runChunks(plan("2s"))).steps[0];
    clearInterval(t);
    expect(s.result).toBe("timeout");
    expect((spent - 120) / s.duration_ms).toBeLessThan(0.13); // without the last look and the two for evidence and success
  });
  /** One click step whose result is there after `at` ms, on a page that changes all the time. */
  const seen = async (at: number, lookMs: (n: number) => number, max = "9s") => {
    let on = 0, n = 0;
    fakePage({ "#a": { text: "a", onClick: () => { on = Date.now(); } } }, () => {
      if (!on) return "";
      const e = performance.now() + lookMs(n++);
      while (performance.now() < e);
      return Date.now() - on >= at ? "Done" : "";
    });
    const t = setInterval(() => g.__changed?.(), 5);
    try { return (await runChunks(plan(max))).steps[0]; } finally { clearInterval(t); }
  };
  it("a result that may have been there long before it was seen: a range from the previous look, not one number", async () => {
    const s = await seen(300, (n) => (n === 0 ? 100 : 0)); // one slow look is enough: the script then rests 900 ms
    expect(s).toMatchObject({ result: "ok", duration_ms: null, t_end_source: "late", split_unknown: "the step's end is only known as a range" });
    const [from, to] = s.duration_range_ms;
    expect(from).toBeLessThanOrEqual(300);
    expect(to).toBeGreaterThan(900);
    expect(s.late_ms).toBe(to - from);
    expect(stepRange(s)).toEqual([from, to]); // a click step has no paint times: its lower end stays
  });
  it("steps of a normal, light page stay one exact number", async () => {
    for (const at of [40, 130, 260, 410]) {
      const s = await seen(at, () => 0);
      expect(s).toMatchObject({ result: "ok", t_end_source: expect.stringMatching(/^(change|poll)$/) });
      expect(s.duration_range_ms).toBeUndefined();
      expect(s.late_ms).toBeLessThanOrEqual(100);
      expect(Math.abs(s.duration_ms - at)).toBeLessThan(60);
    }
    // Nothing changes for a long time, then the result comes: seen at once, although the last look may be old.
    const quiet = await step((show) => setTimeout(() => { const e = performance.now() + 250; while (performance.now() < e); show(); g.__changed(); }, 20));
    expect(quiet).toMatchObject({ t_end_source: "change", late_ms: 0 });
    // A result that is no page change is found by the timer, still as one number.
    expect((await step((show) => setTimeout(show, 330))).duration_range_ms).toBeUndefined();
  });
  it("a result that is no page change, found by an unrelated change after a long rest: a range too", async () => {
    let on = 0, looked = 0, fired = false;
    fakePage({ "#a": { text: "a", onClick: () => { on = Date.now(); } } }, () => { if (!on) return ""; const e = performance.now() + 40; while (performance.now() < e); looked = Date.now(); return Date.now() - on >= 100 ? "Done" : ""; });
    const t = setInterval(() => { if (looked && !fired && Date.now() - looked >= 362) { fired = true; g.__changed?.(); } }, 1);
    const s = (await runChunks(plan("9s"))).steps[0];
    clearInterval(t);
    expect(s).toMatchObject({ result: "ok", duration_ms: null, t_end_source: "late" });
    expect(s.duration_range_ms[0]).toBeLessThanOrEqual(100);
    expect(s.duration_range_ms[1]).toBeGreaterThan(300);
  });
  it("typing into a normal select box says what to do instead", async () => {
    fakePage({ "#category": { tag: "SELECT" } }, () => "");
    const o = await runChunks(controls([{ id: "a", action: "type", selector: "#category", value: "Toys", expect_text: "x" }]));
    expect(o.steps[0].error).toBe("#category is a select box: use action select with the visible text of the option");
  });
  it("select, check and press_enter need what they work with; the script holds only the actions a plan uses", () => {
    const bad = (s: object) => { const r = ChromeSteps.safeParse(controlSteps([{ id: "a", expect_text: "x", ...s }])); return r.success ? "" : r.error.issues.map((i) => i.message).join(); };
    expect(bad({ action: "select", selector: "#c" })).toContain("select needs selector and text");
    expect(bad({ action: "check" })).toContain("check and press_enter need selector");
    expect(bad({ action: "press_enter" })).toContain("check and press_enter need selector");
    expect(bad({ action: "click", selector: "#c", checked: false })).toContain("checked is only for action check");
    expect(bad({ action: "select", selector: "#c", text: "T", navigates: true })).toContain("navigates works only with click and press_enter");
    expect(bad({ action: "press_enter", selector: "#c", navigates: true })).toBe("");
    const script = (s: object) => JSON.stringify(controls([{ id: "a", expect_text: "x", selector: "#c", ...s }]).chunks);
    expect(script({ action: "click" })).not.toMatch(/const (select = async|check = \(\[|enter = )/);
    expect(script({ action: "check" })).toContain("const check = ([sel, on])");
  });
  it("the last step ends when the final result is there, so a wait for it is in the step's time", async () => {
    const final = (max: string) => buildChromePlan(ChromeSteps.parse({ journey: "demo", start_url: "{{base_url}}/create", stop_rule: "stop", success: { text: "Order saved" }, steps: [{ id: "a", kind: "measured", do: "a", action: "click", selector: "#a", expect_text: "Done", max_wait: max }] }), "https://x.test", 2, 50);
    let text = "";
    fakePage({ "#a": { text: "a", onClick: () => { text = "Done"; setTimeout(() => { text = "Done. Order saved"; }, 200); } } }, () => text);
    const o = await runChunks(final("1s"));
    expect(o.success_condition_met).toBe(true);
    expect(o.steps[0].duration_ms).toBeGreaterThanOrEqual(190);
    expect(o.steps[0].duration_ms).toBeLessThan(300);
    fakePage({ "#a": { text: "a", onClick: () => { text = "Done"; } } }, () => text);
    const never = await runChunks(final("300ms"));
    expect(never).toMatchObject({ status: "incomplete", success_condition_met: false });
    expect(never.steps[0]).toMatchObject({ result: "timeout", success: false }); // stored like any other step that got stuck
  });
  it("the same real time with light and with slow looks is not called a slowdown", async () => {
    const at = (s: any) => ({ ...s, start_phase: "steady", end_phase: "steady" });
    const light = at(await seen(300, () => 0)), heavy = at(await seen(300, (n) => (n === 0 ? 100 : 0)));
    const o = (steps: any[]) => ({ obs_id: "o", phase_requested: "steady", status: "complete", success_condition_met: true, phases_spanned: ["steady"], steps });
    const d = { run_id: "none", verdict_proposal: { verdict: "PASS", reasons: [] }, observations: { list: [o([heavy])], skipped: [], planned_phases: ["steady"] }, baseline: { list: [o([light])] } } as any;
    const text = customerStatement(d);
    expect(text).not.toMatch(/slower during load/);
    expect(text).toContain("A could not be compared, because its exact time is not known");
    expect(baselineGroups(d)[0].rows[0]).toMatchObject({ diff_ms: null, ratio: null });
  });
  it("records that the tab was visible", async () => expect((await step((show) => show())).tab_visible).toBe(true));
  it("not drawn although the page says visible (minimised, or another tab in front): not visible", async () => {
    const s = await step((show) => show(), () => { g.document.visibilityState = "visible"; g.requestAnimationFrame = (f: () => void) => setTimeout(f, 1000); });
    expect(s).toMatchObject({ result: "ok", tab_visible: false });
  });
  it("a page in front that draws nothing for a moment is not in the background", async () => {
    const pause = (ms: number) => () => { const from = performance.now(); g.requestAnimationFrame = (f: () => void) => { if (performance.now() - from > ms) setTimeout(f, 5); }; };
    expect((await step((show) => show(), pause(800))).tab_visible).toBe(true); // 768 ms measured in a hidden k6 Chrome
    expect(await step((show) => show(), pause(1e9))).toMatchObject({ result: "ok", tab_visible: false });
  }, 10_000);
  it("two slow frames of a background tab never count as drawn, also when its timers are slow", async () => {
    const real = globalThis.setTimeout;
    try {
      const s = await step((show) => show(), () => { g.requestAnimationFrame = (f: () => void) => real(f, 350); let n = 0; g.setTimeout = (f: () => void, ms: number) => real(f, ms === 200 && n++ ? 900 : ms); });
      expect(s.tab_visible).toBe(false);
    } finally { g.setTimeout = real; }
  }, 20_000);
  it("hidden for a moment during the step counts, hidden before it does not", async () => {
    const slow = (show: () => void) => void setTimeout(show, 150);
    expect((await history([["visible", -900], ["hidden", 60], ["visible", 70]], () => step(slow))).tab_visible).toBe(false);
    expect((await history([["hidden", -900], ["visible", -500]], () => step(slow))).tab_visible).toBe(true);
  });
  it("page too busy to draw: not known, not called background", async () => {
    const s = await step((show) => show(), () => { g.requestAnimationFrame = () => { const e = performance.now() + 320; while (performance.now() < e); }; });
    expect(s.result).toBe("ok");
    expect(s.tab_visible).toBeUndefined();
  }, 10_000);
  it("reports mark a background time, name no cause and no slowest step; old runs without the field stay as they were", () => {
    const s: any = { id: "save", kind: "measured", result: "ok", duration_ms: 1000, app_api_ms: 900, third_party_ms: 0, other_ms: 100, app_calls: 1, third_party_calls: 0, slowest_call: { path: "/x", ms: 900, party: "app" } };
    const ms = (n: number) => `${n} ms`;
    expect(stepTime({ ...s, tab_visible: false }, ms)).toBe("1000 ms (tab was in the background, not reliable)");
    expect(splitCells({ ...s, tab_visible: false })).toEqual(["-", "-", "not reliable"]);
    expect(callCells({ ...s, tab_visible: false })).toEqual(["1 + 0", "-"]);
    expect(stepTime(s, ms)).toBe("1000 ms");
    expect(splitCells(s)[0]).toBe("900 ms");
    expect(measuredTime([{ ...s, tab_visible: false }])).toEqual({ measured_ms: 1000, measured_in_background: true });
    expect(measuredTime([s, { ...s, kind: "setup", tab_visible: false }])).toEqual({ measured_ms: 2000 - 1000 });
  });
  it("the live line says running, never a step number that is not known", () => {
    const old = { obs_id: "steady-1", state: "running", step_index: 0, step_total: 24, step_id: "journey 1" };
    expect(summarizeObservation(old)).toBe("steady-1: running");
    expect(summarizeObservation({ obs_id: "steady-1", state: "done", status: "complete" })).toBe("steady-1: done (complete)");
    mkdirSync(paths.run("live-1"), { recursive: true });
    writeFileSync(paths.runFile("live-1", "status.json"), JSON.stringify({ run_id: "live-1", state: "running", observation: old }));
    expect(statusLine("live-1")).toMatch(/chrome +steady-1: running/);
  });
});

describe("time of steps that open a page", () => {
  /** One page-open step: the page loaded 400 ms after it opened, the script came in after 1000 ms, the result is visible `afterMs` later. */
  async function open(afterMs: number, nav = { responseStart: 5, domContentLoadedEventEnd: 300, loadEventEnd: 400 }, paint: number[] = [250, 260]) {
    const g = globalThis as any, real = performance, now = Date.now();
    fakePage({}, () => (Date.now() - now >= afterMs ? "Ready" : ""));
    delete g[PAGE_PROPERTY];
    const oldFetch = g.fetch;
    Object.defineProperty(g, "performance", { configurable: true, writable: true, value: { timeOrigin: now - 1000, now: () => Date.now() - now + 1000, getEntriesByType: (t: string) => (t === "navigation" ? [nav] : t === "paint" ? paint.map((startTime) => ({ startTime })) : []) } });
    try {
      const cs = ChromeSteps.parse({ journey: "demo", start_url: "{{base_url}}/create", stop_rule: "stop", success: { text: "Ready" }, steps: [{ id: "open", kind: "measured", do: "o", action: "navigate", url: "{{base_url}}/create", expect_text: "Ready" }] });
      return await runChunks(buildChromePlan(cs, "https://x.test", 5, 50));
    } finally { Object.defineProperty(g, "performance", { value: real, configurable: true, writable: true }); g.fetch = oldFetch; delete g[PAGE_PROPERTY]; }
  }
  it("result already visible at the first check: a range, no single number and no split", async () => {
    const o = await open(0), s = o.steps[0];
    expect(o.status).toBe("complete");
    expect(s).toMatchObject({ duration_ms: null, t_end_source: "range", split_unknown: "the step's end is only known as a range" });
    expect(s.duration_range_ms[0]).toBe(250); // first paint, not the load event at 400
    expect(s.duration_range_ms[1]).toBeGreaterThanOrEqual(1000);
    expect(stepTime(s, (ms) => `${ms} ms`)).toMatch(/^250 ms to 1\d\d\d ms$/);
  });
  it("the range starts when the page could first show anything, not at a late load event", async () => {
    const slowLoad = { responseStart: 20, domContentLoadedEventEnd: 300, loadEventEnd: 900 };
    expect((await open(0, slowLoad, [310])).steps[0].duration_range_ms[0]).toBe(310);
    expect((await open(0, slowLoad, [])).steps[0].duration_range_ms[0]).toBe(20); // never painted: from the first byte
    expect((await open(0, slowLoad, [99999])).steps[0].duration_range_ms).toSatisfy((r: number[]) => r[0] === r[1]);
  });
  it("result appears after the first check: the exact time", async () => {
    const s = (await open(300)).steps[0];
    expect(s.t_end_source).toBe("poll");
    expect(stepRange(s)).toBeNull();
    expect(s.duration_ms).toBeGreaterThanOrEqual(1300);
    expect(s.duration_ms).toBeLessThan(1600);
  });
  it("older runs that used the page load: from the first byte up to the next step", () => {
    const old = { kind: "measured", duration_ms: 816, t_end_source: "navigation_timing" }, click = { kind: "measured", duration_ms: 100, t_end_source: "poll" };
    const ms = (n: number) => `${n} ms`;
    expect(stepTime(old, ms)).toBe("not known");
    expect(stepTime({ ...old, nav: { ttfb_ms: 6 } }, ms)).toBe("at least 6 ms");
    expect(measuredTime([old, click])).toEqual({ measured_ms: 100, measured_max_ms: null });
    const known = boundRanges([{ ...old, nav: { ttfb_ms: 6 }, started_at_ms: 1000 }, { ...click, started_at_ms: 3500 }]);
    expect(stepTime(known[0], ms)).toBe("6 ms to 2500 ms");
    expect(known[1]).toEqual({ ...click, started_at_ms: 3500 });
    expect(measuredTime(known)).toEqual({ measured_ms: 106, measured_max_ms: 2600 });
    // Runs in between recorded a range, but from the load event.
    expect(stepRange({ duration_ms: null, duration_range_ms: [6000, 8000], nav: { ttfb_ms: 40 } })).toEqual([40, 8000]);
    expect(measuredTime([click, { kind: "setup", duration_ms: 5 }])).toEqual({ measured_ms: 100 });
    expect(measuredTime([click, { kind: "measured", duration_ms: null, duration_range_ms: [400, 1000], nav: { first_paint_ms: 400 } }])).toEqual({ measured_ms: 500, measured_max_ms: 1100 });
  });
});

describe("failure screenshot", () => {
  it("is copied next to the observation and survives temp cleanup", () => {
    const d = tempDir("perf-shot-");
    const shot = join(d, "screenshot-1.jpg");
    writeFileSync(shot, "img");
    const kept = keepScreenshot(shot, join(d, "steady-1"));
    expect(kept).toBe(join(d, "steady-1.jpg"));
    expect(readFileSync(kept!, "utf8")).toBe("img");
    expect(keepScreenshot(join(d, "gone.jpg"), join(d, "steady-1"))).toBe(kept);
    expect(keepScreenshot(join(d, "gone.jpg"), join(d, "other"))).toBe(join(d, "gone.jpg"));
    expect(keepScreenshot(null, join(d, "other"))).toBeNull();
  });
});

describe("environment health checks", () => {
  const env = (hc: unknown) => Environment.safeParse({ name: "e", type: "test", base_url: "https://web.test/", max_journeys_per_minute: 10, variables: { API_BASE_URL: "https://api.test" }, health_check: hc });

  it("a single check stays valid and becomes a list", () => {
    const r = env({ path: "/login" });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.health_check.map((h) => healthCheckUrl(r.data, h))).toEqual(["https://web.test/login"]);
  });

  it("a list may check a separate backend through a variable", () => {
    const r = env([{ name: "frontend", path: "/" }, { name: "backend", url: "{{API_BASE_URL}}/api/items", expect_status: 401 }]);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.health_check.map((h) => healthCheckUrl(r.data, h))).toEqual(["https://web.test/", "https://api.test/api/items"]);
      expect(r.data.health_check[1].expect_status).toBe(401);
    }
  });

  it("an unknown variable in a check URL is an error", () => {
    const r = env([{ url: "{{NOPE}}/x" }]);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0].message).toContain("{{NOPE}}");
  });
});

describe("final verdict in report banners", () => {
  const run = (id: string, text: string | null) => {
    if (text !== null) {
      mkdirSync(paths.run(id), { recursive: true });
      writeFileSync(paths.runFile(id, "analysis.md"), text, "utf8");
    }
  };
  const d = (id: string, verdict: "PASS" | "FAIL" | "INCONCLUSIVE") => ({ run_id: id, verdict_proposal: { verdict, reasons: [] } }) as unknown as ReportData;
  it("lets the investigation downgrade a mechanical PASS", () => {
    run("zz-test-down", "### Verdict\nINCONCLUSIVE, based on 1 browser observation.\n");
    expect(finalVerdict(d("zz-test-down", "PASS"))).toMatchObject({ verdict: "INCONCLUSIVE", mechanical: "PASS", downgraded: true, why: "INCONCLUSIVE, based on 1 browser observation." });
  });
  it("accepts the 'Proposed verdict: X' wording and keeps PASS", () => {
    run("zz-test-same", "### Verdict\nProposed verdict: PASS, based on 1 browser observation.\n");
    expect(finalVerdict(d("zz-test-same", "PASS")).downgraded).toBe(false);
  });
  it("never upgrades FAIL or INCONCLUSIVE to PASS", () => {
    run("zz-test-up", "### Verdict\nPASS, looks fine.\n");
    expect(finalVerdict(d("zz-test-up", "FAIL")).verdict).toBe("FAIL");
    expect(finalVerdict(d("zz-test-up", "INCONCLUSIVE")).verdict).toBe("INCONCLUSIVE");
  });
  it("uses the mechanical verdict when there is no analysis", () => {
    expect(finalVerdict(d("zz-test-none", "PASS")).verdict).toBe("PASS");
  });
});

describe("compare two runs", () => {
  const run = (phase = {}, o = {}): ReportData =>
    ({
      journey: "shop", test_type: "load", base_url: "http://x", state: "finished", profile: { load: { journeys_per_minute: 30, duration: 300 } },
      load: { phases: [{ name: "steady", target_from: 30, target_to: 30, reached: true, achieved_percent: 100, dropped_percent: 0, avg_ms: 200, p95_ms: 300, p99_ms: 400, measured_total: 300, business_total: 150, business_failed: 0, http_total: 450, http_failed: 0, ...phase }] },
      ...o,
    }) as any;
  it("flags a slower phase, but not a change inside the tolerance or a tiny absolute one", () => {
    expect(compareRuns(run(), run({ p95_ms: 350 }), 20).result).toBe("NO_REGRESSION");
    const c = compareRuns(run(), run({ p95_ms: 450 }), 20);
    expect(c).toMatchObject({ result: "SLOWER_OR_WORSE", reasons: ["steady: p95 300ms -> 450ms (+50%)"] });
    expect(compareRuns(run({ p95_ms: 5 }), run({ p95_ms: 10 }), 20).result).toBe("NO_REGRESSION");
  });
  it("flags new failures and load that is no longer reached, not a single failure", () => {
    expect(compareRuns(run(), run({ business_failed: 1 }), 20).result).toBe("NO_REGRESSION");
    expect(compareRuns(run(), run({ business_failed: 6 }), 20).reasons).toEqual(["steady: failed journeys 0% -> 4%"]);
    expect(compareRuns(run(), run({ reached: false, achieved_percent: 70 }), 20).result).toBe("SLOWER_OR_WORSE");
  });
  it("refuses runs that did not test the same thing", () => {
    for (const other of [run({}, { journey: "x" }), run({}, { base_url: "http://y" }), run({}, { state: "stopped" }), run({}, { profile: { load: { journeys_per_minute: 60, duration: 300 } } })])
      expect(compareRuns(run(), other, 20).result).toBe("NOT_COMPARABLE");
    expect(compareRuns(run({ reached: false }), run(), 20).result).toBe("NOT_COMPARABLE");
    expect(compareRuns(run(), run(), 20, { a: { shop: "1" }, b: { shop: "2" } }).reasons[0]).toContain("different k6 script");
  });
  it("silence is null until the runner has written something", () => expect(silenceMs("no-such-run")).toBeNull());
});

describe("validation status", () => {
  const v = { passed: true, checked_at: "t", match_notes: [], asset_hashes: { k6: "a", chrome: "b" } } as unknown as ValidationVerdict;
  it("passes when hashes match", () => expect(validationStatus(v, { k6: "a", chrome: "b" }, true).ok).toBe(true));
  it("is stale when k6.js changed", () => expect(validationStatus(v, { k6: "x", chrome: "b" }, true).detail).toMatch(/changed since validation/));
  it("ignores chrome.md when not checked", () => expect(validationStatus(v, { k6: "a", chrome: "x" }, false).ok).toBe(true));
  it("fails when never validated", () => expect(validationStatus(undefined, { k6: "a", chrome: "b" }, true).ok).toBe(false));
});

describe("runs that end early", () => {
  const tl = buildTimeline(parse(tpl("stress"))); // step_1 0-120s, ramp_to_step_2 120-130s, step_2 130-250s, ...
  const tol = { min_achieved_percent: 90, max_dropped_percent: 5 };
  const names = (endedAt: number | null, t = tl) => phasesRun(t, endedAt).map((p) => p.phase.name + (p.interrupted ? "!" : ""));
  it("a stop at 12s reports only the first phase, as interrupted", () => expect(names(12)).toEqual(["step_1!"]));
  it("keeps finished phases, and a stop exactly between phases interrupts nothing", () => {
    expect(names(200)).toEqual(["step_1", "ramp_to_step_2", "step_2!"]);
    expect(names(120)).toEqual(["step_1"]);
    expect(names(0)).toEqual([]);
  });
  it("a normal end, or a failure after the last phase, reports every phase whole", () => {
    for (const end of [null, tl.total_s + 5]) expect(names(end)).toEqual(tl.phases.map((p) => p.name));
  });
  it("an iteration run that ends before max_duration is whole and reached", () => {
    const p = parse(loadWith("  users: 1\n  iterations: 2\n  max_duration: 5m"));
    const it = buildTimeline(p);
    expect(names(null, it)).toEqual(["steady"]);
    const s = new Stats(it, p.load_tolerance);
    for (const t of [1, 2]) s.add({ metric: "journey_started", t, value: 1, tags: {} });
    expect(loadReached([s.phaseStats("steady")], 1)).toBe(true);
  });
  it("an interrupted phase counts only up to the end of the run and is never judged", () => {
    const s = new Stats(tl, tol);
    for (const t of [1, 7, 50]) s.add({ metric: "journey_started", t, value: 1, tags: {} });
    const cut = s.phaseStats("step_1", 12);
    expect(cut).toMatchObject({ interrupted: true, started: 2, expected: 2, end_s: 12 });
    expect(s.phaseStats("step_1").interrupted).toBeUndefined();
    expect(loadReached([cut], 1)).toBe(false);
  });
  it("the load is not reached when phases are missing, even if the ones that ran reached it", () => {
    const ok = { name: "step_1", reached: true } as any;
    expect(loadReached([ok], 2)).toBe(false);
    expect(loadReached([ok], 1)).toBe(true);
    expect(loadReached([], 1)).toBe(false);
  });
  it("per-journey numbers of a mix stop where the run stopped", () => {
    const p = parse(mixedTpl());
    const s = new Stats(buildTimeline(p), p.load_tolerance); // steady starts at 30s
    expect(s.journeyStats(20)).toEqual([]);
    expect(s.journeyStats(90).map((j) => j.expected)).toEqual([42, 18]);
  });
  it("the verdict names the cut-off phase and those that never started", () => {
    const d = { state: "stopped", k6_exit_code: 103, thresholds: [], load: { phases: [{ name: "step_1", interrupted: true }], not_run: ["step_2"] } } as any;
    expect(proposeVerdict(d)).toMatchObject({ verdict: "INCONCLUSIVE" });
    expect(proposeVerdict(d).reasons.join("; ")).toContain("cut off during step_1 (not evaluated); never started: step_2");
  });
});

describe("Chrome outside the load, and runs cut short, in the verdict and reports", () => {
  const phase = (o = {}) => ({ name: "steady", start_s: 0, end_s: 300, target_from: 10, target_to: 10, unit: "journeys_per_minute", started: 50, expected: 50, dropped: 0, reached: true, achieved_percent: 100, dropped_percent: 0, avg_ms: 100, p95_ms: 200, p99_ms: 300, measured_total: 100, business_total: 50, business_failed: 0, http_total: 100, http_failed: 0, ...o });
  const obs = (spanned: string[], o = {}) => ({ obs_id: "steady-1", status: "complete", phase_requested: "steady", phases_spanned: spanned, steps: [], measured_ms: 2000, success_condition_met: true, ...o });
  const data = (list: any[], o = {}): ReportData => {
    const d = {
      run_id: "none", journey: "shop", test_type: "load", unit: "journeys_per_minute", load_model: "m", per_journey: [], observed_journey: "shop", environment: "env", base_url: "http://x",
      k6_exit_code: 0, state: "finished", t0: null, duration_s: 300, profile: {},
      load: { reached_all: true, phases: [phase()], not_run: [], journeys_started: 50, journeys_expected: 50, dropped_total: 0 },
      thresholds: [{ metric: "business_success", rule: "rate>=0.99", ok: true, actual: "100%" }],
      overall: { p95_ms: 200, p99_ms: 300, avg_ms: 100, business_success_rate: 1, http_error_rate: 0, iterations: 50 },
      observations: { planned_phases: ["steady"], total: list.length, complete: list.filter((x) => x.status === "complete").length, incomplete: list.filter((x) => x.status !== "complete").length, skipped: [], browser_limit_s: null, worst_measured_s: 2, list },
      failed_samples: [], k6_errors: [], timeseries: [], ...o,
    } as any;
    d.verdict_proposal = proposeVerdict(d);
    return d;
  };
  const cut = (o = {}) => data([obs(["after_test"])], { state: "stopped", k6_exit_code: 103, load: { ...data([]).load, reached_all: false, phases: [phase({ interrupted: true })] }, ...o });

  it("a finished run whose only observation ran after the load is INCONCLUSIVE, not PASS", () => {
    const v = data([obs(["after_test"])]).verdict_proposal;
    expect(v.verdict).toBe("INCONCLUSIVE");
    expect(v.reasons.join("; ")).toContain("Chrome did not run during the load");
  });
  it("an observation partly inside the load still counts, with the note", () => {
    const v = data([obs(["steady", "after_test"])]).verdict_proposal;
    expect(v.verdict).toBe("PASS");
    expect(v.reasons.join("; ")).toContain("ran in steady and after_test");
  });
  it("one observation inside the load is enough, and a failure outside it is still a FAIL", () => {
    expect(data([obs(["steady"]), obs(["after_test"])]).verdict_proposal.verdict).toBe("PASS");
    expect(data([obs(["after_test"], { status: "incomplete", failure_cause: "app", success_condition_met: false })]).verdict_proposal.verdict).toBe("FAIL");
  });
  it("a failure or broken time limit outside the load says so in the reason; one inside the load does not", () => {
    const failed = { status: "incomplete", failure_cause: "app", success_condition_met: false, error: "expected result not visible" };
    const reasons = (list: any[], limit: number | null = null, worst = 2) => {
      const d = data(list);
      Object.assign(d.observations, { browser_limit_s: limit, worst_measured_s: worst });
      const v = proposeVerdict(d);
      expect(v.verdict).toBe("FAIL");
      return v.reasons.join("; ");
    };
    expect(reasons([obs(["after_test"], failed)])).toContain("expected result not visible (outside the load)");
    expect(reasons([obs(["steady"], failed)])).not.toContain("outside the load");
    expect(reasons([obs(["after_test"])], 1)).toContain("browser measured journey 2s > limit 1s (outside the load)");
    expect(reasons([obs(["steady"])], 1)).not.toContain("outside the load");
    // Both broke the limit: the reason names the one under load, not the slower one outside it.
    const both = reasons([obs(["steady"]), obs(["after_test"], { measured_ms: 9000 })], 1, 9);
    expect(both).toContain("browser measured journey 2s > limit 1s");
    expect(both).not.toContain("outside the load");
  });
  it("a browser time limit inside the journey's range is not a PASS and not a FAIL", () => {
    const verdict = (o: object, limit: number) => {
      const d = data([obs(["steady"], o)]);
      Object.assign(d.observations, { browser_limit_s: limit, worst_measured_s: 2 });
      return proposeVerdict(d);
    };
    const range = { measured_ms: 2000, measured_max_ms: 4000 };
    expect(verdict(range, 3)).toMatchObject({ verdict: "INCONCLUSIVE", reasons: [expect.stringContaining("2s to 4s: not known if it kept the 3s limit")] });
    expect(verdict(range, 5).verdict).toBe("PASS");
    expect(verdict(range, 1).verdict).toBe("FAIL");
    expect(verdict({ measured_ms: 2000, measured_max_ms: null }, 3).verdict).toBe("INCONCLUSIVE"); // no known upper end: the limit may lie inside
  });
  it("reports say Chrome ran with the load only when it did", () => {
    const claims = /in parallel|alongside|while the simulated traffic ran/i;
    const texts = (d: ReportData) => [renderSummaryHtml(d), renderTechnicalHtml(d), observationSentence(d)];
    for (const t of texts(data([obs(["steady"])]))) expect(t).toMatch(claims);
    for (const d of [data([obs(["after_test"])]), data([])]) for (const t of texts(d)) expect(t).not.toMatch(claims);
  });
  it("an interrupted phase is 'Not fully tested'; a phase that missed its load is still 'Not reached'", () => {
    expect(renderSummaryHtml(cut())).toContain("Not fully tested");
    expect(renderSummaryHtml(cut())).not.toContain("Not reached");
    const slow = data([obs(["steady"])], { load: { ...data([]).load, reached_all: false, phases: [phase({ reached: false, achieved_percent: 60 })] } });
    expect(renderSummaryHtml(slow)).toContain("Not reached");
  });
  it("a stopped run says it was stopped early; a missing summary is named only when it is missing", () => {
    const withSummary = cut().verdict_proposal.reasons.join("; ");
    expect(withSummary).toContain("stopped early");
    expect(withSummary).not.toContain("no trustworthy summary");
    const without = cut({ thresholds: [] }).verdict_proposal.reasons.join("; ");
    expect(without).toContain("stopped early");
    expect(without).toContain("no trustworthy summary");
  });
  it("a journey that starts just after the planned end counts in the last phase of a finished run only", () => {
    const p = parse(tpl("load"));
    const tl = buildTimeline(p);
    const s = new Stats(tl, p.load_tolerance);
    for (const t of [tl.total_s - 1, tl.total_s + 0.029]) s.add({ metric: "journey_started", t, value: 1, tags: {} });
    expect(s.phaseStats("steady", undefined, true).started).toBe(2);
    expect(s.phaseStats("steady").started).toBe(1);
    expect(s.phaseStats("steady", tl.total_s - 0.5).started).toBe(1);
    expect(s.phaseStats("warmup", undefined, true).started).toBe(0);
  });
  it("the same holds per journey of a mix", () => {
    const p = parse(mixedTpl());
    const tl = buildTimeline(p);
    const s = new Stats(tl, p.load_tolerance);
    s.add({ metric: "journey_started", t: tl.total_s + 0.029, value: 1, tags: { pj: "browse" } });
    expect(s.journeyStats().find((j) => j.journey === "browse")!.started).toBe(1);
    expect(s.journeyStats(tl.total_s + 1).find((j) => j.journey === "browse")!.started).toBe(0);
  });
});

describe("customer statement at the top of the report", () => {
  type S = Record<string, any>;
  /** A step with its split: app API, third party, browser and other. */
  const st = (id: string, app: number, third = 0, other = 0, x: S = {}): S => ({ id, kind: "measured", result: "ok", duration_ms: app + third + other, app_api_ms: app, third_party_ms: third, other_ms: other, tab_visible: true, ...x });
  const obs = (steps: S[], phase = "steady", x: S = {}) => {
    const s: S[] = steps.map((v) => ({ start_phase: phase, end_phase: phase, ...v }));
    const bad = s.some((v) => v.result !== "ok");
    return { obs_id: `${phase}-1`, phase_requested: phase, status: bad ? "incomplete" : "complete", success_condition_met: !bad, phases_spanned: [...new Set(s.flatMap((v: S) => [v.start_phase, v.end_phase]))], steps: s, ...x };
  };
  const data = (base: S[][] | null, load: S[], verdict = "PASS", x: S = {}): ReportData =>
    ({ run_id: "none", observed_journey: "j", observations: { list: load, skipped: [], planned_phases: ["steady"] }, baseline: base && { taken_at: null, problem: null, incomplete: null, list: base.map((s) => obs(s, "baseline")) }, verdict_proposal: { verdict, reasons: [] }, ...x }) as any;
  const say = (...a: Parameters<typeof data>) => {
    const s = statement(data(...a)), t = customerStatement(data(...a)).replaceAll("\n", " ");
    for (const l of s.lines) expect(l.replace(/\d\.\d/g, "").match(/\./g)).toHaveLength(1); // one sentence each
    expect(s.lines.join()).not.toMatch(/chance|single sample|median|slowest \d|journeys\)/); // those are in the small line
    expect(t).not.toMatch(/load caused|caused by|because of the load|fault/i);
    return t;
  };
  const range = { duration_ms: null, duration_range_ms: [400, 3000], nav: { first_paint_ms: 400 }, app_api_ms: undefined, split_unknown: "x" };

  it("1. a failed or timed-out step: which one, and that the customer could not finish", () => {
    const stuck = st("save_order", 0, 0, 0, { result: "timeout", max_wait_ms: 30000, error: "expected result not visible", end_phase: "ramp_down" });
    expect(say(null, [obs([st("a", 900), stuck], "peak")], "FAIL")).toBe("The customer could not finish: Save Order did not show its result within 30 s during load (Peak and Ramp Down). Cause not established.");
    expect(say([[st("a", 9), st("save_order", 5)]], [obs([{ ...stuck, result: "failed" }], "peak")], "FAIL")).toBe("The customer could not finish: Save Order failed during load (Peak and Ramp Down). Cause not established.");
    expect(say([[st("a", 9), stuck]], [obs([stuck])], "FAIL")).toContain("Cause not established, and this step fails without load too.");
    expect(say(null, [obs([stuck], "peak"), obs([st("a", 9)], "recovery")], "FAIL")).toMatch(/Cause not established\.$/);
    expect(say(null, [obs([stuck], "peak"), obs([stuck], "recovery")], "FAIL")).toContain("2 of 2 Chrome journeys got stuck.");
    expect(say(null, [obs([st("save", 9)], "steady", { success_condition_met: false })], "FAIL")).toContain("the expected result did not appear after Save during load");
    const late = { start_phase: "after_test", end_phase: "after_test" };
    expect(say(null, [obs([st("save", 9), st("find", 9, 0, 0, late)], "steady", { success_condition_met: false })], "FAIL")).toBe("The customer could not finish: the expected result did not appear after Find after the load had ended. Cause not established.");
  });
  it("1. a stuck step after the load, or a browser tool error, is not a stuck customer", () => {
    const after = { start_phase: "after_test", end_phase: "after_test" };
    expect(say(null, [obs([st("a", 0, 0, 0, { result: "timeout", ...after })])], "FAIL")).toMatch(/was not measured: Chrome ran only outside the load, and it could not finish there either \(A\)\./);
    expect(say(null, [obs([st("a", 0, 0, 0, { result: "failed", error: "tooling: Detached while handling command" })], "steady", { failure_cause: "tooling" })], "INCONCLUSIVE")).toMatch(/was not measured: the browser tool failed/);
  });
  it("2. not measured: Chrome off, no journey, outside the load, tab not reliable", () => {
    const end = ". The other results come from simulated customers only.";
    const not = "The customer's experience during load was not measured: ";
    expect(say(null, [], "PASS", { observed_journey: null })).toBe(`${not}Chrome was switched off${end}`);
    expect(say(null, [])).toBe(`${not}no Chrome journey was recorded${end}`);
    expect(say(null, [], "INCONCLUSIVE", { observations: { list: [], skipped: [{ phase: "peak" }] } })).toBe(`${not}Chrome was skipped because the planned load was not reached${end}`);
    expect(say(null, [obs([st("a", 900)], "after_test")], "INCONCLUSIVE")).toBe(`${not}Chrome ran only outside the load${end}`);
    expect(say([[st("a", 9)]], [obs([st("a", 900, 0, 0, { tab_visible: false })])])).toBe(`${not}Chrome's tab was in the background, so its times are not reliable${end}`);
  });
  it("3. no baseline: the slowest measured step, where its time went, and that nothing was compared", () => {
    const end = ". This was not compared with a run without load";
    expect(say(null, [obs([st("list", 5000, 0, 0, { kind: "setup" }), st("form", 800, 0, 91), st("save", 700)])])).toBe(`The slowest measured step during load was Form with 0.89 s (Steady). Mostly in the app API (0.8 s)${end}.`);
    expect(say(null, [obs([st("save", 400, 100, 400)])])).toContain("(Steady). No single part explains it. This");
    expect(say(null, [obs([st("save", 90)])])).toContain(`with 0.09 s (Steady)${end}.`); // too short to name a part
    // Older runs have no split, and page opens without an exact time.
    const old = { duration_ms: 800, app_api_ms: undefined, third_party_ms: undefined, other_ms: undefined, tab_visible: undefined };
    expect(say(null, [obs([st("open", 0, 0, 0, { ...old, duration_ms: 850, t_end_source: "navigation_timing" }), st("save", 0, 0, 0, old)])])).toBe(`The slowest measured step during load was Save with 0.8 s (Steady). Where its time went is not known${end}. Open may have been slower, because its exact time is not known.`);
    expect(say(null, [obs([st("open", 0, 0, 0, range)])])).toMatch(/^The customer could finish during load, but no step has an exact time\./);
  });
  it("4. slower: only from the limits up, both of them, and the largest increase among those that reach both", () => {
    const one = (b: number, l: number) => say([[st("save", b)]], [obs([st("save", l)])]);
    expect(one(500, 2000)).toBe("Save was slower during load: 2 s, without load 0.5 s. The extra time went mainly to the app API (+1.5 s). Save in Steady: single sample; without load: single sample. Could be chance. The agreed limits were still met.");
    expect(one(1000, 1000 + SLOWER_MIN_MS)).toContain("was slower");
    expect(one(1000, 999 + SLOWER_MIN_MS)).toContain("No clear slowdown");
    expect(one(5000, 5000 * (1 + SLOWER_MIN_PERCENT / 100))).toContain("was slower");
    expect(one(5000, 5000 * (1 + SLOWER_MIN_PERCENT / 100) - 1)).toContain("No clear slowdown");
    // open grew more ms, but only 8%; the setup step never counts
    expect(say([[st("open", 5000), st("save", 500), st("list", 100, 0, 0, { kind: "setup" })]], [obs([st("open", 5400), st("save", 850), st("list", 9000, 0, 0, { kind: "setup" })])])).toMatch(/^Save was slower/);
  });
  it("5. names a part only when its growth is at least the limit, never from one run's time alone", () => {
    const part = (b: S, l: S) => statement(data([[b]], [obs([l])], "FAIL")).lines[1];
    // Almost all of the time is app API in both, but what grew is the browser part.
    expect(part(st("s", 3000, 0, 100), st("s", 3000, 0, 900))).toBe("The extra time went mainly to the browser and other work (+0.8 s).");
    expect(part(st("s", 0, 100, 100), st("s", 0, 900, 100))).toContain("third-party services (+0.8 s)");
    expect(part(st("s", 0), st("s", PART_MIN_PERCENT * 10, 0, 1000 - PART_MIN_PERCENT * 10))).toContain("mainly to the app API");
    expect(part(st("s", 0), st("s", PART_MIN_PERCENT * 10 - 1, 0, 1001 - PART_MIN_PERCENT * 10))).toBe("No single part explains it.");
    // One part grows while another shrinks (the real local sample).
    expect(part(st("s", 306, 0, 701), st("s", 1509, 0, 484))).toBe("The extra time went mainly to the app API (+1.2 s, while the rest got shorter).");
    // Two parts each cover the increase, a third shrank: neither explains it alone.
    expect(part(st("s", 0, 0, 1000), st("s", 900, 800, 300))).toBe("No single part explains it.");
    expect(part(st("s", 500), st("s", 0, 0, 0, { duration_ms: 1500, app_api_ms: undefined, split_unknown: "x" }))).toBe("Where the extra time went is not known.");
  });
  it("6. no clear slowdown, worded so that it does not contradict the verdict", () => {
    const calm = (v: string) => say([[st("save", 500)]], [obs([st("save", 600)])], v);
    expect(calm("PASS")).toBe("No clear slowdown for the customer at this load. Single sample, could be chance.");
    expect(calm("FAIL")).toContain("The test still failed, for the reasons given in this report.");
    expect(calm("INCONCLUSIVE")).toContain("The test as a whole is still inconclusive");
    const slow = (v: string) => say([[st("save", 500)]], [obs([st("save", 2000)])], v);
    expect(slow("PASS")).toContain("The agreed limits were still met");
    expect(slow("FAIL")).not.toContain("limits were still met");
  });
  it("says which step could not be compared, and why", () => {
    const with2 = (b: S, l: S) => say([[st("save", 500), { ...st("open", 1), ...b }]], [obs([st("save", 550), { ...st("open", 1), ...l }])]);
    expect(with2(range, {})).toContain("Open could not be compared, because its exact time is not known.");
    expect(with2({}, range)).toContain("Open could not be compared, because its exact time is not known.");
    expect(with2({ tab_visible: false }, {})).toContain("because the tab was in the background");
    expect(with2({ result: "timeout" }, {})).toContain("because it failed without load");
    expect(with2({}, { start_phase: "after_test", end_phase: "after_test" })).toContain("it did not run both with and without load");
    expect(say([[st("open", 0, 0, 0, range)]], [obs([st("open", 500)])])).toBe("It is not known whether the customer waited longer during load than without load. Open could not be compared, because its exact time is not known.");
  });
  it("without an exact time: at the top only when it could hide something slow or a slowdown, else only in technical.html", () => {
    const r = (a: number, b: number | null, x: S = {}): S => ({ ...st("open", 1), duration_ms: null, duration_range_ms: [a, b], t_end_source: "range", nav: { first_paint_ms: a }, app_api_ms: undefined, split_unknown: "x", ...x });
    const inside = { nav: undefined, t_end_source: "late" };
    const s = (b: S, l: S, x: S = {}) => statement(data([[st("save", 500), b]], [obs([st("save", 550), l])], "PASS", x));
    const top = (...a: Parameters<typeof s>) => { const v = s(...a), said = v.lines.includes("Open could not be compared, because its exact time is not known."); expect(!!v.left_out).toBe(!said); return said; };
    expect(top(r(50, 200), r(50, 210))).toBe(false);
    expect(s(r(50, 200), r(50, 210)).lines).toEqual(["No clear slowdown for the customer at this load."]);
    // Shortest without load against longest during load: +299 ms is no slowdown, +300 ms could be one, and from 20% only.
    expect([top(r(50, 200), r(50, 349)), top(r(50, 200), r(50, 350))]).toEqual([false, true]);
    expect([top(st("open", 2000), r(50, 2399)), top(st("open", 2000), r(50, 2400))]).toEqual([false, true]);
    // Over the slow limit, on either side: 2.5 s for a page, 1 s inside a page, or as the profile says. No upper end: could be anything.
    expect([top(r(2400, 2500), r(2400, 2500)), top(r(2400, 2501), r(2400, 2450)), top(r(2400, 2450), r(2400, 2501))]).toEqual([false, true, true]);
    expect([top(r(900, 1000, inside), r(900, 1000, inside)), top(r(900, 1001, inside), r(900, 950, inside))]).toEqual([false, true]);
    expect(top(r(50, 200), r(50, 210), { profile: { browser_observation: { slow_without_load: { page_seconds: 0.2 } } } })).toBe(true);
    expect([top(r(50, 200), r(50, null)), top(r(50, null), r(50, 200))]).toEqual([true, true]);
  });
  it("several observed phases: the worst one is named, a phase without a journey is mentioned", () => {
    const base = [[st("save", 500)]];
    expect(say(base, [obs([st("save", 3000)], "peak"), obs([st("save", 900)], "recovery")])).toMatch(/3 s, without load 0\.5 s.*Save in Peak:/);
    expect(say(base, [obs([st("save", 500)], "peak"), obs([st("save", 1, 0, 0, { result: "not_run" })], "recovery", { status: "incomplete", error: "tooling: x" })], "INCONCLUSIVE")).toContain("Recovery was not measured");
  });
  it("names the phase where the step ran, not where the journey was planned; both when it crossed", () => {
    const base = [[st("open", 100), st("save", 500)]];
    const run = (a: string, b: string) => [obs([st("open", 100), st("save", 2000, 0, 0, { start_phase: a, end_phase: b })], "peak")];
    expect(say(base, run("recovery", "recovery"))).toMatch(/2 s, without load 0\.5 s.*Save in Recovery:/);
    expect(say(base, run("peak", "ramp_down"))).toMatch(/2 s, without load 0\.5 s.*Save in Peak and Ramp Down:/);
    expect(say(null, run("peak", "ramp_down"))).toContain("Save with 2 s (Peak and Ramp Down)");
    expect(baselineGroups(data(base, run("recovery", "recovery"))).map((g) => [g.phase, g.samples, g.rows.map((r) => r.id)])).toEqual([["peak", 1, ["open"]], ["recovery", 1, ["save"]]]);
    // Planned for peak, but every step ran in recovery: peak was not measured.
    expect(say(base, [obs([st("open", 100, 0, 0, { start_phase: "recovery", end_phase: "recovery" }), st("save", 500, 0, 0, { start_phase: "recovery", end_phase: "recovery" })], "peak")])).toContain("Peak was not measured");
  });
  it("the statement and the table use the same journeys, also one that the tool broke off", () => {
    const d = data([[st("fill", 500), st("save", 100)]], [obs([st("fill", 1000), st("save", 100)], "steady"), obs([st("fill", 400), st("save", 0, 0, 0, { result: "failed", error: "tooling: Detached", duration_ms: null })], "steady", { status: "incomplete", success_condition_met: false, failure_cause: "tooling" })]);
    const rows = baselineGroups(d)[0].rows;
    expect(rows[0]).toMatchObject({ load: { ms: 700 }, diff_ms: 200 });
    expect(rows[1].load).toMatchObject({ ms: 100, samples: 1 }); // the broken-off step is no app failure
    expect(customerStatement(d)).not.toContain("slower during load");
    expect(customerStatement(d)).toContain("No clear slowdown");
  });
  it("a step that ran through three phases names all of them", () => {
    const run = [obs([st("save", 2000, 0, 0, { start_phase: "peak", end_phase: "recovery", phases: ["peak", "ramp_down", "recovery"] })], "peak")];
    expect(say([[st("save", 500)]], run)).toContain("Save in Peak, Ramp Down and Recovery: single sample");
  });
  it("short table: a page-open in the background with a wide range is shown, not called quick; samples are counted per step", () => {
    const bg = { duration_ms: null, duration_range_ms: [40, 8000], t_end_source: "range", nav: { first_paint_ms: 40 }, tab_visible: false };
    const g = baselineGroups(data([[st("open", 200)]], [obs([{ ...st("open", 0), ...bg }], "peak")]));
    expect(notableRows(g[0]).map((r) => r.id)).toEqual(["open"]);
    const two = data([[st("open", 100), st("save", 500)]], [obs([st("open", 100, 0, 0, { start_phase: "peak", end_phase: "peak" }), st("save", 2000, 0, 0, { start_phase: "peak", end_phase: "peak" })], "peak"), obs([st("open", 100, 0, 0, { start_phase: "peak", end_phase: "peak" }), st("save", 2100, 0, 0, { start_phase: "peak", end_phase: "ramp_down" })], "peak")]);
    expect(baselineNotes(two).join(" ")).toContain("During load (peak): 1 to 2 journeys per step, median where there is more than one.");
    expect(baselineNotes(two).join(" ")).toContain("During load (peak and ramp_down): single sample.");
  });
  it("several journeys: median with the parts of the same journeys, and no 'single sample'", () => {
    const t = say([[st("s", 100, 0, 300)], [st("s", 200, 0, 300)], [st("s", 9000)]], [obs([st("s", 1200, 0, 300)], "steady"), obs([st("s", 1400, 0, 300)], "steady", { obs_id: "steady-2" })]);
    expect(t).toBe("S was slower during load: 1.6 s, without load 0.5 s. The extra time went mainly to the app API (+1.1 s). S in Steady: median of 2 journeys; without load: median of 3 journeys. The agreed limits were still met.");
  });
});

describe("stopping k6", () => {
  const fake = () => Object.assign(new EventEmitter(), { exitCode: null as number | null, kills: 0, kill() { this.kills++; return true; } });
  const api = async (onStop: () => void) => {
    const port = await freePort();
    const seen: string[] = [];
    const s = createServer((q, r) => {
      let body = "";
      q.on("data", (d) => (body += d)).on("end", () => { seen.push(`${q.method} ${q.url} ${body}`); r.end("{}"); onStop(); });
    });
    await new Promise<void>((r) => s.listen(port, "127.0.0.1", r));
    return { port, seen, close: () => s.close() };
  };
  it("asks the REST API and does not kill a k6 that ends by itself", async () => {
    const c = fake();
    const a = await api(() => c.emit("close", 103));
    expect(await stopK6(c as any, a.port, 2000)).toBe(false);
    expect(a.seen).toEqual(['PATCH /v1/status {"data":{"type":"status","id":"default","attributes":{"stopped":true}}}']);
    expect(c.kills).toBe(0);
    a.close();
  }, PROCESS_MS);
  it("kills k6 when it does not end in time, or when the API does not answer", async () => {
    const c = fake();
    const a = await api(() => {});
    expect(await stopK6(c as any, a.port, 100)).toBe(true);
    a.close();
    expect(await stopK6(c as any, await freePort(), 5000)).toBe(true);
    expect(c.kills).toBe(2);
  }, PROCESS_MS);
});

describe("precheck fingerprint", () => {
  const record = (j: string) =>
    `name: ${j}\ntitle: t\nuser_story: s\ndefault_environment: env\nstart: { path: /, description: d }\nend: { description: d }\nsuccess_condition: { business: b, ui: u, api: a }\nactions: [{ id: a, name: a, kind: measured }]\ntest_data: { file: data/${j}.csv }\n`;
  const put = (f: string, text: string) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, text); };
  const setup = (yaml: string, journeys: string[]) => {
    const b = { profile: parse(yaml) } as Bundle;
    const profileFile = paths.profile("fp", b.profile.test_type);
    put(profileFile, yaml);
    put(paths.environment("env"), "name: env");
    for (const j of journeys) {
      put(paths.journeyK6(j), "// k6");
      put(paths.journeyChrome(j), "chrome");
      put(paths.journeyRecord(j), record(j));
      put(join(projectRoot(), "data", `${j}.csv`), "a\n1\n");
    }
    return { b, now: () => precheckInputs(profileFile, b), profileFile };
  };
  const cases: [string, (p: string) => string][] = [
    ["profile", (p) => p],
    ["environment", () => paths.environment("env")],
    ["k6.js", () => paths.journeyK6("demo")],
    ["chrome.md", () => paths.journeyChrome("demo")],
    ["journey.yaml", () => paths.journeyRecord("demo")],
    ["test data", () => join(projectRoot(), "data", "demo.csv")],
  ];
  for (const [what, file] of cases)
    it(`names a changed ${what}`, () => {
      const { now, profileFile } = setup(tpl("load"), ["demo"]);
      const saved = now();
      expect(staleInputs(saved, now())).toBeNull();
      const f = file(profileFile);
      writeFileSync(f, readFileSync(f, "utf8") + "\n# changed\n");
      expect(staleInputs(saved, now())).toMatch(new RegExp(`changed since: [\\w/.-]*${f.split(/[\\\\/]/).pop()}$`));
    });
  it("names a changed lib/perf.js", () => {
    const now = setup(tpl("load"), ["demo"]).now();
    expect(staleInputs({ ...now, "lib/perf.js": "old" }, now)).toMatch(/changed since: lib\/perf\.js$/);
  });
  it("covers every journey of a mix, and chrome.md only of the observed one", () => {
    const keys = Object.keys(setup(mixedTpl(), ["browse", "checkout"]).now());
    for (const j of ["browse", "checkout"]) expect(keys).toEqual(expect.arrayContaining([`journeys/${j}/k6.js`, `journeys/${j}/journey.yaml`, `data/${j}.csv`]));
    expect(keys.filter((k) => k.endsWith("chrome.md"))).toEqual(["journeys/checkout/chrome.md"]);
  });
  it("ignores chrome.md when Chrome is off", () => {
    expect(Object.keys(setup(tpl("load").replace("enabled: true", "enabled: false"), ["demo"]).now()).some((k) => k.endsWith("chrome.md"))).toBe(false);
  });
  it("refuses the old one-string format and a missing one", () => {
    for (const old of ["abc:def", undefined, null]) expect(staleInputs(old, {})).toContain("older version");
  });
});

describe("login without stopRun", () => {
  const warn = (text: string) => {
    mkdirSync(join(paths.journeyK6("lint"), ".."), { recursive: true });
    writeFileSync(paths.journeyK6("lint"), text);
    return lintK6Warnings("lint");
  };
  const example = readFileSync("templates/journey/example.k6.js", "utf8");
  it("the example script has no errors and no warning", () => {
    expect(warn(example)).toEqual([]);
    expect(lintK6Script("lint")).toEqual([]);
  });
  it("warns, but is not an error, when stopRun is missing or only in a comment", () => {
    const without = example.replace(/^.*j\.stopRun.*$/m, "  // j.stopRun('x')");
    expect(warn(without)[0]).toContain("never calls j.stopRun");
    expect(lintK6Script("lint")).toEqual([]);
  });
  it("does not warn when nothing logs in", () => expect(warn("j.request('GET', '/api/products', null, { step: 'search' });")).toEqual([]));
});

describe("environment type", () => {
  const yaml = (type: string) => `name: e\n${type}base_url: http://127.0.0.1:9\nmax_journeys_per_minute: 100\n`;
  const check = (type: string) => { const r = validateYamlText(yaml(type), Environment); return r.ok ? "ok" : r.errors.map((e) => `${e.path}: ${e.message}`).join("\n"); };
  it("dev, staging and test are allowed", () => {
    for (const t of ["dev", "staging", "test"]) expect(check(`type: ${t}\n`)).toBe("ok");
  });
  it("production is refused, a missing or unknown type says what to add", () => {
    expect(check("type: production\n")).toMatch(/^type: .*production.*refuse/);
    expect(check("")).toMatch(/^type: .*missing.*add a line "type: <value>".*dev, staging, test/);
    for (const t of ["prod", "Production", "live", '""']) expect(check(`type: ${t}\n`)).toMatch(/^type: .*dev, staging, test/);
  });
  it("the template names no type for the human: it must be filled in", () => {
    const r = validateYamlText(readFileSync("templates/environment.yaml", "utf8"), Environment);
    expect(r.ok ? [] : r.errors.map((e) => e.path)).toEqual(["type"]);
  });

  // The real commands, in a copy of the tool with a project of its own. Nothing listens on the address.
  it("precheck, validate-journey, run, baseline and chrome-dry-run stop before they send or write anything", () => {
    const dir = tempDir("perf-cli-");
    for (const d of ["src", "lib", "templates", "package.json", "tsconfig.json"]) cpSync(d, join(dir, d), { recursive: true });
    symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "junction");
    const put = (f: string, text: string) => { const at = join(dir, "projects", "p", f); mkdirSync(join(at, ".."), { recursive: true }); writeFileSync(at, text); };
    put("journeys/j/k6.js", "// k6");
    put("journeys/j/journey.yaml", "name: j\ntitle: t\nuser_story: s\ndefault_environment: e\nstart: { path: /, description: d }\nend: { description: d }\nsuccess_condition: { business: b, ui: u, api: a }\nactions: [{ id: a, name: a, kind: measured }]\napproval: { approved_by: h, approved_at: '2026-01-01', approved_items: [start, end, success_condition] }\n");
    put("profiles/j/load.yaml", "test_type: load\njourney: j\nenvironment: e\nload: { journeys_per_minute: 30, duration: 5m }\nbrowser_observation: { enabled: false }\nthresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99 }\n");
    const perf = (...a: string[]) => { const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...a, "--project", "p"], { cwd: dir, encoding: "utf8" }); return { code: r.status, text: r.stdout + r.stderr }; };
    for (const [type, message] of [["", /type: .*missing.*add a line/], ["type: production\n", /type: .*production.*refuse/]] as const) {
      put("environments/e.yaml", yaml(type));
      for (const a of [["precheck", "profiles/j/load.yaml"], ["validate-journey", "j"], ["run", "profiles/j/load.yaml", "--run-id", "r"], ["baseline", "profiles/j/load.yaml", "--run-id", "r"], ["chrome-dry-run", "j"]]) {
        const r = perf(...a);
        expect(r.text, a[0]).toMatch(message);
        expect(r.code, a[0]).toBe(2);
      }
    }
    expect(existsSync(join(dir, "projects", "p", "runs"))).toBe(false);
  }, PROCESS_MS * 3);
});

describe("what k6 gets from the shell", () => {
  const shell = {
    Path: "p", SystemRoot: "w", LOCALAPPDATA: "l", "ProgramFiles(x86)": "x", HOME: "h", DISPLAY: ":0", LC_ALL: "C", XDG_RUNTIME_DIR: "r", TMPDIR: "t", SSL_CERT_FILE: "c",
    https_proxy: "http://proxy", NO_PROXY: "localhost", K6_DNS: "ttl=0", PERF_PASSWORD: "pw",
    AWS_SECRET_ACCESS_KEY: "aws", GITHUB_TOKEN: "gh", ANTHROPIC_API_KEY: "key", NODE_OPTIONS: "n", npm_config_token: "npm", OTHER_PROJECT_PASSWORD: "o", PATH_TO_KEY: "k",
  };
  const kept = ["DISPLAY", "HOME", "K6_DNS", "LC_ALL", "LOCALAPPDATA", "NO_PROXY", "PERF_PASSWORD", "Path", "ProgramFiles(x86)", "SSL_CERT_FILE", "SystemRoot", "TMPDIR", "XDG_RUNTIME_DIR", "https_proxy"];
  it("keeps the system, K6_*, proxy and required variables on every system, and drops the rest", () => {
    expect(Object.keys(k6Env(shell, ["PERF_PASSWORD", "PERF_NOT_SET"])).sort()).toEqual(kept);
  });

  /** What the started process really got: the fake writes it down. */
  const started = async (start: (dir: string) => Promise<string>) => {
    Object.assign(process.env, { PERF_TEST_FOREIGN_TOKEN: "foreign", ENVTEST_PASSWORD: "pw-env", K6_ENVTEST: "1" });
    try { return readJson<any>(await start(tempDir("perf-env-"))); } finally { for (const k of ["PERF_TEST_FOREIGN_TOKEN", "ENVTEST_PASSWORD", "K6_ENVTEST"]) delete process.env[k]; }
  };
  const environment = () => Environment.parse({ name: "e", type: "test", base_url: "https://x.test", max_journeys_per_minute: 1, required_env_vars: ["ENVTEST_PASSWORD"], variables: { API: "https://api.test" } });
  const fake = [process.execPath, resolve("test/fakes/k6.cjs"), "env"];
  it("the load process gets nothing else", async () => {
    const env = await started(async (dir) => {
      mkdirSync(join(dir, "j"));
      const c = startK6({ script: join(dir, "j", "k6.js"), options: {} as any, env: environment(), runDir: dir, mode: "smoke", runId: "x", command: fake }, () => {});
      await new Promise((r) => c.on("close", r));
      return join(dir, "child-env.json");
    });
    expect(env).toMatchObject({ ENVTEST_PASSWORD: "pw-env", API: "https://api.test", BASE_URL: "https://x.test", PERF_MODE: "smoke", K6_ENVTEST: "1" });
    expect(env).not.toHaveProperty("PERF_TEST_FOREIGN_TOKEN");
  }, PROCESS_MS);
  it("the browser users' process gets nothing else, and still none of the user's K6_* settings", async () => {
    const env = await started(async () => {
      const u = await startBrowserUsers({ folder: "env-users", journey: "j", env: environment(), users: 1, phase: "steady", max_s: 5, command: fake });
      await u.done;
      return paths.runFile("env-users", "child-env.json");
    });
    expect(env).toMatchObject({ ENVTEST_PASSWORD: "pw-env", API: "https://api.test", BASE_URL: "https://x.test", PERF_BROWSER: expect.any(String), K6_BROWSER_HEADLESS: "true" });
    expect(env).not.toHaveProperty("PERF_TEST_FOREIGN_TOKEN");
    expect(env).not.toHaveProperty("K6_ENVTEST");
  }, PROCESS_MS);
});

describe("environment source_repo", () => {
  it("is optional", () => {
    const base = { name: "e", type: "test", base_url: "https://x.example.com", max_journeys_per_minute: 5 };
    expect(Environment.safeParse(base).success).toBe(true);
    expect(Environment.safeParse({ ...base, source_repo: "C:/code/app" }).success).toBe(true);
    expect(Environment.safeParse({ ...base, source_repo: ["C:/code/api", "C:/code/web"] }).success).toBe(true);
    expect(Environment.safeParse({ ...base, source_repo: [] }).success).toBe(false);
  });
});

describe("baseline without load", () => {
  const put = (f: string, text: string) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, text); };
  const chrome = (commits = true) => `---\njourney: bl\nstart_url: "{{base_url}}/new"\nstop_rule: stop\nsuccess: { text: done }\nsteps:\n  - { id: fill, kind: measured, do: fill, action: type, selector: "#a", value: "{{uid}}", expect_text: a }\n  - { id: save, kind: measured, do: save, action: click, text: Save, ${commits ? "commits: true, " : ""}expect_text: done }\n---\n`;
  const record = "name: bl\ntitle: t\nuser_story: s\ndefault_environment: blenv\nstart: { path: /, description: d }\nend: { description: d }\nsuccess_condition: { business: b, ui: u, api: a }\nactions: [{ id: a, name: a, kind: measured }]\n";
  let seq = 0;
  /** Journey, profile and passed precheck on disk; `bo` replaces lines of browser_observation. */
  const setup = (bo = (y: string) => y) => {
    put(paths.environment("blenv"), "name: blenv\ntype: test\nbase_url: https://x.test\nmax_journeys_per_minute: 100\n");
    put(paths.journeyK6("bl"), "// k6");
    put(paths.journeyChrome("bl"), chrome());
    put(paths.journeyRecord("bl"), record);
    const file = paths.profile("bl", "load");
    put(file, bo(inClaude(readFileSync("templates/profiles/load.yaml", "utf8")).replace("journey: CHANGE_ME", "journey: bl").replace("environment: CHANGE_ME", "environment: blenv")));
    const b = bundle(file);
    const id = `bl-load-${++seq}`;
    const precheck = (at: string) => put(paths.runFile(id, "precheck.json"), JSON.stringify({ passed: true, checked_at: at, inputs: precheckInputs(file, b) }));
    precheck("2026-01-01T10:00:00.000Z");
    const blocked = (without = false) => runBlocked(b, file, id, without);
    return { b, file, id, precheck, blocked, prepare: () => prepareBaseline(b, file, id) };
  };
  const bundle = (file: string) => { const r = loadBundle(file); if (!r.ok) throw new Error(r.report); return r.value; };
  const T = Date.parse("2026-01-01T10:05:00.000Z");
  /** What the observer writes: one record per step. `ms` null = the step failed. */
  const observe = (folder: string, name: string, steps: Record<string, number | null>, at = T, phase = "baseline") => {
    let t = at;
    const outputs = Object.entries(steps).map(([sid, ms], i, all) => {
      const r = { id: sid, started_at_ms: t, ended_at_ms: t + (ms ?? 100), duration_ms: ms ?? 100, t_end_source: "poll", result: ms === null ? "timeout" : "ok", ...(ms === null ? { error: "expected result not visible" } : {}), ...(i === all.length - 1 && ms !== null ? { success: true } : {}) };
      t += ms ?? 100;
      return JSON.stringify(r);
    });
    put(paths.runFile(folder, `observations/${name}.json`), JSON.stringify({ obs_id: name, phase_requested: phase, outputs }));
  };

  it("is on with one journey for profiles that do not name it; 0 turns it off; at most 5", () => {
    const n = (y: string) => validateYamlText(y, Profile);
    const y = inClaude(tpl("load")).replace(/^ *baseline_journeys:.*\n/m, "");
    expect(y).not.toContain("baseline_journeys");
    expect(baselineJourneys(parse(y))).toBe(1);
    expect(baselineJourneys(parse(y.replace("journeys_per_phase: 1", "journeys_per_phase: 1\n  baseline_journeys: 0")))).toBe(0);
    expect(baselineJourneys(parse(y.replace("enabled: true", "enabled: false")))).toBe(0);
    expect(n(y.replace("journeys_per_phase: 1", "journeys_per_phase: 1\n  baseline_journeys: 6")).ok).toBe(false);
  });
  it("the plan shown before the test warns about the extra real records", () => {
    const warn = (n: number, commits = true) => { const s = setup((y) => y.replace(/baseline_journeys: 1/, `baseline_journeys: ${n}`)); put(paths.journeyChrome("bl"), chrome(commits)); return bundle(s.file).warnings.join("\n"); };
    expect(warn(1)).toContain("once without load. Each time creates one more real record");
    expect(warn(3)).toContain("3 times without load. Each time creates one more real record");
    expect(warn(1, false)).toContain("should create no record");
    expect(warn(0)).not.toContain("baseline");
  });
  it("writes the run's own plan to runs/<id>-baseline and nothing into the run", () => {
    const s = setup();
    s.prepare();
    const own = writeChromePlan("bl", s.b.env, `${s.id}`, 30, 20, "observe", "bl-plan-copy");
    expect(readJson(paths.runFile(`${s.id}-baseline`, "chrome-plan.json"))).toEqual(JSON.parse(JSON.stringify(own)));
    expect(readdirSync(paths.run(s.id))).toEqual(["precheck.json"]);
  });
  it("is prepared only after a passed, still valid precheck, before the load, and once", () => {
    const s = setup();
    s.prepare();
    expect(s.prepare).toThrow("already exists and is not repeated");
    const started = setup();
    put(paths.runFile(started.id, "events.jsonl"), "{}\n");
    expect(started.prepare).toThrow("already started");
    const failed = setup();
    put(paths.runFile(failed.id, "precheck.json"), '{"passed":false}');
    expect(failed.prepare).toThrow("no passed precheck");
    const edited = setup();
    put(paths.journeyK6("bl"), "// changed");
    expect(edited.prepare).toThrow("journeys/bl/k6.js");
    expect(setup((y) => y.replace("enabled: true", "enabled: false")).prepare).toThrow("needs no baseline");
  });
  it("run is refused without a complete baseline, and starts with one", () => {
    const s = setup();
    expect(s.blocked()).toMatch(/no baseline was taken.*--without-baseline/);
    s.prepare();
    expect(s.blocked()).toContain("0 of 1 baseline journeys complete");
    observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: null });
    expect(s.blocked()).toContain("baseline-1: expected result not visible");
    observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: 200 });
    expect(s.blocked()).toBeNull();
  });
  it("run needs every baseline journey", () => {
    const s = setup((y) => y.replace("baseline_journeys: 1", "baseline_journeys: 2"));
    s.prepare();
    observe(`${s.id}-baseline`, "baseline-1-1", { fill: 10, save: 200 });
    expect(s.blocked()).toContain("1 of 2");
    observe(`${s.id}-baseline`, "baseline-1-2", { fill: 10, save: 200 });
    expect(s.blocked()).toBeNull();
  });
  it("run refuses a baseline from another run, from before the last precheck, or with another chrome.md", () => {
    const ready = () => { const s = setup(); s.prepare(); observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: 200 }); expect(s.blocked()).toBeNull(); return s; };
    const other = ready();
    const meta = paths.runFile(`${other.id}-baseline`, "baseline.json");
    put(meta, readFileSync(meta, "utf8").replace(`"${other.id}"`, '"another-run"'));
    expect(other.blocked()).toContain("belongs to another-run");
    const old = ready();
    old.precheck("2026-01-01T11:00:00.000Z");
    expect(old.blocked()).toContain("not taken after the last precheck");
    const steps = ready();
    put(paths.journeyChrome("bl"), chrome() + "\nchanged\n");
    expect(steps.blocked()).toContain("journeys/bl/chrome.md"); // the precheck no longer matches either
    steps.precheck("2026-01-01T10:00:00.000Z");
    expect(steps.blocked()).toContain("another version of chrome.md");
  });
  it("--without-baseline skips only the baseline, not the precheck; nothing is asked when Chrome or the baseline is off", () => {
    const s = setup();
    expect(s.blocked(true)).toBeNull();
    put(paths.journeyK6("bl"), "// changed");
    expect(s.blocked(true)).toContain("journeys/bl/k6.js");
    expect(setup((y) => y.replace("enabled: true", "enabled: false")).blocked()).toBeNull();
    expect(setup((y) => y.replace("baseline_journeys: 1", "baseline_journeys: 0")).blocked()).toBeNull();
  });
  it("run is refused when the baseline shows that Chrome would not end in time; only the flag for it gets past", () => {
    const s = setup();
    s.prepare();
    const start = Date.parse(readJson<any>(paths.runFile(`${s.id}-baseline`, "baseline.json")).prepared_at);
    observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: 200 }, start + 70_000);
    expect(baselineTime(readBaseline(s.id))).toEqual({ setup_s: 70, journey_s: 0.21, source: "baseline" });
    expect(s.blocked()).toBeNull();
    observe(`${s.id}-baseline`, "baseline-1", { fill: 200_000, save: 200 }, start + 70_000);
    expect(s.blocked()).toMatch(/does not fit into this test: phase "steady" lasts 5m.*measured in the baseline.*needs to last at least 5m40s.*ask.*--chrome-may-not-fit/);
    expect(runBlocked(s.b, s.file, s.id, false, true)).toBeNull();
    expect(readFileSync(s.file, "utf8")).toContain("duration: 5m"); // the profile is the human's
  });
  it("without a baseline the estimate is used, and the flag for the baseline does not skip this check", () => {
    const short = (more = "") => setup((y) => y.replace("duration: 5m", "duration: 60s").replace("baseline_journeys: 1", `baseline_journeys: ${more || 1}`));
    expect(short("0").blocked()).toMatch(/does not fit.*estimated from the size of the Chrome plan/);
    const s = short();
    expect(s.blocked(true)).toMatch(/does not fit.*--chrome-may-not-fit/);
    expect(runBlocked(s.b, s.file, s.id, true, true)).toBeNull();
    expect(runBlocked(s.b, s.file, s.id, false, true)).toContain("no usable baseline"); // one flag, one check
    expect(s.b.warnings.join("\n")).toContain('Chrome may not fit: phase "steady" lasts 1m');
  });
  it("its folder is not a run; an ordinary run id that ends the same way still is", () => {
    const s = setup();
    s.prepare();
    expect(notARun(`${s.id}-baseline`)).toContain(`use ${s.id}`);
    expect(notARun(s.id)).toBeNull();
    put(paths.runFile("old-baseline", "run-meta.json"), "{}");
    expect(notARun("old-baseline")).toBeNull();
  });

  /** A finished run on disk with one observation in `steady`, 5 minutes after the baseline. */
  const finished = (s: ReturnType<typeof setup>, load: Record<string, number | null>, profile: object = s.b.profile) => {
    const t0 = T + 300_000;
    put(paths.runFile(s.id, "profile.resolved.json"), JSON.stringify(profile));
    put(paths.runFile(s.id, "timeline.json"), JSON.stringify({ ...s.b.timeline, observe_phases: ["steady"] }));
    put(paths.runFile(s.id, "run-meta.json"), JSON.stringify({ t0_ms: t0, state: "finished", k6_exit_code: 0, base_url: "https://x.test" }));
    put(paths.runFile(s.id, "summary.json"), JSON.stringify({ metrics: { business_success: { values: { rate: 1 }, thresholds: { "rate>=0.99": { ok: true } } } } }));
    put(paths.runFile(s.id, "phases.json"), JSON.stringify(s.b.timeline.phases.map((p) => ({ name: p.name, start_s: p.start_s, end_s: p.end_s, target_from: p.rate_from, target_to: p.rate_to, started: 10, expected: 10, dropped: 0, reached: true, achieved_percent: 100, dropped_percent: 0, avg_ms: 1, p95_ms: 1, p99_ms: 1, business_total: 10, business_failed: 0, http_total: 10, http_failed: 0 }))));
    writeChromePlan("bl", s.b.env, s.id, 30, 20);
    observe(s.id, "steady-1", load, t0 + 60_000, "steady");
    return summarize(s.id);
  };
  it("never changes the verdict, the counts, the worst time or the planned phases", () => {
    const run = (baseline: Record<string, number | null> | null) => {
      const s = setup((y) => y.replace("# browser_journey_max_seconds: 10", "browser_journey_max_seconds: 5"));
      if (baseline) { s.prepare(); observe(`${s.id}-baseline`, "baseline-1", baseline); }
      const d = finished(s, { fill: 10, save: 2000 });
      return { verdict: d.verdict_proposal, observations: d.observations, load: d.load };
    };
    const without = run(null);
    expect(without.verdict.verdict).toBe("PASS");
    expect(without.observations).toMatchObject({ total: 1, worst_measured_s: 2.01, planned_phases: ["steady"] });
    for (const b of [{ fill: 10, save: 200 }, { fill: 10, save: 60_000 }, { fill: 10, save: null }]) expect(run(b)).toEqual(without);
  });
  it("reports time without and during load per step, in all three files, without naming a cause", () => {
    const s = setup();
    s.prepare();
    observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: 500 });
    const d = finished(s, { fill: 60, save: 2000 });
    const md = renderMarkdown(d);
    expect(md).toContain("| save | 500 ms | 2000 ms | +1500 ms, slower during load | 4.0x | - | - |");
    expect(md).toContain("| fill | 10 ms | 60 ms | +50 ms | - | - | - |"); // 6x, but only 50 ms
    for (const t of [md, renderSummaryHtml(d), renderTechnicalHtml(d)]) {
      expect(t).toContain("slower during load");
      expect(t).toContain(`Without load: single sample, taken ${takenAt("2026-01-01T10:05:00.000Z")}, about 5 min before the load started.`);
      expect(t).toContain("During load (steady): single sample.");
      expect(t).toContain("a cold cache can make it look slower");
      expect(t).not.toMatch(/load caused|caused by|because of the load/i);
    }
    expect(renderSummaryHtml(d)).toContain("1 other step took under 0.3 s");
  });
  /** A run whose Chrome journeys returned these records; `tool` is an error the observer saw. */
  const journeys = (list: { phase?: string; at?: number; steps: Record<string, unknown>[]; tool?: string }[], limit?: number) => {
    const s = setup((y) => (limit ? y.replace("# browser_journey_max_seconds: 10", `browser_journey_max_seconds: ${limit}`) : y));
    finished(s, { fill: 10, save: 10 });
    list.forEach(({ phase = "steady", at = 60_000, steps, tool }, i) => {
      let t = T + 300_000 + at;
      const outputs = steps.map((r) => { const ms = (r.duration_ms as number) ?? 100, o = { started_at_ms: t, ended_at_ms: t + ms, duration_ms: ms, t_end_source: "poll", result: "ok", ...r }; t += ms; return JSON.stringify(o); });
      put(paths.runFile(s.id, `observations/steady-${i + 1}.json`), JSON.stringify({ obs_id: `steady-${i + 1}`, phase_requested: phase, outputs, error: tool ?? null }));
    });
    return summarize(s.id);
  };
  const good = [{ id: "fill" }, { id: "save", success: true }];
  it("final result missing: FAIL, also outside the load, where the reason says so", () => {
    const missing = [{ id: "fill" }, { id: "save", success: false }];
    const d = journeys([{ steps: missing }]);
    expect(d.verdict_proposal).toMatchObject({ verdict: "FAIL", reasons: [expect.stringMatching(/steady-1 incomplete .*the expected final result did not appear$/)] });
    expect(d.observations).toMatchObject({ complete: 0, incomplete: 1 });
    expect(d.customer_statement).toContain("The customer could not finish: the expected result did not appear after Save during load (Steady)");
    const out = journeys([{ steps: missing, at: 400_000 }]).verdict_proposal;
    expect(out.verdict).toBe("FAIL");
    expect(out.reasons.join()).toContain("the expected final result did not appear (outside the load)");
    expect(journeys([{ steps: missing, tool: "tooling: Detached while handling command" }]).verdict_proposal.verdict).toBe("FAIL"); // the page had already checked it
  });
  it("final result not checked because of a tool error: INCONCLUSIVE, also next to a good journey", () => {
    const lost = { steps: [{ id: "fill" }], tool: "tooling: browser_batch timed out" };
    for (const d of [journeys([lost]), journeys([{ steps: good }, lost])]) {
      expect(d.verdict_proposal.verdict).toBe("INCONCLUSIVE");
      expect(d.observations.list.at(-1)!.failure_cause).toBe("tooling");
      expect(d.customer_statement).not.toContain("could not finish");
    }
    // The page confirmed the result before the tool failed: nothing is unknown.
    const v = journeys([{ steps: good }, { steps: good, tool: "tooling: browser_batch timed out" }]).verdict_proposal;
    expect(v.verdict).toBe("PASS");
    expect(v.reasons.join()).not.toContain("all browser observations complete");
  });
  it("a step timeout the page recorded is a FAIL, even when the tool fails afterwards", () => {
    const stuck = { steps: [{ id: "fill" }, { id: "save", result: "timeout", error: "expected result not visible within 30s" }], tool: "tooling: browser_batch timed out" };
    const d = journeys([stuck, { steps: good }]);
    expect(d.verdict_proposal.verdict).toBe("FAIL");
    expect(d.verdict_proposal.reasons.join()).toContain("expected result not visible within 30s; after that the browser tool failed too");
    expect(d.customer_statement).toContain("Save did not show its result");
  });
  it("pass table: a range is shown as a range, and passes only when all of it is under the limit", () => {
    const row = (range: [number, number], limit: number) => {
      const d = journeys([{ steps: [{ id: "fill", duration_ms: 1, duration_range_ms: range, t_end_source: "range", nav: { first_paint_ms: range[0] } }, { id: "save", duration_ms: 0, success: true }] }], limit);
      return [d.verdict_proposal.verdict, renderSummaryHtml(d).match(/Real-user journey time.*?<\/tr>/)![0].replace(/<[^>]*>/g, "|")];
    };
    expect(row([1200, 3400], 5)).toEqual(["PASS", expect.stringMatching(/1\.2 s to 3\.4 s\|+✔ Pass/)]);
    expect(row([1200, 3400], 2)).toEqual(["INCONCLUSIVE", expect.stringMatching(/1\.2 s to 3\.4 s\|+Not known/)]);
    expect(row([1200, 3400], 1)).toEqual(["FAIL", expect.stringMatching(/1\.2 s to 3\.4 s\|+✘ Fail/)]);
    const none = journeys([{ steps: [{ id: "fill" }], tool: "tooling: x" }], 5);
    expect(renderSummaryHtml(none)).toMatch(/no finished journey<\/td><td class="no">Not measured/);
  });
  it("a step still running when the load ends ran through every phase that was left, and all of them count for the verdict", () => {
    const s = setup();
    finished(s, { fill: 10, save: 10 });
    const file = (f: string) => paths.runFile(s.id, f), tl = JSON.parse(readFileSync(file("timeline.json"), "utf8")), ph = JSON.parse(readFileSync(file("phases.json"), "utf8"));
    const steady = tl.phases.find((p: any) => p.name === "steady"), start = T + 300_000 + (steady.end_s - 5) * 1000;
    tl.phases.push({ ...steady, name: "ramp_down", start_s: steady.end_s, end_s: steady.end_s + 10 }, { ...steady, name: "recovery", start_s: steady.end_s + 10, end_s: steady.end_s + 20 });
    put(file("timeline.json"), JSON.stringify(tl));
    const of = (recovery: boolean) => {
      const own = ph.find((p: any) => p.name === "steady");
      put(file("phases.json"), JSON.stringify([...ph, { ...own, name: "ramp_down" }, { ...own, name: "recovery", reached: recovery, achieved_percent: recovery ? 100 : 50 }]));
      put(file("observations/steady-1.json"), JSON.stringify({ obs_id: "steady-1", phase_requested: "steady", outputs: [JSON.stringify({ id: "fill", result: "ok", started_at_ms: start - 100, ended_at_ms: start, duration_ms: 100 }), JSON.stringify({ id: "save", result: "timeout", error: "expected result not visible within 45s", started_at_ms: start, ended_at_ms: start + 45_000, duration_ms: 45_000 })] }));
      return summarize(s.id);
    };
    const d = of(false);
    expect(d.observations.list[0].phases_spanned).toEqual(["steady", "ramp_down", "recovery", "after_test"]);
    expect(d.customer_statement).toContain("during load (Steady, Ramp Down and Recovery)");
    expect(d.verdict_proposal.verdict).toBe("INCONCLUSIVE"); // recovery missed its load and the step was stuck there too
    expect(of(true).verdict_proposal.verdict).toBe("FAIL");
  });
  it("a journey whose result the page confirmed counts as finished, also when the tool failed after it", () => {
    const after = { steps: good, tool: "tooling: Detached while handling command" };
    const one = journeys([after]);
    expect(one.verdict_proposal.verdict).toBe("PASS");
    expect(one.verdict_proposal.reasons.join()).not.toContain("no usable browser observation");
    expect(one.verdict_proposal.reasons.join()).toContain("browser tooling error");
    const two = journeys([{ steps: good }, after]);
    expect(two.observations).toMatchObject({ complete: 2, incomplete: 0 });
    expect(renderSummaryHtml(two)).toContain("2 real-user sessions in Chrome: 2 finished, 0 did not");
    expect(renderMarkdown(two)).not.toContain("**incomplete**");
    expect(journeys([{ ...after, at: 400_000 }]).verdict_proposal.verdict).toBe("INCONCLUSIVE"); // outside the load it is still no evidence
  });
  it("names a hidden tab as the reason, not a tool that did not fail", () => {
    const hid = good.map((s) => ({ ...s, tab_visible: false })), late = { at: 400_000, steps: [{ id: "fill", result: "timeout", error: "expected result not visible within 30s" }] };
    const text = journeys([{ steps: hid }, late]).customer_statement!;
    expect(text).toContain("Chrome's tab was in the background");
    expect(text).not.toContain("browser tool failed");
  });
  it("files in the oldest format: the statement and the cause agree with what the observer wrote", () => {
    const old = (o: object) => {
      const s = setup(), t = T + 360_000;
      finished(s, { fill: 10, save: 10 });
      put(paths.runFile(s.id, "observations/steady-1.json"), JSON.stringify({ obs_id: "steady-1", phase_requested: "steady", success_condition_met: false, steps: ["fill", "save"].map((id, i) => ({ id, kind: "measured", result: "ok", started_at_ms: t + i * 100, ended_at_ms: t + i * 100 + 100, duration_ms: 100 })), ...o }));
      return summarize(s.id);
    };
    const missing = old({ status: "complete" });
    expect(missing.verdict_proposal.verdict).toBe("FAIL");
    expect(missing.customer_statement).toContain("The customer could not finish: the expected result did not appear after Save");
    // Broken off: a failure only when a step recorded one of the app.
    const last = (x: object) => ({ steps: [{ id: "fill", kind: "measured", result: "ok", started_at_ms: T + 360_000, ended_at_ms: T + 360_100, duration_ms: 100 }, { id: "save", kind: "measured", result: "failed", started_at_ms: T + 360_100, ended_at_ms: T + 360_200, duration_ms: 100, ...x }] });
    const app = old({ status: "incomplete", error: "step save failed", ...last({ error: "click target not found" }) });
    expect(app.verdict_proposal.verdict).toBe("FAIL");
    expect(app.customer_statement).toContain("The customer could not finish: Save failed");
    for (const o of [{ error: "CDP sendCommand Runtime.evaluate timed out after 45000ms" }, { error: "Save button never enabled" }, { error: "step save failed", ...last({ error: "Detached while handling command" }) }, { error: null, ...last({ error: "tooling: x" }) }]) {
      const d = old({ status: "incomplete", ...o });
      expect(d.verdict_proposal.verdict).toBe("INCONCLUSIVE");
      expect(d.customer_statement).toContain("the browser tool failed before the journey was finished");
    }
  });
  it("a lost tool output is not a failure of the app", () => {
    for (const steps of [[{ id: "fill" }], [{ id: "save", success: true }]]) {
      const d = journeys([{ steps }]), o = d.observations.list[0];
      expect(o).toMatchObject({ status: "incomplete", failure_cause: "tooling", error: expect.stringMatching(/not run \(no record returned\)/) });
      expect(d.verdict_proposal.verdict).not.toBe("FAIL");
      expect(d.customer_statement).not.toContain("could not finish");
    }
    expect(journeys([{ steps: [{ id: "fill" }] }]).verdict_proposal.verdict).toBe("INCONCLUSIVE");
  });
  it("a final result nobody could look at is not reported as missing", () => {
    const d = journeys([{ steps: [{ id: "fill" }], tool: "tooling: browser_batch timed out" }]);
    expect(renderSummaryHtml(d)).toContain("It could not be checked whether the expected result appeared");
    expect(renderSummaryHtml(d)).not.toContain("The expected result did not appear");
    for (const t of [renderMarkdown(d), renderTechnicalHtml(d)]) { expect(t).toContain("could not be checked"); expect(t).not.toMatch(/(\*\*|<b>)not met/); }
    expect(renderSummaryHtml(journeys([{ steps: [{ id: "fill" }, { id: "save", success: false }] }]))).toContain("The expected result did not appear");
  });
  it("a stuck step is a FAIL although another phase missed its load, but not when its own phase did", () => {
    const d = journeys([{ steps: [{ id: "fill" }, { id: "save", result: "timeout", error: "expected result not visible within 30s" }] }]);
    const own = d.load.phases.find((p) => p.name === "steady")!;
    d.load.phases.push({ ...own, name: "recovery", reached: false, achieved_percent: 50 });
    expect(proposeVerdict(d)).toMatchObject({ verdict: "FAIL", reasons: expect.arrayContaining([expect.stringContaining("target load not reached in: recovery")]) });
    own.reached = false;
    expect(proposeVerdict(d).verdict).toBe("INCONCLUSIVE");
  });
  it("a journey whose tool failed after the result was confirmed still has to keep the time limit", () => {
    const slow = { steps: [{ id: "fill", duration_ms: 20_000 }, { id: "save", success: true }], tool: "tooling: browser_batch timed out" };
    const d = journeys([{ steps: good }, slow], 5);
    expect(d.verdict_proposal.verdict).toBe("FAIL");
    expect(renderSummaryHtml(d)).toMatch(/>20(\.1)? s<\/td><td class="no">✘ Fail/);
    expect(d.customer_statement).toContain("Fill with 20 s");
  });
  it("a limit a few milliseconds under the range is broken, not kept", () => {
    const d = journeys([{ steps: [{ id: "fill", duration_ms: null, duration_range_ms: [5004, 9000], t_end_source: "late" }, { id: "save", duration_ms: 0, success: true }] }], 5);
    expect(d.verdict_proposal.verdict).toBe("FAIL");
  });
  it("the reason of a lowered verdict is not cut at a line break, and the banner does not call a failure missing evidence", () => {
    const d = journeys([{ steps: good }]);
    put(paths.runFile(d.run_id, "analysis.md"), "### Verdict\nFAIL, the order page showed the wrong\nprice for 3 of 5 orders.\n\n### Next\nx\n");
    expect(renderMarkdown(d)).toContain("the order page showed the wrong price for 3 of 5 orders.)");
    expect(renderSummaryHtml(d)).toContain("the investigation found a failure");
    expect(renderSummaryHtml(d)).not.toContain("did not collect enough evidence");
  });
  it("every report file shows the final verdict, and why the investigation lowered it", () => {
    const d = journeys([{ steps: good }]);
    expect(d.verdict_proposal.verdict).toBe("PASS");
    expect(renderMarkdown(d)).toContain("> **Proposed verdict: PASS**\n");
    put(paths.runFile(d.run_id, "analysis.md"), "### Verdict\nFAIL, the wrong price was shown.\n");
    const [md, html, tech] = [renderMarkdown(d), renderSummaryHtml(d), renderTechnicalHtml(d)];
    expect(md).toContain("> **Proposed verdict: FAIL** (the automatic checks gave PASS; the investigation lowered it: FAIL, the wrong price was shown.)");
    expect(md).not.toContain("Proposed verdict: PASS");
    expect(html).toContain("Result: FAILED");
    expect(tech).toContain("Proposed verdict: FAILED");
    for (const t of [md, html, tech]) expect(t).toContain("the wrong price was shown");
  });
  it("the customer statement is under the verdict in all three files, with its limits in technical.html, and never changes the verdict", () => {
    const s = setup();
    s.prepare();
    observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: 500 });
    const d = finished(s, { fill: 60, save: 2000 });
    const lines = statementLines(d);
    expect(lines.slice(0, 2)).toEqual(["Save was slower during load: 2 s, without load 0.5 s.", expect.stringContaining("he extra time")]);
    expect(lines.at(-1)).toBe("Save in Steady: single sample; without load: single sample. Could be chance. The agreed limits were still met.");
    expect(d.customer_statement).toBe(lines.join("\n"));
    expect(d.verdict_proposal).toEqual(proposeVerdict(d));
    expect(d.verdict_proposal.verdict).toBe("PASS");
    const [md, html, tech] = [renderMarkdown(d), renderSummaryHtml(d), renderTechnicalHtml(d)];
    expect(md).toContain(`> **${STATEMENT_TITLE}**  \n> ${lines.slice(0, -1).join("  \n> ")}  \n> *${lines.at(-1)}*\n`);
    for (const t of [html, tech]) expect(t).toContain(`<b>${STATEMENT_TITLE}</b><br>${lines.slice(0, -1).join("<br>")}<br><span class="note">${lines.at(-1)}</span>`);
    for (const t of [md, html, tech]) {
      expect(t.indexOf(STATEMENT_TITLE)).toBeGreaterThan(t.search(/Proposed verdict|Result: PASSED/));
    }
    expect(html.indexOf(STATEMENT_TITLE)).toBeLessThan(html.indexOf('class="cards"'));
    expect(tech.indexOf(STATEMENT_TITLE)).toBeLessThan(tech.indexOf('class="cards"'));
    expect(md.indexOf(STATEMENT_TITLE)).toBeLessThan(md.indexOf("## 1."));
    expect(tech).toContain(`+${SLOWER_MIN_MS} ms and +${SLOWER_MIN_PERCENT}%`);
    // The investigation may lower the verdict: the statement follows it.
    put(paths.runFile(s.id, "analysis.md"), "### Verdict\nFAIL, x\n");
    expect(renderMarkdown(d)).not.toContain("he agreed limits were still met");
  });
  it("a background tab on either side: marked, no difference, no ratio, no cause, same verdict", () => {
    const hide = (folder: string, name: string) => {
      const f = paths.runFile(folder, `observations/${name}.json`), o = readJson<any>(f);
      o.outputs = o.outputs.map((t: string) => JSON.stringify({ ...JSON.parse(t), tab_visible: false }));
      writeFileSync(f, JSON.stringify(o));
    };
    const s = setup();
    s.prepare();
    observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: 500 });
    const plain = finished(s, { fill: 60, save: 2000 });
    hide(s.id, "steady-1");
    const d = summarize(s.id);
    expect(d.verdict_proposal).toEqual(plain.verdict_proposal);
    const [fill, save] = baselineGroups(d)[0].rows;
    expect(baselineCells(save)).toEqual(["500 ms", "2000 ms (tab was in the background, not reliable)", "-", "-", "-", "-"]);
    expect(fill.ratio).toBeNull();
    for (const t of [renderMarkdown(d), renderSummaryHtml(d), renderTechnicalHtml(d)]) {
      expect(t).toContain("tab was in the background, not reliable");
      expect(t).toContain("not reliable and get no difference and no ratio");
      expect(t).not.toMatch(/slower during load|was the slowest step/);
    }
    hide(`${s.id}-baseline`, "baseline-1");
    expect(baselineCells(baselineGroups(summarize(s.id))[0].rows[1])[0]).toContain("not reliable");
  });
  it("the README does not promise a test without the human", () => {
    const start = readFileSync("README.md", "utf8").split("## 11. Step 5")[1].split("### 11.1")[0];
    expect(start).not.toContain("everything runs automatically");
    expect(start).toMatch(/click Claude's new Chrome tab once[\s\S]*Decide if the baseline fails/);
  });
  it("the plan shown before the test asks the human to put Claude's tab in front, only when Chrome is on", () => {
    expect(setup().b.warnings.join("\n")).toMatch(/Chrome tab: .*click that tab once/);
    expect(setup((y) => y.replace("enabled: true", "enabled: false")).b.warnings.join("\n")).not.toContain("Chrome tab:");
  });
  it("small steps: 'at most' stays true at the edge; a multi-line result stays in one table row", () => {
    const s = setup();
    s.prepare();
    observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: 500 });
    const d = finished(s, { fill: 60, save: 2000 });
    expect(renderSummaryHtml(d)).toContain("each at most 0.06 s");
    d.observations.list[0].steps[0].duration_ms = 61;
    expect(renderSummaryHtml(d)).toContain("each at most 0.07 s");
    d.observations.list[0].business_result = "5673\t-\nReady | for\r\n\tPickup\n";
    expect(renderMarkdown(d)).toMatch(/^\| steady-1 \|.*\| 5673\t- Ready \\\| for Pickup \|.*\|$/m);
  });
  it("a run without a baseline says so; an old run, or one with the baseline off, says nothing", () => {
    const s = setup();
    expect(renderSummaryHtml(finished(s, { fill: 10, save: 200 }))).toContain("no baseline was taken");
    const { baseline_journeys: _, ...bo } = s.b.profile.browser_observation;
    const old = finished(setup(), { fill: 10, save: 200 }, { ...s.b.profile, browser_observation: bo });
    const off = finished(setup(), { fill: 10, save: 200 }, { ...s.b.profile, browser_observation: { ...bo, baseline_journeys: 0 } });
    for (const d of [old, off]) {
      expect(d.baseline).toBeNull();
      for (const t of [renderSummaryHtml(d), renderTechnicalHtml(d), renderMarkdown(d)]) expect(t).not.toMatch(/With and without load|Without load:|baseline_section/);
    }
  });
  it("a step that also failed in the baseline is reported as failing without load too", () => {
    const s = setup();
    s.prepare();
    observe(`${s.id}-baseline`, "baseline-1", { fill: 10, save: null });
    const both = finished(s, { fill: 10, save: null });
    expect(both.verdict_proposal.verdict).toBe("FAIL");
    expect(both.verdict_proposal.reasons.join()).not.toContain("without load");
    for (const t of [renderSummaryHtml(both), renderMarkdown(both)]) expect(t).toContain("Step Save failed in this run. It failed without load too.");
    const s2 = setup();
    s2.prepare();
    observe(`${s2.id}-baseline`, "baseline-1", { fill: 10, save: 200 });
    expect(renderMarkdown(finished(s2, { fill: 10, save: null }))).not.toContain("failed without load too");
  });

  const step = (id: string, ms: number, o = {}) => ({ id, kind: "measured", result: "ok", duration_ms: ms, start_phase: "steady", end_phase: "steady", ...o });
  const compare = (base: any[][], load: { phase: string; steps: any[] }[]) =>
    baselineGroups({ baseline: { taken_at: null, problem: null, incomplete: null, list: base.map((steps) => ({ steps })) }, observations: { list: load.map((l) => ({ phase_requested: l.phase, steps: l.steps })) } } as any);
  it("several journeys use the median, and phases are not mixed", () => {
    const at = (phase: string, ms: number) => ({ phase, steps: [step("a", ms, { start_phase: phase, end_phase: phase })] });
    const g = compare([[step("a", 100)], [step("a", 900)], [step("a", 200)]], [at("peak", 1000), at("peak", 2000), at("recovery", 210)]);
    expect(g.map((x) => [x.phase, x.samples, x.rows[0].base.ms, x.rows[0].load.ms, x.rows[0].ratio])).toEqual([["peak", 2, 200, 1500, 7.5], ["recovery", 1, 200, 210, null]]);
  });
  it("a ratio needs a change of at least 100 ms, faster steps included", () => {
    const r = (b: number, l: number) => baselineCells(compare([[step("a", b)]], [{ phase: "steady", steps: [step("a", l)] }])[0].rows[0]).slice(2, 4);
    expect(r(100, 199)).toEqual(["+99 ms", "-"]);
    expect(r(100, 200)).toEqual(["+100 ms, slower during load", "2.0x"]);
    expect(r(800, 400)).toEqual(["-400 ms, faster during load", "0.5x"]);
    expect(r(0, 300)[1]).toBe("-");
  });
  it("a range on either side, or in one of several journeys, never gets a difference or ratio", () => {
    const range = step("a", 0, { duration_ms: null, duration_range_ms: [900, 3400], nav: { first_paint_ms: 900 } });
    for (const [b, l] of [[[[range]], [step("a", 5000)]], [[[step("a", 100)]], [range]], [[[step("a", 100)], [range]], [step("a", 5000)]]] as [any[][], any[]][]) {
      const row = compare(b, [{ phase: "steady", steps: l }])[0].rows[0];
      expect(row).toMatchObject({ diff_ms: null, ratio: null });
      expect(baselineCells(row).join()).toContain("3400 ms");
    }
  });
  it("only steps that ran inside the load count as during load", () => {
    const after = { start_phase: "steady", end_phase: "after_test" };
    expect(compare([[step("a", 100), step("b", 100)]], [{ phase: "steady", steps: [step("a", 500), step("b", 500, after)] }])[0].rows.map((r) => r.load.text)).toEqual(["500 ms", "-"]);
    expect(compare([[step("a", 100)]], [{ phase: "steady", steps: [step("a", 500, after)] }])).toEqual([]);
  });
  it("app API: shown on both sides, unknown stays unknown, too short names nothing", () => {
    const split = (app: number, other: number) => ({ app_api_ms: app, third_party_ms: 0, other_ms: other, app_calls: 1, third_party_calls: 0, slowest_call: null });
    const app = (b: object, l: object, bms = 500) => baselineCells(compare([[step("a", bms, b)]], [{ phase: "steady", steps: [step("a", 2000, l)] }])[0].rows[0]).slice(4);
    expect(app(split(400, 100), split(1800, 200))).toEqual(["400 ms", "1800 ms"]);
    expect(app(split(400, 100), { split_unknown: "a call never finished" })).toEqual(["400 ms", "unknown"]);
    expect(app(split(50, 10), split(1800, 200), 60)).toEqual(["too short", "1800 ms"]);
  });
});

describe("k6 browser users", () => {
  const put = (f: string, text: string) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, text); };
  const LOGIN = "export function login({ request, env }) {\n  const r = request('POST', `${env.BASE_URL}/login`, { password: env.BU_PASSWORD });\n  return { localStorage: { access_token: r.json.token } };\n}\n";
  const chromeMd = `---\njourney: bu\nstart_url: "{{base_url}}/new"\nstop_rule: stop\nsuccess: { text: done }\nsteps:\n  - { id: fill, kind: measured, do: fill, action: type, selector: "#a", value: "{{uid}}", expect_text: a }\n  - { id: save, kind: measured, do: save, action: click, selector: "#s", expect_text: done, commits: true }\n---\n`;
  /** Journey, environment and profile on disk. `load` and `bo` replace the lines of the template. */
  const project = (o: { load?: string; bo?: string; cap?: number } = {}) => {
    put(paths.environment("buenv"), `name: buenv\ntype: test\nbase_url: https://x.test\nmax_journeys_per_minute: ${o.cap ?? 120}\nrequired_env_vars: [BU_USER, BU_PASSWORD]\n`);
    put(paths.journeyK6("bu"), "// k6");
    put(paths.journeyChrome("bu"), chromeMd);
    put(paths.journeyLogin("bu"), LOGIN);
    put(paths.journeyRecord("bu"), "name: bu\ntitle: t\nuser_story: s\ndefault_environment: buenv\nstart: { path: /, description: d }\nend: { description: d }\nsuccess_condition: { business: b, ui: u, api: a }\nactions: [{ id: a, name: a, kind: measured }]\n");
    const file = paths.profile("bu", "load");
    put(file, `test_type: load\njourney: bu\nenvironment: buenv\nload: ${o.load ?? "{ journeys_per_minute: 30, duration: 5m }"}\nbrowser_observation: ${o.bo ?? "{ driver: k6_browser }"}\nthresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99 }\n`);
    return { file, r: loadBundle(file) };
  };
  const bundle = (o: Parameters<typeof project>[0] = {}) => { const { file, r } = project(o); if (!r.ok) throw new Error(r.report); return { file, b: r.value }; };
  const report = (o: Parameters<typeof project>[0]) => { const { r } = project(o); return r.ok ? "" : r.report; };

  // ---- setting, plan, precheck
  it("is off unless a profile asks for it; then 3 users and 3 journeys without load", () => {
    const p = (bo: string) => parse(`test_type: load\njourney: demo\nenvironment: env\nload: { journeys_per_minute: 10, duration: 5m }\nbrowser_observation: ${bo}\nthresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99 }`).browser_observation;
    expect(p("{ enabled: true }")).toMatchObject({ driver: "claude_in_chrome", baseline_journeys: 1 });
    expect(p("{ driver: k6_browser }")).toMatchObject({ browser_users: 3, baseline_journeys: 3 });
    expect(p("{ driver: k6_browser, baseline_journeys: 0 }").baseline_journeys).toBe(0);
    expect(isK6Browser({ browser_observation: p("{ driver: k6_browser, enabled: false }") })).toBe(false);
  });
  it("does not work with a fixed number of journeys, and counts toward the safety cap", () => {
    expect(report({ load: "{ users: 2, iterations: 20 }" })).toMatch(/does not work in a test with a fixed number of journeys.*Set driver: claude_in_chrome/);
    expect(report({ bo: "{ driver: k6_browser, journeys_per_phase: 2 }" })).toContain("journeys_per_phase is not used");
    expect(report({ bo: "{ driver: k6_browser, browser_users: 6 }" })).toContain("browser_users is capped at 5");
    expect(report({ cap: 32 })).toContain("peak rate 30/min plus 3/min from the browser users exceeds");
    expect(report({ cap: 33 })).toBe("");
    expect(report({ cap: 30, bo: "{ enabled: true }" })).toBe("");
  });
  it("the plan names the browser users, the extra records, the third-party calls and the sign-ins", () => {
    put(paths.journeyValidation("bu"), JSON.stringify({ run_id: "v-bu" }));
    put(paths.runFile("v-bu", "chrome-plan.json"), "{}");
    const st = (id: string, n: number) => JSON.stringify({ id, result: "ok", duration_ms: 5, third_party_calls: n });
    put(paths.runFile("v-bu", "observations/validate-1.json"), JSON.stringify({ obs_id: "validate-1", outputs: [st("fill", 2), st("save", 1)] }));
    // The validated journey takes about a second, so one more fits than with the 30 s assumed without a validation.
    const w = bundle().b.warnings.join("\n");
    expect(w).toMatch(/3 hidden Chromes driven by k6.*about 13 during the load, after 3 without load/);
    expect(w).toContain("baseline time: up to 55s longer");
    expect(w).toContain("extra records: about 16 more real records (3 without load + 13 during it), on top of about ");
    // Only the sign-in nobody approved yet needs attention; the other six lines are normal facts.
    expect(bundle().b.warnings.map(planLine).filter((x) => !x.startsWith("NOTE"))).toEqual([expect.stringMatching(/^WARN  browser sign-in NOT READY/)]);
    expect(w).toContain("extra third-party calls: about 48 (3 per browser journey");
    expect(w).toContain("extra sign-ins: 3 before the load and 3 during it, one per browser user, again after 10 minutes");
    expect(w).not.toMatch(/Chrome tab:|could be chance/);
    put(paths.journeyValidation("bu"), "{}");
    const small = bundle({ load: "{ journeys_per_minute: 30, duration: 2m }", bo: "{ driver: k6_browser, browser_users: 1, baseline_journeys: 1 }" }).b.warnings.join("\n");
    expect(small).toContain("could be chance");
    expect(planLine(small.split("\n").find((x) => x.includes("could be chance"))!)).toMatch(/^WARN/);
    expect(small).toContain("extra third-party calls: not known");
  });
  it("new profiles of every type use 3 k6 browser users; a profile without the line stays on Claude in Chrome", () => {
    const of = (t: string) => parse(t === "mixed" ? mixedTpl() : tpl(t)).browser_observation;
    expect(of("load")).toMatchObject({ driver: "k6_browser", browser_users: 3, baseline_journeys: 3, observe_during: ["steady"] });
    for (const t of ["stress", "spike", "custom", "mixed"]) {
      expect(of(t)).toMatchObject({ driver: "k6_browser", browser_users: 3, baseline_journeys: 3 });
      expect(of(t).observe_during).toBeUndefined();
    }
    expect(bundle({ bo: "{ enabled: true }" }).b.profile.browser_observation.driver).toBe("claude_in_chrome");
  });
  it("without an approved sign-in the plan says what is missing and how to create it, and keeps the driver", () => {
    rmSync(paths.journeyLoginApproval("bu"), { force: true });
    const plan = () => { const { b } = bundle(); expect(b.profile.browser_observation.driver).toBe("k6_browser"); return b.warnings.join("\n"); };
    expect(plan()).toMatch(/browser sign-in NOT READY.*not approved yet: .*approve-browser-login bu --by <name> --project demo.*does not take over by itself/);
    rmSync(paths.journeyLogin("bu"));
    expect(browserLoginMissing("bu")).toMatch(/NOT READY.*missing .*browser-login\.js.*\/prepare_journey bu --project demo.*approve-browser-login bu/);
    put(paths.journeyLogin("bu"), LOGIN);
    approveBrowserLogin("bu", "Ann");
    expect(plan()).not.toContain("NOT READY");
    expect(bundle({ bo: "{ enabled: true }" }).b.warnings.join()).not.toContain("NOT READY");
    rmSync(paths.journeyLoginApproval("bu"));
  });
  it("the sign-in file must be clean, approved, and unchanged since the approval and the precheck", () => {
    const { file, b } = bundle();
    expect(browserLoginStatus("bu")).toMatchObject({ ok: false, detail: expect.stringContaining("not approved yet") });
    approveBrowserLogin("bu", "Ann");
    expect(browserLoginStatus("bu")).toEqual({ ok: true, detail: "approved by Ann" });
    const before = precheckInputs(file, b);
    expect(Object.keys(before)).toEqual(expect.arrayContaining(["journeys/bu/browser-login.js", "lib/browser-users.js", "lib/browser-core.js"]));
    put(paths.journeyLogin("bu"), LOGIN + "// x");
    expect(staleInputs(before, precheckInputs(file, b))).toContain("journeys/bu/browser-login.js");
    expect(browserLoginStatus("bu").detail).toContain("changed since it was approved");
    for (const [bad, why] of [["import x from 'y';\n" + LOGIN, "no import"], [LOGIN + "console.log(1)", "must not log"], [LOGIN.replace("env.BU_PASSWORD", '"hunter22"'), "literal secret"], ["export const x = 1", "must export"]]) {
      put(paths.journeyLogin("bu"), bad);
      expect(() => approveBrowserLogin("bu", "Ann")).toThrow(why);
    }
    const claude = bundle({ bo: "{ enabled: true }" });
    expect(Object.keys(precheckInputs(claude.file, claude.b)).join()).not.toContain("browser");
  });

  // ---- pacing
  it("starts the users at different moments, once a minute each, and only journeys that can end in the phase", () => {
    const s = starts(3, "steady", { window_s: 200, journey_s: 30 });
    expect(s.map((x) => [x.user, x.at_s])).toEqual([[1, 5], [2, 25], [3, 45], [1, 65], [2, 85], [3, 105], [1, 125], [2, 145]]);
    expect(s[0].id).toBe("steady-01");
    expect(starts(3, "steady", { window_s: 200, journey_s: 160 })).toHaveLength(2);
    expect(starts(3, "steady", { window_s: 40, journey_s: 30 })).toEqual([]);
    expect(starts(2, "baseline", { count: 3 }).map((x) => x.at_s)).toEqual([5, 35, 65]);
  });
  it("without load every user waits as long as between two journeys during load", () => {
    const ready = [100_000, 118_000, 141_000], s = baselineStarts(ready, 5, 150_000);
    expect(s.map((x) => [x.id, x.user, x.at_s])).toEqual([["baseline-01", 1, 10], ["baseline-02", 2, 28], ["baseline-03", 3, 51], ["baseline-04", 1, 70], ["baseline-05", 2, 88]]);
    expect(baselineStarts([0], 1, 500_000)[0].at_s).toBe(0); // the visit itself took longer than the wait
  });

  // ---- Chrome safety
  it("never passes on settings that could reach another Chrome, and uses a temporary profile", () => {
    const e = browserEnv({ PATH: "p", K6_BROWSER_WS_URL: "ws://mine", K6_BROWSER_ARGS: "user-data-dir=mine", K6_OUT: "json=x", k6_browser_headless: "false", TEMP: "t" }, "D:/perf-browser-abc123");
    expect(e).toEqual({ PATH: "p", K6_NO_USAGE_REPORT: "true", K6_BROWSER_HEADLESS: "true", TEMP: "D:/perf-browser-abc123", TMP: "D:/perf-browser-abc123", TMPDIR: "D:/perf-browser-abc123" });
  });
  it("closes only Chromes of this run, by process id, never the user's own", () => {
    const dir = tempDir("perf-browser-");
    const p = (pid: number, ppid: number, cmd: string, name = "chrome.exe", started = 100): Proc => ({ pid, ppid, name, cmd, started });
    const all = [
      p(1, 0, "chrome.exe"), p(2, 1, "chrome.exe --type=renderer --user-data-dir=C:/Users/me/Chrome"),
      p(10, 9, `chrome.exe --user-data-dir=${join(dir, "xk6-browser-data-1")}`), p(11, 10, "chrome.exe --type=renderer"),
      p(12, 10, "chrome.exe", "chrome.exe", 50), // older than its "parent": the id was used again
      p(20, 19, "chrome.exe --user-data-dir=C:/t/perf-browser-zzzzzz"), // another run
      p(30, 10, `notepad ${dir}`, "notepad.exe"),
    ];
    const killed: number[] = [];
    expect(cleanUp(dir, () => all, (pid) => void killed.push(pid))).toBe(2);
    expect(killed).toEqual([10, 11]);
    expect(existsSync(dir)).toBe(false);
    expect(ourProcesses(all, "C:/Users/me/Chrome")).toEqual([]);
    expect(ourProcesses(all, "")).toEqual([]);
  });

  // ---- secrets
  it("hides passwords and tokens in every form, but not names, steps or results", () => {
    const token = 'opaque"tok/en+1234';
    const hide = redactor(["pw1", ...secretValues({ localStorage: { access_token: token, profile: JSON.stringify({ name: "Ann Lee", mail: "ann@x.test", token: "innerTok99" }) } })]);
    for (const s of [token, JSON.stringify(token), encodeURIComponent(token), "pw1", "innerTok99", "Bearer abc.def", "eyJhbGciOi.eyJzdWIi.c2ln"]) {
      const h = hide(`x ${s} y`);
      expect(h).toContain("[secret]");
      expect(h).not.toMatch(/opaque|pw1|innerTok|abc\.def|eyJ/);
    }
    expect(hide("Hello Ann Lee, ann@x.test")).toBe("Hello Ann Lee, ann@x.test");
    const rec = { n: 1, id: "pw1", result: "ok", error: "got pw1", business_result: { t: token } };
    expect(JSON.parse(cleanOutput(JSON.stringify(rec), hide))).toEqual({ n: 1, id: "pw1", result: "ok", error: "got [secret]", business_result: { t: "[secret]" } });
    expect(JSON.parse(cleanOutput(JSON.stringify({ splits: [["pw1", 1, 2]] }), hide))).toEqual({ splits: [["pw1", 1, 2]] });
  });
  it("a failed sign-in says only the status; a refusal ends the browser users", () => {
    const login = ({ request, env }: any) => { const r = request("POST", "/login", { password: env.P }); return { localStorage: { t: r.json.token } }; };
    const run = (status: number, f = login) => signIn(f, () => ({ status, json: { token: "tok-12345678", message: "pw1 is wrong" } }), { P: "pw1" });
    expect(run(200)).toEqual({ ok: true, state: { localStorage: { t: "tok-12345678" } } });
    for (const s of [400, 401, 403, 423, 429]) expect(run(s)).toEqual({ ok: false, refused: true, status: s, error: `sign-in was refused: HTTP ${s}` });
    expect(run(503)).toMatchObject({ refused: false, error: "sign-in did not work: HTTP 503" });
    expect(run(0)).toMatchObject({ refused: false, error: "sign-in did not work: no answer" });
    const boom = run(200, () => { throw new TypeError("token tok-12345678 is bad"); });
    expect(boom).toEqual({ ok: false, refused: false, error: "sign-in did not work: browser-login.js stopped with TypeError" });
  });
  it("puts the sign-in only into the site's own pages, and keeps what the page already has", () => {
    const js = signedInJs("https://App.test:443/x", { localStorage: { a: "1", b: "2" } });
    const { local, tab, open } = storage({ b: "own" });
    open("https://maps.test", js);
    expect([local(), tab()]).toEqual([{ b: "own" }, {}]);
    open("https://app.test", js);
    expect(local()).toEqual({ a: "1", b: "2" });
    expect(secretNames({ required_env_vars: ["PERF_USER", "LOGIN_EMAIL", "PERF_PASSWORD", "API_KEY"] })).toEqual(["PERF_PASSWORD", "API_KEY"]);
  });

  // ---- returning customers
  /** The storage of one browser, and of its open tab. */
  const storage = (first: Record<string, string> = {}) => {
    const store = (o: Record<string, string>) => { const m = new Map(Object.entries(o)); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), clear: () => m.clear() }; };
    const l = store(first), deleted: string[] = [];
    let s = store({});
    return { l, s: () => s, deleted, local: () => Object.fromEntries(l.m), tab: () => Object.fromEntries(s.m), newTab: () => { s = store({}); },
      open: (origin: string, ...scripts: string[]) => { for (const js of scripts) new Function("location", "localStorage", "sessionStorage", "indexedDB", js)({ origin }, l, s, { deleteDatabase: (d: string) => deleted.push(d) }); } };
  };
  it("a new journey starts without what the journey before left; inside a journey nothing is removed", () => {
    const one = signedInJs("https://app.test", { localStorage: { token: "t1" }, sessionStorage: { s: "s1" } }, 1);
    const b = storage();
    b.open("https://app.test", one);
    b.l.setItem("draft", "x"); b.l.setItem("token", "renewed"); b.s().setItem("s", "mine");
    b.open("https://app.test", one); // the next page of the same journey
    expect([b.local(), b.tab()]).toEqual([{ token: "renewed", draft: "x" }, { perf_session: "1", s: "mine" }]);
    b.l.setItem("perf_databases", '["drafts"]');
    b.newTab();
    b.open("https://app.test", one);
    expect([b.local(), b.tab(), b.deleted]).toEqual([{ token: "t1" }, { perf_session: "1", s: "s1" }, ["drafts"]]);
    // A new sign-in: the old one's script is still there and runs first, but it must not win, on any page.
    const two = signedInJs("https://app.test", { localStorage: { token: "t2" }, sessionStorage: { s: "s2" } }, 2);
    b.newTab();
    b.open("https://app.test", one, two);
    expect([b.local(), b.tab()]).toEqual([{ token: "t2" }, { perf_session: "2", s: "s2" }]);
    b.l.m.delete("token");
    b.open("https://app.test", one, two);
    expect(b.local().token).toBe("t2");
  });
  it("the first visit does the steps before the one that creates data, and nothing of that step", () => {
    put(paths.environment("buenv"), "name: buenv\ntype: test\nbase_url: https://x.test\nmax_journeys_per_minute: 120\n");
    const planOf = (steps: string) => { put(paths.journeyChrome("bu"), chromeMd.replace(/steps:\n[\s\S]*---\n$/, `steps:\n${steps}---\n`)); const cs = loadChromeSteps("bu"); if (!cs.ok) throw new Error(cs.report); return { visit: firstVisitPlan(buildChromePlan(cs.value, "https://x.test", 30, 20)), dry: buildChromePlan(cs.value, "https://x.test", 30, 20, { mode: "dry-run" }) }; };
    const nav = (url: string) => `  - { id: open, kind: setup, do: open, action: navigate, url: "{{base_url}}/${url}", expect_text: ready }\n`;
    const type = '  - { id: name, kind: measured, do: name, action: type, selector: "#a", value: x, expect_text: a }\n';
    const save = (more = ", commits: true") => `  - { id: save, kind: measured, do: save, action: click, selector: "#s", expect_text: done${more} }\n`;
    const after = '  - { id: check, kind: setup, do: check, action: click, selector: "#c", expect_text: c }\n';
    const ids = (p: any) => p.chunks.flat().flatMap((x: any) => /\bstep\(\{n:\d+,id:"(\w+)"/.exec(x.input.text ?? "")?.[1] ?? []);
    for (const steps of [nav("new") + type + save() + after, nav("new") + type + save(", commits: true, navigates: true") + after, type.repeat(1) + save()]) {
      const { visit, dry } = planOf(steps);
      expect(ids(visit)).toEqual(ids(dry)); // the same steps as the existing dry run
      expect(visit.steps.map((x) => x.id)).toEqual(dry.steps.map((x) => x.id));
      expect(JSON.stringify(visit)).not.toMatch(/#s|navClick\(\[|"save"|splits\(\[/);
    }
    // Only the first page of the visit may take 60 s; the saved plan, which the measured journeys use, stays as it is.
    const limits = (p: any) => [p.steps.map((x: any) => x.max_wait_ms), p.chunks.flat().flatMap((x: any) => /\bstep\(.*max_ms:(\d+)/.exec(x.input.text ?? "")?.[1] ?? [])];
    const long = planOf(nav("new") + type + save());
    expect(limits(long.visit)).toEqual([[60000, 30000], ["60000", "30000"]]);
    expect(limits(long.dry)).toEqual([[30000, 30000], ["30000", "30000"]]);
    // No step is marked, or the first one creates data: open the start page only.
    expect(ids(planOf(nav("new") + save("")).visit)).toEqual(["open"]);
    for (const steps of [save(), save(""), nav("other") + save("")]) expect(planOf(steps).visit.chunks[0].map((x) => x.name)).toEqual(["navigate", "computer", "javascript_tool"]);
  });
  it("a failure keeps the page text without secrets, and a picture only of a page without one", async () => {
    // k6 calls the text it is given: it must be a function, and leave password fields out.
    const page = { innerText: "Order form" }, asked: string[] = [];
    const f = new Function("location", "document", `return (${PAGE_TEXT_JS})()`);
    expect(f({ pathname: "/new" }, { body: page, querySelectorAll: (q: string) => { asked.push(q); return [{ id: "name", value: "Ann" }]; } })).toBe("/new\n\nOrder form\n\n--- fields ---\nname: Ann");
    expect(asked[0]).toContain("input:not([type=password])");
    expect(PAGE_TEXT_JS.startsWith("() =>")).toBe(true);
    // The files: open ones and the slowest finished ones, host and path only.
    const files = (o: any) => new Function("location", "document", "performance", `return (${FILES_JS})()`)(new URL(o.at ?? "https://x.test/orders?key=q1"), { querySelectorAll: () => o.named ?? [], images: o.images ?? [] }, { now: () => 60000, getEntriesByType: (t: string) => (t === "resource" ? o.ended ?? [] : [{ responseStart: 500, responseEnd: o.half ? 0 : 600 }]) });
    const f1 = files({ named: [{ src: "https://x.test/main.js?v=q2" }, { href: "https://cdn.test/a.css#h" }], images: [{ complete: false, src: "data:x" }, { complete: false, src: "https://x.test/p.png" }], ended: [{ name: "https://x.test/b.js?t=q3", duration: 100, startTime: 5 }, { name: "https://cdn.test/a.css", duration: 9000, startTime: 1000 }] });
    expect(f1).toBe("--- files still loading ---\nx.test/main.js: not finished, up to 59.5 s so far\nx.test/p.png: not finished, up to 59.5 s so far\n\n--- slowest finished files (2 of 2) ---\ncdn.test/a.css: 9.0 s, started at 1.0 s\nx.test/b.js: 0.1 s, started at 0.0 s");
    expect(files({ half: true })).toContain("x.test/orders (the page itself): not finished, 60.0 s so far");
    expect(files({ at: "about:blank" })).toContain("the page itself: no answer yet");
    const keep = async (evaluate: (c?: string) => Promise<unknown>, picture = async () => {}, opening = false) => { const text: string[] = []; let shots = 0; const ok = await keepEvidence({ page: { evaluate: async (c: string) => (c === FILES_JS ? "F tok-998877" : evaluate()) }, opening, hide: redactor(["tok-998877"]), text: (t) => void text.push(t), picture: () => { shots++; return picture(); }, timers }); return { ok, shots, text: text.join() }; };
    expect(await keep(async () => "/orders\n\nReady\n\n--- fields ---\nname: Ann")).toEqual({ ok: true, shots: 1, text: "/orders\n\nReady\n\n--- fields ---\nname: Ann\n\nF [secret]" });
    const secret = await keep(async () => "key tok-998877");
    expect(secret).toMatchObject({ ok: false, shots: 0 });
    expect(secret.text).toMatch(/^key \[secret\]\n\nF \[secret\]\n\n\(no picture/);
    expect(await keep(async () => { throw new Error("frozen"); })).toMatchObject({ ok: false, shots: 0, text: expect.stringContaining("did not answer") });
    expect((await keep(async () => "x", async () => { throw new Error("no"); })).ok).toBe(false);
    expect((await keep(async () => { throw new Error("late"); }, undefined, true)).text).toContain("--- files still loading ---\nthe page itself: no answer from the server yet");
    const lost = await go([{ id: "a", url: "https://x.test/" }], { goto: never });
    expect(lost).toMatchObject({ out: [{ id: "a", result: "timeout" }], shots: ["a"] });
  });
  it("the first visit gives its times and size, and says which step did not work", async () => {
    const rec = (id: string, x = {}) => JSON.stringify({ id, result: "ok", duration_ms: 900, ...x });
    const visit = (out: Record<string, string>, nav = "nav:true,") => firstVisit({
      page: { goto: async () => null, url: () => "https://x.test/", close: async () => {}, evaluate: async (c: string) => (c.includes("transferSize") ? 3000 : (out[/id:"(\w+)"/.exec(c)?.[1] ?? ""] ?? "journey start")) },
      plan: { steps: ["a", "b", "save"].map((id, i) => ({ n: i + 1, id, kind: "setup", commits: id === "save", max_wait_ms: 60 })), chunks: [[{ name: "navigate", input: { url: "https://x.test/" } }, { name: "javascript_tool", input: { text: "P.begin()" } }, ...["a", "b", "save"].map((id, i) => ({ name: "javascript_tool", input: { text: `P.step({n:${i + 1},id:"${id}",${i ? "" : nav}})` } }))]] },
      idle: async () => {}, connected: () => true, timers, guardMs: 40,
    });
    const save = { save: '{"id":"save","result":"failed","error":"it must never run"}' };
    expect(await visit({ a: rec("a"), b: rec("b", { duration_ms: 5 }), ...save })).toEqual({ error: null, ms: 900, at_most: false, total_ms: expect.any(Number), kb: 3000, ready_at_ms: expect.any(Number), ended: {} });
    expect(await visit({ a: rec("a", { ended_at_ms: 70 }), b: rec("b", { ended_at_ms: 90 }) })).toMatchObject({ ready_at_ms: 70, ended: { a: 70, b: 90 } });
    expect(await visit({ a: rec("a", { duration_ms: null, duration_range_ms: [100, 1200] }), b: rec("b") })).toMatchObject({ ms: 1200, at_most: true });
    expect(await visit({ a: rec("a"), b: rec("b") }, "")).toMatchObject({ error: null, ms: null });
    expect((await visit({ a: rec("a"), b: rec("b", { result: "timeout", error: "expected result not visible within 20s" }) })).error).toBe("step b did not end in time: expected result not visible within 20s");
    expect((await visit({ a: rec("a", { result: "failed", error: "click target not found: #x" }) })).error).toBe("step a failed: click target not found: #x");
    expect((await visit({ a: '{"no_script":"a"}' })).error).toContain("no longer in the page at step a");
    expect((await visit({ a: rec("a") })).error).toBe("only 1 of 2 steps gave a result");
  });

  // ---- one journey in the page
  const timers = { set: (f: () => void, ms: number) => setTimeout(f, ms), clear: (id: any) => clearTimeout(id) };
  const plan = (steps: any[]) => ({ steps: steps.map((s, i) => ({ n: i + 1, kind: "measured", max_wait_ms: 60, ...s })), chunks: [[...steps.flatMap((s, i) => [...(s.url ? [{ name: "navigate", input: { url: s.url } }] : []), { name: "javascript_tool", input: { text: `P.step({n:${i + 1},id:"${s.id}"})` } }, { name: "computer", input: { action: "wait" } }]), { name: "javascript_tool", input: { text: "P.splits()" } }]] });
  const go = async (steps: any[], page: any, connected = () => true) => {
    const out: any[] = [], shots: string[] = [];
    const end = await runJourney({ page: { goto: async () => null, url: () => "https://x.test/", close: async () => {}, ...page }, plan: plan(steps) as any, say: (o) => out.push(JSON.parse(o)), shot: (id) => void shots.push(id), connected, timers, guardMs: 40 });
    return { end, out, shots };
  };
  const answer = (code: string) => { const id = /id:"(\w+)"/.exec(code)?.[1]; return id ? JSON.stringify({ id, result: "ok" }) : '{"splits":[]}'; };
  const never = () => new Promise<never>(() => {});
  it("does every step in order; after a failed one it only reads the times and takes a picture", async () => {
    const ok = await go([{ id: "a", url: "https://x.test/" }, { id: "b" }], { evaluate: async (c: string) => answer(c) });
    expect(ok).toEqual({ end: { error: null }, out: [{ id: "a", result: "ok" }, { id: "b", result: "ok" }, { splits: [] }], shots: [] });
    const bad = await go([{ id: "a" }, { id: "b" }], { evaluate: async (c: string) => (c.includes('"a"') ? '{"id":"a","result":"timeout"}' : answer(c)) });
    expect(bad.out).toEqual([{ id: "a", result: "timeout" }, { splits: [] }]);
    expect(bad.shots).toEqual(["a"]);
  });
  it("a site that does not open, does not answer or freezes is a failed step of the app", async () => {
    const step = [{ id: "a", url: "https://x.test/" }];
    expect(await go(step, { url: () => "chrome-error://chromewebdata/" })).toMatchObject({ end: { error: null }, out: [{ id: "a", result: "failed", error: expect.stringContaining("did not open") }] });
    expect(await go(step, { goto: never })).toMatchObject({ end: { error: null }, out: [{ id: "a", result: "timeout", error: expect.stringContaining("did not open within") }] });
    expect(await go([{ id: "a" }], { evaluate: never })).toMatchObject({ end: { error: null }, out: [{ id: "a", result: "timeout", error: "the page stopped responding" }] });
  });
  it("a crashed or closed browser says nothing about the app", async () => {
    const gone = { error: expect.stringContaining("tooling: the browser closed or crashed"), browser_gone: true };
    expect(await go([{ id: "a" }], { evaluate: async () => { throw new Error("websocket closed"); } }, () => false)).toEqual({ end: gone, out: [], shots: [] });
    expect((await go([{ id: "a" }], { evaluate: never, close: async () => { throw new Error("Target has crashed"); } })).end).toEqual(gone);
    const other = await go([{ id: "a" }], { evaluate: async () => { throw new Error("SyntaxError: x"); } });
    expect(other.end).toEqual({ error: "tooling: SyntaxError: x" });
    expect(TOOLING.test(other.end.error!)).toBe(true);
    expect(isGone("creating browser context ID : read tcp 127.0.0.1:1->127.0.0.1:2: wsarecv: closed", true)).toBe(true);
    expect(isGone("SyntaxError: x", true)).toBe(false);
  });

  // ---- found by the review
  it("a sign-in whose answer has no token is a sign-in error, not a signed-out customer", () => {
    const f = (json: any, make: (j: any) => any) => signIn(({ request }: any) => make(request("POST", "/login").json), () => ({ status: 200, json }), {});
    expect(f({ error: "busy" }, (j) => ({ localStorage: { access_token: j.token } }))).toEqual({ ok: false, refused: false, error: "sign-in did not work: the answer had no usable value for localStorage.access_token" });
    expect(f({}, (j) => ({ cookies: { auth: `Bearer ${j.token}` } })).ok).toBe(false);
    expect(f({}, () => ({ sessionStorage: { t: null } })).ok).toBe(false);
    expect(f({}, () => ({}))).toEqual({ ok: true, state: {} }); // a journey without a sign-in
  });
  it("a page that freezes before its first step is a failed step of the app", async () => {
    const out: any[] = [];
    const p: any = plan([{ id: "a" }]);
    p.chunks[0].unshift({ name: "javascript_tool", input: { text: "P.begin()" } });
    const page: any = { goto: async () => null, url: () => "https://x.test/", close: async () => {}, evaluate: never };
    expect(await runJourney({ page, plan: p, say: (o) => out.push(JSON.parse(o)), shot: () => {}, connected: () => true, timers, guardMs: 40 })).toEqual({ error: null });
    expect(out).toMatchObject([{ id: "a", result: "timeout", error: "the page stopped responding" }]);
  });
  it("an address with the word crash in it is no crashed browser", async () => {
    const goto = async () => { throw new Error('navigating to "https://x.test/crash-reports": timed out after 10s'); };
    expect(await go([{ id: "a", url: "https://x.test/crash-reports" }], { goto })).toMatchObject({ end: { error: null }, out: [{ id: "a", result: "timeout" }] });
    expect(isGone("GET https://x.test/target-has-crashed failed", true)).toBe(false);
    expect(isGone("Target has crashed", true)).toBe(true);
  });
  it("hides every part of 6 or more characters of a secret, wherever a text was cut", () => {
    const token = "abcdefghij0123456789ABCDEFGHIJ987654321";
    const hide = redactor([token]);
    for (let i = 0; i + 6 <= token.length; i++) for (const n of [6, 9, 28]) {
      const h = hide(`x ${token.slice(i, i + n)}`);
      expect(h).toBe("x [secret]");
      expect(hide(h)).toBe(h);
    }
    expect(hide("order 0123 abcde")).toBe("order 0123 abcde");
  });
  it("knows short tokens, tokens with @ and a scheme before the token; not the user's name, mail, date or role", () => {
    const s = { localStorage: { access_token: "ab12cd3", other: "x@tok-998877665544", h: "Token ab12cd34ef56" }, cookies: { sid: "q7z9" } };
    const hide = redactor(secretValues(s));
    expect(hide("ab12cd3 | x@tok-998877665544 | Token ab12cd34ef56 | q7z9")).toBe("[secret] | [secret] | Token [secret] | [secret]");
    expect(secretValues({ profile: JSON.stringify({ name: "Ann Lee", mail: "ann1@x.test", role: "Customer", since: "2026-12-29", id: 123456789, admin: true }), url: "https://x.test/a1b2c3d4" })).toEqual([]);
    expect(secretValues({ next: "https://x.test/cb?token=zz11&lang=en" })).toEqual(["zz11"]);
    expect(redactor([])("GET https://x.test/s?a=1&token=unknown1 failed, Basic dXNlcg==")).toBe("GET https://x.test/s?a=1&token=[secret] failed, Basic [secret]");
  });
  it("a login refused with 400 needs a stop in the k6 script too", () => {
    const f = paths.journeyK6("bu400");
    const script = (codes: string) => put(f, `j.request('POST', '/api/login', {}, { step: 'login' }); if ([${codes}].includes(s)) j.stopRun('x');`);
    script("401, 403, 423, 429");
    expect(lintK6Warnings("bu400").join()).toContain("not with 400");
    script("400, 401, 403, 423, 429");
    expect(lintK6Warnings("bu400")).toEqual([]);
    expect(readFileSync("templates/journey/example.k6.js", "utf8")).toContain("[400, 401, 403, 423, 429]");
  });
  it("a timeout says when the server answered with an error meanwhile", async () => {
    const evaluate = async (c: string) => (c.includes("responseStatus") ? 503 : c.includes('"a"') ? '{"id":"a","result":"timeout","started_at_ms":5}' : answer(c));
    expect((await go([{ id: "a" }], { evaluate })).out[0]).toMatchObject({ result: "timeout", http_error: 503 });
    expect((await go([{ id: "a" }], { evaluate: async (c: string) => (c.includes("responseStatus") ? 200 : evaluate(c)) })).out[0].http_error).toBeUndefined();
  });

  // ---- the processes (test/fakes/k6.cjs stands in for k6)
  const fake = (mode: string) => [process.execPath, resolve("test/fakes/k6.cjs"), mode];
  const env = () => bundle().b.env;
  let n = 0;
  const users = async (mode: string, count = 3) => {
    process.env.BU_PASSWORD = "pw-of-the-test";
    const folder = `bu-users-${++n}`;
    writeChromePlan("bu", env(), folder, 30, 20);
    const events: string[] = [];
    const u = await startBrowserUsers({ folder, journey: "bu", env: env(), users: 3, phase: "steady", max_s: 60, command: fake(mode), emit: (e, d) => events.push(`${e} ${d.id ?? ""}`.trim()) });
    const problem = await u.ready;
    expect(u.live()).toContain("of 3 first visits done");
    u.go(starts(3, "steady", { count }));
    return { folder, u, problem, events, obs: () => readObservations(folder) };
  };
  it("writes one observation per journey, counts skipped starts, and keeps secrets out of the log", async () => {
    const { folder, u, events, obs } = await users("browser");
    const r = await u.done;
    expect(r).toMatchObject({ state: "finished", planned: 3, started: 2, skipped: ["steady-03"], not_started: 0, error: null });
    expect(r.machine === null || r.machine.samples > 0).toBe(true);
    expect(obs().map((o) => [o.obs_id, o.user, o.status, o.error])).toEqual([["steady-01", 1, "complete", null], ["steady-02", 2, "incomplete", expect.stringContaining("expected result not visible")]]);
    expect(r.first_visits).toEqual([1, 2, 3].map((user) => ({ user, ms: 2000 + user, at_most: user === 1, total_ms: 9000, kb: 3000, ended_at_ms: expect.any(Number), error: null })));
    expect(obs()[0].downloaded_kb).toBe(12);
    expect(events.splice(0, 3)).toEqual(Array(3).fill("browser_first_visit"));
    expect(events).toEqual(["browser_journey steady-01", "browser_journey steady-02", "browser_skip steady-03"]);
    const log = readFileSync(paths.runFile(folder, "browser.log"), "utf8");
    expect(log).toContain("failed for [secret]");
    expect(log).not.toMatch(/pw-of-the-test|TOPSECRET/);
    for (const f of readdirSync(paths.run(folder))) if (f.endsWith(".json") || f.endsWith(".js")) expect(readFileSync(paths.runFile(folder, f), "utf8")).not.toMatch(/pw-of-the-test|TOPSECRET/);
  }, PROCESS_MS);
  it("a result that cannot be saved is counted as lost, not forgotten", async () => {
    process.env.BU_PASSWORD = "pw-of-the-test";
    const folder = `bu-users-${++n}`;
    writeChromePlan("bu", env(), folder, 30, 20);
    mkdirSync(paths.runFile(folder, "observations/steady-02.json"), { recursive: true }); // the failed customer's file cannot be written
    const events: string[] = [];
    const u = await startBrowserUsers({ folder, journey: "bu", env: env(), users: 3, phase: "steady", max_s: 60, command: fake("browser"), emit: (e) => events.push(e) });
    await u.ready;
    u.go(starts(3, "steady", { count: 3 }));
    expect(await u.done).toMatchObject({ state: "failed", started: 2, lost: 1, error: expect.stringContaining("could not be saved") });
    expect(events).toContain("browser_error");
  }, PROCESS_MS);
  it("the runner removes the exact token from what k6 itself logs, and never writes the line that names it", async () => {
    const { folder, u, obs } = await users("browser-token");
    const r = await u.done;
    const all = readdirSync(paths.run(folder), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name + readFileSync(join(f.parentPath, f.name), "utf8")).join("\n");
    expect(all).toContain("Request Failed");
    expect(all + JSON.stringify(r)).not.toMatch(/opaque|tok_77|k9k9|PERF_SECRET|pw-of/);
    expect(obs()[0].error).toBe("tooling: got [secret]");
  }, PROCESS_MS);
  it("the password never reaches k6.log or the events of the load", async () => {
    process.env.BU_PASSWORD = "pw-of-the-test";
    const dir = tempDir("perf-k6-");
    mkdirSync(join(dir, "j"));
    const apiPort = await freePort(); // a fixed port below 1024 is refused on Linux
    const seen: any[] = [];
    return new Promise<void>((done) => {
      const c = startK6({ script: join(dir, "j", "k6.js"), options: {} as any, env: env(), runDir: dir, mode: "smoke", runId: "x", apiPort, command: fake("log-password") }, (e) => seen.push(e));
      c.on("close", () => setTimeout(() => {
        expect(readFileSync(join(dir, "k6.log"), "utf8")).toContain("[secret]");
        expect(readFileSync(join(dir, "k6.log"), "utf8") + JSON.stringify(seen)).not.toContain("pw-of");
        expect(seen).toMatchObject([{ error: "login with [secret] failed" }, { result: { ok: false, failures: [{ check: "c", evidence: "[secret]" }] } }]);
        done();
      }, 100));
    });
  }, PROCESS_MS);
  it("a crash of the process breaks off its journeys and says which never started", async () => {
    const { u, obs } = await users("browser-crash");
    expect(await u.done).toMatchObject({ state: "failed", started: 2, not_started: 1, error: expect.stringContaining("ended early (exit 2)") });
    expect(obs()[0].status).toBe("complete");
    expect(obs()[1]).toMatchObject({ status: "incomplete", browser_gone: true, error: expect.stringContaining("process ended in the middle") });
    const refused = await users("browser-refused");
    expect(await refused.u.done).toMatchObject({ state: "failed", error: expect.stringContaining("sign-in was refused (HTTP 401)") });
    expect(refused.obs()[1].browser_gone).toBeUndefined();
  }, PROCESS_MS);
  it("a stop ends it and marks what was running", async () => {
    const { u, obs } = await users("browser-hang");
    while (!u.live().includes("1 running")) await new Promise((r) => setTimeout(r, 50));
    u.stop("stopped by the human");
    expect(await u.done).toMatchObject({ state: "stopped", error: "stopped by the human" });
    expect(obs()[1]).toMatchObject({ status: "incomplete", error: "tooling: stopped by the human" });
  }, PROCESS_MS);
  it("a failed first visit ends the browser users at once: nobody else signs in, no journey starts", async () => {
    const { folder, u, problem, obs } = await users("browser-visit-fails");
    expect(problem).toBe("the first visit of user 2 did not work: the start page was not ready for [secret]");
    expect(await u.done).toMatchObject({ state: "stopped", started: 0, error: problem });
    expect((await u.done).first_visits).toHaveLength(2); // user 3 never got its turn
    expect(obs()).toEqual([]);
    expect(readFileSync(paths.runFile(folder, "observations/first-visit-2.page.txt"), "utf8")).toBe("Order form [secret]");
    expect((await users("browser-visit-crash")).problem).toContain("ended before their first visits were over");
  }, PROCESS_MS);
  it("the first visits start apart when asked, and say when they were over", async () => {
    process.env.BU_PASSWORD = "pw-of-the-test";
    const folder = `bu-users-${++n}`, t0 = Date.now();
    writeChromePlan("bu", env(), folder, 30, 20);
    const u = await startBrowserUsers({ folder, journey: "bu", env: env(), users: 3, phase: "steady", max_s: 60, command: fake("browser"), visit_every_s: 0.6 });
    expect(await u.ready).toBeNull();
    const at = u.visits.map((v) => v.ended_at_ms!);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(400);
    expect(at[2] - t0).toBeGreaterThanOrEqual(1200);
    u.go(starts(3, "steady", { count: 1 }));
    expect((await u.done).first_visits).toEqual(u.visits);
  }, PROCESS_MS);
  it("a baseline whose first visit failed creates no record", async () => {
    const { b } = bundle();
    const id = `bu-base-${++n}`;
    writeChromePlan("bu", b.env, `${id}-baseline`, 30, 20);
    expect(await takeBaseline(b, id, fake("browser-visit-fails"), 0)).toMatchObject({ state: "stopped", planned: 0, started: 0, error: expect.stringContaining("first visit of user 2") });
    expect(readObservations(`${id}-baseline`)).toEqual([]);
  }, PROCESS_MS);
  const LOAD = { load: "{ journeys_per_minute: 60, duration: 70s }", bo: "{ driver: k6_browser, baseline_journeys: 0 }" };
  const runBoth = async (load: string, browser: string, during?: (id: string) => void) => {
    const id = `bu-load-${++n}`;
    const run = runTest(bundle(LOAD).b, id, { k6: fake(load), browser: fake(browser) });
    during?.(id);
    return { id, code: await run, meta: readJson<any>(paths.runFile(id, "run-meta.json")), users: readJson<any>(paths.runFile(id, "browser-users.json")), events: readFileSync(paths.runFile(id, "events.jsonl"), "utf8") };
  };
  it("a crash of the browser process does not touch the load", async () => {
    const r = await runBoth("load", "browser-crash");
    expect(r).toMatchObject({ code: 0, meta: { state: "finished", k6_exit_code: 0 }, users: { state: "failed" } });
    expect(r.events).toContain("browser_users_end");
    expect(r.events).not.toContain("phase_ready"); // Claude in Chrome must not start as well
  }, PROCESS_MS);
  it("when the load crashes, the browser users end and the journey that finished stays", async () => {
    const r = await runBoth("load-crash", "browser-hang");
    expect(r).toMatchObject({ code: 107, meta: { state: "failed" }, users: { state: "stopped", error: "stopped because the load had ended early" } });
    expect(readObservations(r.id)[0].status).toBe("complete");
  }, PROCESS_MS);
  it("the load starts only after all first visits; when one fails no load is sent", async () => {
    const at = (events: string, name: string) => events.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === name).map((e) => Date.parse(e.at));
    const good = await runBoth("load", "browser");
    const t0 = at(good.events, "phase_start")[0];
    expect(at(good.events, "browser_first_visit")).toHaveLength(3);
    expect(Math.max(...at(good.events, "browser_first_visit"))).toBeLessThanOrEqual(t0);
    for (const [mode, why] of [["browser-visit-crash", "ended before their first visits were over"], ["browser-visit-fails", "the first visit of user 2 did not work: the start page was not ready for [secret]"]]) {
      const bad = await runBoth("load", mode);
      expect(bad).toMatchObject({ code: 1, meta: { state: "failed", k6_exit_code: null, t0_ms: null }, users: { started: 0 } });
      expect(existsSync(paths.runFile(bad.id, "k6.log"))).toBe(false);
      expect(bad.events).toContain('"event":"load_not_started"');
      expect(bad.events).toContain(why);
      const d = summarize(bad.id);
      expect(d.verdict_proposal.verdict).toBe("INCONCLUSIVE");
      expect(d.verdict_proposal.reasons[0]).toContain("no load was sent: ");
      if (mode === "browser-visit-fails") expect(d.verdict_proposal.reasons[0]).toContain(why);
      expect(renderMarkdown(d) + renderSummaryHtml(d) + renderTechnicalHtml(d)).toContain("no load was sent");
    }
  }, PROCESS_MS);
  it("a stop during the first visits sends no load at all", async () => {
    const r = await runBoth("load", "browser-visit-hang", (id) => void setTimeout(() => writeFileSync(paths.runFile(id, "STOP"), "human"), 800));
    expect(r).toMatchObject({ meta: { state: "stopped", k6_exit_code: null, t0_ms: null }, users: { state: "stopped" } });
    expect(existsSync(paths.runFile(r.id, "k6.log"))).toBe(false);
    expect(r.events).toContain("run_end");
    expect(summarize(r.id).verdict_proposal.verdict).toBe("INCONCLUSIVE");
  }, PROCESS_MS);
  it("one stop ends both", async () => {
    const r = await runBoth("load-hang", "browser-hang", (id) => {
      const t = setInterval(() => { if (existsSync(paths.runFile(id, "browser.log"))) { clearInterval(t); setTimeout(() => writeFileSync(paths.runFile(id, "STOP"), "human"), 500); } }, 100);
    });
    expect(r).toMatchObject({ meta: { state: "stopped" }, users: { state: "stopped", error: "stopped by the human" } });
  }, PROCESS_MS);

  // ---- report
  type S = Record<string, any>;
  const M = (cpu: number, share = 0) => ({ samples: 100, cpu_avg_percent: cpu, cpu_max_percent: 99, peak_share: share, memory_max_percent: 50 });
  const st = (id: string, ms: number, x: S = {}): S => ({ id, kind: "measured", result: "ok", duration_ms: ms, app_api_ms: ms - 10, third_party_ms: 0, other_ms: 10, tab_visible: true, start_phase: "steady", end_phase: "steady", ...x });
  const obs = (i: number, steps: S[], x: S = {}): S => { const ok = steps.every((s) => s.result === "ok"); return { obs_id: `steady-${i}`, phase_requested: "steady", status: ok ? "complete" : "incomplete", success_condition_met: ok, measured_ms: 1, phases_spanned: [...new Set(steps.flatMap((s) => [s.start_phase, s.end_phase]))], steps, ...x }; };
  const GONE = { status: "incomplete", success_condition_met: false, failure_cause: "tooling", browser_gone: true, error: "tooling: the browser closed or crashed (x)" };
  const data = (list: S[], base: S[] = [], bu: S = {}): ReportData => {
    const d: any = {
      run_id: "none", state: "finished", k6_exit_code: 0, observed_journey: "j", profile: { thresholds: {}, load: { mode: "rate" } }, thresholds: [{ ok: true }],
      load: { achieved: true, phases: [{ name: "steady", reached: true, started: 9, dropped: 0, expected: 9 }], not_run: [], journeys_started: 9 }, k6_errors: [], failed_samples: [],
      observations: { list, skipped: [], planned_phases: ["steady"], total: list.length, complete: list.filter((o) => o.status === "complete").length, incomplete: list.filter((o) => o.status !== "complete").length },
      baseline: base.length ? { taken_at: null, problem: null, incomplete: null, list: base } : null,
      browser_users: { users: 3, planned: list.length, started: list.length, skipped: 0, not_started: 0, lost: 0, error: null, machine: M(30), web_vitals: {}, baseline: { machine: M(20), web_vitals: {} }, ...bu },
    };
    d.verdict_proposal = proposeVerdict(d);
    return d;
  };
  const many = (k: number, ms: number | ((i: number) => number)) => Array.from({ length: k }, (_, i) => obs(i + 1, [st("save_order", typeof ms === "number" ? ms : ms(i))]));
  const STUCK = st("save_order", 30000, { result: "timeout", max_wait_ms: 30000, error: "expected result not visible" });
  it("one of fifteen customers who could not finish means FAIL, and the statement says so", () => {
    const d = data([...many(14, 400), obs(15, [STUCK])], many(3, 400));
    expect(d.verdict_proposal.verdict).toBe("FAIL");
    expect(d.verdict_proposal.reasons.join("; ")).toContain("1 of 15 browser customers could not finish: Save Order did not show its result within 30 s. Journeys: steady-15");
    expect(customerStatement(d)).toBe("1 of 15 customers could not finish: Save Order did not show its result within 30 s during load (Steady).\nCause not established.");
    expect(customerStatement(data([obs(1, [STUCK]), obs(2, [st("open", 5, { result: "failed", error: "x" })]), obs(3, [STUCK])]))).toContain("3 of 3 customers could not finish: Save Order did not show its result within 30 s (2); Open failed (1)");
  });
  const fact = (status: number, path = "/api/items") => ({ n: 1, bad: status < 400 ? 0 : 1, blind: 0, calls: [["GET", path, 1, "a", status, 0, 0]] });
  it("a stuck customer: what the server did is a fact after \"cause not established\", and changes no verdict", () => {
    const list = (server?: object, k = 1) => [...many(6, 400), ...Array.from({ length: k }, (_, i) => obs(20 + i, [{ ...STUCK, ...(server ? { server } : {}) }]))];
    expect(customerStatement(data(list(fact(200)), many(3, 400)))).toBe("1 of 7 customers could not finish: Save Order did not show its result within 30 s during load (Steady).\nCause not established; GET /api/items answered with HTTP 200, but the page did not show the result.");
    for (const bu of [{}, { machine: M(92) }]) expect(data(list(fact(500)), [], bu).verdict_proposal).toEqual(data(list(), [], bu).verdict_proposal);
    const two = customerStatement(data([...list(fact(200), 2), obs(30, [{ ...STUCK, server: fact(404) }])]));
    expect(two).toContain("for 2 of 3 stuck customers: GET /api/items answered with HTTP 200, but the page did not show the result; for 1 of 3 stuck customers: GET /api/items answered with HTTP 404");
    const other = customerStatement(data([obs(1, [{ ...STUCK, server: fact(404) }]), obs(2, [{ ...STUCK, id: "open", server: fact(503) }])]));
    expect(other).toContain("Save Order: GET /api/items answered with HTTP 404; for 1 of 2 stuck customers: Open: GET /api/items answered with HTTP 503");
  });
  it("a stuck customer in a phase: the fact stands with that phase, also between two phases", () => {
    const ps = steps(five(400), five(400), five(400));
    ps[4].stuck = [{ ...STUCK, server: fact(502) }];
    expect(say(phased("stress", ps))).toContain("Cause not established; GET /api/items answered with HTTP 502");
    const across = phased("stress", steps(five(400), five(400), five(400)), { extra: [obs(98, [{ ...STUCK, server: fact(503), ...over("step_2", "ramp_to_step_3", "step_3") }])] });
    expect(say(across)).toContain("Cause not established; GET /api/items answered with HTTP 503");
    const later = steps(five(400), five(1900), five(400));
    later[4].stuck = [{ ...STUCK, server: fact(504) }];
    expect(say(phased("stress", later))).toContain("GET /api/items answered with HTTP 504");
    expect(say(phased("custom", [{ name: "a", to: 5, ms: five(400), stuck: [{ ...STUCK, server: fact(505) }] }]))).toContain("GET /api/items answered with HTTP 505");
    expect(say(phased("spike", spike({ ms: five(400) } as P, { ms: five(400), stuck: [{ ...STUCK, server: fact(506) }] } as any, { ms: five(400) } as P)))).toContain("GET /api/items answered with HTTP 506");
  });
  it("slow without load: from the median over the limit, for a page another limit, never on a busy machine, no change of the verdict", () => {
    const note = (d: ReportData) => statement(d).lines.find((l) => l.startsWith("Also slow without load: "));
    const run = (base: S[][], x: S = {}, bu: S = {}) => Object.assign(data(many(5, 400), base.map((s, i) => obs(i + 1, s)), bu), x);
    const three = (ms: number, x: S = {}) => [0, 1, 2].map((i) => [st("save_order", ms + i, x)]);
    expect(note(run(three(999)))).toBeUndefined(); // median 1000: not over
    expect(note(run(three(1000)))).toBe("Also slow without load: Save Order, 1 s, mostly in the app API.");
    const page = { nav: { ttfb_ms: 5, first_paint_ms: 9 }, app_api_ms: 100, other_ms: 2900 };
    expect(note(run(three(2400, page)))).toBeUndefined();
    expect(note(run(three(3000, page)))).toBe("Also slow without load: Save Order, 3 s, mostly in loading the page and other browser work.");
    // No part has 60%, or the split is not known: no place is named. One slow journey of three is no median.
    expect(note(run(three(2200, { app_api_ms: 1100, third_party_ms: 1100, other_ms: 0 })))).toBe("Also slow without load: Save Order, 2.2 s.");
    expect(note(run(three(2200, { app_api_ms: undefined, split_unknown: "x" })))).toBe("Also slow without load: Save Order, 2.2 s.");
    expect(note(run([[st("save_order", 400)], [st("save_order", 400)], [st("save_order", 9000)]]))).toBeUndefined();
    expect(note(run([[st("save_order", 2200, { app_api_ms: 0, third_party_ms: 2200, other_ms: 0 })]]))).toBe("Also slow without load: Save Order, 2.2 s, mostly in third-party services.");
    expect(statement(run([[st("save_order", 2200)]])).small).toContain("Time without load of Save Order: single sample.");
    // A range counts only when even its lower end is over the limit. Setup steps and hidden tabs never count.
    const range = (a: number, b: number) => ({ duration_ms: null, duration_range_ms: [a, b], t_end_source: "late", app_api_ms: undefined, split_unknown: "x" });
    expect(note(run(three(1, range(900, 5000))))).toBeUndefined();
    expect(note(run(three(1, range(1500, 5000))))).toBe("Also slow without load: Save Order, at least 1.5 s.");
    for (const x of [{ kind: "setup" }, { tab_visible: false }]) expect(note(run(three(2200, x)))).toBeUndefined();
    expect(note(run(three(2200), {}, { baseline: { machine: M(92), web_vitals: {} } }))).toBeUndefined();
    expect(note(run([]))).toBeUndefined();
    // The limits of the profile.
    const limits = (step_seconds: number, page_seconds: number) => ({ profile: { thresholds: {}, load: { mode: "rate" }, browser_observation: { slow_without_load: { step_seconds, page_seconds } } } });
    expect(note(run(three(2200), limits(3, 2.5)))).toBeUndefined();
    expect(note(run(three(400), limits(0.3, 2.5)))).toContain("Save Order, 0.4 s");
    expect(run(three(5000)).verdict_proposal).toEqual(run(three(5)).verdict_proposal);
  });
  it("slow without load and slower under load are said apart; three steps at the top, all in technical.html", () => {
    const d = data(many(5, 3400), many(3, 2200));
    expect(customerStatement(d)).toMatch(/^Save Order was slower during load: 3\.4 s, without load 2\.2 s\.\nThe extra time .*\nAlso slow without load: Save Order, 2\.2 s, mostly in the app API\.\nSave Order in Steady: /);
    const wide = (ms: number) => [0, 1, 2].map((i) => obs(i + 1, ["a", "b", "c", "d", "e"].map((id, k) => st(id, ms + k * 100))));
    const five5 = data([...wide(2000), ...wide(2000)], wide(2000));
    expect(customerStatement(five5)).toContain("Also slow without load: E, 2.4 s, mostly in the app API; D, 2.3 s, mostly in the app API; C, 2.2 s, mostly in the app API; 2 more in technical.html.");
    const full = (x: ReportData) => renderTechnicalHtml(Object.assign(x, { journey: "bu", test_type: "load", environment: "e", base_url: "", load_model: "x", per_journey: [], timeseries: [], overall: { iterations: 1, business_success_rate: 1, http_error_rate: 0, p95_ms: 1, p99_ms: 1, avg_ms: 1 }, duration_s: 60, t0: null, thresholds: [] }));
    const table = full(five5).split("<h3>Slow without load</h3>")[1];
    for (const id of ["a", "b", "c", "d", "e"]) expect(table).toContain(`<code>${id}</code>`);
    expect(table).toContain("2000 ms (median of 3 journeys)");
    expect(full(data(many(5, 400), many(3, 400)))).not.toContain("low without load</h3>");
  });
  it("slow_without_load: 1 s and 2.5 s unless the profile says otherwise", () => {
    const p = (bo: string) => validateYamlText(`test_type: load\njourney: demo\nenvironment: env\nload: { journeys_per_minute: 10, duration: 5m }\nbrowser_observation: ${bo}\nthresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99 }`, Profile) as any;
    expect(p("{ enabled: true }").value.browser_observation.slow_without_load).toEqual({ step_seconds: 1, page_seconds: 2.5 });
    expect(p("{ slow_without_load: { step_seconds: 3 } }").value.browser_observation.slow_without_load).toEqual({ step_seconds: 3, page_seconds: 2.5 });
    expect(p("{ slow_without_load: { step_seconds: 0 } }").ok).toBe(false);
  });
  it("a page that did not open or froze says so instead of naming calls", async () => {
    const late = await go([{ id: "a", url: "https://x.test/" }], { goto: never });
    expect(serverText(late.out[0].server)).toContain("the page itself did not open");
    expect(serverText((await go([{ id: "a" }], { evaluate: never })).out[0].server)).toContain("stopped responding");
  });
  it("a crashed browser is never a PASS and never a FAIL by itself: INCONCLUSIVE", () => {
    const some = data([...many(4, 400), obs(5, [], GONE)], many(3, 400));
    expect(some.verdict_proposal.verdict).toBe("INCONCLUSIVE");
    expect(data(many(4, 400), [], { not_started: 2, error: "x" }).verdict_proposal.verdict).toBe("INCONCLUSIVE");
    expect(some.verdict_proposal.reasons.join()).toContain("1 browser journey broken off because the browser closed or crashed");
    expect(customerStatement(some)).not.toContain("could not finish");
    expect(data([obs(1, [], GONE)]).verdict_proposal.verdict).toBe("INCONCLUSIVE");
    expect(data([]).verdict_proposal.verdict).toBe("INCONCLUSIVE");
    expect(data([...many(4, 400), obs(5, [], { ...GONE, browser_gone: undefined, error: "tooling: sign-in did not work: HTTP 503" })]).verdict_proposal.verdict).toBe("INCONCLUSIVE");
    expect(data([obs(1, [STUCK]), obs(2, [], GONE)]).verdict_proposal.verdict).toBe("FAIL");
    // A journey that finished only after the load is no evidence of it.
    expect(data([obs(1, [st("save_order", 9, { start_phase: "after_test", end_phase: "after_test" })]), obs(2, [], GONE)]).verdict_proposal.verdict).toBe("INCONCLUSIVE");
  });
  it("a missing result means nobody knows: INCONCLUSIVE, but a customer who failed is still FAIL", () => {
    const d = data(many(4, 400), many(3, 400), { lost: 1 });
    expect(d.verdict_proposal.verdict).toBe("INCONCLUSIVE");
    expect(d.verdict_proposal.reasons.join()).toContain("1 browser journey result missing");
    expect(customerStatement(d)).toContain("results of 1 more journey are missing");
    expect(data([...many(4, 400), obs(5, [STUCK])], [], { lost: 1 }).verdict_proposal.verdict).toBe("FAIL");
  });
  it("too busy: a step or journey that only took too long is INCONCLUSIVE, an error of the app is FAIL", () => {
    const busyRun = { machine: M(92) };
    const v = (list: S[], bu: S, limit?: number) => { const d = data(list, [], bu); if (limit) { Object.assign(d.observations, { browser_limit_s: limit, worst_measured_s: 9 }); d.verdict_proposal = proposeVerdict(d); } return d.verdict_proposal; };
    const late = v([...many(4, 400), obs(5, [STUCK])], busyRun);
    expect(late.verdict).toBe("INCONCLUSIVE");
    expect(late.reasons.join("; ")).toMatch(/1 of 5 browser customers could not finish.*too busy.*a browser step did not end in time, but the load machine was too busy/);
    const slow = v(many(5, 400), busyRun, 2);
    expect(slow.verdict).toBe("INCONCLUSIVE");
    expect(slow.reasons.join("; ")).toMatch(/9s > limit 2s.*a browser journey broke its time limit, but the load machine was too busy/);
    expect(v([obs(1, [STUCK])], busyRun, 2).reasons.at(-1)).toContain("did not end in time and a browser journey broke its time limit");
    expect(v(many(5, 400), {}, 2).verdict).toBe("FAIL");
    expect(v([...many(4, 400), obs(5, [STUCK])], {}).verdict).toBe("FAIL");
    for (const bad of [{ ...STUCK, http_error: 500 }, { ...STUCK, result: "failed", error: "the page did not open" }]) expect(v([...many(4, 400), obs(5, [bad]), obs(6, [STUCK])], busyRun).verdict).toBe("FAIL");
    expect(customerStatement(data([obs(1, [{ ...STUCK, http_error: 500 }])], [], busyRun))).toContain("Save Order ended with HTTP 500 from the server");
    const broken = data(many(5, 400), [], busyRun) as any;
    broken.thresholds = [{ ok: false, metric: "p95", rule: "< 1", actual: 2 }];
    expect(proposeVerdict(broken).verdict).toBe("FAIL");
  });
  it("shows median, slowest and number, and names a slowdown firmly only with 3 and 5 good journeys", () => {
    const load = (k: number) => many(k, (i) => 1300 + i * 100);
    const row = baselineGroups(data(load(5), many(3, 400)), (ms) => `${ms} ms`)[0].rows[0];
    expect(row.load).toMatchObject({ ms: 1500, samples: 5, text: "1500 ms (slowest 1700 ms, 5 journeys)" });
    expect(row.base.text).toBe("400 ms (slowest 400 ms, 3 journeys)");
    const firm = customerStatement(data(load(5), many(3, 400)));
    expect(firm).toMatch(/^Save Order was slower during load: 1\.5 s, without load 0\.4 s\.\n[^]*Save Order in Steady: median of 5 journeys, slowest 1\.7 s; without load: median of 3 journeys\./);
    expect(firm).not.toContain("chance");
    expect(customerStatement(data(load(4), many(3, 400)))).toContain("could be chance");
    expect(customerStatement(data(load(5), many(2, 400)))).toContain("Only 2 good journeys without load and 5 during it, could be chance.");
    // Background and failed journeys are no good samples.
    const hidden = data([...load(4), obs(5, [st("save_order", 9000, { tab_visible: false })])], many(3, 400));
    expect(customerStatement(hidden)).toContain("All 5 journeys during load finished; the time of 1 step was not reliable. Only 3 reliable times of Save Order without load and 4 during it, could be chance.");
    expect(customerStatement(data(many(5, 420), many(3, 400)))).toContain("No clear slowdown");
  });
  it("one unreliable time lowers the count of its own step only, and says nothing about finished journeys", () => {
    const j = (k: number, save: number, bad: S = {}, on = -1) => Array.from({ length: k }, (_, i) => obs(i + 1, [st("save_order", save, on === i && bad.save ? { tab_visible: false } : {}), st("type_name", 17, on === i && bad.type ? { tab_visible: false } : {})]));
    const no = "No clear slowdown for the customer at this load.";
    expect(customerStatement(data(j(13, 400), j(3, 400)))).toBe(no);
    // The step cannot have been slower: its longest time is far below a slowdown.
    expect(customerStatement(data(j(13, 400), j(3, 400, { type: 1 }, 0)))).toBe(`${no}\nAll 3 journeys without load finished; the time of 1 step was not reliable.`);
    expect(customerStatement(data(j(13, 400, { type: 1 }, 0), j(3, 400)))).toBe(no); // 12 reliable times are enough
    // This one can: it stays "could be chance", with the count of that step.
    expect(customerStatement(data(j(13, 400), j(3, 400, { save: 1 }, 0)))).toBe(`${no}\nAll 3 journeys without load finished; the time of 1 step was not reliable. Only 2 reliable times of Save Order without load and 13 during it, could be chance.`);
    // Another step is slower: its own count is full, so it is named firmly.
    const slow = customerStatement(data(j(5, 1500), j(3, 400, { type: 1 }, 0)));
    expect(slow).toContain("Save Order was slower during load");
    expect(slow).not.toMatch(/chance|reliable/);
    // Really too few journeys: as before.
    expect(customerStatement(data(j(13, 400), j(2, 400)))).toContain("Only 2 good journeys without load and 13 during it, could be chance.");
    for (const bad of [{ type: 1 }, { save: 1 }]) expect(data(j(13, 400, bad, 0), j(3, 400, bad, 0)).verdict_proposal).toEqual(data(j(13, 400), j(3, 400)).verdict_proposal);
  });
  it("first visits are reported apart, and never change a time, the ratio, the statement or the verdict", () => {
    const visit = (ms: number, x: S = {}): S => ({ user: 1, ms, at_most: false, total_ms: ms + 1000, kb: 3072, error: null, ...x });
    const plain = data(many(5, 1500), many(3, 400));
    const d = data(many(5, 1500).map((o) => ({ ...o, downloaded_kb: 5 })), many(3, 400).map((o) => ({ ...o, downloaded_kb: 400 })), { first_visits: [visit(9000), visit(9900), visit(9500, { at_most: true })], baseline: { machine: M(20), web_vitals: {}, first_visits: [visit(8000), visit(1, { ms: null, kb: null, error: "x" })] } });
    expect(d.verdict_proposal).toEqual(plain.verdict_proposal);
    expect(customerStatement(d)).toBe(customerStatement(plain));
    expect(baselineGroups(d, (ms) => `${ms} ms`)).toEqual(baselineGroups(plain, (ms) => `${ms} ms`));
    const t = firstVisitTexts(d).join(" ");
    expect(t).toContain("Before the journeys without load: start page 8 s median, slowest 8 s; all steps 9 s median, slowest 9 s; 1 user, about 3.0 MB downloaded each (1 did not work: x)");
    expect(t).toContain("Before the load started: start page at most 9.5 s median, slowest 9.9 s; all steps 11 s median, slowest 11 s; 3 users");
    expect(t).toContain("400 KB without load, 5 KB during load. The journeys without load downloaded clearly more");
    expect(t).not.toContain("very slow");
    const slow = data(many(5, 1500), many(3, 400), { first_visits: [visit(20000), visit(32000, { user: 2 })], baseline: { machine: M(20), web_vitals: {}, first_visits: [visit(25000, { at_most: true })] } });
    expect(firstVisitTexts(slow).filter((x) => x.includes("very slow"))).toEqual(["First visit was very slow: at most 25 s until the start page was ready (user 1, before the journeys without load).", "First visit was very slow: 32 s until the start page was ready (user 2, before the load started)."]);
    expect(slow.verdict_proposal).toEqual(plain.verdict_proposal);
    expect(customerStatement(slow)).toBe(customerStatement(plain));
    const sizes = (base: number, load: number) => firstVisitTexts(data(many(5, 1500).map((o) => ({ ...o, downloaded_kb: load })), many(3, 400).map((o) => ({ ...o, downloaded_kb: base })), { first_visits: [visit(9)] })).join(" ");
    expect(sizes(5, 400)).toContain("during load downloaded clearly more");
    for (const [x, y] of [[5, 90], [90, 5], [900, 1000]]) expect(sizes(x, y)).not.toContain("clearly more");
    expect(visitorText(d)).toContain("returning customers");
    expect(baselineNotes(d).join()).toContain("returning customers");
    // A run from before the first visits.
    expect(visitorText(plain)).toContain("first-time visitors");
    expect(firstVisitTexts(plain)).toEqual([]);
  });
  it("waits that differ: a warning, and third-party time is no slowdown; a slowdown of the app, or with equal waits, still is one", () => {
    // Every user did "check" at 0 (first visit); then a journey each `gap` seconds.
    const side = (k: number, gap: number, app: number, third: number) => Array.from({ length: k }, (_, i) => { const from = (Math.floor(i / 3) + 1) * gap * 1000; return obs(i + 1, [st("check", app + third + 10, { app_api_ms: app, third_party_ms: third, started_at_ms: from, ended_at_ms: from + 1 })], { user: (i % 3) + 1 }); });
    const v = [1, 2, 3].map((user) => ({ user, ms: 1, at_most: false, total_ms: 1, kb: 1, error: null, ended_at_ms: 1, ended: { check: 1 } }));
    const run = (gap: number, base: [number, number], load: [number, number], visits: any = v) => data(side(6, 60, ...load), side(3, gap, ...base), { first_visits: visits, baseline: { machine: M(20), web_vitals: {}, first_visits: visits } });
    const wrong = run(47, [20, 380], [20, 880]);
    expect(waits(wrong.baseline!.list as any, v)).toEqual([46999, 46999, 46999]);
    expect(waits(wrong.observations.list, v)).toHaveLength(6);
    expect(customerStatement(wrong)).toBe("No clear slowdown for the customer at this load.\nCheck took longer in third-party services, but that is not called a slowdown.\nThe browser users had waited about 47 s before a journey without load, but about 60 s during load, so a connection may have been closed on one side only.");
    expect(baselineNotes(wrong).join(" ")).toContain("Warning: the waits differed: the browser users had waited about 47 s");
    const [r] = baselineGroups(wrong)[0].rows;
    expect(r).toMatchObject({ uneven: true, ratio: null, diff_ms: 500 });
    expect(baselineCells(r)[2]).toBe("+500 ms, not comparable: different waits");
    expect(wrong.verdict_proposal).toEqual(run(60, [20, 380], [20, 880]).verdict_proposal);
    // The app itself got slower too: named.
    expect(customerStatement(run(47, [20, 380], [820, 880]))).toContain("Check was slower during load");
    // Equal waits: a slower third party is a slowdown again, without a warning.
    const real = run(60, [20, 380], [20, 880]);
    expect(customerStatement(real)).toContain("Check was slower during load: 0.91 s, without load");
    expect(customerStatement(real)).toContain("mainly to third-party services");
    expect(baselineNotes(real).join()).not.toContain("Warning");
    // Not known when the visits ended, or no kept browser: as before.
    for (const visits of [v.map(({ ended_at_ms, ended, ...x }) => x), null]) expect(customerStatement(run(47, [20, 380], [20, 880], visits))).toContain("Check was slower during load");
  });
  it("a machine that was too busy: said in the report, no ratio, no cause, same verdict", () => {
    expect([M(79), M(80), M(30, 0.1), M(30, 0.11)].map(tooBusy)).toEqual([false, true, false, true]);
    expect(judgeMachine([10, 100, 100, 30])).toMatchObject({ cpu_avg_percent: 60, cpu_max_percent: 100, peak_share: 0.5 });
    const quiet = data(many(5, 1500), many(3, 400));
    for (const bu of [{ machine: M(92) }, { baseline: { machine: M(92), web_vitals: {} } }]) {
      const d = data(many(5, 1500), many(3, 400), bu);
      const row = baselineGroups(d, (ms) => `${ms} ms`)[0].rows[0];
      expect(baselineCells(quiet && baselineGroups(quiet, (ms) => `${ms} ms`)[0].rows[0], (ms) => `${ms} ms`).join()).toContain("3.8");
      expect(baselineCells(row, (ms) => `${ms} ms`).join()).not.toMatch(/3\.8|1100|1490/);
      expect(baselineNotes(d).join()).toContain("no difference, no ratio and no cause");
      expect(customerStatement(d)).toMatch(/too busy .*CPU 92% on average/);
      expect(customerStatement(d)).not.toContain("slower during load");
      expect(d.verdict_proposal.verdict).toBe(quiet.verdict_proposal.verdict);
      expect(quiet.verdict_proposal.verdict).toBe("PASS");
    }
    expect(data(many(5, 1500), [], { machine: M(92) }).verdict_proposal.reasons.join()).toContain("too busy");
  });

  // ---- all phases: stress, spike, custom and mixed
  const shaped = (type: string, shape: string, o: { cap?: number; bo?: string } = {}) => {
    project({ cap: o.cap });
    const file = paths.profile("bu", type);
    put(file, `test_type: ${type}\n${type === "mixed" ? "name: bu" : "journey: bu"}\nenvironment: buenv\n${type}: ${shape}\nbrowser_observation: ${o.bo ?? "{ driver: k6_browser }"}\nthresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99 }\n`);
    return loadBundle(file);
  };
  const good = (r: ReturnType<typeof shaped>) => { if (!r.ok) throw new Error(r.report); return r.value; };
  const bad = (r: ReturnType<typeof shaped>) => (r.ok ? "" : r.report);
  const STRESS = "{ start_rate: 10, step_size: 10, step_duration: 2m, max_rate: 40 }";
  it("the browser users go on through all phases, one journey per user and minute, until the load ends", () => {
    const b = good(shaped("stress", STRESS));
    expect(b.observePhases).toEqual(b.timeline.phases.map((p) => p.name));
    const s = startsInLoad(b, 10);
    expect(s[0]).toEqual({ id: "journey-01", user: 1, at_s: 5 });
    for (const u of [1, 2, 3]) { const at = s.filter((x) => x.user === u).map((x) => x.at_s); expect(at.slice(1).every((t, i) => t - at[i] === 60)).toBe(true); }
    expect(b.timeline.total_s - s.at(-1)!.at_s).toBeLessThanOrEqual(40); // the last one still ends inside the load
    expect(plannedJourneys(b, 10)).toBe(s.length);
    expect(bad(shaped("stress", STRESS, { bo: "{ driver: k6_browser, observe_during: [last_step] }" }))).toContain("observe_during is not used with k6_browser in this test type");
  });
  it("mixed: the browser users follow the observed journey", () => {
    put(paths.journeyK6("other"), "// k6");
    const mix = "{ duration: 3m, journeys: [{ journey: other, journeys_per_minute: 10 }, { journey: bu, journeys_per_minute: 10 }] }";
    const b = good(shaped("mixed", mix, { bo: "{ driver: k6_browser, journey: bu }" }));
    expect(observedJourney(b.profile)).toBe("bu");
    expect(b.observePhases).toEqual(["steady"]);
  });
  it("the plan names every phase too short for 5 journeys, and that length is enough wherever the phase begins", () => {
    const short = shortPhases(good(shaped("spike", "{ normal_rate: 10, peak_rate: 60, normal_duration: 2m, ramp_speed: 20s, peak_duration: 1m, recovery_duration: 2m }")), 5);
    expect(short[0]).toMatch(/^too short to judge: peak \(1m, about 3 journeys\)\. .*at least 1m55s.*Your profile is not changed/);
    expect(planLine(short[0])).toMatch(/^WARN/);
    expect(planLine(short[1])).toMatch(/^NOTE  short ramps: ramp_up \(20s, about [01] journeys?\), ramp_down/);
    for (const users of [1, 2, 3, 4, 5]) for (const journey_s of [2, 25, 70]) for (const before of [30, 41, 77, 100]) {
      const b = (len: number) => good(shaped("custom", `{ start_at: 5, stages: [{ name: a, duration: ${before}s, target: 5 }, { name: b, duration: ${len}s, target: 5 }, { name: c, duration: 5m, target: 5 }] }`, { bo: `{ driver: k6_browser, browser_users: ${users} }` }));
      const need = journeysPerPhase(b(60), journey_s)[1].needs_s;
      expect(journeysPerPhase(b(need), journey_s)[1].planned).toBeGreaterThanOrEqual(5);
    }
  });
  it("over the safety cap: the message names the highest load that is allowed, and that load is accepted", () => {
    expect(bad(shaped("stress", STRESS, { cap: 40 }))).toMatch(/peak rate 40\/min plus 3\/min from the browser users exceeds.*highest allowed load is max_rate: 30 /);
    expect(bad(shaped("stress", STRESS.replace("40", "30"), { cap: 40 }))).toBe("");
    expect(bad(shaped("stress", STRESS, { cap: 40, bo: "{ enabled: true }" }))).toBe("");
    expect(bad(shaped("spike", "{ normal_rate: 10, peak_rate: 60, ramp_speed: 20s, peak_duration: 1m, recovery_duration: 2m }", { cap: 60 }))).toContain("highest allowed load is peak_rate: 57.");
    expect(bad(shaped("custom", "{ stages: [{ duration: 5m, target: 60 }] }", { cap: 60 }))).toContain("highest allowed load is target: 57.");
    expect(bad(shaped("custom", "{ unit: users, stages: [{ duration: 5m, target: 6 }] }", { cap: 60 }))).toContain("highest allowed load is target: 4."); // 6 users x 12/min
    put(paths.journeyK6("other"), "// k6");
    expect(bad(shaped("mixed", "{ duration: 3m, journeys: [{ journey: bu, journeys_per_minute: 30 }, { journey: other, journeys_per_minute: 30 }] }", { cap: 60 }))).toContain("highest allowed load is 57/min for all journeys together.");
    expect(report({ cap: 32 })).toContain("highest allowed load is journeys_per_minute: 29.");
    expect(report({ cap: 3 })).toContain("no room for any load next to 3 browser users");
  });
  it("records CPU per phase", async () => {
    const m = sampleMachine(20);
    await new Promise((r) => setTimeout(r, 300));
    const half = Date.now();
    await new Promise((r) => setTimeout(r, 300));
    m.stop();
    const by = m.by((t) => (t < half ? "a" : "b"));
    expect(Object.keys(by)).toEqual(["a", "b"]);
    expect(by.a.samples + by.b.samples).toBe(m.by(() => "x").x.samples);
    expect(m.by(() => undefined)).toEqual({});
  });
  it("the runner starts them with the load and keeps CPU per phase", async () => {
    const id = `bu-all-${++n}`;
    await runTest(good(shaped("custom", "{ start_at: 60, stages: [{ name: one, duration: 70s, target: 60 }] }", { bo: "{ driver: k6_browser, baseline_journeys: 0 }" })), id, { k6: fake("load"), browser: fake("browser") });
    expect(readFileSync(paths.runFile(id, "events.jsonl"), "utf8")).toMatch(/"browser_users_start".*"phase":"all_phases"/);
    expect(readObservations(id)[0].obs_id).toBe("journey-01");
    expect(Object.keys(readJson<any>(paths.runFile(id, "machine.json"))?.phases ?? { one: 1 })).toEqual(["one"]);
  }, PROCESS_MS);

  /** One phase of a report: its load and the times of "save_order" in it. */
  type P = { name: string; from?: number; to: number; ms?: number[]; stuck?: S[]; cpu?: number; x?: S };
  const phased = (type: string, ps: P[], o: { base?: number[]; extra?: S[]; bu?: S; limit?: S } = {}): ReportData => {
    let i = 0;
    const list = ps.flatMap((p) => [
      ...(p.ms ?? []).map((ms) => obs(++i, [st("save_order", ms, { start_phase: p.name, end_phase: p.name })])),
      ...(p.stuck ?? []).map((s) => obs(++i, [{ ...s, start_phase: p.name, end_phase: p.name }])),
    ]).concat(o.extra ?? []);
    const d = data(list, many((o.base ?? [400, 400, 400]).length, (k) => (o.base ?? [400, 400, 400])[k]), { phase_machines: Object.fromEntries(ps.map((p) => [p.name, M(p.cpu ?? 30)])), ...o.bu }) as any;
    d.test_type = type;
    d.unit = "journeys_per_minute";
    d.profile = { thresholds: { response_time: { p95_ms: 800 }, business_success_rate_percent: 99, http_error_rate_max_percent: 1 }, [type]: {} };
    d.load.reached_all = true;
    d.load.phases = ps.map((p) => ({ name: p.name, reached: true, started: 50, dropped: 0, expected: 50, achieved_percent: 100, dropped_percent: 0, target_from: p.from ?? p.to, target_to: p.to, p95_ms: 100, avg_ms: 50, p99_ms: 200, measured_total: 50, business_total: 50, business_failed: 0, http_total: 50, http_failed: 0, start_s: 0, end_s: 120, ...p.x }));
    d.verdict_proposal = proposeVerdict(d);
    return d;
  };
  const five = (ms: number) => [ms, ms, ms, ms, ms];
  const steps = (...ms: (number[] | undefined)[]): P[] => ms.flatMap((m, i) => [...(i ? [{ name: `ramp_to_step_${i + 1}`, from: i * 10, to: (i + 1) * 10 }] : []), { name: `step_${i + 1}`, to: (i + 1) * 10, ms: m }]);
  const say = (d: ReportData) => customerStatement(d).replaceAll("\n", " ");
  const over = (...phases: string[]) => ({ start_phase: phases[0], end_phase: phases.at(-1), phases_spanned: phases, phases });

  it("stress: names the first slow level and the last one that was fine", () => {
    const d = phased("stress", steps(five(400), five(420), five(1900), five(2500)));
    expect(say(d)).toBe("The customers first got clearly slower at Step 3 (30/min): Save Order took 1.9 s, without load 0.4 s. The extra time went mainly to the app API (+1.5 s). The last level that was fine is Step 2 (20/min). Save Order in Step 3 (30/min): median of 5 journeys, slowest 1.9 s; without load: median of 3 journeys. The agreed limits were still met.");
    expect(phaseResults(d).filter((r) => r.state !== "unknown").map((r) => r.state)).toEqual(["fine", "fine", "slower", "slower"]);
    expect(say(phased("stress", steps(five(1900), five(1900))))).toMatch(/first got clearly slower at Step 1.*no lower level was tested/i);
    expect(say(phased("stress", steps(five(400), five(410))))).toContain("No clear slowdown for the customers up to Step 2 (20/min), and nobody got stuck");
  });
  it("stress: a customer who cannot finish is a FAIL and is named with its level, also in a ramp or across two levels", () => {
    const ps = steps(five(400), five(400), five(400));
    ps[4].stuck = [STUCK];
    const d = phased("stress", ps);
    expect(d.verdict_proposal.verdict).toBe("FAIL");
    expect(say(d)).toMatch(/^The customers first could not finish at Step 3 \(30\/min\): 1 of 6 customers could not finish: Save Order did not show its result within 30 s\. Cause not established\. The last level that was fine is Step 2 \(20\/min\)/);
    // It began at step 2 and ran into step 3: step 2 cannot be called fine then.
    const across = phased("stress", steps(five(400), five(400), five(400)), { extra: [98, 99].map((k) => obs(k, [{ ...STUCK, ...over("step_2", "ramp_to_step_3", "step_3") }])) });
    expect(say(across)).toMatch(/first could not finish between Step 2 \(20\/min\) and Step 3 \(30\/min\): 2 of 12 customers.*last level that was fine is Step 1/);
    expect(phaseResults(across).map((r) => r.state)).toEqual(["fine", "unknown", "unknown", "unknown", "unknown"]);
    const later = steps(five(400), five(1900), five(400));
    later[4].stuck = [STUCK];
    expect(say(phased("stress", later))).toMatch(/first got clearly slower at Step 2.*At Step 3|first got clearly slower at Step 2.*at Step 3 \(30\/min\) 1 of 6 customers could not finish/);
    // The load was missed there. A customer who could not finish still means FAIL.
    const missed = steps(five(400), five(400));
    Object.assign(missed[2], { stuck: [STUCK], x: { reached: false, achieved_percent: 70 } });
    expect(phased("stress", missed).verdict_proposal.verdict).toBe("FAIL");
    expect(say(phased("stress", missed))).toContain("The planned load was not reached there (70%)");
  });
  it("a phase with one unreliable time: only a step that can have been slower keeps it from being called fine", () => {
    const with1 = (ms: number, where: "load" | "base") => { const d = phased("stress", steps(five(ms), five(ms)), { base: [ms, ms, ms] }); (where === "load" ? d.observations.list[5] : d.baseline!.list[0]).steps![0].tab_visible = false; return d; };
    expect(phaseResults(with1(20, "load")).filter((r) => r.state === "fine").map((r) => r.phase.name)).toEqual(["step_1", "step_2"]);
    expect(phaseResults(with1(20, "base")).filter((r) => r.state === "fine")).toHaveLength(2);
    expect(say(with1(400, "load"))).toMatch(/up to Step 1.*Step 2 \(20\/min\) was not judged: only 4 reliable times of Save Order in it and 3 without load, 5 and 3 are needed/);
    expect(phaseResults(with1(400, "base")).filter((r) => r.state === "fine")).toHaveLength(0);
    const slower = phased("stress", steps(five(400), five(1900)));
    slower.observations.list[5].steps![0].tab_visible = false;
    expect(phaseResults(slower).at(-1)).toMatchObject({ state: "unknown" });
    expect(say(slower)).toContain("Save Order looked slower, which could be chance");
  });
  it("stress: what is not known is said, and never called fine", () => {
    const few = phased("stress", steps(five(400), [400, 400, 400, 400], five(1900)));
    expect(say(few)).toMatch(/at Step 3.*last level that was fine is Step 1 \(10\/min\).*Step 2 \(20\/min\) was not judged: only 4 good browser journeys in it, 5 are needed/);
    const chance = phased("stress", steps(five(400), [1900, 1900, 1900, 1900]));
    expect(say(chance)).toMatch(/No clear slowdown for the customers up to Step 1.*Step 2.*not judged: only 4 good.*Save Order looked slower, which could be chance/);
    expect(say(phased("stress", steps(five(400), five(1900), five(400))))).toContain("Step 3 (30/min) was fine again, so it does not follow the load alone");
    expect(say(phased("stress", steps(five(400), five(1900)), { base: [400, 400] }))).toMatch(/not known at which load level.*fewer than 3 good journeys without load/);
    expect(say(phased("stress", steps(five(400), five(400)), { base: [] }))).toMatch(/not known at which load level.*no time without load to compare with/);
    const missed = steps(five(400), five(400));
    missed[2].x = { reached: false, achieved_percent: 70 };
    expect(say(phased("stress", missed))).toMatch(/up to Step 1.*planned load was not reached \(70%\)/);
    const cut = steps(five(400), five(400));
    cut[2].x = { interrupted: true };
    expect(say(phased("stress", cut))).toMatch(/up to Step 1.*cut off in it/);
    // A step whose time is only a range in one phase, but exact in another, hides what happened there.
    const range = phased("stress", steps(five(400), []), { extra: [1, 2, 3, 4, 5].map((k) => obs(50 + k, [st("save_order", 0, { duration_ms: null, duration_range_ms: [100, 9000], t_end_source: "late", start_phase: "step_2", end_phase: "step_2" })])) });
    expect(phaseResults(range).at(-1)!.state).toBe("unknown");
  });
  it("a step that ran in two phases gives no time to either; its journey is counted in both", () => {
    const cross = st("save_order", 9000, { start_phase: "step_1", end_phase: "ramp_to_step_2" });
    const d = phased("stress", steps(five(400), five(400)), { extra: [obs(99, [cross])] });
    const [one, ramp] = phaseResults(d);
    expect([one.journeys.length, one.finished, one.state, ramp.journeys.length]).toEqual([6, 6, "fine", 1]);
    expect(one.compared[0].load.samples).toBe(5);
  });
  const spike = (normal: P, peak: P, recovery: P): P[] => [{ ...normal, name: "normal", to: 10 }, { name: "ramp_up", from: 10, to: 60 }, { ...peak, name: "peak", to: 60 }, { name: "ramp_down", from: 60, to: 10 }, { ...recovery, name: "recovery", to: 10 }];
  const t = (ms?: number[], x: Partial<P> = {}): P => ({ name: "", to: 0, ms, ...x });
  it("spike: says what happened at the peak and whether it was normal again in recovery", () => {
    expect(say(phased("spike", spike(t(five(400)), t(five(1900)), t(five(410)))))).toMatch(/^At the peak, Peak \(60\/min\), the customers got clearly slower: Save Order took 1\.9 s.*In Recovery \(10\/min\) it was back to normal\./);
    expect(say(phased("spike", spike(t(five(400)), t(five(1900)), t(five(1500)))))).toContain("In Recovery (10/min) it was not back to normal: Save Order took 1.5 s");
    expect(say(phased("spike", spike(t(five(1500)), t(five(3000)), t(five(1510)))))).toContain("back to normal (as before the spike, though slower than without load)");
    expect(say(phased("spike", spike(t(five(400)), t(five(400)), t(five(400)))))).toMatch(/there was no clear slowdown for the customers\. In Recovery \(10\/min\) it was back to normal/);
    const stuck = phased("spike", spike(t(five(400)), t(five(400), { stuck: [STUCK] }), t([400, 400])));
    expect(stuck.verdict_proposal.verdict).toBe("FAIL");
    expect(say(stuck)).toMatch(/could not all finish: 1 of 6 customers could not finish.*It is not known whether it was back to normal in Recovery \(10\/min\): only 2 good browser journeys/);
    expect(say(phased("spike", spike(t(five(400)), t(five(400)), t(five(400), { stuck: [STUCK] }))))).toContain("it was not back to normal: 1 of 6 customers could not finish");
  });
  it("spike: normal again is said only when it is known", () => {
    const withPay = (name: string, ms: number, k: number, pay: number) => Array.from({ length: k }, (_, i) => obs(200 + i, [st("save_order", ms, { start_phase: name, end_phase: name }), st("pay", pay, { start_phase: name, end_phase: name })]));
    // Saving is as slow as before the spike, but too few customers paid in recovery to say anything about it.
    const pay = phased("spike", spike(t(), t(five(400)), t([1500])), { extra: [...withPay("normal", 1500, 5, 300), ...withPay("recovery", 1510, 4, 3000)] }) as any;
    for (const o of pay.baseline.list) o.steps.push(st("pay", 300));
    expect(say(pay)).toMatch(/not known whether it was back to normal in Recovery \(10\/min\): only 4 good/);
    const missed = spike(t(five(1500)), t(five(3000)), t(five(1510), { x: { reached: false, achieved_percent: 40 } }));
    expect(say(phased("spike", missed))).toMatch(/not known whether it was back to normal.*planned load was not reached \(40%\)/);
    expect(say(phased("spike", spike(t(five(1500), { stuck: [STUCK] }), t(five(3000)), t(five(1510)))))).toContain("how it was before the spike is not known");
    const crossing = say(phased("spike", spike(t(five(400)), t(five(400)), t(five(400))), { extra: [obs(99, [{ ...STUCK, ...over("peak", "ramp_down", "recovery") }])] }));
    expect(crossing).toMatch(/^Between Peak \(60\/min\) and Recovery \(10\/min\), 1 of 11 customers could not finish.*not known whether it was back to normal/);
    expect(crossing.match(/could not finish/g)).toHaveLength(1);
  });
  it("says that nobody got stuck only when that is true, and names a step it could not compare", () => {
    const busyStuck = (i: number) => { const ps = steps(five(400), five(400), five(400)); Object.assign(ps[i], { cpu: 92, stuck: [STUCK] }); return say(phased("stress", ps)); };
    for (const i of [2, 3]) { expect(busyStuck(i)).not.toContain("nobody got stuck"); expect(busyStuck(i)).toContain("1 customer did not get a result in time"); }
    expect(say(phased("stress", steps(five(400), five(400)), { extra: [obs(99, [{ ...STUCK, start_phase: "after_test", end_phase: "after_test" }])] }))).not.toContain("nobody got stuck");
    const range = (name: string) => [1, 2, 3, 4, 5].map((k) => obs(50 + k, [st("pay", 0, { duration_ms: null, duration_range_ms: [100, 9000], t_end_source: "late", start_phase: name, end_phase: name })]));
    const d = phased("stress", steps(five(400), five(400)), { extra: [...range("step_1"), ...range("step_2")] }) as any;
    for (const o of d.baseline.list) o.steps.push(st("pay", 300));
    expect(say(d)).toContain("Pay could not be compared, because its exact time is not known");
    // The same step, but even its longest time is short: only for technical.html.
    for (const o of d.observations.list) for (const s of o.steps) if (s.id === "pay") s.duration_range_ms = [290, 400];
    expect(say(d)).not.toContain("Pay");
    expect(statement(d).left_out).toMatch(/^Pay could not be compared.*That hides nothing/);
  });
  it("a level where an agreed limit broke is never the last level that was fine", () => {
    const ps = steps(five(400), five(400), five(1900));
    ps[2].x = { business_failed: 20 };
    const d = phased("stress", ps);
    expect(d.verdict_proposal.verdict).toBe("FAIL");
    expect(say(d)).toMatch(/slower at Step 3 .*last level that was fine is Step 1 \(10\/min\).*Agreed limits were broken in Step 2 \(20\/min\)/);
  });
  it("custom and mixed: name the phase with the clearest problem", () => {
    const ps: P[] = [{ name: "hold", to: 30, ms: five(1000) }, { name: "hold_2", to: 50, ms: five(2000) }, { name: "calm", to: 10, ms: five(400) }];
    expect(say(phased("custom", ps))).toMatch(/^The clearest problem was in Hold 2 \(50\/min\): Save Order took 2 s.*Also slower in Hold \(30\/min\)/);
    ps[0].stuck = [STUCK];
    expect(say(phased("custom", ps))).toMatch(/^The clearest problem was in Hold \(30\/min\): 1 of 6 customers could not finish.*Also slower in Hold 2/);
    expect(say(phased("custom", [{ name: "low", to: 10, ms: five(400) }, { name: "high", to: 60, ms: five(400) }], { extra: [obs(99, [{ ...STUCK, ...over("low", "high") }])] }))).toMatch(/^The clearest problem was between Low \(10\/min\) and High \(60\/min\): 1 of 11 customers could not finish/);
    // Stuck in a step that ran in both phases: told once, not also as a customer of the first phase.
    const both = say(phased("custom", [{ name: "low", to: 10, ms: five(400), stuck: [STUCK] }, { name: "high", to: 60, ms: five(400) }], { extra: [obs(99, [{ ...STUCK, ...over("low", "high") }])] }));
    expect(both).toMatch(/^The clearest problem was in Low \(10\/min\): 1 of 6 customers could not finish.*Between Low \(10\/min\) and High \(60\/min\) 1 of 11 customers could not finish/);
    expect(say(phased("mixed", [{ name: "warmup", from: 0, to: 40 }, { name: "steady", to: 40, ms: five(400) }]))).toBe("No clear slowdown for the customers in Steady (40/min), and nobody got stuck.");
  });
  it("a phase where the computer was too busy is not judged; an error of the app there still counts", () => {
    const ps = steps(five(400), five(1900), five(400));
    ps[2].cpu = 92;
    const d = phased("stress", ps);
    expect(say(d)).toMatch(/up to Step 3.*Step 2 \(20\/min\) was not judged: the load machine was too busy in Step 2 \(CPU 92% on average\)/);
    expect(baselineGroups(d).map((g) => g.rows[0].diff_ms)).toEqual([0, null, 0]);
    expect(phaseRows(d, false)[1][5]).toContain("not reliable");
    // Only too late: maybe the machine. Too late in another phase, or an error of the server: the app.
    const v = (stuck: S, phase: number) => { const q = steps(five(400), five(400), five(400)); q[2].cpu = 92; q[phase].stuck = [stuck]; return phased("stress", q).verdict_proposal; };
    expect(v(STUCK, 2).verdict).toBe("INCONCLUSIVE");
    expect(v(STUCK, 4).verdict).toBe("FAIL");
    expect(v({ ...STUCK, http_error: 500 }, 2).verdict).toBe("FAIL");
  });
  it("too busy: a response time over its limit in that phase alone is INCONCLUSIVE, failed answers are FAIL", () => {
    const v = (x: S, cpu: number, thresholds: S[] = [{ ok: false, metric: "http_req_duration{kind:measured}", rule: "p(95)<800", actual: "900ms" }]) => {
      const ps = steps(five(400), five(400));
      Object.assign(ps[2], { cpu, x });
      const d = phased("stress", ps) as any;
      d.thresholds = thresholds;
      return proposeVerdict(d);
    };
    expect(v({ p95_ms: 900 }, 30).verdict).toBe("FAIL");
    expect(v({ p95_ms: 900 }, 92)).toMatchObject({ verdict: "INCONCLUSIVE", reasons: expect.arrayContaining([expect.stringContaining("a response time limit was broken, but the load machine was too busy"), expect.stringContaining("nothing is known from step_2 (20/min) on")]) });
    expect(v({ p95_ms: 900, business_failed: 20 }, 92).verdict).toBe("FAIL");
    expect(v({}, 92, [{ ok: false, metric: "http_req_failed", rule: "rate<0.01", actual: "5%" }]).verdict).toBe("FAIL");
    expect(v({}, 92, [{ ok: true, metric: "http_req_duration", rule: "p(95)<800", actual: "1ms" }]).verdict).toBe("PASS");
  });
  it("report: one row per held phase in the summary, all phases and all steps in the technical report", () => {
    const ps = steps(...Array.from({ length: 10 }, () => five(400)));
    const d = Object.assign(phased("stress", ps), { journey: "bu", environment: "e", base_url: "", load_model: "x", per_journey: [], timeseries: [], overall: { iterations: 1, business_success_rate: 1, http_error_rate: 0, p95_ms: 1, p99_ms: 1, avg_ms: 1 }, duration_s: 60, t0: null });
    Object.assign(d.load, { dropped_total: 0 });
    d.thresholds = [];
    expect(phaseRows(d, false)).toHaveLength(10);
    expect(phaseRows(d, true)).toHaveLength(19);
    expect(phaseRows(d, false)[0]).toEqual(["Step 1", "10/min", "5", "5", "0", "Save Order 0.4 s (slowest 0.4 s, 5 journeys)", "Save Order +0 s", "30% (up to 99%)", "fine"]);
    const html = renderSummaryHtml(d), tech = renderTechnicalHtml(d), md = renderMarkdown(d);
    expect(html).not.toContain("Ramp To Step");
    // One missing journey in a very short ramp is allowed: said in words, never "80%" with "Pass" against a goal of 90%.
    const delivered = (x: S) => { const e = structuredClone(d) as any; e.profile = { load_tolerance: { min_achieved_percent: 90 } }; Object.assign(e.load.phases[1], x); e.load.reached_all = e.load.phases.every((p: any) => p.reached); const h = renderSummaryHtml(e); return [/Planned load actually delivered.*?<\/tr>/.exec(h)![0], h] as const; };
    const [line, page] = delivered({ started: 4, expected: 4.9, achieved_percent: 80, reached: true });
    expect(line).toMatch(/At least 90%<.*>100%; Ramp To Step 2: 4 of about 5 journeys\. This is allowed: in a very short phase one journey may be missing<.*✔ Pass/);
    expect(page).not.toMatch(/>\s*80%/);
    expect(page).toContain("warmup and Ramp To Step 2 not counted");
    expect(delivered({ started: 3, expected: 5, achieved_percent: 60, reached: false })[0]).toMatch(/>60%<.*✘ Not reached/);
    expect(html).toContain("All steps of all phases are in technical.html");
    for (const x of [tech, md]) { expect(x).toContain("Ramp To Step 2"); expect(x).toMatch(/Steps in (Step 10|step_10)/); }
  });
});

it.skipIf(!k6Available().ok)("k6.json and summary.json, which k6 writes itself, hold no token of a request, an answer or an error", async () => {
  const t = { query: "FAKEq7Qx91mZt", header: "FAKEh4Hw82nYt", body: "FAKEb5Bv73pXt", error: "FAKEe6Ec64rWt" };
  const asked: string[] = [];
  const web = createServer((q, r) => { asked.push(`${q.url} ${q.headers.authorization}`); r.writeHead(500).end(JSON.stringify({ access_token: t.body, error: `token ${t.error} was refused` })); });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  const dir = tempDir("perf-raw-");
  mkdirSync(join(dir, "j"));
  const lib = JSON.stringify(`file:///${resolve("lib/perf.js").replace(/\\/g, "/").replace(/^\//, "")}`), script = join(dir, "j", "k6.js");
  writeFileSync(script, `import { defineJourney, perfOptions } from ${lib};
export { setup, handleSummary } from ${lib};
export const options = perfOptions();
export const journey = defineJourney((j) => {
  const a = j.request('GET', '/api/items?token=${t.query}#${t.query}', null, { step: 'get', headers: { Authorization: 'Bearer ${t.header}' } });
  j.expect('answered', a.status === 200, a.body);
  throw new Error(a.json('error'));
});`);
  try {
    const env = Environment.parse({ name: "e", type: "test", base_url: `http://127.0.0.1:${(web.address() as AddressInfo).port}`, max_journeys_per_minute: 1 });
    const c = startK6({ script, options: smokeOptions("x", "j"), env, runDir: dir, mode: "smoke", runId: "x" }, () => {});
    await new Promise((r) => c.on("close", r));
  } finally {
    web.closeAllConnections();
    web.close();
  }
  expect(asked).toEqual([`/api/items?token=${t.query} Bearer ${t.header}`]);
  const raw = readFileSync(join(dir, "k6.json"), "utf8");
  expect(raw).toContain('"name":"GET /api/items"');
  for (const text of [raw, readFileSync(join(dir, "summary.json"), "utf8")]) expect(Object.values(t).filter((x) => text.includes(x))).toEqual([]);
}, PROCESS_MS);

// ---- every form control, in a real page (test/fixtures/controls.html) with a real k6 browser ---------------
// Claude in Chrome runs the same page script, but only a person can start it: open the page there to try it.
it.runIf(process.env.PERF_NEEDS_K6)("k6 is installed where the real browser tests must run", () => expect(k6Available().ok).toBe(true));
const T = (id: string, action: string, selector: string, more: object, expected: string) => ({ id, action, selector, ...more, ...(expected.startsWith("#") ? { expect_selector: expected } : { expect_text: expected }) });
const WORKS = [
  T("text", "type", "#text", { value: "abc" }, "[text=abc]"),
  T("number", "type", "#number", { value: "12.5" }, "[number=12.5]"),
  T("email", "type", "#email", { value: "a@b.co" }, "[email=a@b.co]"),
  T("password", "type", "#password", { value: "pw1" }, "[password=pw1]"),
  T("textarea", "type", "#textarea", { value: "abc" }, "[textarea=abc]"),
  T("date", "type", "#date", { value: "2027-01-15" }, "[date=2027-01-15]"),
  T("time", "type", "#time", { value: "09:30" }, "[time=09:30]"),
  T("select", "select", "#select", { text: "Toys" }, "[select=c2]"),
  T("select_loading", "select", "#late", { text: "Rome" }, "[late=r]"),
  T("checkbox", "check", "#checkbox", {}, "[checkbox=true]"),
  T("checkbox_ticked", "check", "#ticked", {}, "#ticked:checked"),
  T("checkbox_untick", "check", "#ticked", { checked: false }, "[ticked=false]"),
  T("radio", "check", "#radio_b", {}, "[radio=b]"),
  T("radio_click", "click", "#radio_a", {}, "[radio=a]"),
  T("dropdown_open", "click", "#custom", {}, "Green"),
  T("dropdown_pick", "click", "[role=option]", { text: "Green" }, "[custom=Green]"),
  T("search_text", "type", "#search", { value: "kite" }, "#search"),
  T("search_enter", "press_enter", "#search", {}, "[search=kite]"),
  T("key_text", "type", "#key_search", { value: "kite" }, "#key_search"),
  T("key_enter", "press_enter", "#key_search", {}, "[key_search=kite]"),
  T("page_text", "type", "#page_search", { value: "kite" }, "#page_search"),
  T("page_enter", "press_enter", "#page_search", { navigates: true }, "[page_search=kite]"),
];
const FAILS: [ReturnType<typeof T>, string][] = [
  [T("date_form", "type", "#date", { value: "15/01/2027" }, "#date"), '#date did not take "15/01/2027": a date box needs YYYY-MM-DD'],
  [T("time_form", "type", "#time", { value: "9.30" }, "#time"), '#time did not take "9.30": a time box needs HH:MM'],
  [T("option", "select", "#select", { text: "Car" }, "#select"), '"Car" is not in #select. It has: Choose..., Books, Toys, Sold out'],
  [T("option_off", "select", "#select", { text: "Sold out" }, "#select"), '"Sold out" cannot be chosen in #select: it is disabled'],
  [T("put_back", "select", "#stubborn", { text: "Red" }, "#stubborn"), '#stubborn did not keep "Red": it shows "Choose..."'],
  [T("refused", "check", "#locked", {}, "#locked"), "#locked did not stay ticked"],
  [T("type_box", "type", "#checkbox", { value: "on" }, "#checkbox"), "#checkbox is a checkbox or radio button: use action check"],
  [T("multi", "select", "#multi", { text: "Red" }, "#multi"), "#multi is a multi-select box, which is not supported"],
  [T("file", "type", "#file", { value: "a.txt" }, "#file"), "file upload is not supported: #file"],
  [T("iframe", "type", "#in_frame", { value: "abc" }, "h1"), "#in_frame is inside an iframe, which is not supported"],
  [T("shadow", "type", "#in_shadow", { value: "abc" }, "h1"), "#in_shadow is inside a shadow root, which is not supported"],
];
describe.skipIf(!k6Available().ok)("form controls in a real k6 browser", () => {
  const CONTROLS_S = 90;
  const run = async (plans: (base: string) => object[], serve?: Parameters<typeof createServer>[1]): Promise<any[]> => {
    const web = createServer(serve ?? ((_, r) => r.writeHead(200, { "content-type": "text/html" }).end(readFileSync("test/fixtures/controls.html"))));
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    const dir = tempDir("perf-controls-");
    try {
      const file = join(dir, "plans.json").replace(/\\/g, "/");
      writeFileSync(file, JSON.stringify(plans(`http://127.0.0.1:${(web.address() as AddressInfo).port}`)));
      const k6 = spawn("k6", ["run", "--quiet", "--log-format=raw", "--address", `127.0.0.1:${await freePort()}`, "-e", `PLANS=${file}`, "test/fixtures/controls.k6.js"], { env: browserEnv(process.env, dir) });
      let log = "";
      k6.stdout.on("data", (d) => (log += d));
      k6.stderr.on("data", (d) => (log += d));
      await new Promise((r) => k6.once("close", r));
      const recs = log.split("\n").filter((l) => l.startsWith("RECORD ")).map((l) => JSON.parse(l.slice(7)));
      if (!recs.length) throw new Error(log.slice(0, 2000));
      return recs;
    } finally {
      web.closeAllConnections();
      web.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it("each supported control takes its value and the page notices", async () => {
    const recs = await run((base) => [controls(WORKS, base)]);
    expect(recs.filter((r) => r.id).map((r) => [r.id, r.result, r.error])).toEqual(WORKS.map((s) => [s.id, "ok", null]));
  }, CONTROLS_S * 1000);
  it("a step that waits in vain says what the server did, for fetch, XHR and a click that opens a page", async () => {
    const button = (id: string, js: string) => `<button id="${id}" onclick="${js}">${id}</button>`;
    const xhr = (url: string) => `const x = new XMLHttpRequest(); x.open('POST', '${url}'); x.send('{}')`;
    const page = `<h1>stuck</h1>${button("good", "fetch('/api/good?q=1').then((r) => r.json())")}${button("error", xhr("/api/bad/42"))}${button("hang", "fetch('/api/hang')")}${button("hang_xhr", xhr("/api/hang"))}${button("cut", "fetch('/api/cut')")}${button("twin", "fetch('/api/twin'); fetch('/api/twin')")}${button("reused", "const x = new XMLHttpRequest(); x.open('GET', '/api/good'); x.onloadend = () => { x.onloadend = null; x.open('GET', '/api/bad'); x.send(); }; x.send()")}${button("none", "")}${button("leave", "fetch('/api/bad', { method: 'PUT' }).then(() => { location.href = '/next'; })")}`;
    let twins = 0;
    const serve: Parameters<typeof createServer>[1] = (q, r) => {
      if (q.url!.startsWith("/api/hang") || (q.url === "/api/twin" && twins++)) return;
      if (q.url!.startsWith("/api/cut")) return void q.socket.destroy();
      if (q.url!.startsWith("/api/bad")) return void r.writeHead(503, { "content-type": "application/json" }).end("{}");
      if (q.url!.startsWith("/api/")) return void r.writeHead(200, { "content-type": "application/json" }).end("{}");
      r.writeHead(200, { "content-type": "text/html" }).end(page);
    };
    const want: [string, string][] = [
      ["good", "GET /api/good answered with HTTP 200, but the page did not show the result"],
      ["error", "POST /api/bad/:id answered with HTTP 503"],
      ["hang", "GET /api/hang never finished: there was no answer when the time was over"],
      ["hang_xhr", "POST /api/hang never finished: there was no answer when the time was over"],
      ["cut", "GET /api/cut ended without an answer the page could read (connection failed, cancelled or blocked by the browser)"],
      ["twin", "2 API calls ran and it is not clear which one matters: the last, GET /api/twin, never finished: there was no answer when the time was over"],
      ["reused", "2 API calls ran and it is not clear which one matters: the last, GET /api/bad, answered with HTTP 503"],
      ["none", "no API call was seen in this step"],
      ["leave", "PUT /api/bad answered with HTTP 503; whether another call was still open is not known"],
    ];
    const recs = await run((base) => want.map(([id]) => controls([{ ...T(id, "click", `#${id}`, id === "leave" ? { navigates: true } : {}, "never there"), max_wait: "2s" }], base)), serve);
    expect(recs.filter((r) => r.id).map((r) => [r.id, r.result, serverText(r.server)])).toEqual(want.map(([id, t]) => [id, "timeout", t]));
  }, CONTROLS_S * 1000);
  it("a short pause in drawing is no background tab, a page that draws once a second is", async () => {
    const page = (js: string) => `<h1>frames</h1><button id="go" onclick="document.querySelector('h1').textContent = 'done'">go</button><script>const real = requestAnimationFrame.bind(window), from = performance.now(); ${js}</script>`;
    const serve: Parameters<typeof createServer>[1] = (q, r) => void r.writeHead(200, { "content-type": "text/html" }).end(page(
      q.url!.startsWith("/pause") ? "let t0; requestAnimationFrame = (f) => { t0 ??= performance.now(); return performance.now() - t0 > 700 ? real(f) : 0; };" : q.url!.startsWith("/slow") ? "requestAnimationFrame = (f) => setTimeout(f, 1000);" : ""));
    const recs = await run((base) => ["/normal", "/pause", "/slow"].map((p) => controls([T("go", "click", "#go", {}, "done")], `${base}${p}`)), serve);
    expect(recs.filter((r) => r.id).map((r) => [r.result, r.tab_visible])).toEqual([["ok", true], ["ok", true], ["ok", false]]);
  }, CONTROLS_S * 1000);
  it("what does not work fails and says why", async () => {
    const recs = await run((base) => FAILS.map(([s]) => controls([s], base)));
    expect(recs.filter((r) => r.id).map((r) => [r.id, r.result, r.error])).toEqual(FAILS.map(([s, why]) => [s.id, "failed", why]));
  }, CONTROLS_S * 1000);
});
