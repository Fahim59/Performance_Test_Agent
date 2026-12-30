import { existsSync } from "node:fs";
import type { Bundle } from "./validate.js";
import { observedJourney, type Profile } from "./schema/profile.js";
import { precheckInputs, staleInputs } from "./precheck.js";
import { writeChromePlan } from "./chrome/write.js";
import type { ChromePlan } from "./chrome/plan.js";
import { fitProblems, type ChromeTime } from "./chrome/fit.js";
import { END_MARGIN_S, PACE_S, baselineStarts, everyPhase, isK6Browser, plannedJourneys } from "./browser/pace.js";
import { startBrowserUsers, type BrowserUsersResult } from "./browser/users.js";
import { readObservations, type AssembledObservation } from "./chrome/observation.js";
import { serverText } from "./chrome/split.js";
import { paths, readJson, writeJson, sha256File } from "./util/paths.js";

/**
 * The no-load baseline: the same Chrome journey, done after the precheck and before k6 starts, so the report can say
 * how much slower a step was during load. It has its own folder, runs/<id>-baseline/, and never counts as an
 * observation of the run: it cannot change the verdict.
 */
export interface BaselineMeta {
  run_id: string;
  /** Baseline journeys planned; all must be complete before `run` starts. */
  journeys: number;
  chrome_md: string | undefined;
  /** checked_at of the precheck it was made for. */
  precheck_at: string;
  prepared_at: string;
}

export const baselineId = (runId: string) => `${runId}-baseline`;
const metaFile = (id: string) => paths.runFile(id, "baseline.json");

/** Baseline journeys this profile needs; 0 when Chrome or the baseline is off. */
export function baselineJourneys(p: Profile): number {
  return p.browser_observation.enabled ? p.browser_observation.baseline_journeys : 0;
}

/** Why `id` may not be used as a run, or null. */
export function notARun(id: string): string | null {
  return existsSync(metaFile(id)) ? `${id} is a baseline without load, not a run: use ${id.replace(/-baseline$/, "")}` : null;
}

/** Why the precheck of this run id does not allow Chrome or load, or null. */
function precheckProblem(b: Bundle, profileFile: string, runId: string): string | null {
  const pc = readJson(paths.runFile(runId, "precheck.json"));
  if (!pc?.passed) return `run ${runId} has no passed precheck; run precheck first and use the run id it prints`;
  const stale = staleInputs(pc.inputs, precheckInputs(profileFile, b));
  return stale ? `precheck ${runId} ${stale}. Run precheck again and use the new run id` : null;
}

/** Write runs/<id>-baseline/ with the plan the run itself will use. Throws when a baseline may not be taken now. */
export function prepareBaseline(b: Bundle, profileFile: string, runId: string): ChromePlan {
  const journeys = baselineJourneys(b.profile);
  if (!journeys) throw new Error("this profile needs no baseline (Chrome is off or baseline_journeys is 0)");
  const problem = precheckProblem(b, profileFile, runId);
  if (problem) throw new Error(problem);
  if (existsSync(paths.runFile(runId, "events.jsonl"))) throw new Error(`run ${runId} already started: a baseline must be taken before the load`);
  const id = baselineId(runId);
  if (existsSync(metaFile(id))) throw new Error(`${id} already exists and is not repeated. To take a new baseline, run precheck again and use the new run id`);
  const bo = b.profile.browser_observation;
  const plan = writeChromePlan(observedJourney(b.profile), b.env, runId, bo.max_wait_for_result, bo.max_steps, "observe", id);
  writeJson(metaFile(id), {
    run_id: runId,
    journeys,
    chrome_md: sha256File(paths.journeyChrome(observedJourney(b.profile))),
    precheck_at: readJson(paths.runFile(runId, "precheck.json")).checked_at,
    prepared_at: new Date().toISOString(),
  } satisfies BaselineMeta);
  return plan;
}

export interface Baseline {
  meta: BaselineMeta | null;
  list: AssembledObservation[];
  /** It does not belong to this run, so its times must not be used at all. */
  invalid: string | null;
  /** Its times are real, but not every journey reached the end. */
  incomplete: string | null;
}

