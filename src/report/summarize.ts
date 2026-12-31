import { readObservations } from "../chrome/observation.js";
import { readBaseline } from "../baseline.js";
import type { StepSplit } from "../chrome/split.js";
import { BACKGROUND, inBackground, leastMs, measuredText, measuredTime, stepRange, type MeasuredTime, type StepTime } from "../chrome/duration.js";
import { customerStatement } from "./statement.js";
import { hintsOf, readHintInput, type Hints } from "./hints.js";
import { browserGone, browserUserNotes, browserUsersOf, busyFor, busyInLoad, busyInPhase, busyPhases, onlyTooLate, stuckCustomers, type BrowserUsersData } from "./browser.js";
import { existsSync, readFileSync } from "node:fs";
import { paths, readJson, writeJson } from "../util/paths.js";
import { phaseAt, type Timeline } from "../phases.js";
import type { PhaseStats, Bucket, JourneyStats } from "../run/stats.js";
import { thresholdResults, isEvaluated, loadReached } from "../run/runner.js";

/** Errors from the browser tooling itself, not from the system under test. The observer marks them "tooling: ...". */
export const TOOLING = /^\s*tooling:|Detached while handling command|extension is not connected|browser_batch|No tab with id|Cannot access a chrome|debugger/i;

export type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE";

export interface ObservationStep extends StepSplit, StepTime {
  max_wait_ms?: number;
  /** k6 browser users only: the server answered with this error while the step waited for its result. */
  http_error?: number;
  /** Only when the result did not appear in time: what the page's API calls did meanwhile. Read by serverText(). */
  server?: unknown;
  id: string;
  kind: "setup" | "measured";
  started_at_ms: number;
  ended_at_ms: number;
  result: "ok" | "failed" | "timeout" | "not_run";
  expected?: string;
  error?: string | null;
  evidence?: string | null;
  start_phase?: string | null;
  end_phase?: string | null;
  /** Every load phase the step ran in, when there is more than one. */
  phases?: string[];
  /** Last step only: was the journey's final result there? */
  success?: boolean;
}

export interface Observation extends Partial<MeasuredTime> {
  obs_id: string;
  phase_requested: string;
  status: "complete" | "incomplete";
  started_at_ms: number;
  ended_at_ms: number;
  steps: ObservationStep[];
  success_condition_met: boolean;
  business_result?: unknown;
  error?: string | null;
  screenshot?: string | null;
  tool_calls?: number;
  phases_spanned?: string[];
  /** "app" when the page did not show the expected result; "tooling" when the browser tooling failed. */
  failure_cause?: "app" | "tooling" | null;
  /** The page looked for the final result and it was not there. */
  result_missing?: boolean;
  /** k6 browser users only. */
  user?: number;
  browser_gone?: boolean;
  downloaded_kb?: number;
}

export interface ReportData {
  run_id: string;
  /** Journey name, or the mix name for mixed tests (also the reports/<name>/ folder). */
  journey: string;
  test_type: string;
  /** How the load was set: journeys_per_minute (arrival rate) or users (virtual users). */
  unit: "journeys_per_minute" | "users";
  /** Plain-words description of the load model, e.g. "20 users, 500 journeys shared (k6 shared-iterations)". */
  load_model: string;
  /** Mixed tests: whole-run numbers per journey. Empty otherwise. */
  per_journey: JourneyStats[];
  observed_journey: string | null;
  environment: string;
  base_url: string;
  k6_exit_code: number | null;
  state: string;
  t0: string | null;
  duration_s: number;
  profile: any;
  load: {
    reached_all: boolean;
    /** Planned phases that never started because the run ended early. */
    not_run?: string[];
    phases: PhaseStats[];
    journeys_started: number;
    journeys_expected: number;
    dropped_total: number;
  };
  thresholds: { metric: string; rule: string; ok: boolean; actual: string }[];
  overall: { p95_ms: number | null; p99_ms: number | null; avg_ms: number | null; business_success_rate: number | null; http_error_rate: number | null; iterations: number | null };
  observations: {
    planned_phases: string[];
    total: number;
    complete: number;
    incomplete: number;
    skipped: { phase: string; reason: string; achieved_percent: number }[];
    browser_limit_s: number | null;
    worst_measured_s: number | null;
    list: Observation[];
  };
  /** The same journey without load, taken before the run. Kept apart from `observations`: the verdict never reads it. */
  baseline?: {
    taken_at: string | null;
    /** Why there is nothing to compare with; `list` is empty then. */
    problem: string | null;
    incomplete: string | null;
    list: Observation[];
  } | null;
  /** Only in runs with the k6 browser users. */
  browser_users?: BrowserUsersData;
  failed_samples: { check: string; count: number; example: unknown }[];
  k6_errors: string[];
  verdict_proposal: { verdict: Verdict; reasons: string[] };
  /** For the investigation, which must agree with it. The reports write it again, with the final verdict. */
  customer_statement?: string;
  /** "Where to look first". It only informs: the verdict never reads it. */
  hints?: Hints;
  timeseries: Bucket[];
}

