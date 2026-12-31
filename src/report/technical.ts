import { existsSync, readFileSync } from "node:fs";
import { marked } from "marked";
import { paths, readJson } from "../util/paths.js";
import { formatDuration } from "../util/duration.js";
import { BUCKET_S } from "../run/stats.js";
import { finalVerdict, finished, resultText, cutOffNote, ranOutsideLoad, verdictWhy, isBelowSuccessLimit, type ReportData } from "./summarize.js";
import { esc, human, latencies, pct, thresholdRow, splitCells, callCells, hasBackground, hasSplit, hasRange, BACKGROUND_NOTE, SPLIT_HEAD, STEP_HEAD, SPLIT_NOTE, CALLS_NOTE, RANGE_NOTE } from "./summary.js";
import { measuredText, stepTime } from "../chrome/duration.js";
import { serverText } from "../chrome/split.js";
import { BASELINE_HEAD, baselineCells, baselineGroups, baselineNotes, takenAt } from "./baseline.js";
import { PHASE_HEAD, PHASE_NOTE, phaseRows } from "./phases.js";
import { STATEMENT_LIMITS, slowWithoutLoad, statement, statementHtml } from "./statement.js";
import { observationSentence } from "./render.js";
import { hintsHtml } from "./hints.js";
import { browserUserNotes, firstVisitTexts, machineText, stepRows, visitorText, vitalsText } from "./browser.js";

/**
 * Full technical report as HTML, same look as report.html: banner, cards, test details, contents list,
 * a short "In plain words" box in front of each section, then the tables, charts and evidence.
 */

const CSS = `body{margin:0;background:#f8fafc;color:#111827;font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:960px;margin:0 auto;padding:32px 20px 60px}h1{font-size:28px;margin:0 0 4px}h2{font-size:21px;margin:40px 0 8px;padding-top:8px;border-top:1px solid #e5e7eb}h3{font-size:17px;margin:24px 0 6px}
.sub{color:#6b7280;margin:0 0 20px}.banner{background:var(--bg);border:1px solid var(--bd);border-left:6px solid var(--c);border-radius:10px;padding:18px 22px}.banner b.t{color:var(--c);font-size:22px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin:20px 0}.card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px}.card .big{font-size:28px;font-weight:700;color:#059669}.card .big.bad{color:#b91c1c}.card .lbl{color:#4b5563;font-size:14px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin:8px 0 14px;font-size:15px}th,td{padding:8px 12px;text-align:left;border-bottom:1px solid #eef0f3;vertical-align:top}th{background:#f3f4f6;font-size:13px;color:#374151}td.n{white-space:nowrap}
.ok{color:#047857;font-weight:600;white-space:nowrap}.no{color:#b91c1c;font-weight:600;white-space:nowrap}code{font-family:ui-monospace,Consolas,monospace;font-size:13px;background:#f3f4f6;padding:1px 5px;border-radius:4px}pre{background:#f3f4f6;padding:12px;border-radius:8px;overflow:auto;font-size:12.5px}pre code{background:none;padding:0}
ul{padding-left:20px}li{margin:4px 0}.chart{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:12px;margin:10px 0}svg{width:100%;height:auto}
.leg{display:flex;gap:18px;flex-wrap:wrap;font-size:13px;color:#4b5563;margin-bottom:4px}.leg i{display:inline-block;width:18px;height:3px;margin-right:6px;vertical-align:middle;border-radius:2px}
.plain{background:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;padding:8px 14px;margin:10px 0;font-size:15px}.note{color:#6b7280;font-size:14px}.toc a{color:#2563eb;text-decoration:none}.toc li{margin:2px 0}
@media print{body{background:#fff}}`;

const plain = (t: string) => `<div class="plain"><b>In plain words:</b> ${t}</div>`;
const tbl = (head: string[], rows: string[][], cls = "") =>
  rows.length ? `<table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${cls && i === Number(cls) ? ' class="n"' : ""}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>` : "<p><em>none</em></p>";

interface Pt { x: number; y: number | null }