/** The baseline of a run, checked against the precheck that allowed the run. */
export function readBaseline(runId: string): Baseline {
  const id = baselineId(runId);
  const meta = readJson<BaselineMeta>(metaFile(id)) ?? null;
  const none = { meta, list: [], incomplete: null };
  if (!meta) return { ...none, invalid: "no baseline was taken" };
  const pc = readJson(paths.runFile(runId, "precheck.json"));
  if (meta.run_id !== runId) return { ...none, invalid: `the baseline belongs to ${meta.run_id}` };
  if (!pc || meta.precheck_at !== pc.checked_at) return { ...none, invalid: "the baseline was not taken after the last precheck" };
  if (!meta.chrome_md || !Object.entries(pc.inputs ?? {}).some(([f, hash]) => f.endsWith("/chrome.md") && hash === meta.chrome_md))
    return { ...none, invalid: "the baseline used another version of chrome.md" };
  const list = readObservations(id);
  const good = list.filter((o) => o.status === "complete" && o.success_condition_met).length;
  const bad = list.find((o) => o.status !== "complete" || !o.success_condition_met);
  const fact = bad?.steps.map((s) => serverText(s.server)).find((t) => t);
  const incomplete = good >= meta.journeys && !bad ? null : `${good} of ${meta.journeys} baseline journeys complete${bad ? ` (${bad.obs_id}: ${bad.error ?? "the expected result did not appear"}${fact ? `; ${fact}` : ""})` : ""}`;
  return { meta, list, invalid: null, incomplete };
}

/** How long the Chrome journeys of a complete baseline really took. The slowest one counts. */
export function baselineTime({ meta, list, invalid, incomplete }: Baseline): ChromeTime | undefined {
  const times = list.map((o) => ({ from: o.started_at_ms!, to: o.ended_at_ms! })).sort((a, b) => a.from - b.from);
  if (!meta || invalid || incomplete || times.some((t) => !t.from || !t.to)) return undefined;
  // The first journey starts after the plan was written, each later one after the one before it.
  const setups = times.map((t, i) => t.from - (i ? times[i - 1].to : Date.parse(meta.prepared_at)));
  return { setup_s: Math.max(0, ...setups) / 1000, journey_s: Math.max(...times.map((t) => t.to - t.from)) / 1000, source: "baseline" };
}

/** The baseline of the k6 browser users: the same users, first visits, waits and steps as during load. Ends early on `stop`. */
export async function takeBaseline(b: Bundle, runId: string, command?: string[], visit_every_s?: number): Promise<BrowserUsersResult> {
  const bo = b.profile.browser_observation;
  const count = baselineJourneys(b.profile), n = Math.min(bo.browser_users, count);
  const users = await startBrowserUsers({ folder: baselineId(runId), journey: observedJourney(b.profile), env: b.env, users: n, phase: "baseline", visit_every_s: visit_every_s ?? PACE_S / n, max_s: Math.ceil(count / n) * PACE_S + 300, command });
  const timer = setInterval(() => existsSync(paths.runFile(runId, "STOP")) && users.stop("stopped by the human"), 500);
  void users.ready.then((problem) => (problem ? users.stop(problem) : users.go(baselineStarts(users.visits.map((v) => v.ready_at_ms ?? Date.now()), count, Date.now())))); // not one record for a baseline that cannot be used
  return users.done.finally(() => clearInterval(timer));
}

/** Length of one browser journey, as far as the baseline of this run has measured it. */
export const journeySeconds = (runId: string): number | undefined => baselineTime(readBaseline(runId))?.journey_s;

/** Why the Chrome journey would not end in time during load, or null. */
export function doesNotFit(b: Bundle, runId: string): string | null {
  if (isK6Browser(b.profile)) {
    const s = baselineJourneys(b.profile) ? journeySeconds(runId) : undefined;
    return plannedJourneys(b, s) ? null : `the ${everyPhase(b.profile) ? "test" : "observed phase"} is too short: not one browser journey${s ? ` of ${Math.round(s)}s` : ""} would end at least ${END_MARGIN_S}s before it does`;
  }
  const t = (baselineJourneys(b.profile) ? baselineTime(readBaseline(runId)) : undefined) ?? b.chromeTime;
  const problems = t ? fitProblems(b, t) : [];
  return problems.length ? problems.join("; ") : null;
}

/** Why `run` may not start, or null. */
export function runBlocked(b: Bundle, profileFile: string, runId: string, withoutBaseline: boolean, mayNotFit = false): string | null {
  const problem = precheckProblem(b, profileFile, runId);
  if (problem) return problem;
  const { invalid, incomplete } = baselineJourneys(b.profile) && !withoutBaseline ? readBaseline(runId) : { invalid: null, incomplete: null };
  if (!invalid && !incomplete) {
    const late = mayNotFit ? null : doesNotFit(b, runId);
    return late && `the Chrome journey does not fit into this test: ${late}. Show this to the human and ask. Only if the human says yes, start with --chrome-may-not-fit`;
  }
  return `run ${runId} has no usable baseline: ${invalid ?? incomplete}. Take one with "baseline", or, only if the human says yes, start with --without-baseline`;
}