export function summarize(runId: string): ReportData {
  const tl = readJson<Timeline & { observe_phases: string[] }>(paths.runFile(runId, "timeline.json"));
  const profile = readJson(paths.runFile(runId, "profile.resolved.json"));
  if (!tl || !profile) throw new Error(`run ${runId} has no timeline/profile; was it started with the runner?`);
  const meta = readJson(paths.runFile(runId, "run-meta.json")) ?? {};
  const summary = readJson(paths.runFile(runId, "summary.json"));
  const phases = readJson<PhaseStats[]>(paths.runFile(runId, "phases.json")) ?? [];
  const events = readEvents(runId);
  const t0: number | null = meta.t0_ms ?? null;
  const phaseOf = (ms: number) => {
    const t = (ms - t0!) / 1000;
    return t >= (meta.ended_early_s ?? Infinity) ? "after_test" : (phaseAt(tl, t)?.name ?? "after_test");
  };

  const m = summary?.metrics ?? {};
  const dur = m["http_req_duration{kind:measured}"]?.values ?? {};
  const thresholds = summary
    ? thresholdResults(summary).map((t) => ({ ...t, actual: actualFor(m[t.metric]?.values, t.rule) }))
    : [];

  // Observations: written by the chrome-observer subagent, one JSON file each.
  const list: Observation[] = [];
  {
    for (const o of readObservations(runId) as unknown as Observation[]) {
      for (const s of o.steps ?? []) {
        if (t0 && s.started_at_ms) s.start_phase = phaseOf(s.started_at_ms);
        if (t0 && s.ended_at_ms) s.end_phase = phaseOf(s.ended_at_ms);
        // Still running when the load ended: it also ran through every phase that was left.
        const ran = tl.phases.filter((p) => p.start_s < (meta.ended_early_s ?? Infinity)).map((p) => p.name);
        const from = ran.indexOf(s.start_phase ?? ""), to = s.end_phase === "after_test" ? ran.length - 1 : ran.indexOf(s.end_phase ?? "");
        if (from >= 0 && to > from) s.phases = ran.slice(from, to + 1);
      }
      o.phases_spanned = [...new Set((o.steps ?? []).flatMap((s) => [s.start_phase, ...(s.phases ?? []), s.end_phase]).filter(Boolean) as string[])];
      Object.assign(o, measuredTime(o.steps ?? []));
      judge(o);
      list.push(o);
    }
  }
  const skipped = events
    .filter((e) => e.event === "observation_skipped")
    .map((e) => ({ phase: e.phase, reason: e.reason, achieved_percent: e.achieved_percent }));
  const browserLimit = profile.thresholds?.browser_journey_max_seconds ?? null;
  const worst = list.filter(finished).reduce<number | null>((w, o) => Math.max(w ?? 0, (o.measured_ms ?? 0) / 1000), null);

  // Group failed k6 journey samples by check name for evidence.
  const samples = readJson<any[]>(paths.runFile(runId, "failed-samples.json")) ?? [];
  const groups = new Map<string, { check: string; count: number; example: unknown }>();
  for (const s of samples)
    for (const f of s.failures ?? []) {
      const g = groups.get(f.check) ?? { check: f.check, count: 0, example: f.evidence };
      g.count++;
      groups.set(f.check, g);
    }

  const browserUsers = browserUsersOf(runId, profile, list.length);
  // These journeys were planned for the whole test: they belong to where they ran.
  if (browserUsers?.phase_machines) for (const o of list) o.phase_requested = o.phases_spanned?.find((p) => p !== "after_test") ?? o.phase_requested;
  const data: ReportData = {
    run_id: runId,
    journey: profile.test_type === "mixed" ? profile.name : profile.journey,
    test_type: profile.test_type,
    unit: tl.unit ?? "journeys_per_minute",
    load_model: describeLoad(profile),
    per_journey: readJson<JourneyStats[]>(paths.runFile(runId, "journeys.json")) ?? [],
    observed_journey: profile.browser_observation?.enabled === false ? null : profile.test_type === "mixed" ? (profile.browser_observation?.journey ?? profile.mixed.journeys[0].journey) : profile.journey,
    environment: profile.environment,
    base_url: meta.base_url ?? "",
    k6_exit_code: meta.k6_exit_code ?? null,
    state: meta.state ?? "unknown",
    t0: t0 ? new Date(t0).toISOString() : null,
    duration_s: tl.total_s,
    profile,
    load: {
      reached_all: loadReached(phases, tl.phases.length),
      not_run: tl.phases.map((p) => p.name).filter((n) => !phases.some((p) => p.name === n)),
      phases,
      journeys_started: phases.reduce((a, p) => a + p.started, 0),
      journeys_expected: Math.round(phases.reduce((a, p) => a + p.expected, 0)),
      dropped_total: phases.reduce((a, p) => a + p.dropped, 0),
    },
    thresholds,
    overall: {
      p95_ms: num(dur["p(95)"]),
      p99_ms: num(dur["p(99)"]),
      avg_ms: num(dur.avg),
      business_success_rate: num(m.business_success?.values?.rate),
      http_error_rate: num(m.http_req_failed?.values?.rate),
      iterations: num(m.iterations?.values?.count),
    },
    observations: {
      planned_phases: tl.observe_phases ?? [],
      total: list.length,
      complete: list.filter(finished).length,
      incomplete: list.filter((o) => !finished(o)).length,
      skipped,
      browser_limit_s: browserLimit,
      worst_measured_s: worst === null ? null : Math.round(worst * 1000) / 1000,
      list,
    },
    baseline: baselineOf(runId, profile),
    ...(browserUsers ? { browser_users: browserUsers } : {}),
    failed_samples: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 5),
    k6_errors: events.filter((e) => e.event === "k6_error").map((e) => e.message).slice(0, 10),
    verdict_proposal: { verdict: "INCONCLUSIVE", reasons: [] },
    timeseries: readJson<Bucket[]>(paths.runFile(runId, "timeseries.json")) ?? [],
  };
  data.verdict_proposal = proposeVerdict(data);
  data.customer_statement = customerStatement(data);
  data.hints = hintsOf(data, readHintInput(runId));
  writeJson(paths.runFile(runId, "report-data.json"), data);
  return data;
}