function chart(d: ReportData, title: string, main: { label: string; pts: Pt[] }, ref?: { label: string; pts: Pt[] }, limit?: { label: string; v: number }): string {
  const W = 820, H = 270, L = 50, R = 20, T = 24, B = 44;
  const lastX = main.pts.reduce((m, p) => Math.max(m, p.x + BUCKET_S), 0);
  const xmax = d.profile?.load?.mode?.endsWith?.("iterations") ? Math.max(lastX, BUCKET_S) : Math.max(d.duration_s, lastX, 1);
  const raw = Math.max(1, ...main.pts.map((p) => p.y ?? 0), ...(ref?.pts ?? []).map((p) => p.y ?? 0), limit?.v ?? 0) * 1.05;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const ymax = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= raw) ?? raw;
  const X = (x: number) => L + (x / xmax) * (W - L - R);
  const Y = (y: number) => T + (1 - y / ymax) * (H - T - B);
  const poly = (a: Pt[], style: string) => `<polyline points="${a.filter((p) => p.y !== null).map((p) => `${X(p.x + BUCKET_S / 2).toFixed(1)},${Y(p.y!).toFixed(1)}`).join(" ")}" fill="none" ${style}/>`;
  const bands = d.load.phases.map((p, i) => `<rect x="${X(p.start_s).toFixed(1)}" y="${T}" width="${(X(p.end_s) - X(p.start_s)).toFixed(1)}" height="${H - T - B}" fill="${i % 2 ? "#fff" : "#f1f5f9"}"/><text x="${(X(p.start_s) + 4).toFixed(1)}" y="${T + 13}" font-size="11" fill="#6b7280">${esc(p.name)}</text>`).join("");
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => `<line x1="${L}" x2="${W - R}" y1="${Y(ymax * f).toFixed(1)}" y2="${Y(ymax * f).toFixed(1)}" stroke="#e5e7eb"/><text x="${L - 8}" y="${(Y(ymax * f) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#6b7280">${Math.round(ymax * f)}</text>`).join("");
  const xt = [0, 0.2, 0.4, 0.6, 0.8, 1].map((f) => `<text x="${X(xmax * f).toFixed(1)}" y="${H - B + 18}" text-anchor="middle" font-size="11" fill="#6b7280">${formatDuration(Math.round(xmax * f))}</text>`).join("");
  const t0 = d.t0 ? Date.parse(d.t0) : null;
  const obs = t0 ? d.observations.list.map((o) => { const a = (o.started_at_ms - t0) / 1000, b = (o.ended_at_ms - t0) / 1000; return `<rect x="${X(a).toFixed(1)}" y="${H - B - 7}" width="${Math.max(8, X(b) - X(a)).toFixed(1)}" height="6" rx="2" fill="${o.status === "complete" ? "#6b7280" : "#dc2626"}"><title>${esc(`Chrome observation ${o.obs_id}: ${o.status}, ${((o.measured_ms ?? 0) / 1000).toFixed(2)} s measured`)}</title></rect>`; }).join("") : "";
  const lim = limit ? `<line x1="${L}" x2="${W - R}" y1="${Y(limit.v).toFixed(1)}" y2="${Y(limit.v).toFixed(1)}" stroke="#dc2626" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${W - R}" y="${(Y(limit.v) - 5).toFixed(1)}" text-anchor="end" font-size="11" fill="#dc2626">${esc(limit.label)}</text>` : "";
  const hits = main.pts.map((p, i) => `<rect x="${X(p.x).toFixed(1)}" y="${T}" width="${Math.max(1, X(p.x + BUCKET_S) - X(p.x)).toFixed(1)}" height="${H - T - B}" fill="transparent"><title>${esc(`${formatDuration(p.x)}–${formatDuration(p.x + BUCKET_S)}: ${main.label} ${p.y ?? "-"}${ref?.pts[i] ? `, ${ref.label} ${ref.pts[i].y ?? "-"}` : ""}`)}</title></rect>`).join("");
  const leg = `<span><i style="background:#2563eb"></i>${esc(main.label)}</span>${ref ? `<span><i style="background:#9ca3af"></i>${esc(ref.label)}</span>` : ""}${limit ? `<span><i style="background:#dc2626"></i>${esc(limit.label)}</span>` : ""}${d.observations.list.length ? `<span><i style="background:#6b7280;height:6px"></i>Chrome observation</span>` : ""}`;
  return `<h3>${esc(title)}</h3><div class="chart"><div class="leg">${leg}</div><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${bands}${grid}${xt}${lim}${ref ? poly(ref.pts, 'stroke="#9ca3af" stroke-width="2" stroke-dasharray="6 4"') : ""}${poly(main.pts, 'stroke="#2563eb" stroke-width="2.5" stroke-linejoin="round"')}${obs}${hits}<text x="${(L + W - R) / 2}" y="${H - 4}" text-anchor="middle" font-size="11" fill="#6b7280">Time since test start</text></svg></div>`;
}

