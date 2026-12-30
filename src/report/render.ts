import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { paths, ensureDir } from "../util/paths.js";
import { formatDuration } from "../util/duration.js";
import { finalVerdict, finished, ranOutsideLoad, resultText, type ReportData } from "./summarize.js";
import { latencies, renderSummaryHtml, splitCells, callCells, hasBackground, hasSplit, hasRange, BACKGROUND_NOTE, SPLIT_HEAD, STEP_HEAD, SPLIT_NOTE, CALLS_NOTE, RANGE_NOTE } from "./summary.js";
import { measuredText, stepTime } from "../chrome/duration.js";
import { serverText } from "../chrome/split.js";
import { BASELINE_HEAD, baselineCells, baselineGroups, baselineNotes, takenAt } from "./baseline.js";
import { browserUserNotes, firstVisitTexts, machineText, stepRows, visitorText, vitalsText } from "./browser.js";
import { PHASE_HEAD, PHASE_NOTE, phaseRows } from "./phases.js";
import { STATEMENT_TITLE, statement } from "./statement.js";
import { renderTechnicalHtml } from "./technical.js";

const table = (head: string[], rows: (string | number | null | undefined)[][]) =>
  rows.length
    ? [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map((c) => (c ?? "-").toString().trim().replace(/\s*[\r\n]\s*/g, " ").replace(/\|/g, "\\|")).join(" | ")} |`)].join("\n")
    : "_none_";

const pct = (v: number | null) => (v === null ? "-" : `${Math.round(v * 10000) / 100}%`);

export function observationSentence(d: ReportData): string {
  const o = d.observations;
  const skipped = o.skipped.length ? `, ${o.skipped.length} skipped because the target load was not reached` : "";
  const outside = o.list.filter(ranOutsideLoad).length;
  if (d.browser_users) {
    const load = `${outside ? `, ${outside} of them not during the load` : o.total ? ", during the load" : ""}. k6 also ran ${d.load.journeys_started} journeys without a browser`;
    return `Based on **${o.total} browser journey${o.total === 1 ? "" : "s"}** (${o.complete} complete, ${o.incomplete} incomplete${o.skipped.length ? "; not started in one phase because the target load was not reached" : ""}) of ${d.browser_users.users} k6 browser user${d.browser_users.users === 1 ? "" : "s"}${load}.`;
  }
  const load = o.list.length > outside
    ? `, alongside ${d.load.journeys_started} k6 journeys${outside ? ` (${outside} browser observation${outside === 1 ? "" : "s"} outside the load)` : ""}`
    : `${outside ? ", not during the load" : ""}. k6 ran ${d.load.journeys_started} journeys`;
  return `Based on **${o.total} browser observation${o.total === 1 ? "" : "s"}** (${o.complete} complete, ${o.incomplete} incomplete${skipped}) of one real user in Chrome${load}.`;
}

export function renderMarkdown(d: ReportData): string {
  const tplFile = paths.reportTemplate;
  const tpl = readFileSync(tplFile, "utf8");
  const analysisFile = paths.runFile(d.run_id, "analysis.md");
  const analysis = existsSync(analysisFile)
    ? readFileSync(analysisFile, "utf8").trim()
    : "_Investigation notes not written yet. Run the investigation-report skill._";

  const target = (p: { target_from: number; target_to: number }) => (p.target_from === p.target_to ? p.target_to : `${p.target_from}→${p.target_to}`);
  const users = d.unit === "users";
  const loadTable = users
    ? table(
        ["Phase", "Target users", "Active users (avg)", "Journeys started", "Achieved", "Reached?", "p95 ms", "Business fails"],
        d.load.phases.map((p) => [
          p.name,
          target(p),
          p.active_users,
          p.planned_iterations ? `${p.started} of ${p.planned_iterations} planned` : p.started,
          `${p.achieved_percent}%`,
          p.interrupted ? "interrupted, not evaluated" : p.reached ? "yes" : "**NO**",
          p.p95_ms,
          `${p.business_failed}/${p.business_total}`,
        ]),
      )
    : table(
        ["Phase", "Target /min", "Expected", "Started", "Achieved", "Dropped", "Reached?", "p95 ms", "Business fails"],
        d.load.phases.map((p) => [
          p.name,
          target(p),
          p.expected,
          p.started,
          `${p.achieved_percent}%`,
          `${p.dropped_percent}%`,
          p.interrupted ? "interrupted, not evaluated" : p.reached ? "yes" : "**NO**",
          p.p95_ms,
          `${p.business_failed}/${p.business_total}`,
        ]),
      );
  const journeyTable = d.per_journey.length
    ? "### Per journey (mixed test, after warmup)\n\n" +
      table(
        ["Journey", users ? "Target users" : "Expected", "Started", "Achieved", "Dropped", "Reached?", "p95 ms", "p99 ms", "Business fails", "HTTP fails"],
        d.per_journey.map((j) => [
          j.journey + (j.journey === d.observed_journey ? (d.browser_users ? " (browser users)" : " (Chrome)") : ""),
          users ? j.target_users : j.expected,
          j.started,
          users ? "not checked per journey" : `${j.achieved_percent}%`,
          users ? "-" : `${j.dropped_percent}%`,
          j.reached ? "yes" : "**NO**",
          j.p95_ms,
          j.p99_ms,
          `${j.business_failed}/${j.business_total}`,
          `${j.http_failed}/${j.http_total}`,
        ]),
      )
    : "";
  const thresholdTable = table(
    ["Metric", "Rule", "Actual", "Result"],
    d.thresholds.map((t) => [t.metric, `\`${t.rule}\``, t.actual, t.ok ? "pass" : "**FAIL**"]),
  );
  const overall = table(
    ["Measure", "Value"],
    [
      ["Journeys completed (k6 iterations)", d.overall.iterations],
      ["Response time avg / p95 / p99 (ms)", latencies(d.overall)],
      ["Business success rate", pct(d.overall.business_success_rate)],
      ["HTTP error rate", pct(d.overall.http_error_rate)],
      ["Dropped iterations (load generator could not start)", d.load.dropped_total],
    ],
  );
  const obsTable = table(
    ["Observation", "Requested phase", "Phases spanned", "Status", "Measured time", "Success condition", "Business result", "Error"],
    d.observations.list.map((o) => [
      o.obs_id,
      o.phase_requested,
      (o.phases_spanned ?? []).join(" → "),
      finished(o) ? "complete" : "**incomplete**",
      o.measured_ms ? measuredText(o, (ms) => `${(ms / 1000).toFixed(2)}s`) : "-",
      resultText(o) === "met" ? "met" : `**${resultText(o)}**`,
      typeof o.business_result === "string" ? o.business_result : JSON.stringify(o.business_result ?? null),
      o.failure_cause ? `${o.failure_cause}: ${o.error ?? ""}` : "",
    ]),
  );
  const users_ = d.browser_users
    ? [
        ...(d.browser_users.phase_machines
          ? ["**Customers in each phase**", table(PHASE_HEAD, phaseRows(d, true)), `_${PHASE_NOTE}_`, ...d.load.phases.flatMap((p) => { const r = stepRows(d, (ms) => `${ms}ms`, undefined, p.name, true); return r.length ? [`**Steps in ${p.name}** (slowest first)`, table(STEP_HEAD, r)] : []; })]
          : ["**Steps of all browser journeys during load** (median, slowest, number of journeys)", table(STEP_HEAD, stepRows(d, (ms) => `${ms}ms`))]),
        `_${SPLIT_NOTE}_`,
        visitorText(d),
        firstVisitTexts(d).length ? `**First visit**\n\n${firstVisitTexts(d).join(" ")}` : "",
        machineText(d),
        vitalsText(d),
        browserUserNotes(d).map((n) => `- ${n}`).join("\n"),
        "Every journey step by step: `report-data.json` in the run folder. Below are only the journeys that did not finish.",
      ].filter(Boolean).join("\n\n") + "\n\n"
    : "";
  const obsSteps = users_ + d.observations.list
    .filter((o) => !d.browser_users || !finished(o))
    .map(
      (o) =>
        `**${o.obs_id} steps**\n\n` +
        table(
          ["#", "Step", "Kind", "Started in", "Ended in", "Duration", ...(hasSplit(o.steps) ? [...SPLIT_HEAD, "Calls (app + third party)", "Slowest call"] : []), "Result", "Evidence"],
          o.steps.map((s, i) => [i + 1, s.id, s.kind, s.start_phase, s.end_phase, stepTime(s, (ms) => `${ms}ms`), ...(hasSplit(o.steps) ? [...splitCells(s), ...callCells(s)] : []), s.result === "ok" ? "ok" : `**${s.result}**`, [(s.error ?? s.evidence ?? "").slice(0, 160), serverText(s.server)].filter(Boolean).join("; ")]),
        ) +
        (hasSplit(o.steps) ? `\n\n_${SPLIT_NOTE} ${CALLS_NOTE}_` : "") +
        (hasRange(o.steps) ? `\n\n_${RANGE_NOTE}_` : "") +
        (hasBackground(o.steps) ? `\n\n_${BACKGROUND_NOTE}_` : "") +
        (o.screenshot ? `\n\nFailure screenshot: \`${o.screenshot}\`` : ""),
    )
    .join("\n\n");
  const notes = baselineNotes(d);
  const baseline = notes.length
    ? ["### With and without load", ...baselineGroups(d).map((g) => `**${g.phase}**\n\n` + table(BASELINE_HEAD, g.rows.map((r) => [r.id, ...baselineCells(r)]))), `_${notes.join(" ")}_`].join("\n\n")
    : "";
  const skipped = d.observations.skipped.length
    ? d.observations.skipped.map((s) => `- ${s.phase}: ${s.reason} (achieved ${s.achieved_percent}% of target). Chrome was not opened.`).join("\n")
    : "_none_";
  const failed = d.failed_samples.length
    ? table(["Check", "Count (sampled)", "Example evidence"], d.failed_samples.map((f) => [f.check, f.count, JSON.stringify(f.example).slice(0, 200)]))
    : "_none_";

  const fv = finalVerdict(d), answer = statement(d);
  const vars: Record<string, string> = {
    journey: d.journey,
    test_type: d.test_type,
    run_id: d.run_id,
    environment: d.environment,
    base_url: d.base_url,
    t0: d.t0 ? takenAt(d.t0, "medium") : "-",
    duration: formatDuration(d.duration_s),
    state: d.state,
    k6_exit_code: String(d.k6_exit_code),
    generated_at: takenAt(new Date().toISOString(), "medium"),
    verdict: fv.verdict,
    verdict_note: fv.downgraded ? ` (the automatic checks gave ${fv.mechanical}; the investigation lowered it: ${fv.why})` : "",
    // Two spaces at the end of a line: a line break in Markdown. In italics: the small grey line.
    customer_statement: [`**${STATEMENT_TITLE}**`, ...answer.lines, ...(answer.small ? [`*${answer.small}*`] : [])].join("  \n> "),
    observation_sentence: observationSentence(d),
    load_table: loadTable,
    load_model: d.load_model,
    journey_table: journeyTable,
    observed_journey: d.observed_journey ?? "none (Chrome disabled)",
    observer: d.browser_users ? "k6 browser users" : "Claude in Chrome",
    charts: "_Charts: see technical.html in this folder._",
    threshold_table: thresholdTable,
    overall_table: overall,
    failed_samples: failed,
    k6_errors: d.k6_errors.length ? d.k6_errors.map((e) => `- \`${e}\``).join("\n") : "_none_",
    observation_table: obsTable,
    observation_steps: obsSteps,
    baseline_section: baseline,
    skipped_list: skipped,
    verdict_reasons: d.verdict_proposal.reasons.length ? "\n\n" + d.verdict_proposal.reasons.map((r) => `- ${r}`).join("\n") : "none",
    analysis,
    profile_json: JSON.stringify(d.profile, null, 2),
  };
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? `{{${k}}}`);
}

export function writeReport(d: ReportData): { summary: string; md: string; html: string } {
  ensureDir(paths.reportDir(d.journey, d.run_id));
  const summary = paths.reportFile(d.journey, d.run_id, "report.html");
  const md = paths.reportFile(d.journey, d.run_id, "technical.md");
  const html = paths.reportFile(d.journey, d.run_id, "technical.html");
  writeFileSync(summary, renderSummaryHtml(d), "utf8");
  writeFileSync(md, renderMarkdown(d), "utf8");
  writeFileSync(html, renderTechnicalHtml(d), "utf8");
  return { summary, md, html };
}
