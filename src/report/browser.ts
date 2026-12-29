import { MIN_BASELINE, MIN_LOAD } from "../browser/pace.js";
import { BUSY_AVG_PERCENT, BUSY_PEAK_PERCENT, BUSY_PEAK_SHARE, tooBusy, type Machine } from "../browser/machine.js";
import type { BrowserUsersResult } from "../browser/users.js";
import { baselineId } from "../baseline.js";
import { paths, readJson } from "../util/paths.js";
import { manySide, type Side } from "./baseline.js";
import { finished, phasesOf, ranOutsideLoad, stuckAt, type Observation, type ObservationStep, type ReportData } from "./summarize.js";
import { human, secs } from "./summary.js";

/** What only runs with the k6 browser users have. Undefined in every run with Claude in Chrome, whose reports stay as they were. */
export interface BrowserUsersData {
  users: number;
  planned: number;
  started: number;
  skipped: number;
  not_started: number;
  /** Results of journeys that are missing: a customer who could not finish may be among them. */
  lost: number;
  error: string | null;
  machine: Machine | null;
  web_vitals: BrowserUsersResult["web_vitals"];
  baseline: { machine: Machine | null; web_vitals: BrowserUsersResult["web_vitals"] } | null;
}

export function browserUsersOf(runId: string, profile: any, saved: number): BrowserUsersData | undefined {
  const bo = profile.browser_observation;
  if (!bo?.enabled || bo.driver !== "k6_browser") return undefined;
  const r = readJson<BrowserUsersResult>(paths.runFile(runId, "browser-users.json"));
  const b = readJson<BrowserUsersResult>(paths.runFile(baselineId(runId), "browser-users.json"));
  return {
    users: bo.browser_users, planned: r?.planned ?? 0, started: r?.started ?? 0, skipped: r?.skipped.length ?? 0, not_started: r?.not_started ?? 0,
    lost: r ? Math.max(r.lost ?? 0, r.started - saved) : saved ? 1 : 0,
    error: r ? r.error : saved ? "the record of the browser users is missing" : "the browser users did not run", machine: r?.machine ?? null, web_vitals: r?.web_vitals ?? {},
    baseline: b ? { machine: b.machine, web_vitals: b.web_vitals } : null,
  };
}

const cpu = (m: Machine) => `CPU ${m.cpu_avg_percent}% on average${m.peak_share > BUSY_PEAK_SHARE ? `, at ${BUSY_PEAK_PERCENT}% or more for ${Math.round(m.peak_share * 100)}% of the time` : ""}`;
const busy = (m: Machine | null | undefined, when: string) => (m && tooBusy(m) ? `the load machine was too busy ${when} (${cpu(m)}), so the measured times are not reliable` : null);
/** Why the times during load cannot be trusted, or null. */
export const busyInLoad = (d: ReportData): string | null => busy(d.browser_users?.machine, "during the load");
export const busyInBaseline = (d: ReportData): string | null => busy(d.browser_users?.baseline?.machine, "while the times without load were taken");

/** The browser or its tab went away: that says nothing about the site, so it is no FAIL. It is no PASS either: that customer's result is not known. */
export const browserGone = (o: Observation): boolean => o.failure_cause === "tooling" && o.browser_gone === true && !finished(o);

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "Save Order did not show its result within 30 s", for the step where a customer got stuck. */
export function stuckText(s: ObservationStep): string {
  return s.http_error ? `${human(s.id)} ended with HTTP ${s.http_error} from the server` : s.result === "timeout" ? `${human(s.id)} did not show its result${s.max_wait_ms ? ` within ${secs(s.max_wait_ms)}` : ""}` : s.result === "failed" ? `${human(s.id)} failed` : `the expected result did not appear after ${human(s.id)}`;
}

/** Customers who got stuck, of all customers whose browser did its work, in these journeys. */
export function stuckCustomers(list: Observation[]): { stuck: number; of: number; what: string; first: ObservationStep } | null {
  const steps = list.flatMap((o) => stuckAt(o) ?? []);
  if (!steps.length) return null;
  const count = new Map<string, number>();
  for (const s of steps) count.set(stuckText(s), (count.get(stuckText(s)) ?? 0) + 1);
  const what = [...count].sort((a, b) => b[1] - a[1]);
  return { stuck: steps.length, of: list.filter((o) => o.failure_cause !== "tooling" || finished(o)).length, what: what.map(([t, n]) => (what.length > 1 ? `${t} (${n})` : t)).join("; "), first: steps[0] };
}

