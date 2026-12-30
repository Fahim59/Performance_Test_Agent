import { existsSync, readFileSync } from "node:fs";
import { MIN_BASELINE, MIN_LOAD, everyPhase } from "../browser/pace.js";
import { BUSY_AVG_PERCENT, BUSY_PEAK_PERCENT, BUSY_PEAK_SHARE, tooBusy, type Machine } from "../browser/machine.js";
import { sizeText, type BrowserUsersResult, type FirstVisit } from "../browser/users.js";
import { baselineId } from "../baseline.js";
import { serverText } from "../chrome/split.js";
import { paths, readJson } from "../util/paths.js";
import { manySide, median, type Side } from "./baseline.js";
import { finished, phasesOf, ranOutsideLoad, stuckAt, type Observation, type ObservationStep, type ReportData } from "./summarize.js";
import { SLOWER_MIN_MS } from "./statement.js";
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
  /** Stress, spike, custom and mixed tests: the users went on through all phases, and each phase is judged by itself. */
  phase_machines?: Record<string, Machine>;
  web_vitals: BrowserUsersResult["web_vitals"];
  /** Undefined when every journey began with an empty cache (runs from before the first visits). */
  first_visits?: FirstVisit[];
  baseline: { machine: Machine | null; web_vitals: BrowserUsersResult["web_vitals"]; first_visits?: FirstVisit[] } | null;
}

/** Runs from before the times of a first visit were saved: the log says when it was over, to the second. */
function withEnd(folder: string, visits: FirstVisit[]): FirstVisit[] {
  if (visits.every((v) => v.ended_at_ms) || !existsSync(paths.runFile(folder, "browser.log"))) return visits;
  const at = new Map<number, number>();
  for (const line of readFileSync(paths.runFile(folder, "browser.log"), "utf8").split("\n")) {
    if (!line.includes('PERF_BROWSER {\\"ev\\":\\"visit\\"')) continue;
    try { const j = JSON.parse(line); at.set(JSON.parse(j.msg.slice(13)).user, Date.parse(j.time)); } catch { /* not a whole line */ }
  }
  return visits.map((v) => (at.has(v.user) ? { ended_at_ms: at.get(v.user), ...v } : v));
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
    ...(everyPhase(profile) ? { phase_machines: readJson<{ phases?: Record<string, Machine> }>(paths.runFile(runId, "machine.json"))?.phases ?? {} } : {}),
    ...(r?.first_visits ? { first_visits: withEnd(runId, r.first_visits) } : {}),
    baseline: b ? { machine: b.machine, web_vitals: b.web_vitals, ...(b.first_visits ? { first_visits: withEnd(baselineId(runId), b.first_visits) } : {}) } : null,
  };
}

const cpu = (m: Machine) => `CPU ${m.cpu_avg_percent}% on average${m.peak_share > BUSY_PEAK_SHARE ? `, at ${BUSY_PEAK_PERCENT}% or more for ${Math.round(m.peak_share * 100)}% of the time` : ""}`;
const busy = (m: Machine | null | undefined, when: string) => (m && tooBusy(m) ? `the load machine was too busy ${when} (${cpu(m)}), so the measured times are not reliable` : null);
/** Why the times during load cannot be trusted, or null. With phases of their own, only `busyInPhase` says so. */
export const busyInLoad = (d: ReportData): string | null => (d.browser_users?.phase_machines ? null : busy(d.browser_users?.machine, "during the load"));
export const busyInPhase = (d: ReportData, phase: string): string | null => busy(d.browser_users?.phase_machines?.[phase], `in ${human(phase)}`);
export const busyPhases = (d: ReportData): string[] => Object.keys(d.browser_users?.phase_machines ?? {}).filter((p) => busyInPhase(d, p));
/** The machine was too busy while this journey, or this step of it, ran. */
export const busyFor = (d: ReportData, phases: string[]): boolean => busyInLoad(d) !== null || phases.some((p) => busyInPhase(d, p));
export const busyInBaseline = (d: ReportData): string | null => busy(d.browser_users?.baseline?.machine, "while the times without load were taken");

