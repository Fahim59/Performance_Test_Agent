import { MIN_BASELINE, MIN_LOAD } from "../browser/pace.js";
import type { PhaseStats } from "../run/stats.js";
import { baselineGroups, type BaselineRow } from "./baseline.js";
import { busyInBaseline, busyInPhase, couldBeSlower, didStep, enoughSamples, onlyTooLate, stepRows, stuckCustomers } from "./browser.js";
import { isSlower } from "./statement.js";
import { finished, phasesOf, stuckAt, type Observation, type ReportData } from "./summarize.js";
import { human, secs } from "./summary.js";

/**
 * Stress, spike, custom and mixed tests with the k6 browser users: what the customers felt in each phase. A step counts
 * for a phase only when it ran completely inside it: a step that began at one load level and ended at the next tells
 * nothing sure about either. "fine" is said only when it is known; everything else is "unknown", with the reason.
 */
export interface PhaseResult {
  phase: PhaseStats;
  /** Journeys that ran in the phase, also those that only began or ended there. */
  journeys: Observation[];
  finished: number;
  /** Journeys that got stuck in it. */
  stuck: Observation[];
  /** The load machine was too busy: no time is judged, and a step that only took too long may be the machine's fault. */
  busy: string | null;
  /** Measured steps with an exact time on both sides. */
  compared: BaselineRow[];
  /** Clearly slower than without load, with enough journeys; the one that grew most first. */
  slower: BaselineRow[];
  state: "failed" | "slower" | "fine" | "unknown";
  /** What keeps the phase from being called fine; also set when it is slower or failed. */
  why: string | null;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export const isHeld = (p: PhaseStats): boolean => p.target_from === p.target_to && p.name !== "warmup";
export const loadText = (d: ReportData, p: PhaseStats): string =>
  `${p.target_from === p.target_to ? p.target_to : `${p.target_from} to ${p.target_to}`}${d.unit === "users" ? ` user${p.target_to === 1 && p.target_from === 1 ? "" : "s"}` : "/min"}`;
export const phaseText = (d: ReportData, p: PhaseStats): string => `${human(p.name)} (${loadText(d, p)})`;

/** Got stuck for a reason that is not possibly the load machine's. */
export const surelyStuck = (d: ReportData, o: Observation): boolean => {
  const s = stuckAt(o);
  return !!s && !(onlyTooLate(o) && phasesOf(s).some((p) => busyInPhase(d, p)));
};

/** The step in which the customer got stuck ran in more than one phase: nobody can say which one was too much. */
const crossedPhases = (o: Observation): boolean => phasesOf(stuckAt(o)!).length > 1;

export interface Crossing { phases: string[]; where: string; what: string; stuck: Observation[] }
/** Customers who got stuck in such a step, by the phases it ran in; the earliest first. */
export function crossings(d: ReportData): Crossing[] {
  const list = d.observations.list, by = new Map<string, Observation[]>();
  for (const o of list) if (stuckAt(o) && crossedPhases(o) && surelyStuck(d, o)) { const k = phasesOf(stuckAt(o)!).join(); by.set(k, [...(by.get(k) ?? []), o]); }
  const at = (n: string) => d.load.phases.findIndex((p) => p.name === n);
  return [...by.values()].map((stuck) => {
    const phases = [...phasesOf(stuckAt(stuck[0])!)].sort((a, b) => at(a) - at(b)), text = (n: string) => phaseText(d, d.load.phases[at(n)]);
    const ran = list.filter((o) => (o.steps ?? []).some((s) => s.result !== "not_run" && phasesOf(s).some((p) => phases.includes(p))));
    const c = stuckCustomers(ran.filter((o) => stuck.includes(o) || !stuckAt(o)))!;
    return { phases, where: `between ${text(phases[0])} and ${text(phases.at(-1)!)}`, what: `${c.stuck} of ${count(c.of, "customer")} could not finish: ${c.what}`, stuck };
  }).sort((a, b) => at(a.phases[0]) - at(b.phases[0]));
}

/** Measured steps that ran during load but never got an exact time to compare: nothing is known about them. */
export const neverCompared = (d: ReportData): string[] => {
  const rows = baselineGroups(d, secs).flatMap((g) => g.rows).filter((r) => r.kind === "measured");
  return [...new Set(rows.map((r) => r.id))].filter((id) => !rows.some((r) => r.id === id && r.diff_ms !== null));
};

export function phaseResults(d: ReportData): PhaseResult[] {
  const groups = baselineGroups(d, secs);
  const measured = (name: string) => (groups.find((g) => g.phases.length === 1 && g.phases[0] === name)?.rows ?? []).filter((r) => r.kind === "measured");
  const crossed = crossings(d);
  // A step that has an exact time in one phase must have one in every phase that is called fine.
  const known = new Set(d.load.phases.flatMap((p) => measured(p.name).filter((r) => r.diff_ms !== null).map((r) => r.id)));
  return d.load.phases.map((phase): PhaseResult => {
    const journeys = d.observations.list.filter((o) => (o.steps ?? []).some((s) => s.result !== "not_run" && phasesOf(s).includes(phase.name)));
    const stuck = journeys.filter((o) => { const s = stuckAt(o); return s && phasesOf(s).includes(phase.name); });
    const rows = measured(phase.name), compared = rows.filter((r) => r.diff_ms !== null);
    const busy = busyInPhase(d, phase.name);
    const enough = (r: BaselineRow) => enoughSamples(r.base.samples, r.load.samples);
    const grew = compared.filter((r) => isSlower(r.base.ms!, r.diff_ms!)).sort((a, b) => b.diff_ms! - a.diff_ms!);
    const slower = grew.filter((r) => !r.uneven && enough(r));
    // Journeys and reliable times are counted apart: one time that is not reliable makes no journey a bad one.
    const good = Math.min(...(compared.length ? compared.map((r) => didStep(r.load)) : [journeys.filter(finished).length]));
    const fewTimes = compared.find((r) => !enough(r) && couldBeSlower(r.load));
    const maybe = grew.find((r) => !enough(r)), uneven = grew.find((r) => r.uneven);
    const noTime = [...known].filter((id) => !compared.some((r) => r.id === id));
    const why =
      phase.interrupted ? "the test was cut off in it"
      : !journeys.length ? "no browser journey ran in it"
      : busy ? `${busy}${stuck.length ? `; ${count(stuck.length, "customer")} did not get a result in time` : ""}`
      : stuck.some(crossedPhases) ? `${count(stuck.filter(crossedPhases).length, "customer")} got stuck in a step that ran in more than one phase${crossed.length ? ` (${[...new Set(crossed.filter((c) => c.phases.includes(phase.name)).map((c) => c.where))].join(", ")})` : ""}`
      : !d.baseline?.list.length ? "there is no time without load to compare with"
      : busyInBaseline(d) ? busyInBaseline(d)
      : good < MIN_LOAD ? `only ${count(good, "good browser journey")} in it, ${MIN_LOAD} are needed${maybe ? `; ${human(maybe.id)} looked slower, which could be chance` : ""}`
      : compared.some((r) => didStep(r.base) < MIN_BASELINE) ? `fewer than ${MIN_BASELINE} good journeys without load`
      : fewTimes ? `only ${count(fewTimes.load.samples, "reliable time")} of ${human(fewTimes.id)} in it and ${fewTimes.base.samples} without load, ${MIN_LOAD} and ${MIN_BASELINE} are needed${maybe ? `; ${human(maybe.id)} looked slower, which could be chance` : ""}`
      : uneven ? `${human(uneven.id)} took longer in third-party services, but the browser users had waited differently without load`
      : !compared.length ? "no step has an exact time on both sides"
      : noTime.length ? `${noTime.map(human).join(", ")} has no exact time in it`
      : !phase.reached ? `the planned load was not reached (${phase.achieved_percent}%)`
      : null;
    const state = stuck.some((o) => surelyStuck(d, o) && !crossedPhases(o)) ? "failed" : slower.length ? "slower" : why ? "unknown" : "fine";
    return { phase, journeys, finished: journeys.filter(finished).length, stuck, busy, compared, slower, state, why };
  });
}

/** "2 of 6 customers could not finish: Save did not show its result within 30 s" for the customers of one phase. Who got stuck across phases is told by crossings(). */
export function stuckInPhase(r: PhaseResult): string {
  const c = stuckCustomers(r.journeys.filter((o) => !stuckAt(o) || (r.stuck.includes(o) && !crossedPhases(o))));
  return c ? `${c.stuck} of ${count(c.of, "customer")} could not finish: ${c.what}` : "";
}

export const PHASE_HEAD = ["Phase", "Load", "Browser journeys", "Finished", "Failed", "Slowest steps", "Compared with no load", "Computer CPU", "Customers"];
export const PHASE_NOTE = `Journeys: all that ran in the phase; one that crossed into the next phase is counted in both, as failed only where it got stuck. Step times are the median and the slowest of the journeys that did the step completely inside the phase. "Slower" needs at least ${MIN_LOAD} of them, and ${MIN_BASELINE} without load. "Not judged" means that nothing can be said, not that it was fine.`;
const STATE = { failed: "could not finish", slower: "clearly slower", fine: "fine", unknown: "not judged" };
const SHOWN_STEPS = 2;

/** One row per phase. The one-page summary leaves out ramps where nobody got stuck. */
export function phaseRows(d: ReportData, all: boolean): string[][] {
  return phaseResults(d).filter((r) => all || isHeld(r.phase) || r.stuck.length > 0 || r.state === "slower").map((r) => {
    const m = d.browser_users?.phase_machines?.[r.phase.name];
    const kinds = new Map(d.observations.list.flatMap((o) => o.steps ?? []).map((s) => [s.id, s.kind]));
    const steps = r.busy ? [] : stepRows(d, secs, (s) => s.samples > 0, r.phase.name, true).filter(([id]) => kinds.get(id) === "measured").slice(0, SHOWN_STEPS).map(([id, text]) => `${human(id)} ${text}`);
    const top = r.slower[0] ?? [...r.compared].sort((a, b) => b.diff_ms! - a.diff_ms!)[0];
    const change = top ? `${human(top.id)} ${top.diff_ms! < 0 ? "-" : "+"}${secs(Math.abs(top.diff_ms!))}${top.ratio === null ? "" : ` (${top.ratio.toFixed(1)}x)`}` : "-";
    return [
      human(r.phase.name), loadText(d, r.phase), String(r.journeys.length), String(r.finished), String(r.stuck.length),
      r.busy ? "not reliable: computer too busy" : steps.join("; ") || "-", change,
      m ? `${m.cpu_avg_percent}% (up to ${m.cpu_max_percent}%)` : "-", `${STATE[r.state]}${r.state === "unknown" ? `: ${r.why}` : ""}`,
    ];
  });
}
