import { BACKGROUND, inBackground, leastMs, stepRange, stepTime, timeText } from "../chrome/duration.js";
import { MIN_SPLIT_MS, hasSplit, human } from "./summary.js";
import { SLOWER_MIN_MS, SLOWER_MIN_PERCENT } from "./statement.js";
import type { Observation, ObservationStep, ReportData } from "./summarize.js";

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
  /** Journeys that did the step. */
  samples: number;
  /** Where the time went, of the same journeys the median comes from, so the parts add up to it. Null when not known. */
  parts: Parts | null;
  /** Why ms is null. */
  why?: "range" | "background" | "failed" | "not run";
}

export interface BaselineRow {
  id: string;
  kind: ObservationStep["kind"];
  base: Side;
  load: Side;
  diff_ms: number | null;
  ratio: number | null;
}

export interface BaselineGroup {
  phase: string;
  samples: number;
  rows: BaselineRow[];
}

type Fmt = (ms: number) => string;

/** The middle one of a sorted list, or the middle two. */
const middle = <T>(s: T[]): T[] => s.slice((s.length - 1) >> 1, (s.length >> 1) + 1);
const mean = (v: number[]) => Math.round(v.reduce((a, b) => a + b, 0) / v.length);
const median = (v: number[]) => mean(middle([...v].sort((a, b) => a - b)));

function side(steps: ObservationStep[], fmt: Fmt): Side {
  const ran = steps.filter((s) => s.result !== "not_run");
  const none = { ms: null, app: "-", samples: ran.length, parts: null };
  if (!ran.length) return { ...none, text: "-", why: "not run" };
  const failed = ran.filter((s) => s.result !== "ok").length;
  if (failed) return { ...none, text: ran.length > 1 ? `failed (${failed} of ${ran.length})` : "failed", why: "failed" };
  const hidden = ran.filter(inBackground).length;
  if (hidden) {
    const text = ran.length === 1 ? stepTime(ran[0], fmt) : `${fmt(median(ran.map(leastMs)))} (${BACKGROUND}, ${hidden} of ${ran.length})`;
    return { ...none, text, why: "background", background_ms: Math.max(...ran.map(leastMs)) };
  }
  const ranges = ran.map(stepRange);
  if (ranges.some((r) => r)) {
    // One sample without an exact time makes the whole set a range: leaving it out would favour the others.
    const ends = ran.map((s, i) => ranges[i] ?? [s.duration_ms!, s.duration_ms!]);
    const highs = ends.map((e) => e[1]);
    return { ...none, why: "range", text: timeText(Math.min(...ends.map((e) => e[0]!)), highs.some((h) => h === null) ? null : Math.max(...(highs as number[])), fmt), app: "unknown" };
  }
  const mid = middle([...ran].sort((a, b) => a.duration_ms! - b.duration_ms!));
  const ms = mean(mid.map((s) => s.duration_ms!));
  const parts = ran.some((s) => s.app_api_ms === undefined) ? null : { app: mean(mid.map((s) => s.app_api_ms!)), third: mean(mid.map((s) => s.third_party_ms!)), other: mean(mid.map((s) => s.other_ms!)) };
  const app = !hasSplit(ran) ? "-" : !parts ? "unknown" : ms < MIN_SPLIT_MS ? "too short" : fmt(parts.app);
  return { ms, text: fmt(ms), app, samples: ran.length, parts };
}

const duringLoad = (s: ObservationStep) => !!s.start_phase && !!s.end_phase && s.start_phase !== "after_test" && s.end_phase !== "after_test";

/** One group per observed phase: peak and recovery must not share one median. */
export function baselineGroups(d: ReportData, fmt: Fmt = (ms) => `${ms} ms`): BaselineGroup[] {
  const base = d.baseline?.list ?? [];
  if (!base.length) return [];
  const inLoad = d.observations.list.map((o) => ({ ...o, steps: (o.steps ?? []).filter(duringLoad) })).filter((o) => o.steps.length);
  const of = (list: Pick<Observation, "steps">[], id: string) => list.flatMap((o) => o.steps.filter((s) => s.id === id));
  return [...new Set(inLoad.map((o) => o.phase_requested))].map((phase) => {
    const obs = inLoad.filter((o) => o.phase_requested === phase);
    const rows = base[0].steps.map(({ id, kind }): BaselineRow => {
      const b = side(of(base, id), fmt);
      const l = side(of(obs, id), fmt);
      const diff = b.ms === null || l.ms === null ? null : l.ms - b.ms;
      return { id, kind, base: b, load: l, diff_ms: diff, ratio: diff !== null && Math.abs(diff) >= MIN_CHANGE_MS && b.ms! > 0 ? Math.round((l.ms! / b.ms!) * 10) / 10 : null };
    });
    return { phase, samples: obs.length, rows };
  });
}

export const BASELINE_HEAD = ["Step", "Time without load", "Time during load", "Difference", "Ratio", "App API without load", "App API during load"];

export function baselineCells(r: BaselineRow, fmt: Fmt = (ms) => `${ms} ms`): string[] {
  const d = r.diff_ms;
  const diff = d === null ? "-" : `${d > 0 ? "+" : d < 0 ? "-" : ""}${fmt(Math.abs(d))}${d >= MIN_CHANGE_MS ? ", slower during load" : d <= -MIN_CHANGE_MS ? ", faster during load" : ""}`;
  return [r.base.text, r.load.text, diff, r.ratio === null ? "-" : `${r.ratio.toFixed(1)}x`, r.base.app, r.load.app];
}

/** Rows worth a line on the one-page summary: measured, and long, changed or without an exact time. */
export function notableRows(g: BaselineGroup): BaselineRow[] {
  const slow = (s: Side) => (s.background_ms ?? s.ms ?? 0) >= 300;
  const hidden = (r: BaselineRow) => r.base.background_ms !== undefined || r.load.background_ms !== undefined;
  return g.rows.filter((r) => r.kind === "measured" && r.load.text !== "-" && (hidden(r) ? slow(r.base) || slow(r.load) : r.diff_ms === null || Math.abs(r.diff_ms) >= MIN_CHANGE_MS || Math.max(r.base.ms!, r.load.ms!) >= 300));
}

const samples = (n: number) => (n === 1 ? "single sample" : `median of ${n} journeys`);

/** Plain sentences that belong with the tables, or say why there is no table. Empty for runs that need no baseline. */
export function baselineNotes(d: ReportData): string[] {
  const b = d.baseline;
  if (!b) return [];
  if (b.problem) return [`There is no comparison with a time without load: ${b.problem}. So this report cannot say how much slower the screen was during load.`];
  const groups = baselineGroups(d);
  const min = d.t0 && b.taken_at ? Math.round((Date.parse(d.t0) - Date.parse(b.taken_at)) / 60000) : null;
  const out = [`Without load: ${samples(b.list.length)}, taken ${b.taken_at ?? "at an unknown time"}${min === null ? "" : `, about ${min} min before the load started`}.`];
  if (b.incomplete) out.push(`The baseline was not complete: ${b.incomplete}.`);
  for (const g of groups) out.push(`During load (${g.phase}): ${samples(g.samples)}.`);
  if (!groups.length) out.push("Chrome did no step during the load, so there is nothing to compare.");
  else
    out.push(
      "The baseline always runs first, so a cold cache can make it look slower. The table shows what was slower or faster during load, not why.",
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