/** From this difference on, the browser users did not wait equally long: a server may have closed a connection on one side only. */
const UNEVEN_WAIT_MS = 5000;
/** Per journey: how long its user had not done the same step (median of its steps), since its journey or first visit before. */
export function waits(list: Pick<Observation, "steps" | "user">[], visits: FirstVisit[] | undefined): number[] {
  const before = new Map((visits ?? []).filter((v) => v.ended_at_ms).map((v) => [v.user, { ended: v.ended ?? {}, over: v.ended_at_ms! }]));
  const out: number[] = [];
  const time = (o: Pick<Observation, "steps">) => (o.steps ?? []).flatMap((s) => (s.started_at_ms && s.ended_at_ms ? [{ id: s.id, from: s.started_at_ms, to: s.ended_at_ms }] : []));
  for (const { o, t } of list.map((o) => ({ o, t: time(o) })).filter((x) => x.t.length).sort((a, b) => a.t[0].from - b.t[0].from)) {
    const was = before.get(o.user!);
    if (was) out.push(median(t.map((s) => s.from - (was.ended[s.id] ?? was.over))));
    before.set(o.user!, { ended: Object.fromEntries(t.map((s) => [s.id, s.to])), over: t.at(-1)!.to });
  }
  return out;
}
/** The usual wait on both sides when they differ clearly, or null. Only for users that keep their browser: others open every connection anew. */
export function unevenWaits(d: ReportData): { base: number; load: number } | null {
  const b = d.browser_users;
  if (!b?.first_visits || !d.baseline) return null;
  const [x, y] = [waits(d.baseline.list, b.baseline?.first_visits), waits(inLoadJourneys(d), b.first_visits)];
  if (!x.length || !y.length) return null;
  const [base, load] = [median(x), median(y)];
  return Math.abs(base - load) > UNEVEN_WAIT_MS ? { base, load } : null;
}
export const waitText = (w: { base: number; load: number }): string => `the browser users had waited about ${Math.round(w.base / 1000)} s before a journey without load, but about ${Math.round(w.load / 1000)} s during load, so a connection may have been closed on one side only`;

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

/**
 * What is known about the server while these customers got stuck, or null (also for runs from before it was recorded). The
 * most common answers first; when the customers got stuck in different steps, with the name of the step.
 */
export function serverFacts(stuck: Observation[]): string | null {
  const steps = stuck.flatMap((o) => stuckAt(o) ?? []), named = new Set(steps.map((s) => s.id)).size > 1;
  const count = new Map<string, number>();
  for (const s of steps) { const t = serverText(s.server); if (t) { const k = named ? `${human(s.id)}: ${t}` : t; count.set(k, (count.get(k) ?? 0) + 1); } }
  const all = [...count].sort((a, b) => b[1] - a[1]), shown = all.slice(0, 2);
  if (!all.length) return null;
  if (all.length === 1 && all[0][1] === steps.length) return all[0][0];
  const left = steps.length - shown.reduce((a, [, n]) => a + n, 0);
  return [...shown.map(([t, n]) => `for ${n} of ${steps.length} stuck customers: ${t}`), ...(left ? [`for ${left} more, see technical.html`] : [])].join("; ");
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
    ...busyPhases(d).map((p) => busyInPhase(d, p)),
    b.skipped && `${plural(b.skipped, "browser journey start")} skipped, because the user's journey before took longer than its minute`,
    b.lost && `${plural(b.lost, "browser journey result")} missing${b.error ? ` (${b.error})` : ""}: not known whether every customer could finish`,
    gone && `${plural(gone, "browser journey")} broken off because the browser closed or crashed, which says nothing about the app`,
    b.not_started && `${b.not_started} of ${b.planned} planned browser journeys never started${b.error ? `: ${b.error}` : ""}`,
  ].filter((x): x is string => !!x);
}

/** Whose times the steps are. Both sides of a comparison are always the same. */
export function visitorText(d: ReportData): string {
  if (!d.browser_users) return "";
  return d.browser_users.first_visits
    ? "The step times are for returning customers: each browser user had already been on the site once and kept what its browser had downloaded. Cookies and stored data of the journey before were removed."
    : "The step times are for first-time visitors: every browser journey started with an empty cache.";
}