/** Null when the run needed no baseline: Chrome or the baseline was off, or the run is older than baselines. */
function baselineOf(runId: string, profile: any): ReportData["baseline"] {
  const bo = profile.browser_observation;
  if (!bo?.enabled || !bo.baseline_journeys) return null;
  const b = readBaseline(runId);
  const list = b.list as unknown as Observation[];
  const start = list.map((o) => o.started_at_ms).filter((t) => typeof t === "number");
  const usable = !b.invalid && start.length > 0;
  return {
    taken_at: usable ? new Date(Math.min(...start)).toISOString() : null,
    problem: usable ? null : (b.invalid ?? b.incomplete),
    incomplete: b.incomplete,
    list: usable ? list : [],
  };
}

/** The load phases a step ran in, in order. */
export const phasesOf = (s: ObservationStep): string[] => s.phases ?? [...new Set([s.start_phase, s.end_phase])].filter((p): p is string => !!p && p !== "after_test");

export const NO_RESULT = "the expected final result did not appear";

/** Every step worked, but the page itself recorded that the journey's final result was not there. */
export function resultMissing(o: Pick<Observation, "status" | "success_condition_met" | "result_missing"> & { steps?: ObservationStep[] }): boolean {
  const last = o.steps?.at(-1);
  if (o.result_missing) return true;
  return last?.success !== undefined ? last.result === "ok" && !last.success : o.status === "complete" && o.success_condition_met === false;
}

