import { BACKGROUND, inBackground, leastMs, mostMs, stepRange, stepTime, timeText } from "../chrome/duration.js";
import { MIN_SPLIT_MS, hasSplit, human } from "./summary.js";
import { MIN_BASELINE, MIN_LOAD } from "../browser/pace.js";
import { busyInBaseline, busyInLoad, busyInPhase, busyPhases, unevenWaits, visitorText, waitText } from "./browser.js";
import { SLOWER_MIN_MS, SLOWER_MIN_PERCENT, isSlower } from "./statement.js";
import { TOOLING, phasesOf, type Observation, type ObservationStep, type ReportData } from "./summarize.js";

/**
 * Each browser step without load (the baseline) next to the same step during load. It only informs: nothing here is
 * read by the verdict. It says "slower during load", never that the load is the cause.
 */

/** Smaller changes are normal variation: no ratio and no "slower". */
const MIN_CHANGE_MS = 100;

export interface Parts {
  app: number;
  third: number;
  other: number;
}

export interface Side {
  /** Median; null when there is no exact time. */
  ms: number | null;
  text: string;
  app: string;
  /** Set (and ms null) when the tab was in the background in at least one journey: longest time seen. */
  background_ms?: number;
  /** Good samples of this step: journeys that did it, with a reliable time. */
  samples: number;
  /** Several journeys only: more journeys did the step, but their time is not reliable (tab in the background), and the longest of those times. */
  unreliable?: number;
  unreliable_ms?: number;
  /** Where the time went, of the same journeys the median comes from, so the parts add up to it. Null when not known. */
  parts: Parts | null;
  /** Why ms is null. */
  why?: "range" | "background" | "failed" | "not run";
  /** Several journeys (k6 browser users) only. */
  slowest_ms?: number | null;
  /** Only a range is known: the median was at least, and at most, this (Infinity: no upper end); the longest any journey can have taken. */
  least_ms?: number;
  most_ms?: number;
  longest_ms?: number;
}

export interface BaselineRow {
  id: string;
  kind: ObservationStep["kind"];
  base: Side;
  load: Side;
  diff_ms: number | null;
  ratio: number | null;
  /** Slower, but only in third-party time, after waits that differed: that may be a closed connection, so it is no slowdown. */
  uneven?: true;
}

export interface BaselineGroup {
  /** Where the steps really ran, not where the journey was planned. Two when a step began in one phase and ended in the next. */
  phases: string[];
  phase: string;
  samples: number;
  rows: BaselineRow[];
}

type Fmt = (ms: number) => string;

/** The middle one of a sorted list, or the middle two. */
const middle = <T>(s: T[]): T[] => s.slice((s.length - 1) >> 1, (s.length >> 1) + 1);
const mean = (v: number[]) => Math.round(v.reduce((a, b) => a + b, 0) / v.length);
export const median = (v: number[]) => mean(middle([...v].sort((a, b) => a - b)));

/** From the shortest any of them can have taken to the longest. */
const spread = (ran: ObservationStep[], fmt: Fmt): string => {
  const most = Math.max(...ran.map(mostMs));
  return timeText(Math.min(...ran.map(leastMs)), most === Infinity ? null : most, fmt);
};

function side(steps: ObservationStep[], fmt: Fmt): Side {
  // A step the browser tool broke off says nothing about the app.
  const ran = steps.filter((s) => s.result !== "not_run" && !(s.result !== "ok" && TOOLING.test(s.error ?? "")));
  const none = { ms: null, app: "-", samples: ran.length, parts: null };
  if (!ran.length) return { ...none, text: "-", why: "not run" };
  const failed = ran.filter((s) => s.result !== "ok").length;
  if (failed) return { ...none, text: ran.length > 1 ? `failed (${failed} of ${ran.length})` : "failed", why: "failed" };
  const hidden = ran.filter(inBackground).length;
  if (hidden) {
    const text = ran.length === 1 ? stepTime(ran[0], fmt) : `${ran.some(stepRange) ? spread(ran, fmt) : fmt(median(ran.map(leastMs)))} (${BACKGROUND}, ${hidden} of ${ran.length})`;
    return { ...none, text, why: "background", background_ms: Math.max(...ran.map(mostMs)) };
  }
  // One sample without an exact time makes the whole set a range: leaving it out would favour the others.
  if (ran.some(stepRange)) return { ...none, why: "range", text: spread(ran, fmt), app: "unknown", least_ms: median(ran.map(leastMs)), most_ms: median(ran.map(mostMs)), longest_ms: Math.max(...ran.map(mostMs)) };
  const mid = middle([...ran].sort((a, b) => a.duration_ms! - b.duration_ms!));
  const ms = mean(mid.map((s) => s.duration_ms!));
  const parts = ran.some((s) => s.app_api_ms === undefined) ? null : { app: mean(mid.map((s) => s.app_api_ms!)), third: mean(mid.map((s) => s.third_party_ms!)), other: mean(mid.map((s) => s.other_ms!)) };
  const app = !hasSplit(ran) ? "-" : !parts ? "unknown" : ms < MIN_SPLIT_MS ? "too short" : fmt(parts.app);
  return { ms, text: fmt(ms), app, samples: ran.length, parts };
}

