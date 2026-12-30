import type { Bundle } from "../validate.js";
import type { Profile } from "../schema/profile.js";
import { LAG_S, type Phase } from "../phases.js";

/** Every browser user starts one journey per this many seconds; the users start at different moments. */
export const PACE_S = 60;
/** Time for the first Chrome to open before the first journey is due. */
export const LEAD_S = 5;
/** A journey is planned only when it should end at least this long before its phase does. */
export const END_MARGIN_S = 10;
/** Assumed length of one journey until the baseline has measured it. */
export const JOURNEY_GUESS_S = 30;
/** A slowdown is named without "could be chance" only with this many good times of that step on each side. */
export const MIN_BASELINE = 3;
export const MIN_LOAD = 5;

export interface Start {
  id: string;
  user: number;
  at_s: number;
}

/**
 * When the journeys without load start, in seconds from `now_ms`. Every user waits as long as between two of its journeys
 * during load: PACE_S after the moment the start page of its first visit was ready, then PACE_S after each start. With a
 * shorter wait a connection could still be open here and closed during load, which looks like a slowdown.
 */
export function baselineStarts(ready_at_ms: number[], count: number, now_ms: number): Start[] {
  return Array.from({ length: count }, (_, i) => {
    const u = i % ready_at_ms.length;
    return { id: `baseline-${String(i + 1).padStart(2, "0")}`, user: u + 1, at_s: Math.max(0, (ready_at_ms[u] - now_ms) / 1000 + PACE_S * (1 + Math.floor(i / ready_at_ms.length))) };
  });
}
/** At most this much longer than without that wait, for the plan the human sees. */
export const BASELINE_WAIT_S = PACE_S - LEAD_S;

export const isK6Browser = (p: { browser_observation?: { enabled?: boolean; driver?: string } }): boolean => !!p.browser_observation?.enabled && p.browser_observation.driver === "k6_browser";

/** Stress, spike, custom and mixed tests: the browser users go on through all phases. In a load test they start in `steady`. */
export const everyPhase = (p: Pick<Profile, "browser_observation" | "test_type">): boolean => isK6Browser(p) && p.test_type !== "load";

/** Who starts when, in order: `count` journeys, or all that should end inside `window_s`. */
export function starts(users: number, name: string, limit: { count: number } | { window_s: number; journey_s: number }): Start[] {
  const out: Start[] = [];
  const fits = (at: number) => ("count" in limit ? out.length < limit.count : at + limit.journey_s + END_MARGIN_S <= limit.window_s);
  for (let i = 0; ; i++) {
    const at_s = LEAD_S + Math.floor(i / users) * PACE_S + Math.round(((i % users) * PACE_S) / users);
    if (!fits(at_s)) return out;
    out.push({ id: `${name}-${String(i + 1).padStart(2, "0")}`, user: (i % users) + 1, at_s });
  }
}

/** All phases: one row of starts from the first second of the load to its end. */
export const startsInLoad = (b: Pick<Bundle, "profile" | "timeline">, journey_s: number): Start[] =>
  starts(b.profile.browser_observation.browser_users, "journey", { window_s: b.timeline.total_s, journey_s });

/**
 * Per phase: how many journeys should run completely inside it, and how long it must be for MIN_LOAD of them wherever it
 * begins. A user whose journey takes longer than its minute can only start every second (third, ...) minute.
 */
export function journeysPerPhase(b: Pick<Bundle, "profile" | "timeline">, journey_s: number): { phase: Phase; planned: number; needs_s: number }[] {
  const every = Math.max(1, Math.ceil(journey_s / PACE_S)), end = journey_s + END_MARGIN_S;
  const all = startsInLoad(b, journey_s).filter((s) => Math.floor(s.at_s / PACE_S) % every === 0);
  // The worst case: the phase begins just after a start. The users start in the same minute, so the gaps differ.
  const users = b.profile.browser_observation.browser_users;
  const at = (i: number) => Math.floor(i / users) * PACE_S * every + Math.round(((i % users) * PACE_S) / users);
  const needs_s = Math.ceil(Math.max(...Array.from({ length: users }, (_, i) => at(i + MIN_LOAD) - at(i))) + end);
  return b.timeline.phases.map((phase) => ({ phase, planned: all.filter((s) => s.at_s >= phase.start_s && s.at_s + end <= phase.end_s).length, needs_s }));
}

/** Seconds of the phase left for the browser users: they start when the load was seen to be reached. */
export const windowOf = (p: Profile, ph: Phase): number => ph.end_s - ph.start_s - Math.min(p.browser_observation.settle, (ph.end_s - ph.start_s) * 0.2) - LAG_S;

/** Journeys the browser users should do during load. */
export function plannedJourneys(b: Pick<Bundle, "profile" | "timeline" | "observePhases">, journey_s = JOURNEY_GUESS_S): number {
  if (everyPhase(b.profile)) return startsInLoad(b, journey_s).length;
  return b.timeline.phases.filter((p) => b.observePhases.includes(p.name)).reduce((n, ph) => n + starts(b.profile.browser_observation.browser_users, ph.name, { window_s: windowOf(b.profile, ph), journey_s }).length, 0);
}
