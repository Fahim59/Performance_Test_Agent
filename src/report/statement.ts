import { inBackground, leastMs, stepRange } from "../chrome/duration.js";
import { baselineGroups, type Parts, type Side } from "./baseline.js";
import { finalVerdict, finished, phasesOf, ranOutsideLoad, stuckAt, type Observation, type ObservationStep, type ReportData } from "./summarize.js";
import { MIN_SPLIT_MS, human, secs } from "./summary.js";
import { browserGone, busyInBaseline, busyInLoad, enoughSamples, inLoadJourneys, loadSides, stuckCustomers, stuckText, unevenWaits, waitText } from "./browser.js";

/**
 * The answer under the verdict: what did the customer feel, and where did the time go? At most two sentences, written
 * from the data by fixed rules. It only informs: the verdict never reads it. It says "slower during load", never that
 * the load is the cause.
 */

/** A step counts as slower for the customer only when it grew by at least this many ms AND this many percent. */
export const SLOWER_MIN_MS = 300;
export const SLOWER_MIN_PERCENT = 20;
export const isSlower = (base_ms: number, diff_ms: number): boolean => diff_ms >= SLOWER_MIN_MS && diff_ms * 100 >= base_ms * SLOWER_MIN_PERCENT;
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

const places = (phases: string[]) => list(phases.map(human));

/** Why no journey can tell what the customer felt during load. */
function notMeasured(d: ReportData): string {
  const o = d.observations;
  if (!d.observed_journey) return "Chrome was switched off";
  if (d.browser_users && !o.list.length) return o.skipped.length ? "the browser users did not start because the planned load was not reached" : `no browser journey was recorded${d.browser_users.error ? ` (${d.browser_users.error})` : ""}`;
  if (!o.list.length) return o.skipped.length ? "Chrome was skipped because the planned load was not reached" : "no Chrome journey was recorded";
  if (o.list.every(ranOutsideLoad)) {
    const s = o.list.map(stuckAt).find((x) => x);
    return `Chrome ran only outside the load${s ? `, and it could not finish there either (${human(s.id)})` : ""}`;
  }
  const inside = o.list.filter((x) => !ranOutsideLoad(x));
  const why = [
    inside.some((x) => x.failure_cause === "tooling" && !finished(x)) && "the browser tool failed before the journey was finished",
    inside.some((x) => (x.steps ?? []).some(inBackground)) && "Chrome's tab was in the background, so its times are not reliable",
  ].filter(Boolean);
  return why.length ? why.join(", and ") : "no measured Chrome step ran during the load";
}

const WHY: Record<NonNullable<Side["why"]>, (many: boolean) => string> = {
  range: (many) => (many ? "their exact times are not known" : "its exact time is not known"),
  background: () => "the tab was in the background",
  failed: (many) => (many ? "they failed without load" : "it failed without load"),
  "not run": (many) => (many ? "they did not run both with and without load" : "it did not run both with and without load"),
};