/**
 * The same for many journeys (k6 browser users): median, slowest and number of journeys. Journeys that did not finish the
 * step are counted next to it. A range does not make the median a range when it lies on one side of it.
 */
export function manySide(steps: ObservationStep[], fmt: Fmt): Side {
  const ran = steps.filter((s) => s.result !== "not_run" && !(s.result !== "ok" && TOOLING.test(s.error ?? "")));
  const good = ran.filter((s) => s.result === "ok" && !inBackground(s));
  const failed = ran.filter((s) => s.result !== "ok").length, unsure = ran.filter((s) => s.result === "ok" && inBackground(s)), hidden = unsure.length;
  const marked = hidden ? { unreliable: hidden, unreliable_ms: Math.max(...unsure.map(mostMs)) } : {};
  const none = { ms: null, app: "-", samples: good.length, parts: null, ...marked };
  if (!ran.length) return { ...none, text: "-", why: "not run" };
  if (!good.length) return failed ? { ...none, text: `failed (${failed} of ${ran.length})`, why: "failed" } : { ...none, text: BACKGROUND, why: "background" };
  const low = good.map(leastMs), high = good.map(mostMs);
  const between = (a: number, b: number) => timeText(a, a === b ? undefined : b === Infinity ? null : b, fmt);
  const [least, most] = [median(low), median(high)];
  const more = [failed ? `${failed} more failed` : "", hidden ? `${hidden} more in the background` : ""].filter(Boolean).map((t) => `, ${t}`).join("");
  const text = `${between(least, most)} (${good.length === 1 ? "single sample" : `slowest ${between(Math.max(...low), Math.max(...high))}, ${good.length} journeys`}${more})`;
  const slowest_ms = Math.max(...low) === Math.max(...high) ? Math.max(...low) : null;
  if (least !== most) return { ...none, text, app: "unknown", why: "range", slowest_ms, least_ms: least, most_ms: most, longest_ms: Math.max(...high) };
  const mid = middle([...good].sort((a, b) => leastMs(a) - leastMs(b)));
  const parts = mid.some((s) => stepRange(s) || s.app_api_ms === undefined) ? null : { app: mean(mid.map((s) => s.app_api_ms!)), third: mean(mid.map((s) => s.third_party_ms!)), other: mean(mid.map((s) => s.other_ms!)) };
  return { ms: least, text, app: !parts ? "unknown" : least < MIN_SPLIT_MS ? "too short" : fmt(parts.app), samples: good.length, parts, slowest_ms, ...marked };
}

const duringLoad = (s: ObservationStep) => !!s.start_phase && !!s.end_phase && s.start_phase !== "after_test" && s.end_phase !== "after_test";

/** One group per phase the steps ran in: peak and recovery must not share one median. */
export function baselineGroups(d: ReportData, fmt: Fmt = (ms) => `${ms} ms`): BaselineGroup[] {
  const base = d.baseline?.list ?? [];
  if (!base.length) return [];
  const inLoad = d.observations.list.map((o) => (o.steps ?? []).filter(duringLoad)).filter((s) => s.length);
  const sideOf = d.browser_users ? manySide : side;
  // On a machine that was too busy the times show the machine, not the system: nothing is compared.
  const always = busyInLoad(d) !== null || busyInBaseline(d) !== null;
  const waited = unevenWaits(d);
  const key = (s: ObservationStep) => phasesOf(s).join(" and ");
  const ran = inLoad.flat();
  return [...new Set(ran.map(key))].map((phase, i) => {
    const here = ran.filter((s) => key(s) === phase);
    const unreliable = always || phasesOf(here[0]).some((p) => busyInPhase(d, p));
    // A step that did not run during the load at all is listed once, in the first group.
    const ids = base[0].steps.filter(({ id }) => here.some((s) => s.id === id) || (i === 0 && !ran.some((s) => s.id === id)));
    const rows = ids.map(({ id, kind }): BaselineRow => {
      const b = sideOf(base.flatMap((o) => o.steps.filter((s) => s.id === id)), fmt);
      const l = sideOf(here.filter((s) => s.id === id), fmt);
      if (unreliable) b.app = l.app = "-";
      const diff = unreliable || b.ms === null || l.ms === null ? null : l.ms - b.ms;
      const third = b.parts && l.parts ? l.parts.third - b.parts.third : 0;
      const uneven = waited !== null && diff !== null && diff >= MIN_CHANGE_MS && third > 0 && !isSlower(b.ms!, diff - third);
      return { id, kind, base: b, load: l, diff_ms: diff, ...(uneven ? { uneven } : {}), ratio: !uneven && diff !== null && Math.abs(diff) >= MIN_CHANGE_MS && b.ms! > 0 ? Math.round((l.ms! / b.ms!) * 10) / 10 : null };
    });
    return { phase, phases: phasesOf(here[0]), samples: inLoad.filter((s) => s.some((x) => key(x) === phase)).length, rows };
  });
}

