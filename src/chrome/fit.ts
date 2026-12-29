import type { Bundle } from "../validate.js";
import { LAG_S } from "../phases.js";
import { formatDuration } from "../util/duration.js";
import type { ChromePlan } from "./plan.js";

/**
 * Does the Chrome journey end inside the phase it observes? A journey that ends later describes a customer without
 * load, so this is checked before the load starts. The time comes from the baseline of this run (same plan, same
 * observer) or, without one, from the size of the plan.
 */

/** The journey must end at least this long before its phase does: steps can be slower during load. */
export const FIT_MARGIN_S = 30;

export interface ChromeTime {
  /** From the go-ahead to the first step: the observer starts, reads the plan and writes the first browser call. */
  setup_s: number;
  /** First step to last, with the pauses between the browser calls. */
  journey_s: number;
  source: "baseline" | "estimate";
}

/**
 * Fitted to 17 real journeys with plans of 21,000 to 142,000 characters: at most 7% too short and 25% too long. The
 * observer writes the plan out again for every journey, so its size decides the time.
 */
const START_S = 26;
const CALL_S = 8;
const S_PER_1000_CHARS = 2.1;
const STEP_S = 0.5;

export function estimateChromeTime(plan: Pick<ChromePlan, "chunks" | "steps">): ChromeTime {
  const write = plan.chunks.map((c) => (JSON.stringify(c).length / 1000) * S_PER_1000_CHARS);
  const waits = plan.chunks.flat().reduce((s, i) => s + (i.input.action === "wait" ? Number(i.input.duration) : 0), 0);
  return { setup_s: START_S + write[0], journey_s: write.slice(1).reduce((s, w) => s + CALL_S + w, 0) + plan.steps.length * STEP_S + waits, source: "estimate" };
}

/** Phases that end too early for their Chrome journey, one sentence each. Empty when all fit. */
export function fitProblems(b: Pick<Bundle, "profile" | "timeline" | "observePhases">, t: ChromeTime): string[] {
  const bo = b.profile.browser_observation;
  const chrome = bo.journeys_per_phase * (t.setup_s + t.journey_s);
  return b.observePhases.flatMap((name) => {
    const ph = b.timeline.phases.find((p) => p.name === name)!;
    const lasts = ph.end_s - ph.start_s;
    // As in runTest: Chrome gets its go-ahead after the settle time, once k6's numbers for it are in.
    const end = Math.min(bo.settle, lasts * 0.2) + LAG_S + chrome;
    if (end <= lasts - FIT_MARGIN_S) return [];
    const need = Math.ceil((bo.settle + LAG_S + chrome + FIT_MARGIN_S) / 10) * 10;
    return [
      `phase "${name}" lasts ${formatDuration(lasts)}, but its Chrome observation would end about ${Math.round(end)}s after the phase starts (${t.source === "baseline" ? "measured in the baseline" : "estimated from the size of the Chrome plan"}) and must end at least ${FIT_MARGIN_S}s before the phase does. The phase needs to last at least ${formatDuration(need)}`,
    ];
  });
}
