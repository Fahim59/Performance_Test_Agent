import { inBackground, leastMs, stepRange } from "../chrome/duration.js";
import { MIN_BASELINE, MIN_LOAD } from "../browser/pace.js";
import { SLOW_WITHOUT_LOAD } from "../schema/profile.js";
import { baselineGroups, manySide, type BaselineRow, type Parts, type Side } from "./baseline.js";
import { finalVerdict, finished, phaseLimitFailures, phasesOf, ranOutsideLoad, stuckAt, type Observation, type ObservationStep, type ReportData } from "./summarize.js";
import { MIN_SPLIT_MS, human, secs } from "./summary.js";
import { crossings, isHeld, neverCompared, phaseResults, phaseText, stuckInPhase, type PhaseResult } from "./phases.js";
import { browserGone, busyInBaseline, busyInLoad, busyInPhase, couldBeSlower, didStep, enoughSamples, inLoadJourneys, loadSides, serverFacts, stuckCustomers, stuckText, unevenWaits, waitText } from "./browser.js";

/**
 * The answer under the verdict: what did the customer feel, and where did the time go? Short lines, written from the data
 * by fixed rules. It only informs: the verdict never reads it. It says "slower during load", never that the load is the
 * cause. What is slow without load too is a line of its own.
 */
export interface Statement {
  /** The result; where the time went, or what is known about the server; other facts; what is slow without load too. */
  lines: string[];
  /** How sure the lines are: number of journeys, slowest values, "could be chance". Shown small and grey; "" when there is nothing. */
  small: string;
  /** Steps without an exact time that cannot hide a problem: for technical.html only. */
  left_out: string | null;
}

/** A step counts as slower for the customer only when it grew by at least this many ms AND this many percent. */
export const SLOWER_MIN_MS = 300;
export const SLOWER_MIN_PERCENT = 20;
export const isSlower = (base_ms: number, diff_ms: number): boolean => diff_ms >= SLOWER_MIN_MS && diff_ms * 100 >= base_ms * SLOWER_MIN_PERCENT;
/** A part of the step is named only when it makes up at least this much of the extra time (or of one step's time). */
export const PART_MIN_PERCENT = 60;

export const STATEMENT_TITLE = "What did the customer feel, and where did the time go?";
export const STATEMENT_LIMITS = `Limits behind this answer: a step counts as slower from +${SLOWER_MIN_MS} ms and +${SLOWER_MIN_PERCENT}%, with both times exact. A part (app API, third party, browser and other) is named only if it alone makes up at least ${PART_MIN_PERCENT}% of the extra time; without a baseline, of the step's time, for steps of at least ${MIN_SPLIT_MS} ms. The answer never changes the verdict.`;

const PART_NAMES: [keyof Parts, string][] = [["app", "the app API"], ["third", "third-party services"], ["other", "the browser and other work"]];
const MAX_NAMES = 2;

const inLoad = (phase: string | null | undefined) => !!phase && phase !== "after_test";
const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const steps = (ids: string[]) => { const u = [...new Set(ids)]; return u.length > MAX_NAMES ? `${u.length} steps` : list(u.map(human)); };
type Text = string | null | false | undefined;
const kept = (texts: Text[]) => [...new Set(texts.filter((t): t is string => !!t))];
const sentence = (t: string) => `${t[0].toUpperCase()}${t.slice(1)}.`;
/** One line for the result, one for `where`, and one for each other fact. */
const answer = (result: string, where: Text[], more: Text[], small: Text[] = [], left_out: string | null = null): Statement =>
  ({ lines: kept([result, kept(where).join("; "), ...more]).map(sentence), small: kept(small).map(sentence).join(" "), left_out });

/** The one part that makes up at least PART_MIN_PERCENT of the whole; null when none does, or more than one. */
export function mainPart(p: Parts, whole: number): [string, number] | null {
  const big = PART_NAMES.filter(([k]) => p[k] * 100 >= whole * PART_MIN_PERCENT);
  return big.length === 1 ? [big[0][1], p[big[0][0]]] : null;
}

const places = (phases: string[]) => list(phases.map(human));

