import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { Profile, journeysOf, observedJourney } from "./schema/profile.js";
import { Environment } from "./schema/environment.js";
import { JourneyRecord, ChromeSteps } from "./schema/journey.js";
import { validateYamlFile, validateYamlText, formatErrors, type FriendlyError } from "./schema/load.js";
import { buildTimeline, defaultObservePhases, resolveObservePhases, type Timeline } from "./phases.js";
import { paths, readJson } from "./util/paths.js";
import { buildChromePlan, firstDataRow } from "./chrome/plan.js";
import { appHosts } from "./chrome/split.js";
import { leastMs, mostMs } from "./chrome/duration.js";
import { MIN_BASELINE, MIN_LOAD, isK6Browser, plannedJourneys, BASELINE_WAIT_S, PACE_S } from "./browser/pace.js";
import { browserLoginMissing } from "./browser/login.js";
import { readObservations } from "./chrome/observation.js";
import { estimateChromeTime, fitProblems, type ChromeTime } from "./chrome/fit.js";

export interface Bundle {
  profile: Profile;
  env: Environment;
  timeline: Timeline;
  observePhases: string[];
  warnings: string[];
  /** How long one Chrome journey takes, from the size of its plan. Not set when Chrome is off or the plan cannot be made. */
  chromeTime?: ChromeTime;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; report: string };

