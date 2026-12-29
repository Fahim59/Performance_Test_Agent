import type { Profile } from "./schema/profile.js";

/**
 * What the load numbers mean:
 *   journeys_per_minute - open model (arrival rate): k6 starts this many journeys per minute
 *   users               - closed model (virtual users): this many users repeat the journey back to back
 */
export type Unit = "journeys_per_minute" | "users";

/** k6's JSON output flushes about once per second; wait this long before judging a time window. */
export const LAG_S = 3;

/**
 * A stage, same semantics as k6 ramping executors: go linearly from the previous target to
 * `target` over `duration` seconds. Target is in the timeline's unit.
 */
export interface Stage {
  duration: number;
  target: number;
}

export interface Phase {
  name: string;
  start_s: number;
  end_s: number;
  /** Target at phase start / end, in the timeline's unit (journeys/min or users). Equal for flat phases. */
  rate_from: number;
  rate_to: number;
  kind: "flat" | "ramp";
}

export interface Timeline {
  unit: Unit;
  start_rate: number;
  stages: Stage[];
  phases: Phase[];
  total_s: number;
  /** Highest target, in the timeline's unit. */
  peak_rate: number;
  /** Iteration modes only: planned number of journeys. The run may end before total_s (= max_duration). */
  iterations?: number;
  open_ended?: boolean;
  /** Mixed tests only: one sub-timeline per journey with the same phase names. Top-level targets are the sums. */
  parts?: { journey: string; timeline: Timeline }[];
}

class Builder {
  phases: Phase[] = [];
  stages: Stage[] = [];
  t = 0;
  constructor(public current: number) {}
  push(name: string, duration: number, to: number) {
    if (duration <= 0) return;
    const from = this.current;
    this.stages.push({ duration, target: to });
    this.phases.push({ name, start_s: this.t, end_s: this.t + duration, rate_from: from, rate_to: to, kind: from === to ? "flat" : "ramp" });
    this.t += duration;
    this.current = to;
  }
  done(unit: Unit, start: number, extra: Partial<Timeline> = {}): Timeline {
    const peak_rate = Math.max(start, ...this.stages.map((s) => s.target));
    return { unit, start_rate: start, stages: this.stages, phases: this.phases, total_s: this.t, peak_rate, ...extra };
  }
}

/** Warmup (optional ramp from 0) + steady at `target`. Used by load (rate / users) and each mixed journey. */
function warmupSteady(unit: Unit, target: number, duration: number, warmup?: number): Timeline {
  const b = new Builder(warmup ? 0 : target);
  if (warmup) b.push("warmup", warmup, target);
  b.push("steady", duration, target);
  return b.done(unit, warmup ? 0 : target);
}

export function buildTimeline(p: Profile): Timeline {
  if (p.test_type === "load") {
    const l = p.load;
    if (l.mode === "rate") return warmupSteady("journeys_per_minute", l.journeys_per_minute!, l.duration!, l.warmup);
    if (l.mode === "users_duration") return warmupSteady("users", l.users!, l.duration!, l.warmup);
    // Iteration modes: one phase that lasts at most max_duration; k6 ends earlier when the iterations are done.
    const iterations = l.mode === "shared_iterations" ? l.iterations! : l.iterations_per_user! * l.users!;
    const b = new Builder(l.users!);
    b.push("steady", l.max_duration!, l.users!);
    return b.done("users", l.users!, { iterations, open_ended: true });
  }

  if (p.test_type === "stress") {
    const s = p.stress;
    const b = new Builder(s.start_rate);
    let rate = s.start_rate;
    let n = 1;
    while (rate <= s.max_rate + 1e-9) {
      if (n > 1) b.push(`ramp_to_step_${n}`, s.ramp_between_steps, rate);
      b.push(`step_${n}`, s.step_duration, rate);
      rate += s.step_size;
      n++;
    }
    return b.done("journeys_per_minute", s.start_rate);
  }

  if (p.test_type === "spike") {
    const s = p.spike;
    const b = new Builder(s.normal_rate);
    b.push("normal", s.normal_duration, s.normal_rate);
    b.push("ramp_up", s.ramp_speed, s.peak_rate);
    b.push("peak", s.peak_duration, s.peak_rate);
    b.push("ramp_down", s.ramp_speed, s.normal_rate);
    b.push("recovery", s.recovery_duration, s.normal_rate);
    return b.done("journeys_per_minute", s.normal_rate);
  }

  if (p.test_type === "custom") {
    const c = p.custom;
    const b = new Builder(c.start_at);
    c.stages.forEach((s, i) => b.push(s.name ?? `stage_${i + 1}`, s.duration, s.target));
    return b.done(c.unit, c.start_at);
  }

  // mixed
  const m = p.mixed;
  const unit: Unit = m.journeys[0].users !== undefined ? "users" : "journeys_per_minute";
  const parts = m.journeys.map((j) => ({ journey: j.journey, timeline: warmupSteady(unit, (j.users ?? j.journeys_per_minute)!, m.duration, m.warmup) }));
  const total = m.journeys.reduce((a, j) => a + (j.users ?? j.journeys_per_minute)!, 0);
  const sum = warmupSteady(unit, total, m.duration, m.warmup);
  return { ...sum, parts };
}