/** Why no journey can tell what the customer felt during load. */
function notMeasured(d: ReportData): string {
  const o = d.observations;
  if (!d.observed_journey) return "Chrome was switched off";
  if (d.browser_users && !o.list.length) return o.skipped.length ? "the browser users did not start because the planned load was not reached" : `no browser journey was recorded${d.browser_users.error ? ` (${d.browser_users.error})` : ""}`;
  if (!o.list.length) return o.skipped.length ? "Chrome was skipped because the planned load was not reached" : "no Chrome journey was recorded";
  if (o.list.every(ranOutsideLoad)) {
    const s = o.list.map(stuckAt).find((x) => x);
    return `Chrome ran only outside the load${s ? `, and it could not finish there either (${human(s.id)})` : ""}`;
  }
  const inside = o.list.filter((x) => !ranOutsideLoad(x));
  const why = [
    inside.some((x) => x.failure_cause === "tooling" && !finished(x)) && "the browser tool failed before the journey was finished",
    inside.some((x) => (x.steps ?? []).some(inBackground)) && "Chrome's tab was in the background, so its times are not reliable",
  ].filter(Boolean);
  return why.length ? why.join(", and ") : "no measured Chrome step ran during the load";
}

const WHY: Record<NonNullable<Side["why"]>, (many: boolean) => string> = {
  range: (many) => (many ? "their exact times are not known" : "its exact time is not known"),
  background: () => "the tab was in the background",
  failed: (many) => (many ? "they failed without load" : "it failed without load"),
  "not run": (many) => (many ? "they did not run both with and without load" : "it did not run both with and without load"),
};

const samplesText = (s: Side) => `${s.samples === 1 ? "single sample" : `median of ${s.samples} journeys`}${s.slowest_ms === undefined || s.samples === 1 ? "" : `, slowest ${s.slowest_ms === null ? "not known" : secs(s.slowest_ms)}`}`;
/** "Save Item in Steady: median of 6 journeys, slowest 1.8 s; without load: median of 3 journeys". */
const samplesOf = (r: BaselineRow, where: string): string => `${human(r.id)} in ${where}: ${samplesText(r.load)}; without load: ${samplesText({ ...r.base, slowest_ms: undefined })}`;
/** "Save Item took 1.6 s, without load 0.05 s"; the number of journeys goes to `small`. */
function slowerText(d: ReportData, p: PhaseResult, r: BaselineRow, small: Text[]): string {
  small.push(samplesOf(r, phaseText(d, p.phase)));
  return `${human(r.id)} took ${secs(r.load.ms)}, without load ${secs(r.base.ms)}`;
}
function grewText({ base, load, diff_ms }: BaselineRow): string {
  const grew = base.parts && load.parts ? mainPart({ app: load.parts.app - base.parts.app, third: load.parts.third - base.parts.third, other: load.parts.other - base.parts.other }, diff_ms!) : undefined;
  return grew ? `the extra time went mainly to ${grew[0]} (+${secs(grew[1])}${grew[1] > diff_ms! ? ", while the rest got shorter" : ""})` : grew === null ? "no single part explains the extra time" : "where the extra time went is not known";
}
/** Of one step's own time: the part, null when no single one explains it, undefined when the split is not known. */
const whereText = (part: [string, number] | null | undefined): string => (part ? `mostly in ${part[0]} (${secs(part[1])})` : part === null ? "no single part explains it" : "where its time went is not known");
const problem = (d: ReportData, r: PhaseResult, small: Text[]): string => (r.state === "failed" ? stuckInPhase(r) : slowerText(d, r, r.slower[0], small));
/** Where the time of that problem went, or what is known about the server. */
function about(d: ReportData, r: PhaseResult): Text[] {
  const s = r.state === "failed" ? r.stuck.map(stuckAt).find((x) => x) : undefined;
  return [
    r.state === "failed" ? `cause not established${s && (d.baseline?.list ?? []).some((o) => stuckAt(o)?.id === s.id) ? `, and ${human(s.id)} fails without load too` : ""}` : grewText(r.slower[0]),
    r.state === "failed" && serverFacts(r.stuck),
  ];
}
const missedThere = (r: PhaseResult): Text => !r.phase.reached && `the planned load was not reached there (${r.phase.achieved_percent}%)`;
const isBad = (r: PhaseResult) => r.state === "failed" || r.state === "slower";
const unknown = (d: ReportData, rs: PhaseResult[]): string[] => rs.filter((r) => r.state === "unknown").map((r) => `${phaseText(d, r.phase)} was not judged: ${r.why}`);
const NOT_ESTABLISHED = "cause not established";

