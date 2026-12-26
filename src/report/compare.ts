import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PhaseStats } from "../run/stats.js";
import { isEvaluated } from "../run/runner.js";
import { paths, readJson } from "../util/paths.js";
import { summarize, type ReportData } from "./summarize.js";

export type CompareResult = "SLOWER_OR_WORSE" | "NO_REGRESSION" | "NOT_COMPARABLE";

export interface Comparison {
  result: CompareResult;
  /** Why the runs cannot be compared, or what got worse. */
  reasons: string[];
  notes: string[];
  rows: { phase: string; measure: string; base: string; now: string; change: string; worse: boolean }[];
}

/** Changes smaller than this are ignored whatever the percentage: 5ms -> 8ms is not a regression. */
const MIN_CHANGE_MS = 20;

type Scripts = Record<string, string | undefined> | undefined;

/** Compare the same test on two builds, held phase by held phase. Pure: takes report data, touches no files. */
export function compareRuns(a: ReportData, b: ReportData, tolerancePct: number, scripts: { a: Scripts; b: Scripts } = { a: undefined, b: undefined }): Comparison {
  const out: Comparison = { result: "NO_REGRESSION", reasons: [], notes: [], rows: [] };
  const block: string[] = [];
  const same = (what: string, x: unknown, y: unknown) => {
    if (JSON.stringify(x) !== JSON.stringify(y)) block.push(`different ${what}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`);
  };
  same("journey", a.journey, b.journey);
  same("test type", a.test_type, b.test_type);
  same("target system", a.base_url, b.base_url);
  if (a.test_type === b.test_type) same("load", a.profile[a.test_type], b.profile[b.test_type]);
  if (scripts.a && scripts.b) same("k6 script", scripts.a, scripts.b);
  else out.notes.push("at least one run did not record its k6 script version; check that the journey script did not change between the runs");
  for (const [name, d] of [["baseline", a], ["new run", b]] as const) if (d.state !== "finished") block.push(`${name} did not finish (state=${d.state})`);
  const held = (d: ReportData) => d.load.phases.filter((p) => isEvaluated(p) && p.target_from === p.target_to);
  const unreached = held(a).filter((p) => !p.reached).map((p) => p.name);
  if (unreached.length) block.push(`baseline did not reach its load in: ${unreached.join(", ")}`);
  if (!block.length && !held(a).length) block.push("no phase holds a steady load, so there is nothing to compare");
  if (block.length) return { ...out, result: "NOT_COMPARABLE", reasons: block };

  const samples = (p: PhaseStats) => p.measured_total ?? p.http_total;
  for (const pa of held(a)) {
    const pb = held(b).find((p) => p.name === pa.name);
    if (!pb) return { ...out, result: "NOT_COMPARABLE", reasons: [`phase ${pa.name} is missing in the new run`] };
    const worse = (what: string) => out.reasons.push(`${pa.name}: ${what}`);
    if (!pb.reached) worse(`load no longer reached (${pb.achieved_percent}% of target, ${pb.dropped_percent}% dropped)`);
    for (const [label, x, y, min] of [["avg", pa.avg_ms, pb.avg_ms, 20], ["p95", pa.p95_ms, pb.p95_ms, 20], ["p99", pa.p99_ms, pb.p99_ms, 100]] as const) {
      if (x === null || y === null || x <= 0) continue;
      const change = Math.round(((y - x) / x) * 1000) / 10;
      const enough = Math.min(samples(pa), samples(pb)) >= min;
      const bad = enough && change > tolerancePct && y - x >= MIN_CHANGE_MS;
      if (bad) worse(`${label} ${x}ms -> ${y}ms (+${change}%)`);
      out.rows.push({ phase: pa.name, measure: label, base: `${x}ms`, now: `${y}ms`, change: `${change > 0 ? "+" : ""}${change}%${enough ? "" : " (too few samples to judge)"}`, worse: bad });
    }
    for (const [label, fa, ta, fb, tb] of [
      ["failed journeys", pa.business_failed, pa.business_total, pb.business_failed, pb.business_total],
      ["failed requests", pa.http_failed, pa.http_total, pb.http_failed, pb.http_total],
    ] as const) {
      const rate = (f: number, t: number) => (t ? Math.round((f / t) * 10000) / 100 : 0);
      const points = Math.round((rate(fb, tb) - rate(fa, ta)) * 100) / 100;
      // One failure is not a trend; one percentage point is the smallest rise worth a flag.
      const bad = fb > 1 && points >= 1;
      if (bad) worse(`${label} ${rate(fa, ta)}% -> ${rate(fb, tb)}%`);
      out.rows.push({ phase: pa.name, measure: label, base: `${rate(fa, ta)}%`, now: `${rate(fb, tb)}%`, change: `${points > 0 ? "+" : ""}${points} points`, worse: bad });
    }
  }
  if (out.reasons.length) out.result = "SLOWER_OR_WORSE";
  return out;
}

export function renderComparison(c: Comparison, baseId: string, newId: string, tolerancePct: number): string {
  return [
    `# Comparison: ${c.result.replace(/_/g, " ")}`,
    "",
    `- Baseline: \`${baseId}\``,
    `- New run: \`${newId}\``,
    `- Flagged when a time grows more than ${tolerancePct}% (and at least ${MIN_CHANGE_MS}ms), failures rise by 1 point or more, or the load is no longer reached.`,
    "",
    ...c.reasons.map((r) => `- ${r}`),
    ...c.notes.map((n) => `- Note: ${n}`),
    "",
    ...(c.rows.length ? ["| Phase | Measure | Baseline | New run | Change | |", "|---|---|---|---|---|---|", ...c.rows.map((r) => `| ${r.phase} | ${r.measure} | ${r.base} | ${r.now} | ${r.change} | ${r.worse ? "**WORSE**" : ""} |`), ""] : []),
    "One run per build can differ by chance. Repeat a flagged test before you act on it. The decision is yours.",
    "",
  ].join("\n");
}

export function compareRunIds(baseId: string, newId: string, tolerancePct: number): { comparison: Comparison; markdown: string; file: string } {
  const scripts = (id: string): Scripts => readJson(paths.runFile(id, "run-meta.json"))?.k6_scripts;
  const [a, b] = [summarize(baseId), summarize(newId)];
  const comparison = compareRuns(a, b, tolerancePct, { a: scripts(baseId), b: scripts(newId) });
  const markdown = renderComparison(comparison, baseId, newId, tolerancePct);
  const file = join(paths.reportDir(b.journey, newId), `compare-${baseId}.md`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, markdown, "utf8");
  return { comparison, markdown, file };
}
