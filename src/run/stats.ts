import { averageTarget, expectedJourneys, type Timeline, type Unit } from "../phases.js";

export interface Point {
  metric: string;
  /** seconds since T0 */
  t: number;
  value: number;
  tags: Record<string, string>;
}

export interface WindowStats {
  unit: Unit;
  started: number;
  dropped: number;
  /** journeys_per_minute: expected journey starts. users: 0 (closed model has no planned start count). */
  expected: number;
  /** users only: average target users and average active VUs in the window. */
  target_users: number | null;
  active_users: number | null;
  /** journeys_per_minute: started vs expected. users: active vs target users (iteration modes: completed vs planned at the end). */
  achieved_percent: number;
  dropped_percent: number;
  reached: boolean;
  p95_ms: number | null;
  p99_ms: number | null;
  avg_ms: number | null;
  /** Measured requests behind the percentiles. Absent in runs recorded before this field existed. */
  measured_total?: number;
  business_total: number;
  business_failed: number;
  http_total: number;
  http_failed: number;
  /** Iteration modes, whole phase only. */
  planned_iterations?: number;
}

export interface PhaseStats extends WindowStats {
  name: string;
  start_s: number;
  end_s: number;
  target_from: number;
  target_to: number;
  /** The run ended inside this phase: end_s is when, and the numbers are not judged. */
  interrupted?: true;
}

export interface JourneyStats extends WindowStats {
  journey: string;
}

export interface Bucket {
  t: number;
  started: number;
  expected: number;
  target_users: number | null;
  active_users: number | null;
  p95_ms: number | null;
  business_failed: number;
  http_failed: number;
  http_total: number;
}

export const BUCKET_S = 10;

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[idx] * 10) / 10;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** Accumulates k6 points so phase reachability and live numbers can be computed at any time. */
export class Stats {
  points: Point[] = [];
  constructor(
    public tl: Timeline,
    public tol: { min_achieved_percent: number; max_dropped_percent: number },
  ) {}

  add(p: Point) {
    this.points.push(p);
  }

  /**
   * Numbers for [a, b). `journey` filters to one journey of a mixed test (k6 tag `pj`).
   * `toEnd` also counts requests and journeys that finish after b. k6 records them when they finish, so without it
   * the slowest work of the last phase (timeouts) would belong to no phase. `lateStarts` also counts journeys that
   * started (or were dropped) after b: k6 can start the last planned one a few ms after the planned end.
   * For mixed journeys_per_minute tests, the whole window is reached only if every journey reached its own rate.
   */
  window(a: number, b: number, journey?: string, toEnd = false, lateStarts = false): WindowStats {
    const tl = journey ? (this.tl.parts?.find((x) => x.journey === journey)?.timeline ?? this.tl) : this.tl;
    const mine = (p: Point) => p.t >= a && p.t < b && (!journey || p.tags.pj === journey);
    const finished = (p: Point) => p.t >= a && (toEnd || p.t < b) && (!journey || p.tags.pj === journey);
    const start = (p: Point) => p.t >= a && (lateStarts || p.t < b) && (!journey || p.tags.pj === journey);
    const started = this.count("journey_started", start);
    const dropped = this.count("dropped_iterations", start);
    const lat = this.points.filter((p) => p.metric === "http_req_duration" && p.tags.kind === "measured" && finished(p)).map((p) => p.value);
    const biz = this.points.filter((p) => p.metric === "business_success" && finished(p));
    const http = this.points.filter((p) => p.metric === "http_req_failed" && finished(p));
    const common = {
      unit: tl.unit,
      started,
      dropped,
      p95_ms: percentile(lat, 95),
      p99_ms: percentile(lat, 99),
      avg_ms: lat.length ? r1(lat.reduce((s, v) => s + v, 0) / lat.length) : null,
      measured_total: lat.length,
      business_total: biz.length,
      business_failed: biz.filter((p) => p.value === 0).length,
      http_total: http.length,
      http_failed: http.filter((p) => p.value === 1).length,
    };

    if (tl.unit === "users") {
      // Closed model: check that the planned virtual users were really active. `vus` is a global k6 gauge,
      // so a single journey of a mixed users test is not checked on its own.
      const target = averageTarget(tl, a, b);
      const vus = this.points.filter((p) => p.metric === "vus" && p.t >= a && p.t < b).map((p) => p.value);
      const active = vus.length ? (tl.iterations ? vus.reduce((m, v) => (v > m ? v : m), 0) : vus.reduce((s, v) => s + v, 0) / vus.length) : null;
      const achieved_percent = journey && this.tl.parts ? 100 : target > 0 ? (active === null ? 0 : Math.round((active / target) * 1000) / 10) : 100;
      return {
        ...common,
        expected: 0,
        target_users: r1(target),
        active_users: active === null ? null : r1(active),
        achieved_percent,
        dropped_percent: 0,
        reached: achieved_percent >= this.tol.min_achieved_percent || (active !== null && active >= target - 1),
      };
    }

    const expected = expectedJourneys(tl, a, b);
    const achieved_percent = expected > 0 ? Math.round((started / expected) * 1000) / 10 : 100;
    const dropped_percent = expected > 0 ? Math.round((dropped / expected) * 1000) / 10 : 0;
    // Small samples: allow one journey of slack so a 2-journey window is not "not reached" by rounding.
    let reached =
      (achieved_percent >= this.tol.min_achieved_percent || started >= expected - 1) && (dropped_percent <= this.tol.max_dropped_percent || dropped <= 1);
    if (!journey && this.tl.parts) reached = reached && this.tl.parts.every((x) => this.window(a, b, x.journey, toEnd, lateStarts).reached);
    return { ...common, expected: r1(expected), target_users: null, active_users: null, achieved_percent, dropped_percent, reached };
  }

