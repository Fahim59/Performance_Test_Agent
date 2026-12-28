import { inBackground, leastMs, stepRange } from "../chrome/duration.js";
import { baselineGroups, type Parts, type Side } from "./baseline.js";
import { TOOLING, finalVerdict, ranOutsideLoad, type Observation, type ObservationStep, type ReportData } from "./summarize.js";
import { MIN_SPLIT_MS, human, secs } from "./summary.js";

/**
 * The answer under the verdict: what did the customer feel, and where did the time go? At most two sentences, written
 * from the data by fixed rules. It only informs: the verdict never reads it. It says "slower during load", never that
 * the load is the cause.
 */

/** A step counts as slower for the customer only when it grew by at least this many ms AND this many percent. */
export const SLOWER_MIN_MS = 300;
export const SLOWER_MIN_PERCENT = 20;
/** A part of the step is named only when it makes up at least this much of the extra time (or of one step's time). */
export const PART_MIN_PERCENT = 60;

export const STATEMENT_TITLE = "What did the customer feel, and where did the time go?";
export const STATEMENT_LIMITS = `Limits behind this answer: a step counts as slower from +${SLOWER_MIN_MS} ms and +${SLOWER_MIN_PERCENT}%, with both times exact. A part (app API, third party, browser and other) is named only if it alone makes up at least ${PART_MIN_PERCENT}% of the extra time; without a baseline, of the step's time, for steps of at least ${MIN_SPLIT_MS} ms. The answer never changes the verdict.`;

const PART_NAMES: [keyof Parts, string][] = [["app", "the app API"], ["third", "third-party services"], ["other", "the browser and other work"]];
const MAX_NAMES = 2;

const inLoad = (phase: string | null | undefined) => !!phase && phase !== "after_test";
const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const steps = (ids: string[]) => { const u = [...new Set(ids)]; return u.length > MAX_NAMES ? `${u.length} steps` : list(u.map(human)); };
const sentences = (first: string, rest: (string | null | false | undefined)[]) => {
  const r = rest.filter(Boolean).join("; ");
  return `${first}.${r ? ` ${r[0].toUpperCase()}${r.slice(1)}.` : ""}`;
};

/** The one part that makes up at least PART_MIN_PERCENT of the whole; null when none does, or more than one. */
function mainPart(p: Parts, whole: number): [string, number] | null {
  const big = PART_NAMES.filter(([k]) => p[k] * 100 >= whole * PART_MIN_PERCENT);
  return big.length === 1 ? [big[0][1], p[big[0][0]]] : null;
}

/** The step where the customer got stuck. A browser tooling error says nothing about the app. */
function stuckAt(o: Observation): ObservationStep | undefined {
  const steps = o.steps ?? [];
  const bad = steps.find((s) => s.result === "failed" || s.result === "timeout");
  if (bad) return TOOLING.test(bad.error ?? "") ? undefined : bad;
  return o.status === "complete" && o.success_condition_met === false ? steps.at(-1) : undefined;
}

/** Why no journey can tell what the customer felt during load. */
function notMeasured(d: ReportData): string {
  const o = d.observations;
  if (!d.observed_journey) return "Chrome was switched off";
  if (!o.list.length) return o.skipped.length ? "Chrome was skipped because the planned load was not reached" : "no Chrome journey was recorded";
  if (o.list.every(ranOutsideLoad)) return "Chrome ran only outside the load";
  if (o.list.some((x) => x.status !== "complete")) return "the browser tool failed before the journey was finished";
  if (o.list.some((x) => (x.steps ?? []).some(inBackground))) return "Chrome's tab was in the background, so its times are not reliable";
  return "no measured Chrome step ran during the load";
}

const WHY: Record<NonNullable<Side["why"]>, (many: boolean) => string> = {
  range: (many) => (many ? "their times are ranges" : "its time is a range"),
  background: () => "the tab was in the background",
  failed: (many) => (many ? "they failed without load" : "it failed without load"),
  "not run": (many) => (many ? "they did not run both with and without load" : "it did not run both with and without load"),
};