/** The step where the customer got stuck, as the page recorded it. A browser tooling error says nothing about the app. */
export function stuckAt(o: Pick<Observation, "status" | "success_condition_met" | "result_missing"> & { steps?: ObservationStep[] }): ObservationStep | undefined {
  const bad = o.steps?.find((s) => s.result === "failed" || s.result === "timeout");
  if (bad) return TOOLING.test(bad.error ?? "") ? undefined : bad;
  return resultMissing(o) ? o.steps?.at(-1) : undefined;
}

/** The journey ran to its end and the page confirmed the result, so its time counts, also when the tool failed after that. */
export const finished = (o: Observation): boolean => o.status === "complete" || (o.failure_cause === "tooling" && o.success_condition_met && (o.steps ?? []).every((s) => s.result === "ok"));

/** The final result in words. After a tool error nobody looked, which is not the same as "not there". */
export const resultText = (o: Observation): "met" | "not met" | "could not be checked" => (o.success_condition_met ? "met" : o.failure_cause === "tooling" ? "could not be checked" : "not met");

/** Status, cause and error of one journey. What the page recorded about the app counts, also when the tool failed later. */
function judge(o: Observation): void {
  const stuck = stuckAt(o);
  if (!stuck && !resultMissing(o)) {
    // Nothing the page recorded says the app failed: the tool failed, or an output was lost on the way.
    o.failure_cause = o.status === "complete" ? null : "tooling";
    return;
  }
  o.result_missing = resultMissing(o) || undefined;
  const own = stuck && stuck.result !== "ok" ? (stuck.error ?? stuck.result) : NO_RESULT;
  o.error = o.error && TOOLING.test(o.error) ? `${own}; after that the browser tool failed too (${o.error})` : own;
  o.status = "incomplete";
  o.failure_cause = "app";
}

/**
 * Verdict shown in report banners. Starts from the runner's mechanical proposal; the investigation
 * (runs/<id>/analysis.md, first words under "### Verdict") may DOWNGRADE a mechanical PASS to FAIL or
 * INCONCLUSIVE. It can never turn FAIL or INCONCLUSIVE into PASS: such a line is ignored.
 */