  /** `untilS`: the run ended inside this phase, at this second. `finished`: the run came to its normal end. */
  phaseStats(name: string, untilS?: number, finished = false): PhaseStats {
    const ph = this.tl.phases.find((p) => p.name === name)!;
    const end = untilS === undefined ? ph.end_s : Math.min(ph.end_s, untilS);
    const last = untilS === undefined && ph === this.tl.phases[this.tl.phases.length - 1];
    const w = this.window(ph.start_s, end, undefined, last, last && finished);
    if (this.tl.iterations && untilS === undefined) {
      // Iteration modes: the load is "reached" when the planned journeys were all started before max_duration.
      // Short runs can finish before k6 samples the `vus` gauge (about once per second): then only the
      // journey count decides.
      const pct = Math.round((w.started / this.tl.iterations) * 1000) / 10;
      const usersOk = w.active_users === null || w.reached;
      w.planned_iterations = this.tl.iterations;
      w.achieved_percent = w.active_users === null ? pct : Math.min(w.achieved_percent, pct);
      w.reached = usersOk && w.started >= this.tl.iterations;
    }
    const cut = untilS === undefined ? {} : { end_s: r1(end), interrupted: true as const };
    return { name, start_s: ph.start_s, end_s: ph.end_s, target_from: ph.rate_from, target_to: ph.rate_to, ...w, ...cut };
  }

  /** Whole-run numbers per journey of a mixed test, from the end of warmup. `endedAt`: see phasesRun. */
  journeyStats(endedAt: number | null = null): JourneyStats[] {
    if (!this.tl.parts) return [];
    const from = this.tl.phases.find((p) => p.name === "steady")?.start_s ?? 0;
    const to = Math.min(this.tl.total_s, endedAt ?? Infinity);
    if (to <= from) return [];
    return this.tl.parts.map((x) => ({ journey: x.journey, ...this.window(from, to, x.journey, to === this.tl.total_s, endedAt === null) }));
  }

  buckets(endedAt: number | null = null): Bucket[] {
    const out: Bucket[] = [];
    const lastPoint = this.points.reduce((m, p) => (p.t > m ? p.t : m), 0); // no spread: runs can have millions of points
    // Iteration modes end when the journeys are done, usually well before max_duration.
    const last = endedAt !== null && endedAt < this.tl.total_s ? endedAt : this.tl.open_ended ? lastPoint + 1 : Math.max(this.tl.total_s, lastPoint);
    for (let t = 0; t < last; t += BUCKET_S) {
      const w = this.window(t, t + BUCKET_S);
      out.push({
        t,
        started: w.started,
        expected: w.expected,
        target_users: w.target_users,
        active_users: w.active_users,
        p95_ms: w.p95_ms,
        business_failed: w.business_failed,
        http_failed: w.http_failed,
        http_total: w.http_total,
      });
    }
    return out;
  }

  private count(metric: string, keep: (p: Point) => boolean) {
    let n = 0;
    for (const p of this.points) if (p.metric === metric && keep(p)) n += p.value;
    return n;
  }
}