const slowLimitMs = (d: ReportData, page: boolean): number => {
  const l = { ...SLOW_WITHOUT_LOAD, ...d.profile?.browser_observation?.slow_without_load };
  return (page ? l.page_seconds : l.step_seconds) * 1000;
};

type PhaseRow = BaselineRow & { phases: string[] };
/** Of steps that have no exact time: could the longest time they can have taken be slow, or a slowdown? When in doubt, yes. */
function couldHide(d: ReportData, rows: PhaseRow[]): boolean {
  return rows.some((r) => {
    if ((r.load.why ?? r.base.why) !== "range" || busyInLoad(d) || busyInBaseline(d) || r.phases.some((p) => busyInPhase(d, p))) return true;
    const least = r.base.ms ?? r.base.least_ms, most = r.load.ms ?? r.load.most_ms;
    if (least === undefined || most === undefined || isSlower(least, most - least)) return true;
    const page = [...(d.baseline?.list ?? []), ...d.observations.list].some((o) => (o.steps ?? []).some((s) => s.id === r.id && s.nav));
    return [r.base, r.load].some((s) => (s.longest_ms ?? s.slowest_ms ?? s.ms ?? Infinity) > slowLimitMs(d, page));
  });
}
/** Splits steps without an exact time: those to name at the top, and a sentence for technical.html about the others. */
function notCompared(d: ReportData, ids: string[], rows: PhaseRow[]): { top: string[]; left_out: string | null } {
  const all = [...new Set(ids)];
  // When nothing at all was compared, the steps are the reason.
  const top = rows.some((r) => r.diff_ms !== null) ? all.filter((id) => couldHide(d, rows.filter((r) => r.id === id))) : all;
  const left = all.filter((id) => !top.includes(id)), many = left.length > 1;
  return { top, left_out: left.length ? `${list(left.map(human))} could not be compared, because ${many ? "their exact times are" : "its exact time is"} not known. That hides nothing: even the longest possible time is not slow and would be no slowdown.` : null };
}
const measuredRows = (d: ReportData): PhaseRow[] => baselineGroups(d).flatMap((g) => g.rows.filter((r) => r.kind === "measured").map((r) => ({ ...r, phases: g.phases })));

