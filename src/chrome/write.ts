import { loadChromeSteps, loadJourneyRecord } from "../validate.js";
import { buildChromePlan, firstDataRow, type ChromePlan } from "./plan.js";
import { paths, ensureDir, writeJson } from "../util/paths.js";

/** Write runs/<id>/chrome-plan.json for the observer subagent. Throws if the saved steps are invalid. */
export function writeChromePlan(
  journey: string,
  baseUrl: string,
  runId: string,
  maxWaitS: number,
  maxSteps: number,
  mode: ChromePlan["mode"] = "observe",
): ChromePlan {
  const cs = loadChromeSteps(journey);
  if (!cs.ok) throw new Error(cs.report);
  if (cs.value.steps.length > maxSteps) throw new Error(`${cs.value.steps.length} Chrome steps exceed max_steps ${maxSteps}`);
  const rec = loadJourneyRecord(journey);
  const dataRow = rec.ok ? firstDataRow(rec.value.test_data.file) : {};
  const plan = buildChromePlan(cs.value, baseUrl, maxWaitS, maxSteps, { dataRow, runId, mode });
  ensureDir(paths.runFile(runId, "observations"));
  writeJson(paths.runFile(runId, "chrome-plan.json"), plan);
  return plan;
}