export function renderTechnicalHtml(d: ReportData): string {
  const fv = finalVerdict(d);
  const v = fv.verdict;
  const why = verdictWhy(d);
  const pal = v === "PASS" ? { c: "#047857", bg: "#ecfdf5", bd: "#6ee7b7", t: "PASSED", i: "✅" } : v === "FAIL" ? { c: "#b91c1c", bg: "#fef2f2", bd: "#fca5a5", t: "FAILED", i: "❌" } : { c: "#b45309", bg: "#fffbeb", bd: "#fcd34d", t: "INCONCLUSIVE", i: "⚠️" };
  const o = d.observations;
  const phases = d.load.phases;
  const users = d.unit === "users";
  const perMin = 60 / BUCKET_S;
  const ts = d.timeseries;
  const p95Limit = d.profile?.thresholds?.response_time?.p95_ms as number | undefined;
  const steps = new Map<string, string>(((readJson(paths.runFile(d.run_id, "chrome-plan.json")) as any)?.steps ?? []).map((s: any) => [s.id, s.do]));
  const analysisFile = paths.runFile(d.run_id, "analysis.md");
  const analysis = existsSync(analysisFile) ? (marked.parse(readFileSync(analysisFile, "utf8").trim(), { async: false }) as string) : "<p><em>Investigation notes not written yet. Run the investigation-report skill.</em></p>";
  const dropped = d.load.dropped_total;

  const cards = [
    [String(d.overall.iterations ?? "-"), "journeys completed (k6 iterations)", false],
    [`${pct(d.overall.business_success_rate)}`, `business success, ${pct(d.overall.http_error_rate)} HTTP errors`, isBelowSuccessLimit(d)],
    [d.overall.p95_ms === null ? "-" : `${Math.round(d.overall.p95_ms * 10) / 10} ms`, `p95 response time${p95Limit ? ` (limit ${p95Limit} ms)` : ""}`, !!p95Limit && (d.overall.p95_ms ?? 0) > p95Limit],
    [String(dropped), "dropped journeys", dropped > 0],
  ] as const;

  const details = tbl(["Item", "Value"], [
    ["Run ID", `<code>${esc(d.run_id)}</code>`],
    ["Environment", `${esc(d.environment)} (<a href="${esc(d.base_url)}">${esc(d.base_url)}</a>)`],
    ["Started (T0)", esc(d.t0 ? takenAt(d.t0, "medium") : "-")],
    ["Load model", esc(d.load_model)],
    ["Browser follows", esc(d.observed_journey ?? "none (browser observation off)")],
    ["Planned duration", esc(formatDuration(d.duration_s))],
    ["k6 state", `${esc(d.state)} (exit code ${d.k6_exit_code})`],
    ["Report generated", esc(takenAt(new Date().toISOString(), "medium"))],
  ]);

  const target = (p: { target_from: number; target_to: number }) => (p.target_from === p.target_to ? String(p.target_to) : `${p.target_from}→${p.target_to}`);
  const loadTable = users
    ? tbl(["Phase", "Target users", "Active users (avg)", "Journeys started", "Achieved", "Reached?", "p95 ms", "Business fails"], phases.map((p) => [esc(p.name), target(p), String(p.active_users ?? "-"), p.planned_iterations ? `${p.started} of ${p.planned_iterations} planned` : String(p.started), `${p.achieved_percent}%`, p.interrupted ? "interrupted, not evaluated" : p.reached ? "yes" : "<b>NO</b>", String(p.p95_ms ?? "-"), `${p.business_failed}/${p.business_total}`]))
    : tbl(["Phase", "Target /min", "Expected", "Started", "Achieved", "Dropped", "Reached?", "p95 ms", "Business fails"], phases.map((p) => [esc(p.name), target(p), String(p.expected), String(p.started), `${p.achieved_percent}%`, `${p.dropped_percent}%`, p.interrupted ? "interrupted, not evaluated" : p.reached ? "yes" : "<b>NO</b>", String(p.p95_ms ?? "-"), `${p.business_failed}/${p.business_total}`]));
  const perJourney = d.per_journey.length
    ? `<h3>Per journey (mixed test, after warmup)</h3>` + tbl(["Journey", users ? "Target users" : "Expected", "Started", "Achieved", "Dropped", "Reached?", "p95 ms", "p99 ms", "Business fails", "HTTP fails"], d.per_journey.map((j) => [esc(j.journey) + (j.journey === d.observed_journey ? (d.browser_users ? " (browser users)" : " (Chrome)") : ""), String(users ? j.target_users : j.expected), String(j.started), users ? "not checked per journey" : `${j.achieved_percent}%`, users ? "-" : `${j.dropped_percent}%`, j.reached ? "yes" : "<b>NO</b>", String(j.p95_ms ?? "-"), String(j.p99_ms ?? "-"), `${j.business_failed}/${j.business_total}`, `${j.http_failed}/${j.http_total}`]))
    : "";
  const loadChart = ts.length
    ? users
      ? chart(d, "Active virtual users: actual vs target", { label: "Active", pts: ts.map((b) => ({ x: b.t, y: b.active_users ?? null })) }, { label: "Target", pts: ts.map((b) => ({ x: b.t, y: b.target_users ?? null })) }) + chart(d, "Journeys started per minute (result of the users, not a target)", { label: "Started", pts: ts.map((b) => ({ x: b.t, y: Math.round(b.started * perMin) })) })
      : chart(d, "Journeys started per minute: actual vs target", { label: "Actual", pts: ts.map((b) => ({ x: b.t, y: Math.round(b.started * perMin) })) }, { label: "Target", pts: ts.map((b) => ({ x: b.t, y: Math.round(b.expected * perMin * 10) / 10 })) })
    : "<p><em>No time series recorded.</em></p>";
  const latChart = ts.length ? chart(d, "p95 response time of measured actions (ms, 10 s buckets)", { label: "p95", pts: ts.map((b) => ({ x: b.t, y: b.p95_ms })) }, undefined, p95Limit ? { label: `Limit ${p95Limit} ms`, v: p95Limit } : undefined) : "";
  const firstEmpty = ts.length && ts[0].p95_ms === null ? `<p class="note">The first bucket has no p95 (no measured requests yet).</p>` : "";

  const notReached = phases.filter((p) => !p.interrupted && !p.reached);
  const cut = cutOffNote(d);
  const s1 = d.load.reached_all
    ? "It did: every phase reached the planned traffic."
    : cut
    ? `Not fully tested: ${esc(cut)}.${notReached.length ? ` Planned traffic not reached in: ${esc(notReached.map((p) => p.name).join(", "))}.` : ""}`
    : `It did <b>not</b> in: ${esc(notReached.map((p) => `${p.name} (${p.achieved_percent}%)`).join(", "))}. The speed results below do not describe the system at the requested load.`;
  const thr = tbl(["Metric", "Rule", "Actual", "Result"], d.thresholds.map((t) => { const [label, goal] = thresholdRow(t); return [esc(t.metric), `<code>${esc(t.rule)}</code> (${esc(label.toLowerCase())}: ${esc(goal.toLowerCase())})`, esc(t.actual), `<span class="${t.ok ? "ok" : "no"}">${t.ok ? "✔ Pass" : "✘ Fail"}</span>`]; }));
  const nFail = d.thresholds.filter((t) => !t.ok).length;

  const overall = tbl(["Measure", "Value"], [
    ["Journeys completed (k6 iterations)", String(d.overall.iterations ?? "-")],
    ["Response time avg / p95 / p99 (ms)", latencies(d.overall)],
    ["Business success rate", pct(d.overall.business_success_rate)],
    ["HTTP error rate", pct(d.overall.http_error_rate)],
    ["Dropped iterations (load generator could not start)", String(dropped)],
  ]);
  const failed = d.failed_samples.length ? tbl(["Check", "Count (sampled)", "Example evidence"], d.failed_samples.map((f) => [esc(f.check), String(f.count), `<code>${esc(JSON.stringify(f.example).slice(0, 200))}</code>`])) : "<p><em>none</em></p>";
  const k6err = d.k6_errors.length ? `<ul>${d.k6_errors.map((e) => `<li><code>${esc(e)}</code></li>`).join("")}</ul>` : "<p><em>none</em></p>";

  const obsTable = tbl(["Observation", "Requested phase", "Phases spanned", "Status", "Measured time", "Success condition", "Business result", "Error"], o.list.map((x) => [esc(x.obs_id), esc(x.phase_requested), esc((x.phases_spanned ?? []).join(" → ")), finished(x) ? "complete" : "<b>incomplete</b>", x.measured_ms ? measuredText(x, (ms) => `${(ms / 1000).toFixed(2)} s`) : "-", resultText(x) === "met" ? "met" : `<b>${resultText(x)}</b>`, esc(typeof x.business_result === "string" ? x.business_result : JSON.stringify(x.business_result ?? null)), esc(x.failure_cause ? `${x.failure_cause}: ${x.error ?? ""}` : "")]));
  const usersHtml = d.browser_users && o.list.length
    ? (d.browser_users.phase_machines
        ? "<h3>Customers in each phase</h3>" + tbl(PHASE_HEAD, phaseRows(d, true).map((r) => r.map(esc))) + `<p class="note">${esc(PHASE_NOTE)}</p>` +
          phases.map((p) => [p.name, stepRows(d, (ms) => `${ms} ms`, undefined, p.name, true)] as const).filter(([, r]) => r.length).map(([name, r]) => `<h3>Steps in ${esc(human(name))}, slowest first</h3>` + tbl(STEP_HEAD, r.map((x) => x.map(esc)))).join("")
        : "<h3>Steps of all browser journeys during load</h3>" + tbl(STEP_HEAD, stepRows(d, (ms) => `${ms} ms`).map((r) => r.map(esc)))) +
      `<p class="note">Median, slowest and number of journeys. ${SPLIT_NOTE}</p><p>${esc(visitorText(d))}</p>${firstVisitTexts(d).length ? `<h3>First visit</h3><p>${firstVisitTexts(d).map(esc).join(" ")}</p>` : ""}<p>${esc(machineText(d))}</p>${vitalsText(d) ? `<p>${esc(vitalsText(d))}</p>` : ""}` +
      (browserUserNotes(d).length ? `<ul>${browserUserNotes(d).map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : "") +
      `<p class="note">Every journey step by step is in <code>report-data.json</code> in the run folder. Below are only the journeys that did not finish.</p>`
    : "";
  const obsSteps = usersHtml + o.list.filter((x) => !d.browser_users || !finished(x)).map((x) => `<h3>${esc(x.obs_id)} steps</h3>` + tbl(["#", "Step", "What it does", "Kind", "Duration", ...(hasSplit(x.steps) ? [...SPLIT_HEAD, "Calls (app + third party)", "Slowest call"] : []), "Result", "Started in → ended in"], x.steps.map((s, i) => [String(i + 1), `<code>${esc(s.id)}</code>`, esc(steps.get(s.id) ?? human(s.id)), s.kind, stepTime(s, (ms) => `${ms} ms`), ...(hasSplit(x.steps) ? [...splitCells(s), ...callCells(s)].map(esc) : []), `<span class="${s.result === "ok" ? "ok" : "no"}">${esc(s.result)}</span>${s.error ? "<br><span class=\"note\">" + esc([s.error.slice(0, 160), serverText(s.server)].filter(Boolean).join("; ")) + "</span>" : ""}`, esc(s.start_phase === s.end_phase ? s.start_phase ?? "-" : `${s.start_phase} → ${s.end_phase}`)]), "4") + (hasSplit(x.steps) ? `<p class="note">${SPLIT_NOTE} ${CALLS_NOTE}</p>` : "") + (hasRange(x.steps) ? `<p class="note">${RANGE_NOTE}</p>` : "") + (hasBackground(x.steps) ? `<p class="note">${BACKGROUND_NOTE}</p>` : "") + (x.screenshot ? `<p class="note">Failure screenshot: <code>${esc(x.screenshot)}</code></p>` : "")).join("");
  const { left_out } = statement(d), notes = [...baselineNotes(d), ...(left_out ? [left_out] : [])];
  const baseline = notes.length
    ? `<h3>With and without load</h3>` + baselineGroups(d).map((g) => `<p><b>${esc(g.phase)}</b></p>` + tbl(BASELINE_HEAD, g.rows.map((r) => [`<code>${esc(r.id)}</code>`, ...baselineCells(r).map(esc)]))).join("") + `<p class="note">${notes.map(esc).join(" ")}</p>`
    : "";
  const slow = slowWithoutLoad(d);
  const slowHtml = slow.length
    ? `<h3>Slow without load</h3>` + tbl(["Step", "Time without load", "Slow from", "Time went mostly to"], slow.map((s) => [`<code>${esc(s.id)}</code>`, `${s.exact ? "" : "at least "}${s.ms} ms (${s.samples === 1 ? "single sample" : `median of ${s.samples} journeys`})`, `over ${s.limit_ms} ms (${s.page ? "opens a page" : "inside a page"})`, esc(s.mostly ?? "-")])) +
      `<p class="note">Measured before the load started, so this is no effect of the load. It never changes the verdict. The limits are <code>slow_without_load</code> in the profile.${d.browser_users ? "" : " The journey without load runs first, so a cold cache can make it look slower."}</p>`
    : "";
  const skipped = o.skipped.length ? `<ul>${o.skipped.map((s) => `<li>${esc(s.phase)}: ${esc(s.reason)} (achieved ${s.achieved_percent}% of target). Chrome was not opened.</li>`).join("")}</ul>` : "<p><em>none</em></p>";

  const toc: [string, string][] = [["s1", "1. Was the target load achieved?"], ["s2", "2. Thresholds"], ["s3", "3. API results (k6)"], ["s4", "4. Real-user observations (Chrome)"], ["s5", "5. Verdict reasoning and evidence"], ["s6", "6. Human decision"], ["s7", "Appendix: profile used"]];

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(human(d.journey))} ${esc(human(d.test_type))} Test – Full Report</title><style>${CSS}</style></head><body><main>
<h1>${esc(human(d.journey))} ${esc(human(d.test_type))} Test – Full Report</h1>
<p class="sub">Complete version with all technical details. Each section starts with a short plain-language explanation. The shorter summary is report.html in this folder.</p>
<div class="banner" style="--c:${pal.c};--bg:${pal.bg};--bd:${pal.bd}"><b class="t">${pal.i} Proposed verdict: ${pal.t}</b><br>${observationSentence(d).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")} ${fv.downgraded ? ` The automatic checks gave <b>${fv.mechanical}</b>; the investigation (section 5) lowered it.` : ""} Release, risk and rerun decisions stay with the human reviewer (see section 6).${why ? `<br><b>${v === "PASS" ? "Note" : "Why"}:</b> ${esc(why)}` : ""}</div>
<div class="plain">${statementHtml(d, esc)}<br><span class="note">${esc(STATEMENT_LIMITS)}</span></div>
<div class="cards">${cards.map(([b, l, bad]) => `<div class="card"><div class="big${bad ? " bad" : ""}">${esc(b)}</div><div class="lbl">${esc(l)}</div></div>`).join("")}</div>
${hintsHtml(d.hints, esc)}
<h2>Test details</h2>${details}
<ul class="toc">${toc.map(([id, t]) => `<li><a href="#${id}">${esc(t)}</a></li>`).join("")}</ul>
<h2 id="s1">1. Was the target load achieved?</h2>${plain(`We first confirm the test really sent the planned traffic. If it had not, the speed results would not describe the system at the requested load. ${s1}`)}${loadTable}${perJourney}${loadChart}
<h2 id="s2">2. Thresholds (set by the human in the profile)</h2>${plain(`These are the pass/fail limits agreed before the test. ${nFail ? `<b>${nFail}</b> of ${d.thresholds.length} were not met.` : `All ${d.thresholds.length} were met.`}`)}${thr}${latChart}${firstEmpty}
<h2 id="s3">3. API results (k6, measured actions only)</h2>${plain(`These numbers come from the simulated customers. “p95” means 95 out of 100 requests were faster than this value.`)}${overall}<h3>Business-check failures (sample)</h3>${failed}<h3>k6 errors</h3>${k6err}
<h2 id="s4">4. Real-user observations (${d.browser_users ? "k6 browser users" : "Claude in Chrome"})</h2>${plain(o.list.some((x) => !ranOutsideLoad(x)) ? `While the simulated traffic ran, ${d.browser_users ? "real browsers" : "a real browser session"} went through the journey step by step, to show what a user would experience.` : o.list.length ? `A real browser session went through the journey step by step, but not during the simulated traffic. It does not show what a user experiences under load.` : `No real browser session was recorded in this run.`)}<p>${observationSentence(d).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")}</p>${obsTable}${obsSteps}${o.list.length ? `<p class="note">“measured” steps count toward the measured time. “setup” steps are not timed.</p>` : ""}${baseline}${slowHtml}<h3>Skipped observations</h3>${skipped}
<h2 id="s5">5. Verdict reasoning and evidence</h2><p><b>Mechanical rules (runner):</b> ${d.verdict_proposal.reasons.length ? esc(d.verdict_proposal.reasons.join("; ")) : "none"}.</p>${analysis}
<h2 id="s6">6. Human decision</h2><p>The tool does not make release decisions. Fill in after review.</p>${tbl(["Decision", "Owner", "Notes"], [["Release: go / no-go", "", ""], ["Accepted risks", "", ""], ["Rerun needed? (what changes)", "", ""]])}
<h2 id="s7">Appendix: profile used</h2><pre><code>${esc(JSON.stringify(d.profile, null, 2))}</code></pre>
</main></body></html>`;
}