export function finalVerdict(d: ReportData): { verdict: Verdict; mechanical: Verdict; downgraded: boolean; why: string } {
  const mechanical = d.verdict_proposal.verdict;
  const f = paths.runFile(d.run_id, "analysis.md");
  if (mechanical !== "PASS" || !existsSync(f)) return { verdict: mechanical, mechanical, downgraded: false, why: "" };
  const m = readFileSync(f, "utf8").match(/^#{2,4}\s*Verdict\s*\r?\n+\s*(?:\*\*)?(?:Proposed verdict:|Verdict:)?\s*(?:\*\*)?\s*(PASS|FAIL|INCONCLUSIVE)\b/im);
  const v = (m?.[1]?.toUpperCase() as Verdict | undefined) ?? mechanical;
  const para = readFileSync(f, "utf8").match(/^#{2,4}\s*Verdict\s*\r?\n+([\s\S]*?)(?:\r?\n\s*\r?\n|(?![\s\S]))/im)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  return { verdict: v, mechanical, downgraded: v !== mechanical, why: v !== mechanical ? para.slice(0, 500) : "" };
}

/** Success rate under the human's limit (used to colour the report cards). */
export function isBelowSuccessLimit(d: ReportData): boolean {
  const rate = d.overall.business_success_rate;
  return rate !== null && rate * 100 < (d.profile?.thresholds?.business_success_rate_percent ?? 100);
}

/**
 * Browser journeys that ran partly or fully outside their planned phase. The browser tooling is slow, which says
 * nothing about the system: it limits what the browser timing shows, it does not change the verdict.
 */
export function browserPhaseNotes(d: ReportData): string[] {
  if (d.browser_users) {
    const late = d.observations.list.filter((o) => finished(o) && o.phases_spanned?.some((p) => (d.browser_users!.phase_machines ? p === "after_test" : p !== o.phase_requested))).length;
    return late ? [`${late} browser journey${late === 1 ? "" : "s"} ended after the load; steps after it do not count as measured during load`] : [];
  }
  return d.observations.list
    .filter((o) => finished(o) && o.phase_requested && o.phases_spanned?.some((p) => p !== o.phase_requested))
    .map((o) => `browser not fully measured in ${o.phase_requested}: observation ${o.obs_id} ran in ${o.phases_spanned!.join(" and ")}`);
}

/**
 * Steps that succeeded but took longer than their own max wait. This happens on page loads: the script gets into the
 * page late and still finds the result. So it is a note, not a FAIL.
 */
export function browserSlowSteps(d: ReportData): string[] {
  return d.observations.list.flatMap((o) =>
    (o.steps ?? [])
      .filter((s) => s.result === "ok" && s.max_wait_ms && leastMs(s) > s.max_wait_ms)
      .map((s) => `browser step ${s.id} in ${o.obs_id} took ${stepRange(s) ? "at least " : ""}${Math.round(leastMs(s) / 100) / 10}s, over its ${s.max_wait_ms! / 1000}s max wait${inBackground(s) ? `; ${BACKGROUND}` : ""}`),
  );
}

/** Finished browser journeys that may or may not have kept the human's time limit: it lies inside their range, or the range has no known end. */
export function browserLimitUnsure(d: ReportData): Observation[] {
  const limit = d.observations.browser_limit_s;
  return limit === null ? [] : d.observations.list.filter((o) => finished(o) && (o.measured_ms ?? 0) / 1000 <= limit && (o.measured_max_ms === null || (o.measured_max_ms ?? 0) / 1000 > limit));
}

/** The whole browser journey ran before or after the load, so it shows nothing about the system under load. */
export function ranOutsideLoad(o: Pick<Observation, "phases_spanned">): boolean {
  return !!o.phases_spanned?.length && o.phases_spanned.every((p) => p === "after_test");
}

/** Where a stopped or failed run was cut off; null when every planned phase ran to its end. */
export function cutOffNote(d: ReportData): string | null {
  const cut = d.load.phases.find((p) => p.interrupted);
  const notRun = d.load.not_run ?? [];
  if (!cut && !notRun.length) return null;
  return [cut ? `the run was cut off during ${cut.name} (not evaluated)` : "the run ended early", notRun.length ? `never started: ${notRun.join(", ")}` : ""].filter(Boolean).join("; ");
}

/** One plain line saying why the banner is not a clean PASS; for PASS, only the browser coverage note (if any). */
export function verdictWhy(d: ReportData): string {
  const fv = finalVerdict(d);
  if (fv.verdict === "PASS") return [...browserPhaseNotes(d), ...browserSlowSteps(d), ...browserUserNotes(d)].join("; ");
  if (fv.downgraded) return fv.why;
  return d.verdict_proposal.reasons.join("; ");
}

/**
 * The human's limits applied to each held phase (ramps and warmup excluded). k6 judges the whole run only, so a
 * slow last step or recovery can hide behind the fast phases. Too few samples for a percentile, or a single
 * failure, is not judged here; the whole-run thresholds still count it.
 */
export function phaseLimitFailures(d: ReportData): { phase: string; target: number; problems: string[]; only_slow: boolean }[] {
  const t = d.profile?.thresholds;
  if (!t) return [];
  const out: ReturnType<typeof phaseLimitFailures> = [];
  for (const p of d.load.phases) {
    if (!isEvaluated(p) || p.target_from !== p.target_to) continue;
    const n = p.measured_total ?? p.http_total;
    const problems: string[] = [];
    const slow = (label: string, v: number | null, limit: number | undefined, minN: number) => {
      if (limit && v !== null && n >= minN && v >= limit) problems.push(`${label} ${v}ms (limit ${limit}ms)`);
    };
    slow("avg", p.avg_ms, t.response_time?.avg_ms, 1);
    slow("p95", p.p95_ms, t.response_time?.p95_ms, 20);
    slow("p99", p.p99_ms, t.response_time?.p99_ms, 100);
    const times = problems.length;
    const pct = (failed: number, total: number) => Math.round((failed / total) * 10000) / 100;
    if (p.business_failed > 1 && pct(p.business_failed, p.business_total) > 100 - t.business_success_rate_percent)
      problems.push(`${p.business_failed} of ${p.business_total} journeys failed (limit ${Math.round((100 - t.business_success_rate_percent) * 100) / 100}%)`);
    if (p.http_failed > 1 && pct(p.http_failed, p.http_total) > t.http_error_rate_max_percent)
      problems.push(`${p.http_failed} of ${p.http_total} requests failed (limit ${t.http_error_rate_max_percent}%)`);
    if (problems.length) out.push({ phase: p.name, target: p.target_to, problems, only_slow: problems.length === times });
  }
  return out;
}

/**
 * Stress tests: the last step that held every limit, and the first that did not. When a higher step held again,
 * the break did not follow the load, so no step may be read as the capacity.
 */
function stressCapacity(d: ReportData, broken: Set<string>): string | null {
  const steps = d.load.phases.filter((p) => p.name.startsWith("step_"));
  if (d.test_type !== "stress" || !steps.length) return null;
  const at = (p: PhaseStats) => `${p.name} (${p.target_to}/min)`;
  const i = steps.findIndex((p) => !p.reached || broken.has(p.name));
  if (i >= 0 && busyInPhase(d, steps[i].name)) return `stress: ${i ? `limits held up to ${at(steps[i - 1])}; ` : ""}nothing is known from ${at(steps[i])} on, because the load machine was too busy there`;
  if (i < 0) return `stress: no breaking point found up to ${at(steps[steps.length - 1])}`;
  const heldLater = steps.slice(i + 1).filter((p) => p.reached && !broken.has(p.name));
  if (heldLater.length) {
    const bad = steps.filter((p) => !p.reached || broken.has(p.name));
    return `stress: no clear capacity. Limits or load broke at ${bad.map(at).join(", ")}, but higher steps up to ${at(heldLater[heldLater.length - 1])} held, so the breaks do not follow the load alone`;
  }
  return i === 0 ? `stress: limits or load did not hold even at ${at(steps[0])}` : `stress: limits held up to ${at(steps[i - 1])}; first broken at ${at(steps[i])}`;
}

/**
 * Mechanical verdict. A broken limit is a FAIL even when the target load was not reached: a system too slow to
 * take the load is worse, not unknown. So is a Chrome step that got stuck in a phase that did reach its load.
 * Otherwise load not reached with every limit held is INCONCLUSIVE.
 * The reporting agent explains it; it may not turn a FAIL or INCONCLUSIVE into a PASS.
 */
export function proposeVerdict(d: ReportData): { verdict: Verdict; reasons: string[] } {
  const reasons: string[] = [];
  if (d.state !== "finished" || !d.thresholds.length) {
    const how = d.k6_exit_code === null && d.browser_users ? `no load was sent: ${d.browser_users.error}` : d.state === "stopped" ? `the run was stopped early (k6 exit=${d.k6_exit_code})` : `k6 run did not finish normally (state=${d.state}, exit=${d.k6_exit_code})`;
    reasons.push(d.thresholds.length ? how : `${how}; no trustworthy summary`);
    if (d.k6_exit_code === 108) reasons.push(`the journey script stopped the run: ${d.k6_errors[0] ?? "no reason logged"}`);
    const cut = cutOffNote(d);
    if (cut) reasons.push(cut);
    return { verdict: "INCONCLUSIVE", reasons };
  }
  const notReached = d.load.phases.filter((p) => isEvaluated(p) && !p.reached);
  const failedThresholds = d.thresholds.filter((t) => !t.ok);
  const phaseFailures = phaseLimitFailures(d);
  // Where the load machine was too busy, a time over its limit may be the machine's fault. A failed answer is not. The limits
  // for the whole run contain those phases too, so a time that broke only there says nothing sure either.
  const busyThere = busyPhases(d);
  const judgedPhases = phaseFailures.filter((f) => !(f.only_slow && busyThere.includes(f.phase)));
  const judgedThresholds = failedThresholds.filter((t) => !(busyThere.length && t.metric.startsWith("http_req_duration")));
  const limitBroken = judgedPhases.length > 0 || judgedThresholds.length > 0;
  const limitUnsure = !limitBroken && failedThresholds.length + phaseFailures.length > 0;
  const incomplete = d.observations.list.filter((o) => (o.status !== "complete" || resultMissing(o)) && o.failure_cause !== "tooling");
  const toolingFailed = d.observations.list.filter((o) => o.status !== "complete" && o.failure_cause === "tooling");
  const usable = d.observations.list.filter((o) => finished(o) || o.failure_cause !== "tooling");
  const slow = d.observations.browser_limit_s !== null && d.observations.worst_measured_s !== null && d.observations.worst_measured_s > d.observations.browser_limit_s;

  if (notReached.length) {
    reasons.push(`target load not reached in: ${notReached.map((p) => `${p.name} (${p.achieved_percent}%, dropped ${p.dropped_percent}%)`).join(", ")}`);
  }
  for (const t of failedThresholds) reasons.push(`threshold failed: ${t.metric} ${t.rule} (actual ${t.actual})`);
  for (const f of phaseFailures) reasons.push(`limit broken in ${f.phase}: ${f.problems.join(", ")}`);
  const capacity = stressCapacity(d, new Set(phaseFailures.map((f) => f.phase)));
  if (capacity) reasons.push(capacity);
  const where = (o: Pick<Observation, "phases_spanned">) => (ranOutsideLoad(o) ? " (outside the load)" : "");
  if (d.browser_users) {
    for (const [list, at] of [[incomplete.filter((o) => !ranOutsideLoad(o)), ""], [incomplete.filter(ranOutsideLoad), " (outside the load)"]] as const) {
      const s = stuckCustomers(list);
      const all = d.observations.list.filter((o) => finished(o) || o.failure_cause !== "tooling").length;
      if (s) reasons.push(`${s.stuck} of ${all} browser customers could not finish: ${s.what}${at}. Journeys: ${list.map((o) => o.obs_id).join(", ")}`);
    }
    const broken = toolingFailed.filter((o) => !browserGone(o));
    if (broken.length) reasons.push(`${broken.length} browser journey${broken.length === 1 ? "" : "s"} could not be checked to the end, says nothing about the app: ${[...new Set(broken.map((o) => o.error ?? ""))].join("; ")}`);
    reasons.push(...browserUserNotes(d));
  } else for (const o of incomplete) reasons.push(`browser observation ${o.obs_id} incomplete (app did not show the expected result): ${o.error ?? (resultMissing(o) ? NO_RESULT : "a step failed")}${where(o)}`);
  if (!d.browser_users) for (const o of toolingFailed) reasons.push(`browser observation ${o.obs_id} incomplete because of a browser tooling error, says nothing about the app: ${o.error ?? ""}${where(o)}`);
  reasons.push(...browserSlowSteps(d));
  if (slow) {
    // Name the slowest journey under load; one outside the load only when no other broke the limit.
    const over = d.observations.list.filter((o) => finished(o) && (o.measured_ms ?? 0) / 1000 > d.observations.browser_limit_s!).sort((a, b) => b.measured_ms! - a.measured_ms!);
    const worst = over.find((o) => !ranOutsideLoad(o)) ?? over[0];
    const s = worst ? Math.round(worst.measured_ms! / 10) / 100 : d.observations.worst_measured_s;
    reasons.push(`browser measured journey ${s}s > limit ${d.observations.browser_limit_s}s${worst ? where(worst) : ""}${worst?.measured_in_background ? ` (${BACKGROUND})` : ""}`);
  }
  if (d.observations.planned_phases.length && usable.length === 0) reasons.push("no usable browser observation was recorded");

  // A step that got stuck in phases that did reach their load is a failure under that load, whatever another phase did.
  const missed = new Set(notReached.map((p) => p.name));
  const stuckUnderLoad = incomplete.some((o) => { const s = stuckAt(o), at = s ? phasesOf(s) : []; return at.length > 0 && (!!d.browser_users?.phase_machines || !at.some((p) => missed.has(p))); });
  if (notReached.length && !limitBroken && !stuckUnderLoad) {
    if (d.test_type === "stress") reasons.push("stress: the load generator or the system could not sustain the higher steps; capacity limit needs human interpretation");
    return { verdict: "INCONCLUSIVE", reasons };
  }
  const late = incomplete.filter((o) => { const s = stuckAt(o); return onlyTooLate(o) && busyFor(d, s ? phasesOf(s) : []); });
  const slowOnFreeMachine = slow && !d.browser_users?.phase_machines ? !busyInLoad(d) : slow && d.observations.list.some((o) => finished(o) && (o.measured_ms ?? 0) / 1000 > d.observations.browser_limit_s! && !busyFor(d, o.phases_spanned ?? []));
  if (limitBroken || incomplete.length > late.length || slowOnFreeMachine) return { verdict: "FAIL", reasons };
  if (late.length || slow || limitUnsure) {
    const what = [limitUnsure && "a response time limit was broken", late.length && "a browser step did not end in time", slow && "a browser journey broke its time limit"].filter(Boolean).join(" and ");
    reasons.push(`${what}, but the load machine was too busy: not known whether the app or the machine was slow`);
    return { verdict: "INCONCLUSIVE", reasons };
  }
  if (d.browser_users?.lost || d.browser_users?.not_started) return { verdict: "INCONCLUSIVE", reasons };
  const unsure = browserLimitUnsure(d);
  if (unsure.length) {
    for (const o of unsure) reasons.push(`browser measured journey ${measuredText(o, (ms) => `${Math.round(ms / 10) / 100}s`)}: not known if it kept the ${d.observations.browser_limit_s}s limit, because a step in it is only known as a range`);
    return { verdict: "INCONCLUSIVE", reasons };
  }
  // Such a journey can still show a failure (above), but it is no evidence for a PASS under load.
  if (usable.length && usable.every(ranOutsideLoad)) {
    reasons.push("Chrome did not run during the load");
    return { verdict: "INCONCLUSIVE", reasons };
  }
  if (d.observations.planned_phases.length && usable.length === 0) return { verdict: "INCONCLUSIVE", reasons };
  // A journey whose final result could not be checked is not known to have worked: no PASS.
  if (toolingFailed.some((o) => o.success_condition_met !== true)) return { verdict: "INCONCLUSIVE", reasons };
  const notes = browserPhaseNotes(d);
  reasons.push(`load reached in every phase, all thresholds passed, ${toolingFailed.length ? "every browser journey reached its result" : "all browser observations complete"}${notes.length ? ", but not all inside their phase" : ""}`, ...notes);
  return { verdict: "PASS", reasons };
}

/** One line that says how load was generated, in the profile's own words plus the k6 executor. */
export function describeLoad(p: any): string {
  const d = (s: number | undefined) => (s === undefined ? "" : `${s}s`);
  switch (p.test_type) {
    case "load": {
      const l = p.load;
      if (l.mode === "users_duration") return `${l.users} virtual users for ${d(l.duration)}${l.warmup ? ` after ${d(l.warmup)} warmup` : ""} (k6 constant-vus)`;
      if (l.mode === "shared_iterations") return `${l.users} virtual users share ${l.iterations} journeys, max ${d(l.max_duration)} (k6 shared-iterations)`;
      if (l.mode === "per_user_iterations") return `${l.users} virtual users x ${l.iterations_per_user} journeys each, max ${d(l.max_duration)} (k6 per-vu-iterations)`;
      return `${l.journeys_per_minute} journeys/min for ${d(l.duration)}${l.warmup ? ` after ${d(l.warmup)} warmup` : ""} (k6 constant-arrival-rate)`;
    }
    case "stress":
      return `steps from ${p.stress.start_rate} to ${p.stress.max_rate} journeys/min, +${p.stress.step_size} every ${d(p.stress.step_duration)} (k6 ramping-arrival-rate)`;
    case "spike":
      return `${p.spike.normal_rate} -> ${p.spike.peak_rate} -> ${p.spike.normal_rate} journeys/min (k6 ramping-arrival-rate)`;
    case "custom":
      return `${p.custom.stages.length} custom stages in ${p.custom.unit === "users" ? "virtual users (k6 ramping-vus)" : "journeys/min (k6 ramping-arrival-rate)"}`;
    case "mixed":
      return `${p.mixed.journeys.map((j: any) => `${j.journey} ${j.users !== undefined ? `${j.users} users` : `${j.journeys_per_minute}/min`}`).join(" + ")} for ${d(p.mixed.duration)} (k6 scenarios)`;
    default:
      return "";
  }
}

function actualFor(values: any, rule: string): string {
  if (!values) return "n/a";
  const key = rule.split(/[<>=]/)[0].trim();
  const v = values[key];
  if (v === undefined) return "n/a";
  return key === "rate" ? `${Math.round(v * 10000) / 100}%` : `${Math.round(v * 10) / 10}ms`;
}

const num = (v: unknown) => (typeof v === "number" ? Math.round(v * 10000) / 10000 : null);

function readEvents(runId: string): any[] {
  const f = paths.runFile(runId, "events.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