export const BASELINE_HEAD = ["Step", "Time without load", "Time during load", "Difference", "Ratio", "App API without load", "App API during load"];

export function baselineCells(r: BaselineRow, fmt: Fmt = (ms) => `${ms} ms`): string[] {
  const d = r.diff_ms;
  const diff = d === null ? "-" : `${d > 0 ? "+" : d < 0 ? "-" : ""}${fmt(Math.abs(d))}${r.uneven ? ", not comparable: different waits" : d >= MIN_CHANGE_MS ? ", slower during load" : d <= -MIN_CHANGE_MS ? ", faster during load" : ""}`;
  return [r.base.text, r.load.text, diff, r.ratio === null ? "-" : `${r.ratio.toFixed(1)}x`, r.base.app, r.load.app];
}

/** Rows worth a line on the one-page summary: measured, and long, changed or without an exact time. */
export function notableRows(g: BaselineGroup): BaselineRow[] {
  const slow = (s: Side) => (s.background_ms ?? s.ms ?? 0) >= 300;
  const hidden = (r: BaselineRow) => r.base.background_ms !== undefined || r.load.background_ms !== undefined;
  return g.rows.filter((r) => r.kind === "measured" && r.load.text !== "-" && (hidden(r) ? slow(r.base) || slow(r.load) : r.diff_ms === null || Math.abs(r.diff_ms) >= MIN_CHANGE_MS || Math.max(r.base.ms!, r.load.ms!) >= 300));
}

/** The tester's own date and time, not UTC. */
export const takenAt = (iso: string, timeStyle: "short" | "medium" = "short") => new Date(iso).toLocaleString("en-GB", { dateStyle: "long", timeStyle });
const samples = (n: number) => (n === 1 ? "single sample" : `median of ${n} journeys`);

/** Plain sentences that belong with the tables, or say why there is no table. Empty for runs that need no baseline. */
export function baselineNotes(d: ReportData): string[] {
  const b = d.baseline;
  if (!b) return [];
  if (b.problem) return [`There is no comparison with a time without load: ${b.problem}. So this report cannot say how much slower the screen was during load.`];
  const groups = baselineGroups(d);
  const min = d.t0 && b.taken_at ? Math.round((Date.parse(d.t0) - Date.parse(b.taken_at)) / 60000) : null;
  const out = [`Without load: ${samples(b.list.length)}, taken ${b.taken_at ? takenAt(b.taken_at) : "at an unknown time"}${min === null ? "" : `, about ${min} min before the load started`}.`];
  if (b.incomplete) out.push(`The baseline was not complete: ${b.incomplete}.`);
  if (d.browser_users?.phase_machines) out.push(...busyPhases(d).map((p) => `${busyInPhase(d, p)!.replace(/^t/, "T")}. So that phase has no difference and no ratio.`));
  else for (const g of groups) {
    // Journeys can end a step in another phase, so the rows of one table need not have the same number of samples.
    const n = g.rows.map((r) => r.load.samples).filter((x) => x > 0), [least, most] = [Math.min(...n), Math.max(...n)];
    out.push(`During load (${g.phase}): ${least === most ? samples(most) : `${least} to ${most} journeys per step${most > 1 ? ", median where there is more than one" : ""}`}.`);
  }
  if (d.browser_users) {
    for (const why of [busyInLoad(d), busyInBaseline(d)]) if (why) out.push(`${why[0].toUpperCase()}${why.slice(1)}. So there is no difference, no ratio and no cause.`);
    const w = unevenWaits(d);
    if (w) out.push(`Warning: the waits differed: ${waitText(w)}. Opening it again costs time that has nothing to do with the load. So no slowdown is named for third-party time.`);
    out.push(`A step is called slower only with at least ${MIN_BASELINE} good times of that step without load and ${MIN_LOAD} during it; with fewer it could be chance.`);
  }
  if (!groups.length) out.push("Chrome did no step during the load, so there is nothing to compare.");
  else
    out.push(
      `${d.browser_users ? visitorText(d) : "The baseline always runs first, so a cold cache can make it look slower."} The table shows what was slower or faster during load, not why.`,
      `A ratio is shown only when both times are exact and differ by at least ${MIN_CHANGE_MS} ms.`,
      `The answer at the top names a slowdown only from ${SLOWER_MIN_MS} ms and ${SLOWER_MIN_PERCENT}%; this table also shows smaller changes.`,
    );
  if (groups.some((g) => g.rows.some((r) => r.base.background_ms !== undefined || r.load.background_ms !== undefined)))
    out.push("Some times were taken while the tab was in the background. Chrome slows such a page, so they are not reliable and get no difference and no ratio.");
  const failed = (list: Pick<Observation, "steps">[]) => new Set(list.flatMap((o) => (o.steps ?? []).filter((s) => s.result !== "ok" && s.result !== "not_run").map((s) => s.id)));
  const before = failed(b.list);
  for (const id of failed(d.observations.list)) if (before.has(id)) out.push(`Step ${human(id)} failed in this run. It failed without load too.`);
  return out;
}
