import { existsSync } from "node:fs";
import { paths } from "../util/paths.js";
import { formatDuration } from "../util/duration.js";
import { loadYamlLoose } from "../validate.js";
import { BUCKET_S } from "../run/stats.js";
import { isEvaluated } from "../run/runner.js";
import { BACKGROUND, inBackground, leastMs, measuredText, stepRange, stepTime } from "../chrome/duration.js";
import { hintsHtml } from "./hints.js";
import { browserUserNotes, firstVisitTexts, machineText, stepRows, stuckCustomers, visitorText, vitalsText } from "./browser.js";
import { PHASE_HEAD, PHASE_NOTE, phaseResults, phaseRows } from "./phases.js";
import { statementHtml } from "./statement.js";
import { BASELINE_HEAD, baselineCells, baselineGroups, baselineNotes, notableRows } from "./baseline.js";
import { finalVerdict, finished, resultText, browserLimitUnsure, cutOffNote, ranOutsideLoad, verdictWhy, phaseLimitFailures, isBelowSuccessLimit, type ObservationStep, type ReportData } from "./summarize.js";

/**
 * Plain-language one-page summary for people who do not read k6 output:
 * result banner, four numbers, what was tested, pass table, chart, real-user steps, limits, next steps, decision.
 * Everything here comes from report-data.json; wording is fixed text with numbers filled in. No judgement is added.
 */

export const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const human = (s: string) => s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
/** Below 0.01 s in ms, so that a fast answer does not read as "0 s". */
export const secs = (ms: number | null | undefined) => (ms === null || ms === undefined ? "-" : ms > 0 && ms < 10 ? `${ms < 0.1 ? "under 0.1" : Math.round(ms * 10) / 10} ms` : ms >= 10000 ? `${Math.round(ms / 1000)} s` : `${(Math.round(ms / 10) / 100).toString()} s`);
/** Average / p95 / p99 in ms, with one decimal at most. */
export const latencies = (o: ReportData["overall"]): string => [o.avg_ms, o.p95_ms, o.p99_ms].map((v) => (v === null || v === undefined ? "-" : Math.round(v * 10) / 10)).join(" / ");
export const pct = (v: number | null) => (v === null ? "-" : `${Math.round(v * 10000) / 100}%`);
const TEST_NAME: Record<string, string> = { load: "Load", stress: "Stress", spike: "Spike", custom: "Custom stages", mixed: "Mixed" };

const CSS = `
.answer{background:#eff6ff;border-left:6px solid #2563eb;border-radius:10px;padding:14px 20px;margin:14px 0}
body{margin:0;background:#f8fafc;color:#111827;font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:900px;margin:0 auto;padding:32px 20px 60px}
h1{font-size:28px;margin:0 0 4px}h2{font-size:20px;margin:36px 0 8px}.sub{color:#6b7280;margin:0 0 20px}
.banner{background:var(--bg);border:1px solid var(--bd);border-left:6px solid var(--c);border-radius:10px;padding:18px 22px}
.banner b{color:var(--c);font-size:22px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin:20px 0}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px}.card .big{font-size:28px;font-weight:700;color:#059669}.card .big.bad{color:#b91c1c}.card .lbl{color:#4b5563;font-size:14px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden}
th,td{padding:10px 14px;text-align:left;border-bottom:1px solid #eef0f3;vertical-align:top}th{background:#f3f4f6;font-size:14px;color:#374151}td.n{white-space:nowrap}
.ok{color:#047857;font-weight:600;white-space:nowrap}.no{color:#b91c1c;font-weight:600;white-space:nowrap}ul{padding-left:20px}li{margin:4px 0}
.chart{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:12px;margin:10px 0}svg{width:100%;height:auto}
.note{color:#6b7280;font-size:14px}.sign td{height:34px}
@media print{body{background:#fff}}
`;

