import { smokeOptions } from "../mapping/k6.js";
import { startK6, type LogEvent } from "./k6.js";
import type { Environment } from "../schema/environment.js";
import { paths, ensureDir, writeJson, readJson, sha256File } from "../util/paths.js";
import { loadChromeSteps } from "../validate.js";
import { readObservations } from "../chrome/observation.js";

export interface SmokeResult {
  ok: boolean;
  exit_code: number | null;
  results: NonNullable<LogEvent["result"]>[];
  errors: string[];
}

/** One VU, one iteration. API only; no Chrome. */
export async function runSmoke(journey: string, env: Environment, runId: string, mode: "validate" | "smoke"): Promise<SmokeResult> {
  const dir = ensureDir(paths.run(runId));
  const results: SmokeResult["results"] = [];
  const errors: string[] = [];
  const child = startK6(
    { script: paths.journeyK6(journey), options: smokeOptions(runId, journey), env, runDir: dir, mode, runId },
    (e) => {
      if (e.result) results.push(e.result);
      if (e.error) errors.push(e.error);
    },
  );
  const exit_code = await new Promise<number | null>((r) => child.on("close", (c) => r(c)));
  const ok = exit_code === 0 && results.length > 0 && results.every((r) => r.ok);
  const out: SmokeResult = { ok, exit_code, results, errors };
  writeJson(paths.runFile(runId, "api-result.json"), out);
  return out;
}

export interface ValidationVerdict {
  journey: string;
  run_id: string;
  passed: boolean;
  checked_at: string;
  api: { ok: boolean; result: unknown; failures: unknown[] };
  ui: { status: string; success_condition_met: boolean; business_result: unknown; failing_step?: unknown } | null;
  match_notes: string[];
  asset_hashes: { k6: string | undefined; chrome: string | undefined };
}

/**
 * Compare the API smoke result with the single Chrome validation observation.
 * Both must succeed against the same success condition. No retry on mismatch.
 */
export function validationVerdict(journey: string, runId: string): ValidationVerdict {
  const api = readJson<SmokeResult>(paths.runFile(runId, "api-result.json"));
  const obs: any = readObservations(runId)[0];
  const notes: string[] = [];
  const steps = loadChromeSteps(journey);

  const apiOk = !!api?.ok;
  if (!api) notes.push("no API smoke result: run validate-journey first");
  else if (!apiOk) notes.push(`API journey failed: ${JSON.stringify(api.results[0]?.failures ?? api.errors).slice(0, 400)}`);

  let ui: ValidationVerdict["ui"] = null;
  if (!obs) notes.push("no Chrome validation observation found in observations/");
  else {
    const failing = (obs.steps ?? []).find((s: any) => s.result !== "ok");
    ui = { status: obs.status, success_condition_met: !!obs.success_condition_met, business_result: obs.business_result ?? null, failing_step: failing };
    if (obs.status !== "complete") notes.push(`Chrome observation ${obs.status}: ${failing ? `step ${failing.id}: ${failing.error ?? failing.result}` : obs.error ?? ""}`);
    if (!obs.success_condition_met) notes.push("UI success condition not met");
    if (steps.ok && obs.steps && obs.steps.length !== steps.value.steps.length && obs.status === "complete")
      notes.push(`observation has ${obs.steps.length} steps, saved steps define ${steps.value.steps.length}`);
  }
  const passed = apiOk && !!obs && obs.status === "complete" && !!obs.success_condition_met && notes.length === 0;
  const v: ValidationVerdict = {
    journey,
    run_id: runId,
    passed,
    checked_at: new Date().toISOString(),
    api: { ok: apiOk, result: api?.results[0]?.result ?? null, failures: api?.results[0]?.failures ?? [] },
    ui,
    match_notes: notes,
    asset_hashes: { k6: sha256File(paths.journeyK6(journey)), chrome: sha256File(paths.journeyChrome(journey)) },
  };
  writeJson(paths.journeyValidation(journey), v);
  return v;
}