export function customerStatement(d: ReportData): string {
  const all = d.observations.list;

  // 1. The customer got stuck during load.
  const stuck = all.flatMap((o) => { const s = stuckAt(o); return s && inLoad(s.start_phase) ? [s] : []; });
  if (stuck.length) {
    const s = stuck[0];
    const what = s.result === "timeout" ? `${human(s.id)} did not show its result${s.max_wait_ms ? ` within ${secs(s.max_wait_ms)}` : ""}` : s.result === "failed" ? `${human(s.id)} failed` : `the expected result did not appear after ${human(s.id)}`;
    const before = (d.baseline?.list ?? []).some((o) => stuckAt(o)?.id === s.id);
    return sentences(`The customer could not finish: ${what} during load (${human(s.start_phase!)})`, [
      `cause not established${before ? ", and this step fails without load too" : ""}`,
      stuck.length > 1 && `${stuck.length} of ${all.length} Chrome journeys got stuck`,
    ]);
  }

  // 2. Nothing reliable was measured during load.
  const reliable = (o: Observation) => (o.steps ?? []).some((s) => s.kind === "measured" && s.result === "ok" && inLoad(s.start_phase) && inLoad(s.end_phase) && !inBackground(s));
  const usable = all.filter((o) => o.status === "complete" && reliable(o));
  if (!usable.length) return sentences(`The customer's experience during load was not measured: ${notMeasured(d)}`, ["the other results come from simulated customers only"]);

  const seen = new Set(usable.map((o) => o.phase_requested));
  const missed = [...new Set([...all.map((o) => o.phase_requested), ...d.observations.skipped.map((s) => s.phase)])].filter((p) => p && !seen.has(p));
  const missedNote = missed.length > 0 && `${list(missed.map(human))} was not measured`;

  // 3. Nothing to compare with.
  if (!d.baseline?.list.length) {
    const ran = usable.flatMap((o) => o.steps.filter((s) => s.kind === "measured" && s.result === "ok" && inLoad(s.start_phase) && inLoad(s.end_phase) && !inBackground(s)));
    const exact = ran.filter((s) => !stepRange(s)).sort((a, b) => leastMs(b) - leastMs(a));
    const ranges = ran.filter(stepRange).map((s) => s.id);
    const s = exact[0];
    const split = s && s.app_api_ms !== undefined ? mainPart({ app: s.app_api_ms, third: s.third_party_ms!, other: s.other_ms! }, s.duration_ms!) : undefined;
    const where = !s || s.duration_ms! < MIN_SPLIT_MS ? "" : split ? `, mostly in ${split[0]} (${secs(split[1])})` : split === null ? ", and no single part explains it" : "; where its time went is not known";
    return sentences(s ? `The slowest measured step during load was ${human(s.id)} with ${secs(s.duration_ms)} (${human(s.start_phase!)})${where}` : "The customer could finish during load, but no step has an exact time", [
      "this was not compared with a run without load",
      s && ranges.length > 0 && `${steps(ranges)} may have been slower, because ${WHY.range(new Set(ranges).size > 1)}`,
      missedNote,
    ]);
  }

  const verdict = finalVerdict(d).verdict;
  const groups = baselineGroups({ ...d, observations: { ...d.observations, list: usable } });
  const rows = groups.flatMap((g) => g.rows.filter((r) => r.kind === "measured").map((r) => ({ ...r, phase: g.phase })));
  const compared = rows.filter((r) => r.diff_ms !== null);
  const notes: (string | false)[] = (["range", "background", "failed", "not run"] as const).map((why) => {
    const ids = rows.filter((r) => r.diff_ms === null && (r.load.why ?? r.base.why) === why).map((r) => r.id);
    return ids.length > 0 && `${steps(ids)} could not be compared, because ${WHY[why](new Set(ids).size > 1)}`;
  });
  notes.push(missedNote);
  if (!compared.length) return sentences("It is not known whether the customer waited longer during load than without load", notes);

  // 4 and 5. The step that grew most, and which part grew.
  const slower = compared.filter((r) => r.diff_ms! >= SLOWER_MIN_MS && r.diff_ms! * 100 >= r.base.ms! * SLOWER_MIN_PERCENT).sort((a, b) => b.diff_ms! - a.diff_ms!)[0];
  const chance = (rs: typeof compared) => (rs.some((r) => r.base.samples === 1 || r.load.samples === 1) ? " (single sample, could be chance)" : "");
  if (slower) {
    const { base, load, diff_ms } = slower;
    const grew = base.parts && load.parts ? mainPart({ app: load.parts.app - base.parts.app, third: load.parts.third - base.parts.third, other: load.parts.other - base.parts.other }, diff_ms!) : undefined;
    return sentences(`${human(slower.id)} was slower during load: ${secs(load.ms)} in ${human(slower.phase)}, ${secs(base.ms)} without load${chance([slower])}`, [
      grew ? `the extra time went mainly to ${grew[0]} (+${secs(grew[1])}${grew[1] > diff_ms! ? ", while the rest got shorter" : ""})` : grew === null ? "no single part explains it" : "where the extra time went is not known",
      verdict === "PASS" && "the agreed limits were still met",
      ...notes,
    ]);
  }

  // 6. No clear slowdown. Say so without sounding like a pass when the test was not one.
  return sentences(`No clear slowdown for the customer at this load${chance(compared)}`, [
    verdict === "FAIL" ? "the test still failed, for the reasons given in this report" : verdict === "INCONCLUSIVE" && "the test as a whole is still inconclusive, for the reasons given in this report",
    ...notes,
  ]);
}