/** A first page over this gets a note of its own: the limit a measured page usually has. */
const SLOW_VISIT_MS = 20000;
/** The first visits, apart from every step time. They are read by nothing but the report. */
export function firstVisitTexts(d: ReportData): string[] {
  const b = d.browser_users;
  if (!b?.first_visits) return [];
  const one = (list: FirstVisit[] | undefined, when: string) => {
    if (!list?.length) return "";
    const good = list.filter((v) => !v.error), kb = good.flatMap((v) => v.kb ?? []), opened = good.filter((v) => v.ms !== null), all = good.flatMap((v) => v.total_ms ?? []);
    const both = (ms: number[]) => `${secs(median(ms))} median, slowest ${secs(Math.max(...ms))}`;
    const time = good.length ? `${opened.length ? `start page ${opened.some((v) => v.at_most) ? "at most " : ""}${both(opened.map((v) => v.ms!))}; ` : ""}${all.length ? `all steps ${both(all)}; ` : ""}${plural(good.length, "user")}${kb.length ? `, about ${sizeText(median(kb))} downloaded each` : ""}` : "none worked";
    return `${when}: ${time}${good.length < list.length ? ` (${list.length - good.length} did not work: ${list.find((v) => v.error)!.error})` : ""}`;
  };
  const rows = [one(b.baseline?.first_visits, "before the journeys without load"), one(b.first_visits, "before the load started")].filter(Boolean);
  const slow = [[b.baseline?.first_visits, "before the journeys without load"] as const, [b.first_visits, "before the load started"] as const].flatMap(([list, when]) =>
    (list ?? []).filter((v) => !v.error && (v.ms ?? 0) > SLOW_VISIT_MS).map((v) => `First visit was very slow: ${v.at_most ? "at most " : ""}${secs(v.ms!)} until the start page was ready (user ${v.user}, ${when}).`));
  const kb = (list: { downloaded_kb?: number }[] | undefined) => (list ?? []).flatMap((o) => o.downloaded_kb ?? []);
  const base = kb(d.baseline?.list), load = kb(d.observations.list);
  const [x, y] = [base, load].map((l) => (l.length ? median(l) : null));
  return [
    ...slow,
    ...(rows.length ? [`First visit with an empty cache, all steps up to the one that creates data. ${rows.map((r) => `${r[0].toUpperCase()}${r.slice(1)}`).join(". ")}. This is not part of any step time, ratio or the verdict.`] : []),
    ...(x !== null || y !== null ? [`Downloaded in one journey after that (median): ${[x !== null && `${sizeText(x)} without load`, y !== null && `${sizeText(y)} during load`].filter(Boolean).join(", ")}.${uneven(x, y)}`] : []),
  ];
}
/** From this difference on, the two sides did not have the same amount to download. */
const UNEVEN_KB = 100;
function uneven(base: number | null, load: number | null): string {
  if (base === null || load === null || Math.abs(base - load) <= UNEVEN_KB || Math.max(base, load) <= 2 * Math.min(base, load)) return "";
  return base > load
    ? " The journeys without load downloaded clearly more. That makes their times longer and can hide a slowdown."
    : " The journeys during load downloaded clearly more. That makes their times longer and can look like a slowdown.";
}

const inLoad = (s: ObservationStep) => phasesOf(s).length > 0 && s.end_phase !== "after_test";
/** Every step of the journey over all browser journeys during load. */
export function loadSides(d: ReportData, fmt: (ms: number) => string, phase?: string): { id: string; kind: ObservationStep["kind"]; side: Side }[] {
  const only = (s: ObservationStep) => phase === undefined || (phasesOf(s).length === 1 && phasesOf(s)[0] === phase);
  const steps = d.observations.list.flatMap((o) => o.steps ?? []).filter(only);
  const kinds = new Map(steps.map((s) => [s.id, s.kind]));
  return [...kinds].map(([id, kind]) => ({ id, kind, side: manySide(steps.filter((s) => s.id === id && inLoad(s)), fmt) }));
}

/** One row per step: median, slowest and number of journeys, and where the time of the median went. */
export function stepRows(d: ReportData, fmt: (ms: number) => string, only: (s: Side) => boolean = () => true, phase?: string, slowestFirst = false): string[][] {
  const hide = busyInLoad(d) !== null || (phase !== undefined && busyInPhase(d, phase) !== null);
  const sides = loadSides(d, fmt, phase);
  const time = (s: Side) => s.ms ?? s.slowest_ms ?? 0;
  return (slowestFirst ? sides.sort((a, b) => time(b.side) - time(a.side)) : sides)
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
  return rows.length ? `Opening the first page of a journey, median: ${rows.join("; ")}.${busyInLoad(d) || busyPhases(d).length ? " Not reliable: the load machine was too busy." : ""}` : "";
}

export const enoughSamples = (base: number, load: number): boolean => base >= MIN_BASELINE && load >= MIN_LOAD;
/** Journeys that did the step, also those whose time is not reliable. */
export const didStep = (s: Side): number => s.samples + (s.unreliable ?? 0);
/** Could a slowdown of this step hide behind too few reliable times? Not when even its longest time during load is under the smallest slowdown. */
export const couldBeSlower = (load: Side): boolean => Math.max(load.slowest_ms ?? load.longest_ms ?? Infinity, load.unreliable_ms ?? 0) >= SLOWER_MIN_MS;
export const inLoadJourneys = (d: ReportData): Observation[] => d.observations.list.filter((o) => !ranOutsideLoad(o));