function chart(title: string, pts: { x: number; y: number | null }[], limit: { label: string; v: number } | undefined, ref?: { x: number; y: number | null }[]): string {
  const W = 820, H = 260, L = 50, R = 20, T = 20, B = 40;
  const xmax = Math.max(1, ...pts.map((p) => p.x + BUCKET_S));
  const ymaxRaw = Math.max(1, ...pts.map((p) => p.y ?? 0), ...(ref ?? []).map((p) => p.y ?? 0), limit?.v ?? 0) * 1.1;
  const mag = Math.pow(10, Math.floor(Math.log10(ymaxRaw)));
  const ymax = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= ymaxRaw) ?? ymaxRaw;
  const X = (x: number) => L + (x / xmax) * (W - L - R);
  const Y = (y: number) => T + (1 - y / ymax) * (H - T - B);
  const line = (a: { x: number; y: number | null }[], style: string) => {
    let d = "", pen = false;
    for (const p of a) { if (p.y === null) { pen = false; continue; } d += `${pen ? "L" : "M"}${X(p.x + BUCKET_S / 2).toFixed(1)},${Y(p.y).toFixed(1)}`; pen = true; }
    return `<path d="${d}" fill="none" ${style} stroke-linejoin="round"/>`;
  };
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => `<line x1="${L}" x2="${W - R}" y1="${Y(ymax * f)}" y2="${Y(ymax * f)}" stroke="#e5e7eb"/><text x="${L - 8}" y="${Y(ymax * f) + 4}" text-anchor="end" font-size="11" fill="#6b7280">${Math.round(ymax * f)}</text>`).join("");
  const xt = [0, 0.25, 0.5, 0.75, 1].map((f) => `<text x="${X(xmax * f)}" y="${H - B + 18}" text-anchor="middle" font-size="11" fill="#6b7280">${formatDuration(Math.round(xmax * f))}</text>`).join("");
  const lim = limit ? `<line x1="${L}" x2="${W - R}" y1="${Y(limit.v)}" y2="${Y(limit.v)}" stroke="#dc2626" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${W - R}" y="${Y(limit.v) - 6}" text-anchor="end" font-size="11" fill="#dc2626">${esc(limit.label)}</text>` : "";
  const hits = pts.map((p) => `<rect x="${X(p.x)}" y="${T}" width="${Math.max(1, X(p.x + BUCKET_S) - X(p.x))}" height="${H - T - B}" fill="transparent"><title>${esc(`${formatDuration(p.x)}: ${p.y ?? "-"}`)}</title></rect>`).join("");
  return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${grid}${xt}${lim}${ref ? line(ref, 'stroke="#9ca3af" stroke-width="2" stroke-dasharray="5 4"') : ""}${line(pts, 'stroke="#2563eb" stroke-width="2.5"')}${hits}<text x="${(L + W - R) / 2}" y="${H - 4}" text-anchor="middle" font-size="11" fill="#6b7280">${esc(title)}</text></svg></div>`;
}

/** The load in words, without the k6 executor name. */
const plainLoad = (d: ReportData) => d.load_model.replace(/ \(k6 [^)]*\)/g, "");

/** Plain label for a k6 threshold row. */
export function thresholdRow(t: ReportData["thresholds"][number]): [string, string] {
  const m = t.metric, r = t.rule.replace(/\s+/g, "");
  const num = (re: RegExp) => r.match(re)?.[1];
  if (m === "business_success") return ["Journeys completed correctly", `At least ${Math.round(Number(num(/>=?([\d.]+)/) ?? 0) * 10000) / 100}%`];
  if (m === "http_req_failed") return ["Technical errors", `At most ${Math.round(Number(num(/<=?([\d.]+)/) ?? 0) * 10000) / 100}%`];
  const p = r.match(/p\((\d+)\)<=?([\d.]+)/);
  if (/http_req_duration/.test(m) && p) return [`Speed for ${p[1]}% of requests`, `Under ${secs(Number(p[2]))}`];
  return [m, t.rule];
}

export const SPLIT_HEAD = ["App API", "Third party", "Browser and other"];
/** The same for the steps of several journeys together. */
export const STEP_HEAD = ["Step", "Time during load", ...SPLIT_HEAD];
/** Below this a step is too short to say what took its time. */
export const MIN_SPLIT_MS = 100;
export const SPLIT_NOTE = `App API and third party mean that such a call was running during that time, not that the user waited for it. When both ran at the same moment, the time counts as app API only. Browser and other is the rest of the step: page loading, scripts, drawing and waiting. Steps under ${MIN_SPLIT_MS} ms are too short to name a cause.`;
export const CALLS_NOTE = "The slowest call is the one that ran longest inside the step. Carried over: the call had already started in an earlier step. Method not known: the call was made before the measuring script was in the page.";
export const RANGE_NOTE = "A range (or \"at least\") or \"not known\" means the exact time is not known. Either the result was already visible at the first check after the page opened: then the time lies between the moment the page could first show anything and that check. Or the page was so busy that the script could not look often: then it lies between two looks. Do not compare a range with another time.";
export const BACKGROUND_NOTE = "Tab was in the background: for that step the tab was hidden or not being drawn (another tab in front, or the window minimised or covered). Chrome slows such a page, so the time is not reliable, is not compared and names no cause. It does not change the verdict.";
export const hasBackground = (steps: ObservationStep[]) => steps.some(inBackground);
export const hasRange = (steps: ObservationStep[]) => steps.some((s) => stepRange(s) !== null);
const tooShort = (s: ObservationStep) => s.duration_ms !== null && s.duration_ms < MIN_SPLIT_MS;
export const hasSplit = (steps: ObservationStep[]) => steps.some((s) => s.split_unknown || s.other_ms !== undefined);

/** Where a step's time went, for SPLIT_HEAD. Runs recorded before the split existed show "-". */
export function splitCells(s: ObservationStep, fmt: (ms: number) => string = (ms) => `${ms} ms`): string[] {
  if (inBackground(s)) return ["-", "-", hasSplit([s]) ? "not reliable" : "-"];
  if (s.split_unknown) return ["unknown", "unknown", `unknown (${s.split_unknown})`];
  if (s.other_ms !== undefined && tooShort(s)) return ["-", "-", "too short"];
  return s.other_ms === undefined ? ["-", "-", "-"] : [fmt(s.app_api_ms!), fmt(s.third_party_ms!), fmt(s.other_ms)];
}

/** Calls (app + third party) and the slowest one. */
export function callCells(s: ObservationStep): string[] {
  if (s.other_ms === undefined) return ["-", "-"];
  const c = s.slowest_call;
  const count = `${s.app_calls} + ${s.third_party_calls}${s.carried_calls ? `, ${s.carried_calls} carried over` : ""}`;
  if (!c || tooShort(s) || inBackground(s)) return [count, "-"];
  const time = c.in_step_ms === undefined || c.in_step_ms === c.ms ? `${c.ms} ms` : `${c.in_step_ms} ms in this step, ${c.ms} ms in all`;
  const method = c.method === undefined ? "" : `${c.method || "(method not known)"} `;
  return [count, `${method}${c.path} ${time} (${c.party}${c.carried ? ", carried over" : ""})`];
}

/** "What a real user experienced" for the k6 browser users: all journeys together instead of the first one. */
function browserUsersHtml(d: ReportData): string {
  const o = d.observations;
  if (!o.list.length) return `<p>No browser user went through the journey${o.skipped.length ? ": the planned load was not reached" : d.browser_users?.error ? `: ${esc(d.browser_users.error)}` : ""}.</p>`;
  const stuck = stuckCustomers(o.list);
  const intro = `<p>${o.total} browser journey${o.total === 1 ? "" : "s"}: ${o.complete} finished, ${o.incomplete} did not.</p>` +
    (stuck ? `<p class="no" style="white-space:normal">${stuck.stuck} of ${stuck.of} customers could not finish: ${esc(stuck.what)}.</p>` : "");
  const visits = `<p class="note">${esc(visitorText(d))}</p>` + (firstVisitTexts(d).length ? `<h3>First visit</h3><p>${firstVisitTexts(d).map(esc).join(" ")}</p>` : "");
  if (d.browser_users?.phase_machines)
    return intro + `<div style="overflow-x:auto"><table style="font-size:14px"><thead><tr>${PHASE_HEAD.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${phaseRows(d, false).map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` +
      `<p class="note">${esc(PHASE_NOTE)} Only the slowest steps are shown, and no ramps in which nobody had a problem. All steps of all phases are in technical.html.</p>` + visits;
  const rows = stepRows(d, secs, (s) => (s.ms ?? s.slowest_ms ?? 1000) >= 300 || (s.slowest_ms ?? 0) >= 300 || s.ms === null).filter(([id]) => o.list[0].steps.find((s) => s.id === id)?.kind === "measured");
  return intro +
    (rows.length ? `<table><thead><tr>${STEP_HEAD.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map(([id, ...c]) => `<tr><td>${esc(human(id))}</td>${c.map((x) => `<td>${esc(x)}</td>`).join("")}</tr>`).join("")}</tbody></table><p class="note">Times are medians; steps that never took 0.3 s are left out, unless their exact time is not known. ${SPLIT_NOTE}${hasRange(o.list.flatMap((x) => x.steps)) ? ` ${RANGE_NOTE}` : ""}</p>` : "<p>No measured step took 0.3 s or more.</p>") + visits;
}

export function renderSummaryHtml(d: ReportData): string {
  const fv = finalVerdict(d);
  const v = fv.verdict;
  const why = verdictWhy(d);
  const pal = v === "PASS" ? { c: "#059669", bg: "#ecfdf5", bd: "#6ee7b7", t: "PASSED", i: "✅" } : v === "FAIL" ? { c: "#b91c1c", bg: "#fef2f2", bd: "#fca5a5", t: "FAILED", i: "❌" } : { c: "#b45309", bg: "#fffbeb", bd: "#fcd34d", t: "INCONCLUSIVE", i: "⚠️" };
  const rec = existsSync(paths.journeyRecord(d.journey)) ? loadYamlLoose(paths.journeyRecord(d.journey)) : null;
  const title = rec?.title ?? human(d.journey);
  const date = d.t0 ? new Date(d.t0).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "-";
  const o = d.observations;
  const phases = d.load.phases;
  const reached = d.load.reached_all;
  /** Load delivered: the weakest phase, because every phase must reach its target. Unreached phases come first. */
  const judged = phases.filter(isEvaluated);
  const minPct = d.profile?.load_tolerance?.min_achieved_percent;
  // Below the goal, but reached: the runner allows one missing journey (or user), which is a large share of a very short phase.
  const oneShort = judged.filter((p) => p.reached && minPct && p.achieved_percent < minPct);
  const pool = judged.some((p) => !p.reached) ? judged.filter((p) => !p.reached) : judged.filter((p) => !oneShort.includes(p));
  const reachPct: number | null = pool.length ? Math.round(Math.min(...pool.map((p) => p.achieved_percent))) : null;
  const oneShortText = oneShort.map((p) => `${human(p.name)}: ${d.unit === "users" ? `${p.active_users} of ${p.target_users} users` : `${p.started} of about ${Math.ceil(p.expected)} journeys`}`).join(", ");
  const oneShortNote = oneShort.length ? `${oneShortText}. This is allowed: in a very short phase one ${d.unit === "users" ? "user" : "journey"} may be missing` : "";
  const bsr = d.overall.business_success_rate;
  const failedN = d.load.journeys_started && bsr !== null ? Math.round((1 - bsr) * (d.overall.iterations ?? 0)) : 0;

  const bannerText =
    fv.downgraded && v === "FAIL" ? "The numbers k6 measured passed their limits, but the investigation found a failure. The reason is given below."
    : fv.downgraded ? "The numbers k6 measured passed their limits, but the test did not collect enough evidence to call the system a pass. The reason is given below."
    : v === "PASS" ? "The tested flow handled the planned traffic. Every check we agreed on was met."
    : v === "FAIL" ? "One or more agreed limits were not met. See the table below for which ones."
    : "We cannot say whether the system meets the limits: the test did not run as planned.";
  const p95 = d.overall.p95_ms;
  const p95Limit = d.profile?.thresholds?.response_time?.p95_ms as number | undefined;
  const cards = [
    [String(d.overall.iterations ?? "-"), "journeys completed during the test", false],
    [pct(bsr), bsr === 1 ? "succeeded, 0 failures" : `succeeded, about ${failedN} failed`, isBelowSuccessLimit(d)],
    [secs(p95), `response time for 95% of requests${p95Limit ? ` (limit: ${secs(p95Limit)})` : ""}`, !!p95Limit && p95 !== null && p95 > p95Limit],
    [reachPct === null ? "-" : `${reachPct}%`, `of planned load delivered (weakest phase, warmup${oneShort.length ? ` and ${oneShort.map((p) => human(p.name)).join(", ")}` : ""} not counted)`, !reached],
  ] as const;

  const testName = `${TEST_NAME[d.test_type] ?? human(d.test_type)} test`;
  const what = `<p>${rec?.user_story ? `We checked how the system behaves when many users do this: <i>${esc(rec.user_story)}</i> ` : ""}Test type: <b>${esc(testName)}</b>. Load: <b>${esc(plainLoad(d))}</b>. Total planned time about <b>${esc(formatDuration(d.duration_s))}</b>.</p>` +
    (!d.observed_journey ? ""
      : d.browser_users ? (o.list.some((x) => !ranOutsideLoad(x)) ? `<p>In parallel, <b>${d.browser_users.users} browser user${d.browser_users.users === 1 ? "" : "s"} in hidden Chrome windows</b> went through the same journey on the real screens, to see how long a user waits.</p>` : `<p>No browser user went through the journey during the load, so this report does not show how the screen feels under load.</p>`)
      : o.list.some((x) => !ranOutsideLoad(x)) ? `<p>In parallel, <b>one real user session in Chrome</b> went through the same journey, to see how the screen feels from a user's point of view.</p>`
      : o.list.length ? `<p><b>One real user session in Chrome</b> went through the same journey, but not during the load, so it does not show how the screen feels under load.</p>`
      : `<p>No real user session in Chrome was recorded in this run.</p>`);

  const rows: string[] = d.thresholds.map((t) => {
    const [label, goal] = thresholdRow(t);
    return `<tr><td>${esc(label)}</td><td>${esc(goal)}</td><td>${esc(/^[\d.]+ ?ms$/.test(t.actual) ? secs(parseFloat(t.actual)) : t.actual)}</td><td class="${t.ok ? "ok" : "no"}">${t.ok ? "✔ Pass" : "✘ Fail"}</td></tr>`;
  });
  for (const f of phaseLimitFailures(d)) rows.push(`<tr><td>Limits during ${esc(human(f.phase))}</td><td>Same limits as above</td><td>${esc(f.problems.join("; "))}</td><td class="no">✘ Fail</td></tr>`);
  rows.push(`<tr><td>Planned load actually delivered</td><td>${minPct ? `At least ${minPct}%` : "-"}</td><td>${esc([reachPct === null ? "" : `${reachPct}%`, oneShortNote].filter(Boolean).join("; ") || "-")}</td><td class="${reached ? "ok" : "no"}">${reached ? "✔ Pass" : cutOffNote(d) && judged.every((p) => p.reached) ? "✘ Not fully tested" : "✘ Not reached"}</td></tr>`);
  const over = o.browser_limit_s !== null && o.worst_measured_s !== null && o.worst_measured_s > o.browser_limit_s;
  const unsure = over ? undefined : browserLimitUnsure(d)[0];
  // The journey that may have taken longest. "Pass" only when all of its range is under the limit.
  const most = (x: ReportData["observations"]["list"][number]) => (over ? (x.measured_ms ?? 0) : x.measured_max_ms === null ? Infinity : (x.measured_max_ms ?? x.measured_ms ?? 0));
  const longest = unsure ?? o.list.filter(finished).sort((a, b) => most(b) - most(a))[0];
  if (o.browser_limit_s !== null) rows.push(`<tr><td>Real-user journey time</td><td>Under ${o.browser_limit_s} s</td><td>${longest ? measuredText(longest, secs) : "no finished journey"}</td><td class="${over || unsure || !longest ? "no" : "ok"}">${over ? "✘ Fail" : unsure ? "Not known" : longest ? "✔ Pass" : "Not measured"}</td></tr>`);

  const ts = d.timeseries;
  const slow = ts.filter((b) => b.p95_ms !== null).sort((a, b) => (b.p95_ms ?? 0) - (a.p95_ms ?? 0))[0];
  const perMin = 60 / BUCKET_S;
  const charts = ts.length
    ? chart("Response time of measured requests, p95, ms (time since test start)", ts.map((b) => ({ x: b.t, y: b.p95_ms })), p95Limit ? { label: `Allowed limit: ${p95Limit} ms`, v: p95Limit } : undefined) +
      (slow ? `<p>The slowest moment was about ${secs(slow.p95_ms)}, around ${formatDuration(slow.t)} after the start.${p95Limit && (slow.p95_ms ?? 0) <= p95Limit ? " That is still within the limit." : ""}</p>` : "") +
      (d.unit === "journeys_per_minute" ? chart("Journeys started per minute: actual (blue) vs planned (grey)", ts.map((b) => ({ x: b.t, y: Math.round(b.started * perMin) })), undefined, ts.map((b) => ({ x: b.t, y: Math.round(b.expected * perMin * 10) / 10 }))) : "")
    : "<p><em>No time series recorded.</em></p>";

  // Real user
  let real = "";
  if (!d.observed_journey) real = `<p>Chrome observation was switched off for this run.</p>`;
  else if (d.browser_users) real = browserUsersHtml(d);
  else if (!o.list.length) real = `<p>No real-user session ran${o.skipped.length ? ": " + esc(o.skipped.map((s) => `${s.phase} skipped, load not reached (${s.achieved_percent}%)`).join("; ")) : ""}.</p>`;
  else {
    const ob = o.list[0];
    const meas = ob.steps.filter((s) => s.kind === "measured" && s.result === "ok");
    const big = meas.filter((s) => leastMs(s) >= 300 || stepRange(s)).sort((a, b) => leastMs(b) - leastMs(a));
    const exact = big.filter((s) => !stepRange(s) && !inBackground(s));
    const small = meas.filter((s) => !big.includes(s));
    const split = hasSplit(big);
    const stepRows = [...big.map((s) => `<tr><td>${esc(human(s.id))}</td><td class="n">${stepTime(s, secs)}</td>${split ? splitCells(s, secs).map((c) => `<td>${esc(c)}</td>`).join("") : ""}</tr>`), small.length ? `<tr><td>${small.length} other steps</td><td class="n">${secs(small.reduce((a, s) => a + leastMs(s), 0))} in total, each at most ${secs(Math.ceil(Math.max(...small.map(leastMs)) / 10) * 10)}${hasBackground(small) ? ` (${BACKGROUND})` : ""}</td>${split ? `<td colspan="3"></td>` : ""}</tr>` : ""].join("");
    const okSteps = ob.steps.filter((s) => s.result === "ok").length;
    real = `<p>${o.total} real-user session${o.total === 1 ? "" : "s"} in Chrome: ${o.complete} finished, ${o.incomplete} did not. In the first session ${okSteps} of ${ob.steps.length} steps worked and the measured system time was about <b>${measuredText(ob, secs)}</b> (without the time a person spends typing).${resultText(ob) === "met" ? " The expected result appeared." : resultText(ob) === "not met" ? " <b>The expected result did not appear.</b>" : " <b>It could not be checked whether the expected result appeared.</b>"}</p>` +
      (ob.status !== "complete" ? `<p class="no">${esc(ob.failure_cause === "tooling" ? "The browser tool failed (not the system): " : "The system did not show the expected result: ")}${esc(ob.error ?? "")}</p>` : "") +
      (stepRows ? `<table><thead><tr><th>Slowest steps</th><th>Time</th>${split ? SPLIT_HEAD.map((h) => `<th>${h}</th>`).join("") : ""}</tr></thead><tbody>${stepRows}</tbody></table>${split ? `<p class="note">${SPLIT_NOTE}</p>` : ""}${hasRange(big) ? `<p class="note">${RANGE_NOTE}</p>` : ""}${hasBackground(meas) ? `<p class="note">${BACKGROUND_NOTE}</p>` : ""}` : "") +
      (exact.length ? `<p class="note">${esc(human(exact[0].id))} was the slowest step${exact.length < big.length ? " with an exact, reliable time" : ""} (${secs(exact[0].duration_ms)})${exact[1] ? `, then ${esc(human(exact[1].id))} (${secs(exact[1].duration_ms)})` : ""}. They are the first places to look if we want to speed things up.</p>` : "");
  }

  const notes = baselineNotes(d);
  if (notes.length) {
    // The table per phase already compares; the full tables are in technical.html.
    const tables = (d.browser_users?.phase_machines ? [] : baselineGroups(d, secs)).map((g) => {
      const shown = notableRows(g);
      const rest = g.rows.filter((r) => r.kind === "measured" && r.load.text !== "-").length - shown.length;
      const missing = g.rows.filter((r) => r.kind === "measured" && r.load.text === "-").length;
      const more = [rest ? `${rest} other step${rest === 1 ? "" : "s"} took under 0.3 s${g.rows.some((r) => r.base.background_ms !== undefined || r.load.background_ms !== undefined) ? "" : " and changed by less than 0.1 s"}` : "", missing ? `${missing} step${missing === 1 ? "" : "s"} did not run during the load` : ""].filter(Boolean).join("; ");
      return `<p><b>${esc(g.phases.map(human).join(" and "))}</b></p>` + (shown.length ? `<table><thead><tr>${BASELINE_HEAD.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${shown.map((r) => `<tr><td>${esc(human(r.id))}</td>${baselineCells(r, secs).map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>` : "") + (more ? `<p class="note">${more}.</p>` : "");
    });
    real += `<h3>With and without load</h3>${tables.join("")}<p class="note">${notes.map(esc).join(" ")}</p>`;
  }

  const good: string[] = [];
  if (d.browser_users) {
    good.push(...browserUserNotes(d).map(esc), esc(machineText(d)));
    if (d.browser_users.web_vitals && vitalsText(d)) good.push(esc(vitalsText(d)));
    good.push("The browser users type and click by script and share one test computer, so small time differences mean nothing.");
  } else if (o.total) good.push(`Only <b>${o.total}</b> real-user session${o.total === 1 ? " was" : "s were"} observed, so it shows what is possible but is not an average.`);
  if (!d.browser_users) for (const x of o.list) if (x.phases_spanned && x.phases_spanned.length && !x.phases_spanned.includes(x.phase_requested)) good.push(`Real-user session ${esc(x.obs_id)} was planned for <b>${esc(x.phase_requested)}</b> but its steps ran in ${esc(x.phases_spanned.join(" and "))}, so it does not show how the screen felt during ${esc(x.phase_requested)}.`);
  const planned = new Set(d.browser_users?.phase_machines ? phaseResults(d).filter((r) => !r.journeys.length && r.phase.end_s - r.phase.start_s >= 60).map((r) => r.phase.name) : o.planned_phases);
  for (const ph of planned) if (!o.list.some((x) => x.phase_requested === ph) && !o.skipped.some((x) => x.phase === ph)) good.push(`No real-user session was recorded for <b>${esc(ph)}</b> (it was planned).`);
  const cut = cutOffNote(d);
  if (cut) good.push(`The test did not run to its end: ${esc(cut)}.`);
  if (judged.some((p) => !p.reached)) good.push(`The planned load was <b>not reached</b> in: ${esc(phases.filter((p) => !p.interrupted && !p.reached).map((p) => `${p.name} (${p.achieved_percent}%)`).join(", "))}. Speed numbers do not describe the system at the planned load.`);
  if (d.load.dropped_total) good.push(`The test tool could not start ${d.load.dropped_total} planned journeys (dropped).`);
  if (o.skipped.length) good.push(`${o.skipped.length} browser observation(s) were skipped because the load was not reached; Chrome was not opened.`);
  if (d.test_type === "load") good.push(`This result applies to <b>${esc(plainLoad(d))}</b>. It does not tell us the maximum the system can handle.`);
  else good.push(`This result applies to the load shape of this test only (${esc(plainLoad(d))}).`);
  if (d.k6_errors.length) good.push(`The test tool reported errors: ${esc(d.k6_errors.slice(0, 2).join(" | "))}`);
  if (d.failed_samples.length) good.push(`Failed checks (sample): ${esc(d.failed_samples.map((f) => `${f.check} x${f.count}`).join("; "))}.`);

  const next =
    v === "PASS" && d.test_type === "load"
      ? ["<b>Stress test:</b> increase the load step by step to find the point where the system starts to slow down.", "<b>Longer test:</b> run the same load for longer to check stability over time.", ...(d.browser_users ? [] : ["<b>More real-user sessions:</b> to get a reliable picture of what users feel."])]
      : v === "PASS"
      ? ["<b>Load test</b> at the normal expected rate, if not done yet.", "<b>More real-user sessions:</b> to get a reliable picture of what users feel."]
      : ["<b>Find the cause</b> of the failed or missing items above (technical report has the evidence).", "<b>Rerun</b> after a change, with the same profile, to compare."];

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} – Performance Test Summary</title><style>${CSS}</style></head><body><main>
<h1>${esc(title)} – Performance Test Summary</h1>
<p class="sub">Tested on ${esc(date)} · Environment: ${esc(human(d.environment))} · ${esc(testName)}</p>
<div class="banner" style="--c:${pal.c};--bg:${pal.bg};--bd:${pal.bd}"><b>${pal.i} Result: ${pal.t}</b><br>${bannerText}<br><span class="note">${fv.downgraded ? `The automatic checks gave ${fv.mechanical}; the investigation lowered it to ${v}. ` : ""}Proposed by the test tool. The decision is at the end of this page.</span>${why ? `<br><b>${v === "PASS" ? "Note" : "Why"}:</b> ${esc(why)}` : ""}</span></div>
<p class="answer">${statementHtml(d, esc)}</p>
<div class="cards">${cards.map(([big, lbl, bad]) => `<div class="card"><div class="big${bad ? " bad" : ""}">${esc(big)}</div><div class="lbl">${lbl}</div></div>`).join("")}</div>
<h2>What did we test?</h2>${what}
<h2>Did the system pass?</h2>
<table><thead><tr><th>What we checked</th><th>Goal</th><th>Result</th><th></th></tr></thead><tbody>${rows.join("")}</tbody></table>
<p class="note">Example: “95% of requests under ${secs(p95)}” means only about 1 in 20 requests took longer than that.</p>
${hintsHtml(d.hints, esc)}
<h2>How fast was it over time?</h2>${charts}
<h2>What a real user experienced</h2>${real}
<h2>Good to know</h2><ul>${good.map((g) => `<li>${g}</li>`).join("")}</ul>
<h2>Suggested next steps</h2><ul>${next.map((n) => `<li>${n}</li>`).join("")}</ul>
<h2>Decision</h2><p class="note">To be filled in after review.</p>
<table class="sign"><thead><tr><th>Decision</th><th>Owner</th><th>Notes</th></tr></thead><tbody><tr><td>Release: go / no-go</td><td></td><td></td></tr><tr><td>Accepted risks</td><td></td><td></td></tr><tr><td>Rerun needed?</td><td></td><td></td></tr></tbody></table>
<p class="note" style="margin-top:28px">Test run ID: ${esc(d.run_id)} · Technical report: technical.md / technical.html in this folder.</p>
</main></body></html>`;
}