/** Validate a profile plus everything it references. Returns a printable report on failure. */
export function loadBundle(profileFile: string): Checked<Bundle> {
  const pr = validateYamlFile(profileFile, Profile);
  if (!pr.ok) return { ok: false, report: `Profile is not valid:\n${formatErrors(profileFile, pr.errors)}` };
  const profile = pr.value;
  const errs: string[] = [];
  const warnings: string[] = [];
  const bo = profile.browser_observation;

  const envFile = paths.environment(profile.environment);
  const er = validateYamlFile(envFile, Environment);
  if (!er.ok) return { ok: false, report: `Environment "${profile.environment}" is not valid:\n${formatErrors(envFile, er.errors)}` };
  const env = er.value;

  const timeline = buildTimeline(profile);
  // Browser users start one journey per minute each, on top of the load.
  const k6Browser = isK6Browser(profile);
  const extra = k6Browser ? bo.browser_users : 0;
  const plus = extra ? ` plus ${extra}/min from the browser users` : "";
  if (timeline.unit === "journeys_per_minute" && timeline.peak_rate + extra > env.max_journeys_per_minute) {
    errs.push(
      `peak rate ${timeline.peak_rate}/min${plus} exceeds environment cap max_journeys_per_minute=${env.max_journeys_per_minute} (${envFile}). Lower the profile or ask the environment owner to raise the cap.`,
    );
  }
  if (timeline.unit === "users") {
    // Closed model: estimate the journey rate from users and journey time, so the safety cap still applies.
    const est = estimatedPeakRate(profile, timeline);
    if (est + extra > env.max_journeys_per_minute) {
      errs.push(
        `${timeline.peak_rate} users x 60 / ${profile.virtual_users.expected_journey_seconds}s per journey = about ${est} journeys/min${plus}, above the environment cap max_journeys_per_minute=${env.max_journeys_per_minute} (${envFile}). Lower users, or set virtual_users.expected_journey_seconds to the real journey time.`,
      );
    }
    if (timeline.iterations)
      warnings.push(
        `iteration mode: the run ends as soon as ${timeline.iterations} journeys are done (at most ${timeline.total_s}s). If that is shorter than the settle time, Chrome does not observe anything.`,
      );
  }
  if (profile.test_type === "mixed" && bo.enabled && bo.journey && !journeysOf(profile).includes(bo.journey))
    errs.push(`browser_observation.journey "${bo.journey}" is not in mixed.journeys (${journeysOf(profile).join(", ")})`);
  if (profile.test_type !== "mixed" && bo.journey && bo.journey !== profile.journey)
    errs.push(`browser_observation.journey is only for mixed tests; remove it (Chrome follows "${profile.journey}")`);

  let observePhases: string[] = [];
  let chromeTime: ChromeTime | undefined;
  if (bo.enabled) {
    const requested = bo.observe_during ?? defaultObservePhases(timeline, profile.test_type);
    const r = resolveObservePhases(timeline, requested);
    if (r.unknown.length) {
      errs.push(
        `browser_observation.observe_during has unknown phase(s): ${r.unknown.join(", ")}. Valid: ${timeline.phases
          .map((p) => p.name)
          .join(", ")}${profile.test_type === "stress" ? ", first_step, last_step, all_steps" : ""}`,
      );
    }
    observePhases = r.phases;
    const cs = loadChromeSteps(observedJourney(profile));
    const n = bo.baseline_journeys;
    if (k6Browser) {
      if (profile.test_type !== "load" || timeline.iterations) errs.push("browser_observation.driver k6_browser works only in load tests with a duration so far; use claude_in_chrome here");
      else if (observePhases.join() !== "steady") errs.push("browser_observation.driver k6_browser observes the steady phase: set observe_during: [steady]");
      else {
        const missing = browserLoginMissing(observedJourney(profile));
        if (missing) warnings.push(missing);
        warnings.push(...browserUserPlan({ profile, timeline, observePhases }, cs.ok ? cs.value.steps.find((s) => s.commits)?.id : undefined));
      }
      if (bo.journeys_per_phase !== 1) errs.push("browser_observation.journeys_per_phase is not used with k6_browser: remove it, and set browser_users");
    }
    if (n && !k6Browser)
      warnings.push(
        `baseline: before the load, Chrome does the whole journey ${n === 1 ? "once" : `${n} times`} without load. ${
          cs.ok && !cs.value.steps.some((s) => s.commits) ? "No saved step is marked commits: true, so it should create no record" : "Each time creates one more real record"
        } (baseline_journeys: 0 turns it off).`,
      );
    if (!k6Browser) warnings.push(
      "Chrome tab: Claude cannot put its own tab in front. When its new tab opens, click that tab once so it is in front, then leave it alone until the journey is done. Keep the window open: not minimised and not covered. A step measured in a background tab is marked not reliable and gets no ratio; the verdict does not change.",
    );
    const rec = loadJourneyRecord(observedJourney(profile));
    try {
      // A run id of the usual length: only the size of the plan matters here.
      if (cs.ok && !k6Browser) chromeTime = estimateChromeTime(buildChromePlan(cs.value, env.base_url, bo.max_wait_for_result, bo.max_steps, { runId: "x".repeat(40), appHosts: appHosts(env), dataRow: rec.ok ? firstDataRow(rec.value.test_data.file) : {} }));
    } catch {
      // The plan itself reports what is wrong with it, when it is written.
    }
    if (chromeTime) warnings.push(...fitProblems({ profile, timeline, observePhases }, chromeTime).map((p) => `Chrome may not fit: ${p}, or it should not be observed.`));
  }

  for (const j of journeysOf(profile))
    if (!existsSync(paths.journeyK6(j))) errs.push(`journey script missing: ${paths.journeyK6(j)} (run journey preparation first)`);
  if (bo.enabled && !existsSync(paths.journeyChrome(observedJourney(profile))))
    errs.push(`Chrome steps missing: ${paths.journeyChrome(observedJourney(profile))}`);

  if (errs.length) return { ok: false, report: `Profile ${profileFile} has problems:\n  - ${errs.join("\n  - ")}` };
  return { ok: true, value: { profile, env, timeline, observePhases, warnings, chromeTime } };
}

/** The steps of the browser journey in the last validation; empty when there is none. */
function validatedSteps(journey: string) {
  const run = readJson<{ run_id: string }>(paths.journeyValidation(journey))?.run_id;
  return run ? (readObservations(run)[0]?.steps ?? []) : [];
}

/** Between two steps the script looks whether the page is drawn. */
const BETWEEN_STEPS_MS = 500;
/** Browser journeys during load, for the plan. Before the baseline has measured a journey, the last validation says how long one takes. */
export function expectedJourneys(b: Pick<Bundle, "profile" | "timeline" | "observePhases">): number {
  const steps = validatedSteps(observedJourney(b.profile));
  const ms = steps.reduce((n, s) => n + (Number.isFinite(mostMs(s)) ? mostMs(s) : leastMs(s)) + BETWEEN_STEPS_MS, 0);
  return steps.length ? plannedJourneys(b, ms / 1000) : plannedJourneys(b);
}

/** Third-party calls of one journey, as counted in its last validation; null when that was not recorded. */
function thirdPartyCalls(journey: string): number | null {
  const steps = validatedSteps(journey);
  const counted = steps.filter((s) => typeof s.third_party_calls === "number");
  return counted.length ? counted.reduce((a, s) => a + s.third_party_calls, 0) : null;
}