export function customerStatement(d: ReportData): string {
  const all = d.observations.list;

  // 1. The customer got stuck, in a journey that ran at least partly during load.
  const stuck = all.filter((o) => !ranOutsideLoad(o)).flatMap((o) => stuckAt(o) ?? []);
  if (stuck.length) {
    const s = stuck[0];
    const what = stuckText(s);
    const before = (d.baseline?.list ?? []).some((o) => stuckAt(o)?.id === s.id);
    if (d.browser_users) {
      const c = stuckCustomers(inLoadJourneys(d))!;
      const at = [...new Set(stuck.flatMap(phasesOf))];
      return sentences(`${c.stuck} of ${c.of} customer${c.of === 1 ? "" : "s"} could not finish: ${c.what} ${at.length ? `during load (${places(at)})` : "after the load had ended"}`, [
        `cause not established${before ? `, and ${human(s.id)} fails without load too` : ""}`,
        busyInLoad(d) && "the load machine was too busy, so the time limit may have been missed because of it",
      ]);
    }
    return sentences(`The customer could not finish: ${what} ${phasesOf(s).length ? `during load (${places(phasesOf(s))})` : "after the load had ended"}`, [
      `cause not established${before ? ", and this step fails without load too" : ""}`,
      stuck.length > 1 && `${stuck.length} of ${all.length} Chrome journeys got stuck`,
    ]);
  }

  // 2. Nothing reliable was measured during load.
  const reliable = (o: Observation) => (o.steps ?? []).filter((s) => s.kind === "measured" && s.result === "ok" && inLoad(s.start_phase) && inLoad(s.end_phase) && !inBackground(s));
  const usable = all.filter((o) => finished(o) && reliable(o).length);
  if (!usable.length) return sentences(`The customer's experience during load was not measured: ${notMeasured(d)}`, ["the other results come from simulated customers only"]);

  const tooBusy = busyInLoad(d);
  if (tooBusy) return sentences("The customers could finish during load, but how long they waited is not known", [tooBusy]);

  const seen = new Set(usable.flatMap((o) => reliable(o).flatMap(phasesOf)));
  const missed = [...new Set([...all.map((o) => o.phase_requested), ...d.observations.skipped.map((s) => s.phase)])].filter((p) => p && !seen.has(p));
  const missedNote = missed.length > 0 && `${list(missed.map(human))} was not measured`;

  const gone = all.filter(browserGone).length;
  const lost = d.browser_users?.lost ?? 0;
  const goneNote = lost ? `the results of ${lost} more journey${lost === 1 ? " are" : "s are"} missing, so it is not known whether every customer could finish` : gone > 0 && `${gone} more ${gone === 1 ? "journey was" : "journeys were"} broken off because the browser closed or crashed`;

  // 3. Nothing to compare with.
  const badBaseline = busyInBaseline(d);
  if (d.browser_users && (badBaseline || !d.baseline?.list.length)) {
    const rows = loadSides(d, secs).filter((r) => r.kind === "measured" && r.side.ms !== null).sort((a, b) => b.side.ms! - a.side.ms!);
    const r = rows[0], p = r?.side.parts;
    const split = p ? mainPart(p, r.side.ms!) : undefined;
    const where = !r || r.side.ms! < MIN_SPLIT_MS ? "" : split ? `, mostly in ${split[0]} (${secs(split[1])})` : split === null ? ", and no single part explains it" : "; where its time went is not known";
    return sentences(r ? `The slowest measured step during load was ${human(r.id)} with ${r.side.samples > 1 ? "a median of " : ""}${r.side.text}${where}` : "The customers could finish during load, but no step has an exact time", [
      badBaseline ? `this was not compared with the times without load, because ${badBaseline}` : "this was not compared with a run without load",
      goneNote,
    ]);
  }
  if (!d.baseline?.list.length) {
    const ran = usable.flatMap(reliable);
    const exact = ran.filter((s) => !stepRange(s)).sort((a, b) => leastMs(b) - leastMs(a));
    const ranges = ran.filter(stepRange).map((s) => s.id);
    const s = exact[0];
    const split = s && s.app_api_ms !== undefined ? mainPart({ app: s.app_api_ms, third: s.third_party_ms!, other: s.other_ms! }, s.duration_ms!) : undefined;
    const where = !s || s.duration_ms! < MIN_SPLIT_MS ? "" : split ? `, mostly in ${split[0]} (${secs(split[1])})` : split === null ? ", and no single part explains it" : "; where its time went is not known";
    return sentences(s ? `The slowest measured step during load was ${human(s.id)} with ${secs(s.duration_ms)} (${places(phasesOf(s))})${where}` : "The customer could finish during load, but no step has an exact time", [
      "this was not compared with a run without load",
      s && ranges.length > 0 && `${steps(ranges)} may have been slower, because ${WHY.range(new Set(ranges).size > 1)}`,
      missedNote,
    ]);
  }

  const verdict = finalVerdict(d).verdict;
  const groups = baselineGroups(d);
  const rows = groups.flatMap((g) => g.rows.filter((r) => r.kind === "measured").map((r) => ({ ...r, phases: g.phases })));
  const compared = rows.filter((r) => r.diff_ms !== null);
  const notes: (string | false)[] = (["range", "background", "failed", "not run"] as const).map((why) => {
    const ids = rows.filter((r) => r.diff_ms === null && (r.load.why ?? r.base.why) === why).map((r) => r.id);
    return ids.length > 0 && `${steps(ids)} could not be compared, because ${WHY[why](new Set(ids).size > 1)}`;
  });
  const w = unevenWaits(d), apart = compared.filter((r) => r.uneven && isSlower(r.base.ms!, r.diff_ms!)).map((r) => r.id);
  if (w && apart.length) notes.push(`${steps(apart)} took longer in third-party services, but that is not called a slowdown: ${waitText(w)}`);
  notes.push(missedNote, goneNote);
  if (!compared.length) return sentences("It is not known whether the customer waited longer during load than without load", notes);

  // 4 and 5. The step that grew most, and which part grew.
  const slower = compared.filter((r) => !r.uneven && isSlower(r.base.ms!, r.diff_ms!)).sort((a, b) => b.diff_ms! - a.diff_ms!)[0];
  const chance = (rs: typeof compared) => {
    if (!d.browser_users) return single(rs);
    const r = rs.find((x) => !enoughSamples(x.base.samples, x.load.samples));
    return r ? ` (only ${r.base.samples} good journey${r.base.samples === 1 ? "" : "s"} without load and ${r.load.samples} during it, could be chance)` : "";
  };
  const single = (rs: typeof compared) => (rs.some((r) => r.base.samples === 1 || r.load.samples === 1) ? " (single sample, could be chance)" : "");
  if (slower) {
    const { base, load, diff_ms } = slower;
    const grew = base.parts && load.parts ? mainPart({ app: load.parts.app - base.parts.app, third: load.parts.third - base.parts.third, other: load.parts.other - base.parts.other }, diff_ms!) : undefined;
    const many = d.browser_users ? [load.samples === 1 ? "" : "a median of ", load.samples === 1 ? " (1 journey)" : ` (slowest ${load.slowest_ms === null ? "not known" : secs(load.slowest_ms)}, ${load.samples} journeys)`, ` (${base.samples} journey${base.samples === 1 ? "" : "s"})`] : ["", "", ""];
    return sentences(`${human(slower.id)} was slower during load: ${many[0]}${secs(load.ms)} in ${places(slower.phases)}${many[1]}, ${secs(base.ms)} without load${many[2]}${chance([slower])}`, [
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