/** On a machine that was too busy, a step that only took too long may be the machine's fault. An error of the app is not. */
export const onlyTooLate = (o: Observation): boolean => { const s = stuckAt(o); return s?.result === "timeout" && !s.http_error; };

/** Notes that belong to the result but do not change it. */
export function browserUserNotes(d: ReportData): string[] {
  const b = d.browser_users;
  if (!b) return [];
  const gone = d.observations.list.filter(browserGone).length;
  return [
    busyInLoad(d),
    b.skipped && `${plural(b.skipped, "browser journey start")} skipped, because the user's journey before took longer than its minute`,
    b.lost && `${plural(b.lost, "browser journey result")} missing${b.error ? ` (${b.error})` : ""}: not known whether every customer could finish`,
    gone && `${plural(gone, "browser journey")} broken off because the browser closed or crashed, which says nothing about the app`,
    b.not_started && `${b.not_started} of ${b.planned} planned browser journeys never started${b.error ? `: ${b.error}` : ""}`,
  ].filter((x): x is string => !!x);
}

const inLoad = (s: ObservationStep) => phasesOf(s).length > 0 && s.end_phase !== "after_test";
/** Every step of the journey over all browser journeys during load. */
export function loadSides(d: ReportData, fmt: (ms: number) => string): { id: string; kind: ObservationStep["kind"]; side: Side }[] {
  const steps = d.observations.list.flatMap((o) => o.steps ?? []);
  const kinds = new Map(steps.map((s) => [s.id, s.kind]));
  return [...kinds].map(([id, kind]) => ({ id, kind, side: manySide(steps.filter((s) => s.id === id && inLoad(s)), fmt) }));
}

/** One row per step: median, slowest and number of journeys, and where the time of the median went. */
export function stepRows(d: ReportData, fmt: (ms: number) => string, only: (s: Side) => boolean = () => true): string[][] {
  const hide = busyInLoad(d) !== null;
  return loadSides(d, fmt)
    .filter((r) => r.side.samples > 0 && only(r.side))
    .map((r) => {
      const p = r.side.parts;
      const split = hide ? ["-", "-", "not reliable"] : !p ? ["unknown", "unknown", "unknown"] : (r.side.ms ?? 0) < 100 ? ["-", "-", "too short"] : [fmt(p.app), fmt(p.third), fmt(p.other)];
      return [r.id, r.side.text, ...split];
    });
}

export function machineText(d: ReportData): string {
  const b = d.browser_users;
  if (!b) return "";
  const one = (m: Machine | null, when: string) => (m ? `${when}: CPU ${m.cpu_avg_percent}% on average, ${m.cpu_max_percent}% at most, memory up to ${m.memory_max_percent}%` : "");
  return `Load machine ${[one(b.machine, "during the load"), one(b.baseline?.machine ?? null, "without load")].filter(Boolean).join("; ") || "not measured"}. Times count as not reliable from ${BUSY_AVG_PERCENT}% CPU on average, or ${BUSY_PEAK_PERCENT}% for more than ${BUSY_PEAK_SHARE * 100}% of the time.`;
}

const VITALS: Record<string, string> = { ttfb: "first answer of the server (TTFB)", fcp: "first content (FCP)", lcp: "largest content (LCP)" };
export function vitalsText(d: ReportData): string {
  const b = d.browser_users;
  const rows = Object.entries(VITALS).filter(([k]) => b?.web_vitals[k]).map(([k, name]) => {
    const w = b!.web_vitals[k], n = b!.baseline?.web_vitals[k];
    return `${name} ${w.med_ms} ms (slowest ${w.max_ms} ms, ${plural(w.count, "page load")})${n ? `, without load ${n.med_ms} ms` : ""}`;
  });
  return rows.length ? `Opening the first page, median: ${rows.join("; ")}.${busyInLoad(d) ? " Not reliable: the load machine was too busy." : ""}` : "";
}

export const enoughSamples = (base: number, load: number): boolean => base >= MIN_BASELINE && load >= MIN_LOAD;
export const inLoadJourneys = (d: ReportData): Observation[] => d.observations.list.filter((o) => !ranOutsideLoad(o));