/** One printed plan line. What is normal for the browser users is a NOTE; only what needs attention is a WARN. */
export const planLine = (w: string): string => `${/^(browser users|first visits|baseline time|extra [\w -]+):/.test(w) ? "NOTE" : "WARN"}  ${w}`;

/** What the browser users add to the test, for the plan the human sees before "Start test". */
function browserUserPlan(b: Pick<Bundle, "profile" | "timeline" | "observePhases">, commits: string | undefined): string[] {
  const bo = b.profile.browser_observation;
  const load = expectedJourneys(b), base = bo.baseline_journeys, all = load + base;
  const visits = Math.min(base, bo.browser_users) + bo.browser_users;
  const calls = thirdPartyCalls(observedJourney(b.profile));
  const ofLoad = Math.round(b.timeline.phases.reduce((n, p) => n + ((p.rate_from + p.rate_to) / 2) * ((p.end_s - p.start_s) / 60), 0));
  return [
    `browser users: ${bo.browser_users} hidden Chrome${bo.browser_users === 1 ? "" : "s"} driven by k6, with a temporary profile (never your own Chrome). Each starts one journey per minute: about ${load} during the load${base ? `, after ${base} without load` : ""}. Nothing to click.`,
    `first visits: before the journeys without load and again before the load, each browser user ${commits ? `does the saved steps up to, but without, ${commits}` : "opens the start page"} once, signed in, and keeps its cache. That creates no record, is reported apart, and is over before the load starts. If one fails, no load is sent.`,
    ...(base ? [`baseline time: up to ${BASELINE_WAIT_S}s longer, because each browser user waits ${PACE_S}s from the start page of its first visit to its first journey without load, the same rhythm as during the load.`] : []),
    commits ? `extra records: about ${all} more real records (${base} without load + ${load} during it), on top of ${b.timeline.unit === "users" ? "the load" : `about ${ofLoad} from the load`} and 1 from the precheck.` : "extra records: no saved step is marked commits: true, so the browser users should create none.",
    calls === null ? `extra third-party calls: not known, the last validation did not count them. Every one of the about ${all} browser journeys calls the third-party services its steps use.` : `extra third-party calls: about ${calls * all} (${calls} per browser journey in the last validation), and up to ${calls * visits} more in the ${visits} first visits.`,
    `extra sign-ins: ${base ? `${Math.min(base, bo.browser_users)} before the load and ` : ""}${bo.browser_users} during it, one per browser user, again after 10 minutes. A refused sign-in is not tried again.`,
    ...(base < MIN_BASELINE || load < MIN_LOAD ? [`too few browser journeys to be sure of a slowdown: it needs at least ${MIN_BASELINE} without load (planned ${base}) and ${MIN_LOAD} during it (planned about ${load}). With fewer, the report says "could be chance".`] : []),
    ...(bo.browser_users > 3 ? ["more than 3 browser users can slow down the load machine and with it the measured times."] : []),
  ];
}

/** users x 60 / expected journey seconds: rough journeys per minute a closed-model test produces. */
export function estimatedPeakRate(p: Profile, tl: Timeline): number {
  return tl.unit === "users" ? Math.round((tl.peak_rate * 60) / p.virtual_users.expected_journey_seconds) : tl.peak_rate;
}

export function loadJourneyRecord(name: string): Checked<JourneyRecord> {
  const f = paths.journeyRecord(name);
  const r = validateYamlFile(f, JourneyRecord);
  return r.ok ? { ok: true, value: r.value } : { ok: false, report: `Journey record not valid:\n${formatErrors(f, r.errors)}` };
}

/** Parse YAML front matter from journeys/<name>/chrome.md */
export function loadChromeSteps(name: string): Checked<ChromeSteps> {
  const f = paths.journeyChrome(name);
  if (!existsSync(f)) return { ok: false, report: `missing ${f}` };
  const text = readFileSync(f, "utf8").replace(/\r\n/g, "\n");
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return { ok: false, report: `${f}: needs YAML front matter between --- lines` };
  const r = validateYamlText(m[1], ChromeSteps);
  if (!r.ok) return { ok: false, report: `Chrome steps not valid:\n${formatErrors(f, r.errors.map(offsetLine))}` };
  return { ok: true, value: r.value };
}
const offsetLine = (e: FriendlyError): FriendlyError => (e.line ? { ...e, line: e.line + 1 } : e);