/** The answer for the k6 browser users of a stress, spike, custom or mixed test: which phase, instead of the whole load. */
function phaseStatement(d: ReportData): Statement {
  const rs = phaseResults(d), text = (r: PhaseResult) => phaseText(d, r.phase);
  const verdict = finalVerdict(d).verdict;
  const gone = d.observations.list.filter(browserGone).length, lost = d.browser_users!.lost;
  const after = d.observations.list.filter((o) => { const s = stuckAt(o); return s && !phasesOf(s).length; });
  const bad = rs.filter(isBad), crossed = crossings(d), { top: never, left_out } = notCompared(d, neverCompared(d), measuredRows(d));
  const small: Text[] = [];
  const limits = phaseLimitFailures(d), broken = new Set(limits.map((l) => l.phase));
  // Fine for the browser users, and no agreed limit broken there: only then a level is called fine.
  const isFine = (r: PhaseResult) => r.state === "fine" && !broken.has(r.phase.name);
  const nobody = d.observations.list.some(stuckAt) || lost ? "" : ", and nobody got stuck";
  // Ramps are too short to be judged, so they are named only when a customer got stuck there.
  const worthNaming = (r: PhaseResult) => isHeld(r.phase) || r.stuck.length > 0;
  const common = [
    never.length > 0 && `${list(never.map(human))} could not be compared, because ${never.length === 1 ? "its" : "their"} exact time is not known`,
    after.length > 0 && `${after.length} customer${after.length === 1 ? "" : "s"} got stuck after the load had ended`,
    lost > 0 && `the results of ${lost} more journey${lost === 1 ? "" : "s"} are missing, so it is not known whether every customer could finish`,
    gone > 0 && `${gone} more ${gone === 1 ? "journey was" : "journeys were"} broken off because the browser closed or crashed`,
    broken.size > 0 && `agreed limits were broken in ${list(rs.filter((r) => broken.has(r.phase.name)).map(text))}`,
    verdict === "FAIL" && !bad.length && !crossed.length && !broken.size && "the test still failed, for the reasons given in this report",
    verdict === "INCONCLUSIVE" && "the test as a whole is inconclusive, for the reasons given in this report",
  ];
  const met = verdict === "PASS" && bad.length > 0 && "the agreed limits were still met";
  if (!rs.some((r) => r.journeys.length)) return answer(`The customer's experience during load was not measured: ${notMeasured(d)}`, [], ["the other results come from simulated customers only", ...common]);

  if (d.test_type === "stress") {
    const idx = (name: string) => rs.findIndex((r) => r.phase.name === name);
    const levels = rs.filter((r) => isHeld(r.phase)), badAt = rs.findIndex(isBad);
    // A step that ran through two levels shows only that it happened between them.
    const between = crossed[0] && (badAt < 0 || idx(crossed[0].phases[0]) < badAt) ? crossed[0] : undefined;
    const at = between ? idx(between.phases[0]) : badAt;
    if (at < 0) {
      const fine = levels.filter((r) => r.state === "fine").at(-1);
      return answer(fine ? `No clear slowdown for the customers up to ${text(fine)}${nobody}` : "It is not known at which load level the customers get slower", [], [...unknown(d, rs.filter(worthNaming)), ...common], [], left_out);
    }
    const first = rs[at], below = rs.slice(0, at).filter((r) => isHeld(r.phase)), fine = below.filter(isFine).at(-1);
    const later = levels.filter((r) => rs.indexOf(r) > at && isFine(r));
    const stuckLater = !between && first.state === "slower" ? rs.slice(at).find((r) => r.state === "failed") : undefined;
    const start = between ? `The customers first could not finish ${between.where}: ${between.what}` : `The customers ${first.state === "failed" ? "first could not finish" : "first got clearly slower"} at ${text(first)}: ${problem(d, first, small)}`;
    return answer(start, between ? [NOT_ESTABLISHED, serverFacts(between.stuck)] : about(d, first), [
      !between && missedThere(first),
      fine ? `the last level that was fine is ${text(fine)}` : below.length ? "no lower level is known to be fine" : "no lower level was tested",
      stuckLater && kept([`at ${text(stuckLater)} ${stuckInPhase(stuckLater)}`, serverFacts(stuckLater.stuck)]).join("; "),
      ...crossed.filter((c) => c !== between).map((c) => `${c.where} ${c.what}`),
      later.length > 0 && `${list(later.map(text))} ${later.length === 1 ? "was" : "were"} fine again, so it does not follow the load alone`,
      ...unknown(d, rs.slice(0, at).filter(worthNaming)),
      ...common,
    ], [...small, met], left_out);
  }

  if (d.test_type === "spike") {
    const of = (name: string) => rs.find((r) => r.phase.name === name);
    const peak = of("peak"), rec = of("recovery"), normal = of("normal");
    const others = rs.filter((r) => r !== peak && r !== rec && isBad(r));
    const top = crossed.find((c) => c.phases.includes("peak"));
    const atPeak = !peak ? "The peak was not reached before the test ended"
      : !isBad(peak) && top ? `${top.where[0].toUpperCase()}${top.where.slice(1)}, ${top.what}`
      : `At the peak, ${text(peak)}, ${isBad(peak) ? `the customers ${peak.state === "failed" ? "could not all finish" : "got clearly slower"}: ${problem(d, peak, small)}` : peak.state === "fine" ? "there was no clear slowdown for the customers" : `it is not known what the customers felt: ${peak.why}`}`;
    return answer(atPeak, peak && isBad(peak) ? about(d, peak) : top ? [NOT_ESTABLISHED, serverFacts(top.stuck)] : [], [
      peak && isBad(peak) && missedThere(peak),
      recovery(d, rec, normal, small),
      ...others.map((r) => `also in ${text(r)}: ${problem(d, r, small)}`),
      ...crossed.filter((c) => c !== top || (peak && isBad(peak))).map((c) => `${c.where} ${c.what}`),
      ...unknown(d, rs.filter((r) => r !== peak && r !== rec && worthNaming(r))),
      ...common,
    ], [...small, met], left_out);
  }

  // Custom and mixed: the phase with the clearest problem. A customer who could not finish is clearer than a slow one.
  const share = (r: PhaseResult) => r.stuck.length / r.journeys.length;
  const worst = [...bad].sort((a, b) => Number(b.state === "failed") - Number(a.state === "failed") || (a.state === "failed" ? share(b) - share(a) || b.stuck.length - a.stuck.length : b.slower[0].diff_ms! - a.slower[0].diff_ms!));
  const open = unknown(d, rs.filter(worthNaming));
  const between = worst[0]?.state === "failed" ? undefined : crossed[0];
  if (!worst.length && !between) {
    const fine = rs.filter((r) => r.state === "fine");
    return answer(fine.length ? `No clear slowdown for the customers in ${list(fine.map(text))}${nobody}` : "It is not known whether the customers waited longer during load than without load", [], [...open, ...common], [], left_out);
  }
  const rest = between ? worst : worst.slice(1);
  return answer(between ? `The clearest problem was ${between.where}: ${between.what}` : `The clearest problem was in ${text(worst[0])}: ${problem(d, worst[0], small)}`, between ? [NOT_ESTABLISHED, serverFacts(between.stuck)] : about(d, worst[0]), [
    !between && missedThere(worst[0]),
    rest.length > 0 && `also ${rest.map((r) => `${r.state === "failed" ? "customers who could not finish" : "slower"} in ${text(r)}`).join(", ")}`,
    ...crossed.filter((c) => c !== between).map((c) => `${c.where} ${c.what}`),
    ...open,
    ...common,
  ], [...small, met], left_out);
}