/** Default phases to observe when the profile does not say. */
export function defaultObservePhases(tl: Timeline, testType: Profile["test_type"]): string[] {
  if (testType === "load" || testType === "mixed") return ["steady"];
  if (testType === "spike") return ["peak", "recovery"];
  if (testType === "stress") {
    const steps = tl.phases.filter((p) => p.name.startsWith("step_"));
    return [steps[steps.length - 1].name];
  }
  // custom: the longest phase at the highest target
  const top = Math.max(...tl.phases.map((p) => Math.min(p.rate_from, p.rate_to)));
  const best = tl.phases.filter((p) => Math.min(p.rate_from, p.rate_to) === top).sort((a, b) => b.end_s - b.start_s - (a.end_s - a.start_s))[0];
  return [best.name];
}

/**
 * Resolve aliases in observe_during. Stress supports "first_step", "last_step", "all_steps".
 * Returns unknown names separately so validation can report them.
 */
export function resolveObservePhases(tl: Timeline, requested: string[]): { phases: string[]; unknown: string[] } {
  const names = tl.phases.map((p) => p.name);
  const steps = names.filter((n) => n.startsWith("step_"));
  const out: string[] = [];
  const unknown: string[] = [];
  for (const r of requested) {
    if (r === "first_step" && steps.length) out.push(steps[0]);
    else if (r === "last_step" && steps.length) out.push(steps[steps.length - 1]);
    else if (r === "all_steps" && steps.length) out.push(...steps);
    else if (names.includes(r)) out.push(r);
    else unknown.push(r);
  }
  return { phases: [...new Set(out)], unknown };
}

/** Target (in the timeline's unit) at second t. */
export function rateAt(tl: Timeline, t: number): number {
  for (const ph of tl.phases) {
    if (t >= ph.start_s && t < ph.end_s) {
      const f = (t - ph.start_s) / (ph.end_s - ph.start_s);
      return ph.rate_from + (ph.rate_to - ph.rate_from) * f;
    }
  }
  return 0;
}

/** Integral of the target curve between a and b, in target x seconds. */
function integral(tl: Timeline, a: number, b: number): number {
  let total = 0;
  for (const ph of tl.phases) {
    const lo = Math.max(a, ph.start_s);
    const hi = Math.min(b, ph.end_s);
    if (hi <= lo) continue;
    const r1 = rateAt(tl, lo);
    const r2 = ph.end_s === hi ? ph.rate_to : rateAt(tl, hi);
    total += ((r1 + r2) / 2) * (hi - lo);
  }
  return total;
}

/** Expected number of journey starts between a and b seconds. Only meaningful for journeys_per_minute timelines. */
export function expectedJourneys(tl: Timeline, a: number, b: number): number {
  return tl.unit === "journeys_per_minute" ? integral(tl, a, b) / 60 : 0;
}

/** Average target users between a and b seconds (users timelines). */
export function averageTarget(tl: Timeline, a: number, b: number): number {
  const lo = Math.max(0, a);
  const hi = Math.min(tl.total_s, b);
  return hi > lo ? integral(tl, lo, hi) / (hi - lo) : 0;
}

/**
 * Phases that ran. `endedAt` is the second a stopped or failed run ended; null for a normal end, which runs every
 * phase even when k6 exits before total_s (iteration modes).
 */
export function phasesRun(tl: Timeline, endedAt: number | null): { phase: Phase; interrupted: boolean }[] {
  if (endedAt === null) return tl.phases.map((phase) => ({ phase, interrupted: false }));
  return tl.phases.filter((p) => p.start_s < endedAt).map((phase) => ({ phase, interrupted: endedAt < phase.end_s }));
}

export function phaseAt(tl: Timeline, t: number): Phase | undefined {
  if (t < 0) return undefined;
  return tl.phases.find((p) => t >= p.start_s && t < p.end_s) ?? (t >= tl.total_s ? undefined : tl.phases[0]);
}

export const unitLabel = (u: Unit) => (u === "users" ? " users" : "/min");
