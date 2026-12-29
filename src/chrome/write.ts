import { loadChromeSteps, loadJourneyRecord } from "../validate.js";
import { buildChromePlan, firstDataRow, type ChromePlan } from "./plan.js";
import { appHosts } from "./split.js";
import type { Environment } from "../schema/environment.js";
import { paths, ensureDir, writeJson } from "../util/paths.js";

/** Write runs/<id>/chrome-plan.json for the observer subagent. Throws if the saved steps are invalid. */
export function writeChromePlan(
  journey: string,
  env: Pick<Environment, "base_url" | "variables">,
  runId: string,
  maxWaitS: number,
  maxSteps: number,
  mode: ChromePlan["mode"] = "observe",
  /** Folder under runs/ to write to: the baseline has its own, with the plan of the run it belongs to. */
  folder = runId,
): ChromePlan {
  const cs = loadChromeSteps(journey);
  if (!cs.ok) throw new Error(cs.report);
  if (cs.value.steps.length > maxSteps) throw new Error(`${cs.value.steps.length} Chrome steps exceed max_steps ${maxSteps}`);
  const rec = loadJourneyRecord(journey);
  const dataRow = rec.ok ? firstDataRow(rec.value.test_data.file) : {};
  const plan = buildChromePlan(cs.value, env.base_url, maxWaitS, maxSteps, { dataRow, runId, mode, appHosts: appHosts(env) });
  ensureDir(paths.runFile(folder, "observations"));
  writeJson(paths.runFile(folder, "chrome-plan.json"), plan);
  return plan;
}