/** Whether it was normal again after the spike. Slower than without load, but as before the spike, is normal for this system. */
function recovery(d: ReportData, rec: PhaseResult | undefined, normal: PhaseResult | undefined, small: Text[]): string {
  if (!rec) return "the recovery did not run";
  const name = phaseText(d, rec.phase), notKnown = (why: string | null) => `it is not known whether it was back to normal in ${name}: ${why}`;
  if (rec.state === "failed") return `in ${name} it was not back to normal: ${problem(d, rec, small)}`;
  if (rec.state === "fine") return `in ${name} it was back to normal`;
  if (rec.state === "unknown") return notKnown(rec.why);
  const before = (r: BaselineRow) => normal?.compared.find((x) => x.id === r.id && x.load.samples >= MIN_LOAD);
  if (!normal || normal.state === "failed" || normal.state === "unknown" || !rec.slower.every(before)) return notKnown(`${slowerText(d, rec, rec.slower[0], small)}, but how it was before the spike is not known`);
  const worse = rec.slower.find((r) => isSlower(before(r)!.load.ms!, r.load.ms! - before(r)!.load.ms!));
  if (worse) return `in ${name} it was not back to normal: ${slowerText(d, rec, worse, small)}`;
  return rec.why ? notKnown(rec.why) : `in ${name} it was back to normal (as before the spike, though slower than without load)`;
}

export interface SlowStep {
  id: string;
  /** The step opens a page: another limit, and the browser's part is mostly loading. */
  page: boolean;
  /** Median, or the least it can have been when `exact` is false. */
  ms: number;
  exact: boolean;
  samples: number;
  limit_ms: number;
  /** The one part that took at least PART_MIN_PERCENT of the time, or null. */
  mostly: string | null;
}

