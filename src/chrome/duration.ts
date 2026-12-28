/**
 * How long a browser step took. The plan's script gets into a page only some seconds after the page opened. When the
 * result was already visible then, nobody can say when it appeared: the time is a range, from the page load to that
 * first check, and duration_ms is null. Never use a range for a ratio or a "slowest" claim.
 */
export interface StepTime {
  duration_ms: number | null;
  /** [page load, first check]; the upper end is null in older files, which did not record it. */
  duration_range_ms?: [number, number | null];
  t_end_source?: string;
  /** false: the tab was hidden or not drawn during the step. Missing: not known, or a run from before this was recorded. */
  tab_visible?: boolean;
}

/** Chrome slows a page in the background, so such a time shows nothing: no ratio, no cause, no "slowest". */
export const inBackground = (s: StepTime): boolean => s.tab_visible === false;
export const BACKGROUND = "tab was in the background, not reliable";

/** The range, or null when the time is exact. Older files gave the page load as the duration ("navigation_timing"). */
export function stepRange(s: StepTime): [number, number | null] | null {
  return s.duration_range_ms ?? (s.t_end_source === "navigation_timing" ? [s.duration_ms ?? 0, null] : null);
}

/** The time the step took at least. */
export const leastMs = (s: StepTime): number => stepRange(s)?.[0] ?? s.duration_ms ?? 0;

/** `most`: undefined for an exact time, null when the upper end is not known. */
export function timeText(least: number, most: number | null | undefined, fmt: (ms: number) => string): string {
  return most === undefined ? fmt(least) : most === null ? `at least ${fmt(least)}` : `${fmt(least)} to ${fmt(most)}`;
}

export const stepTime = (s: StepTime, fmt: (ms: number) => string): string => timeText(leastMs(s), stepRange(s)?.[1], fmt) + (inBackground(s) ? ` (${BACKGROUND})` : "");

export interface MeasuredTime {
  /** At least this long; exact when measured_max_ms is absent. */
  measured_ms: number;
  /** Set when a page-open step is only known as a range; null when even the upper end is not known. */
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
