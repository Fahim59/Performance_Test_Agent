/**
 * How long a browser step took. The plan's script gets into a page only some seconds after the page opened. When the
 * result was already visible then, nobody can say when it appeared: the time is a range, from the page's first paint to
 * that first check, and duration_ms is null. On a very heavy page the script may not look often, so the result can also be
 * seen late: then the range runs from the previous look to the look that found it ("late"). Never use a range for a ratio or a "slowest" claim.
 */
export interface StepTime {
  duration_ms: number | null;
  /** [first moment the page could show anything, first check]; the upper end is null when it is not known. */
  duration_range_ms?: [number, number | null];
  t_end_source?: string;
  /** How long before it was seen the result may already have been there: the time since the previous look, 0 when seen at once. */
  late_ms?: number;
  nav?: { ttfb_ms?: number; first_paint_ms?: number };
  /** false: the tab was hidden or not drawn during the step. Missing: not known, or a run from before this was recorded. */
  tab_visible?: boolean;
}

/** Chrome slows a page in the background, so such a time shows nothing: no ratio, no cause, no "slowest". */
export const inBackground = (s: StepTime): boolean => s.tab_visible === false;
export const BACKGROUND = "tab was in the background, not reliable";

/**
 * The range, or null when the time is exact. It starts when the page could first show anything: its first paint, or, in
 * files from before that was recorded, the first byte from the server. Those files used the page's load event, which is
 * too late: content can be visible long before it. The oldest gave it as the duration ("navigation_timing").
 */
export function stepRange(s: StepTime): [number, number | null] | null {
  const r = s.duration_range_ms ?? (s.t_end_source === "navigation_timing" ? ([s.duration_ms ?? 0, null] as [number, null]) : null);
  return r && s.t_end_source !== "late" && s.nav?.first_paint_ms === undefined ? [Math.min(r[0], s.nav?.ttfb_ms ?? 0), r[1]] : r;
}

/** The oldest files have no upper end, but the next step can only have started after the result was seen. */
export function boundRanges<T extends StepTime & { started_at_ms?: number }>(steps: T[]): T[] {
  return steps.map((s, i) => {
    const r = stepRange(s), next = steps[i + 1]?.started_at_ms;
    return r && r[1] === null && next && s.started_at_ms ? { ...s, duration_ms: null, duration_range_ms: [r[0], next - s.started_at_ms] } : s;
  });
}

/** The time the step took at most, as far as known. */
export const mostMs = (s: StepTime): number => { const r = stepRange(s); return r ? (r[1] ?? Infinity) : (s.duration_ms ?? 0); };

/** The time the step took at least. */
export const leastMs = (s: StepTime): number => stepRange(s)?.[0] ?? s.duration_ms ?? 0;

/** `most`: undefined for an exact time, null when the upper end is not known. */
export function timeText(least: number, most: number | null | undefined, fmt: (ms: number) => string): string {
  return most === undefined ? fmt(least) : most === null ? (least ? `at least ${fmt(least)}` : "not known") : `${fmt(least)} to ${fmt(most)}`;
}

export const stepTime = (s: StepTime, fmt: (ms: number) => string): string => timeText(leastMs(s), stepRange(s)?.[1], fmt) + (inBackground(s) ? ` (${BACKGROUND})` : "");

export interface MeasuredTime {
  /** At least this long; exact when measured_max_ms is absent. */
  measured_ms: number;
  /** Set when a step is only known as a range; null when even the upper end is not known. */
  measured_max_ms?: number | null;
  measured_in_background?: boolean;
}

/** Time of the measured steps together: exact, or a range as soon as one of them is a range. */
export function measuredTime(steps: (StepTime & { kind: string })[]): MeasuredTime {
  const m = steps.filter((s) => s.kind === "measured");
  const measured_ms = m.reduce((a, s) => a + leastMs(s), 0);
  const bg = m.some(inBackground) ? { measured_in_background: true } : {};
  if (!m.some(stepRange)) return { measured_ms, ...bg };
  const most = m.map((s) => (stepRange(s) ? stepRange(s)![1] : (s.duration_ms ?? 0)));
  return { measured_ms, measured_max_ms: most.includes(null) ? null : (most as number[]).reduce((a, b) => a + b, 0), ...bg };
}

export const measuredText = (o: Partial<MeasuredTime>, fmt: (ms: number) => string): string =>
  timeText(o.measured_ms ?? 0, o.measured_max_ms, fmt) + (o.measured_in_background ? ` (${BACKGROUND})` : "");