/** Measured steps whose median WITHOUT load is over the limit of the profile, slowest first. Not on a machine that was too busy. */
export function slowWithoutLoad(d: ReportData): SlowStep[] {
  const base = d.baseline?.list ?? [];
  if (busyInBaseline(d)) return [];
  const steps = base.flatMap((o) => o.steps ?? []).filter((s) => s.kind === "measured");
  return [...new Set(steps.map((s) => s.id))].flatMap((id): SlowStep[] => {
    const own = steps.filter((s) => s.id === id), page = own.some((s) => s.nav), side = manySide(own, secs);
    const ms = side.ms ?? side.least_ms, limit_ms = slowLimitMs(d, page);
    if (ms === undefined || ms <= limit_ms) return [];
    const part = side.parts && side.ms !== null ? mainPart(side.parts, side.ms)?.[0] : undefined;
    return [{ id, page, ms, exact: side.ms !== null, samples: side.samples, limit_ms, mostly: page && part === PART_NAMES[2][1] ? "loading the page and other browser work" : (part ?? null) }];
  }).sort((a, b) => b.ms - a.ms);
}

const MAX_SLOW = 3;
/** Kept apart from the result under load: these steps are slow with nobody else on the system. */
function slowNote(d: ReportData): { line: string; small: string } | null {
  const all = slowWithoutLoad(d), top = all.slice(0, MAX_SLOW), more = all.length - MAX_SLOW;
  if (!all.length) return null;
  const single = top.filter((s) => s.samples === 1).map((s) => human(s.id));
  const one = (s: SlowStep) => `${human(s.id)}, ${s.exact ? "" : "at least "}${secs(s.ms)}${s.mostly ? `, mostly in ${s.mostly}` : ""}`;
  return {
    line: `Also slow without load: ${top.map(one).join("; ")}${more > 0 ? `; ${more} more in technical.html` : ""}.`,
    small: single.length ? `Time without load of ${list(single)}: single sample.` : "",
  };
}

export function statement(d: ReportData): Statement {
  const s = loadStatement(d), slow = slowNote(d);
  return slow ? { ...s, lines: [...s.lines, slow.line], small: [s.small, slow.small].filter(Boolean).join(" ") } : s;
}
/** The same as plain text, one line each. */
export const statementLines = (d: ReportData): string[] => { const s = statement(d); return [...s.lines, ...(s.small ? [s.small] : [])]; };
export const customerStatement = (d: ReportData): string => statementLines(d).join("\n");
/** For both HTML reports. */
export const statementHtml = (d: ReportData, esc: (s: string) => string): string => { const s = statement(d); return `<b>${STATEMENT_TITLE}</b>${s.lines.map((l) => `<br>${esc(l)}`).join("")}${s.small ? `<br><span class="note">${esc(s.small)}</span>` : ""}`; };

