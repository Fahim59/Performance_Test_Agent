import { copyFileSync, existsSync, readdirSync } from "node:fs";
import { extname } from "node:path";
import { paths, readJson } from "../util/paths.js";
import type { ChromePlan } from "./plan.js";
import { boundRanges } from "./duration.js";
import { parseSplits } from "./split.js";

/**
 * The chrome-observer writes `observations/<obs_id>.json` with the raw tool outputs of the plan, in order, under
 * `outputs` (strings copied verbatim). Tool outputs are cut at about 1000 characters, so each step returns its own
 * record and the observation is assembled here, by the runner, from those records and the plan's step list.
 * Older files that already contain `steps` are returned unchanged.
 */
export interface RawObservation {
  obs_id: string;
  run_id?: string;
  phase_requested?: string;
  mode?: string;
  screenshot?: string | null;
  tool_calls?: number;
  /** Tooling problem the observer saw (e.g. a browser_batch error). */
  error?: string | null;
  outputs?: unknown[];
  steps?: any[];
  [k: string]: unknown;
}

export interface AssembledObservation {
  obs_id: string;
  run_id?: string;
  phase_requested: string;
  mode?: string;
  status: "complete" | "incomplete";
  started_at_ms: number | null;
  ended_at_ms: number | null;
  steps: any[];
  success_condition_met: boolean;
  business_result: unknown;
  error: string | null;
  screenshot?: string | null;
  tool_calls?: number;
  dry_run?: boolean;
  stopped_before?: string | null;
  failed_steps?: string[];
  /** k6 browser users only: which user did the journey, and whether its browser closed or crashed. */
  user?: number;
  browser_gone?: boolean;
  /** What the browser downloaded in the journey, from hosts that tell it. */
  downloaded_kb?: number;
}

function parse(o: unknown): any {
  if (typeof o !== "string") return o;
  try {
    return JSON.parse(o);
  } catch {
    return null;
  }
}

export function assembleObservation(raw: RawObservation, plan: Pick<ChromePlan, "mode" | "steps" | "stopped_before"> | undefined): AssembledObservation {
  if (Array.isArray(raw.steps) && !raw.outputs) return raw as unknown as AssembledObservation;
  const byId = new Map<string, any>();
  const splits = new Map<string, object>();
  let noScript: string | undefined;
  for (const out of raw.outputs ?? []) {
    const v = parse(out);
    if (!v || typeof v !== "object") continue;
    if (typeof v.no_script === "string") noScript ??= v.no_script;
    for (const [id, s] of parseSplits(v)) splits.set(id, s);
    // step records; a recovery `collect` call returns { records: [...] }
    for (const r of Array.isArray(v.records) ? v.records : [v]) if (r && typeof r.id === "string" && typeof r.result === "string") byId.set(r.id, r);
  }
  const meta = plan?.steps ?? [...byId.values()].map((r) => ({ n: r.n, id: r.id, kind: r.kind }));
  const steps = meta.map((m) => {
    const r = byId.get(m.id);
    return r ? { ...r, ...splits.get(m.id), n: m.n, kind: m.kind, ...("max_wait_ms" in m ? { max_wait_ms: m.max_wait_ms } : {}) } : { n: m.n, id: m.id, kind: m.kind, result: "not_run" };
  });
  const ran = steps.filter((s) => s.result !== "not_run" && typeof s.started_at_ms === "number");
  const bad = steps.find((s) => s.result !== "ok");
  const last = steps[steps.length - 1];
  const toolingError = raw.error
    ? String(raw.error)
    : noScript
      ? `tooling: the test script was no longer in the page at step ${noScript}, so this step and the ones after it did not run. The page was probably loaded again; if a step before it opens a new page, mark that step navigates: true`
      : null;
  const dry = plan?.mode === "dry-run";
  return {
    obs_id: raw.obs_id,
    run_id: raw.run_id,
    phase_requested: raw.phase_requested ?? "",
    mode: raw.mode,
    status: !toolingError && !bad && steps.length > 0 ? "complete" : "incomplete",
    started_at_ms: ran.length ? ran[0].started_at_ms : null,
    ended_at_ms: ran.length ? ran[ran.length - 1].ended_at_ms : null,
    steps,
    success_condition_met: !dry && !!last && last.success === true,
    business_result: last?.business_result ?? null,
    error: toolingError ?? (bad ? (bad.error ?? (bad.result === "not_run" ? `step ${bad.id} not run (no record returned)` : bad.result)) : null),
    screenshot: raw.screenshot ?? null,
    tool_calls: raw.tool_calls,
    ...(typeof raw.user === "number" ? { user: raw.user } : {}),
    ...(raw.browser_gone === true ? { browser_gone: true } : {}),
    ...(typeof raw.downloaded_kb === "number" ? { downloaded_kb: raw.downloaded_kb } : {}),
    ...(dry
      ? { dry_run: true, stopped_before: plan?.stopped_before ?? null, failed_steps: steps.filter((s) => s.result !== "ok" && s.result !== "not_run").map((s) => s.id) }
      : {}),
  };
}

/** Chrome saves screenshots in the system temp folder: keep a copy next to the observation, so cleanup cannot delete the evidence. */
export function keepScreenshot(shot: string | null | undefined, base: string): string | null {
  if (!shot) return null;
  const ext = extname(shot).toLowerCase();
  if (![".jpg", ".jpeg", ".png", ".webp"].includes(ext)) return shot;
  const copy = `${base}${ext}`;
  if (!existsSync(copy) && existsSync(shot)) copyFileSync(shot, copy);
  return existsSync(copy) ? copy : shot;
}

/** All observations of a run (except current.json), assembled. */
export function readObservations(runId: string): AssembledObservation[] {
  const dir = paths.runFile(runId, "observations");
  if (!existsSync(dir)) return [];
  const plan = readJson<ChromePlan>(paths.runFile(runId, "chrome-plan.json"));
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json") && f !== "current.json")
    .sort()
    .flatMap((f) => {
      const r = readJson<RawObservation>(`${dir}/${f}`);
      return r ? [{ ...r, screenshot: keepScreenshot(r.screenshot, `${dir}/${f.slice(0, -".json".length)}`) }] : [];
    })
    .map((r) => assembleObservation(r, plan))
    .map((o) => ({ ...o, steps: boundRanges(o.steps ?? []) }));
}