/**
 * Checks on saved Chrome steps beyond the schema. Errors block; warnings point at patterns that broke real
 * validations (a vanished confirmation as final success, page-load timing on app route changes, a dry run that
 * would submit data).
 */
export function lintChromeSteps(cs: ChromeSteps, rec: JourneyRecord | null): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  try {
    buildChromePlan(cs, "https://lint.invalid", 30, 1000, { dataRow: rec ? firstDataRow(rec.test_data.file) : {}, runId: "lint" });
  } catch (e) {
    errors.push(String((e as Error).message ?? e));
  }
  const last = cs.steps[cs.steps.length - 1];
  if (cs.success.text) {
    const earlier = cs.steps.slice(0, -1).find((s) => s.expect_text === cs.success.text);
    if (earlier && last.expect_text !== cs.success.text)
      warnings.push(
        `success.text "${cs.success.text}" is what step ${earlier.id} waits for, but success is checked after the last step (${last.id}). A confirmation message may be gone by then; use what the last step shows.`,
      );
  }
  for (const s of cs.steps.filter((s) => s.navigates))
    warnings.push(`step ${s.id} has navigates: true. Use it only when the step loads a new document; single-page-app route changes must leave it false or the timing is wrong.`);
  const commits = cs.steps.filter((s) => s.commits);
  if (commits.length > 1) warnings.push(`steps ${commits.map((s) => s.id).join(", ")} all have commits: true; a dry run stops before the first one.`);
  const writes = (rec?.actions ?? []).filter((a) => a.kind === "measured").flatMap((a) => a.apis).filter((a) => a.method !== "GET" && a.method !== "HEAD" && a.method !== "OPTIONS");
  if (!commits.length && writes.length)
    warnings.push(
      `no Chrome step has commits: true, but the journey sends ${writes.map((a) => `${a.method} ${a.path}`).join(", ")}. Mark the step that creates data (e.g. Save) so a dry run stops before it.`,
    );
  return { errors, warnings };
}

/** Static checks on a k6 journey script: required exports and no forbidden patterns. */
export function lintK6Script(name: string): string[] {
  const f = paths.journeyK6(name);
  if (!existsSync(f)) return [`missing ${f}`];
  const src = readFileSync(f, "utf8");
  const problems: string[] = [];
  if (!/export\s+const\s+options\s*=\s*perfOptions\(\)/.test(src))
    problems.push("must declare `export const options = perfOptions();` (the runner owns load settings)");
  if (!/export\s+(const|function)\s+journey\b/.test(src)) problems.push("must export `journey` (the scenario exec function)");
  if (!/export\s*\{[^}]*\bsetup\b[^}]*\bhandleSummary\b[^}]*\}\s*from\s*['"]\.\.\/\.\.\/\.\.\/\.\.\/lib\/perf\.js['"]/.test(src))
    problems.push("must re-export `{ setup, handleSummary } from '../../../../lib/perf.js'`");
  if (/playwright/i.test(src)) problems.push("Playwright is not allowed");
  if (/\bscenarios\s*:/.test(src) || /\bexecutor\s*:/.test(src)) problems.push("must not define scenarios/executors (profiles + runner do that)");
  if (/\bsleep\s*\(/.test(src) && /retry|attempt/i.test(src)) problems.push("looks like a retry loop; retries are not allowed");
  return problems;
}

/** Patterns in a k6 script that are allowed but have caused harm. Never blocks a run. */
export function lintK6Warnings(name: string): string[] {
  const f = paths.journeyK6(name);
  if (!existsSync(f)) return [];
  const src = readFileSync(f, "utf8").replace(/(^|\s)\/\/.*$/gm, "$1");
  const logsIn = /(\bstep\s*:\s*['"]|\/)[\w-]*(log[_-]?in|sign[_-]?in|authenticate)\b/i.test(src);
  if (!logsIn) return [];
  if (/\.stopRun\s*\(/.test(src))
    return /\b401\b/.test(src) && !/\b400\b/.test(src) ? ["the k6 script stops at a refused login with 401 but not with 400: some servers refuse a wrong password with 400, and then every later journey logs in again and can lock the test account"] : [];
  return ["the k6 script logs in but never calls j.stopRun: when login is refused (400, 401, 403, 423, 429), every later journey logs in again and can lock the test account"];
}

export function loadYamlLoose(file: string): any {
  return parseYaml(readFileSync(file, "utf8"));
}