function loadStatement(d: ReportData): Statement {
  if (d.browser_users?.phase_machines) return phaseStatement(d);
  const all = d.observations.list;

  // 1. The customer got stuck, in a journey that ran at least partly during load.
  const stuck = all.filter((o) => !ranOutsideLoad(o)).flatMap((o) => stuckAt(o) ?? []);
  if (stuck.length) {
    const s = stuck[0];
    const what = stuckText(s);
    const before = (d.baseline?.list ?? []).some((o) => stuckAt(o)?.id === s.id);
    // One Chrome journey is told about at a time; with several browser users, all of them.
    const facts = serverFacts(all.filter((o) => !ranOutsideLoad(o) && stuckAt(o)).slice(0, d.browser_users ? undefined : 1));
    if (d.browser_users) {
      const c = stuckCustomers(inLoadJourneys(d))!;
      const at = [...new Set(stuck.flatMap(phasesOf))];
      return answer(`${c.stuck} of ${c.of} customer${c.of === 1 ? "" : "s"} could not finish: ${c.what} ${at.length ? `during load (${places(at)})` : "after the load had ended"}`, [
        `cause not established${before ? `, and ${human(s.id)} fails without load too` : ""}`,
        facts,
      ], [
        busyInLoad(d) && "the load machine was too busy, so the time limit may have been missed because of it",
      ]);
    }
    return answer(`The customer could not finish: ${what} ${phasesOf(s).length ? `during load (${places(phasesOf(s))})` : "after the load had ended"}`, [
      `cause not established${before ? ", and this step fails without load too" : ""}`,
      facts,
    ], [
      stuck.length > 1 && `${stuck.length} of ${all.length} Chrome journeys got stuck`,
    ]);
  }

  // 2. Nothing reliable was measured during load.
  const reliable = (o: Observation) => (o.steps ?? []).filter((s) => s.kind === "measured" && s.result === "ok" && inLoad(s.start_phase) && inLoad(s.end_phase) && !inBackground(s));
  const usable = all.filter((o) => finished(o) && reliable(o).length);
  if (!usable.length) return answer(`The customer's experience during load was not measured: ${notMeasured(d)}`, [], ["the other results come from simulated customers only"]);

  const tooBusy = busyInLoad(d);
  if (tooBusy) return answer("The customers could finish during load, but how long they waited is not known", [], [tooBusy]);

  const seen = new Set(usable.flatMap((o) => reliable(o).flatMap(phasesOf)));
  const missed = [...new Set([...all.map((o) => o.phase_requested), ...d.observations.skipped.map((s) => s.phase)])].filter((p) => p && !seen.has(p));
  const missedNote = missed.length > 0 && `${list(missed.map(human))} was not measured`;

  const gone = all.filter(browserGone).length;
  const lost = d.browser_users?.lost ?? 0;
  const goneNote = lost ? `the results of ${lost} more journey${lost === 1 ? " are" : "s are"} missing, so it is not known whether every customer could finish` : gone > 0 && `${gone} more ${gone === 1 ? "journey was" : "journeys were"} broken off because the browser closed or crashed`;

  // 3. Nothing to compare with.
  const badBaseline = busyInBaseline(d);
  if (d.browser_users && (badBaseline || !d.baseline?.list.length)) {
    const rows = loadSides(d, secs).filter((r) => r.kind === "measured" && r.side.ms !== null).sort((a, b) => b.side.ms! - a.side.ms!);
    const r = rows[0], p = r?.side.parts;
    const split = p ? mainPart(p, r.side.ms!) : undefined;
    return answer(r ? `The slowest measured step during load was ${human(r.id)} with ${secs(r.side.ms)}` : "The customers could finish during load, but no step has an exact time", [!!r && r.side.ms! >= MIN_SPLIT_MS && whereText(split)], [
      badBaseline ? `this was not compared with the times without load, because ${badBaseline}` : "this was not compared with a run without load",
      goneNote,
    ], [r && `${human(r.id)}: ${r.side.samples > 1 ? "a median of " : ""}${r.side.text}`]);
  }
  if (!d.baseline?.list.length) {
    const ran = usable.flatMap(reliable);
    const exact = ran.filter((s) => !stepRange(s)).sort((a, b) => leastMs(b) - leastMs(a));
    const ranges = ran.filter(stepRange).map((s) => s.id);
    const s = exact[0];
    const split = s && s.app_api_ms !== undefined ? mainPart({ app: s.app_api_ms, third: s.third_party_ms!, other: s.other_ms! }, s.duration_ms!) : undefined;
    return answer(s ? `The slowest measured step during load was ${human(s.id)} with ${secs(s.duration_ms)} (${places(phasesOf(s))})` : "The customer could finish during load, but no step has an exact time", [!!s && s.duration_ms! >= MIN_SPLIT_MS && whereText(split)], [
      "this was not compared with a run without load",
      s && ranges.length > 0 && `${steps(ranges)} may have been slower, because ${WHY.range(new Set(ranges).size > 1)}`,
      missedNote,
    ]);
  }

  const verdict = finalVerdict(d).verdict;
  const rows = measuredRows(d);
  const compared = rows.filter((r) => r.diff_ms !== null);
  const without = (why: Side["why"]) => rows.filter((r) => r.diff_ms === null && (r.load.why ?? r.base.why) === why).map((r) => r.id);
  const { top: ranges, left_out } = notCompared(d, without("range"), rows.filter((r) => r.diff_ms !== null || (r.load.why ?? r.base.why) === "range"));
  const notes: Text[] = (["range", "background", "failed", "not run"] as const).map((why) => {
    const ids = why === "range" ? ranges : without(why);
    return ids.length > 0 && `${steps(ids)} could not be compared, because ${WHY[why](new Set(ids).size > 1)}`;
  });
  const w = unevenWaits(d), apart = compared.filter((r) => r.uneven && isSlower(r.base.ms!, r.diff_ms!)).map((r) => r.id);
  if (w && apart.length) notes.unshift(`${steps(apart)} took longer in third-party services, but that is not called a slowdown`);
  const waited = w && apart.length > 0 && waitText(w);
  notes.push(missedNote, goneNote);
  if (!compared.length) return answer("It is not known whether the customer waited longer during load than without load", [], notes);

  // 4 and 5. The step that grew most, and which part grew.
  const slower = compared.filter((r) => !r.uneven && isSlower(r.base.ms!, r.diff_ms!)).sort((a, b) => b.diff_ms! - a.diff_ms!)[0];
  const chance = (rs: typeof compared, single: string): Text => {
    if (!d.browser_users) return rs.some((r) => r.base.samples === 1 || r.load.samples === 1) && single;
    const few = rs.find((x) => !enoughSamples(didStep(x.base), didStep(x.load)));
    if (few) return `only ${didStep(few.base)} good journey${didStep(few.base) === 1 ? "" : "s"} without load and ${didStep(few.load)} during it, could be chance`;
    // Enough journeys, but too few reliable times of a step. It matters only for a step that can have been slower.
    const r = rs.find((x) => !enoughSamples(x.base.samples, x.load.samples) && couldBeSlower(x.load));
    return r && `only ${r.base.samples} reliable time${r.base.samples === 1 ? "" : "s"} of ${human(r.id)} without load and ${r.load.samples} during it, could be chance`;
  };
  /** Finished journeys and reliable times are different things. Said only when a step has too few reliable times left. */
  const unreliable = (rs: typeof compared): Text[] => !d.browser_users ? [] : ([["base", MIN_BASELINE, d.baseline!.list, "without load"], ["load", MIN_LOAD, inLoadJourneys(d), "during load"]] as const).map(([side, min, journeys, when]) => {
    const n = new Set(rs.filter((r) => r[side].unreliable && r[side].samples < min).map((r) => r.id)).size, done = journeys.filter((o) => finished(o)).length;
    return n > 0 && `${done === journeys.length ? `all ${done}` : `${done} of ${journeys.length}`} journeys ${when} finished; the time of ${n} step${n === 1 ? "" : "s"} was not reliable`;
  });
  if (slower) {
    const { base, load, diff_ms } = slower;
    const grew = base.parts && load.parts ? mainPart({ app: load.parts.app - base.parts.app, third: load.parts.third - base.parts.third, other: load.parts.other - base.parts.other }, diff_ms!) : undefined;
    return answer(`${human(slower.id)} was slower during load: ${secs(load.ms)}, without load ${secs(base.ms)}`, [
      grew ? `the extra time went mainly to ${grew[0]} (+${secs(grew[1])}${grew[1] > diff_ms! ? ", while the rest got shorter" : ""})` : grew === null ? "no single part explains it" : "where the extra time went is not known",
    ], notes, [samplesOf(slower, places(slower.phases)), ...unreliable([slower]), chance([slower], "could be chance"), verdict === "PASS" && "the agreed limits were still met", waited], left_out);
  }

  // 6. No clear slowdown. Say so without sounding like a pass when the test was not one.
  return answer("No clear slowdown for the customer at this load", [], [
    verdict === "FAIL" ? "the test still failed, for the reasons given in this report" : verdict === "INCONCLUSIVE" && "the test as a whole is still inconclusive, for the reasons given in this report",
    ...notes,
  ], [...unreliable(compared), chance(compared, "single sample, could be chance"), waited], left_out);
}
