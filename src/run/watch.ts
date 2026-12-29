import { existsSync, statSync } from "node:fs";
import { summarizeObservation, Tail } from "./runner.js";
import { visitText } from "../browser/users.js";
import { paths, readJson, timestampId } from "../util/paths.js";

const U = (e: any) => (e.unit === "users" ? " users" : "/min");

/** One short line per event. This is what the agent sees in chat, so keep it compact. */
export function formatEvent(e: any): string | null {
  // Local time, like the run id and the tester's clock.
  const time = e.at ? timestampId(new Date(e.at)).slice(9).replace(/(..)(..)(..)/, "$1:$2:$3") : "";
  switch (e.event) {
    case "run_start":
      return `${time} RUN_START ${e.journey} ${e.test_type} | ${e.total_s}s${e.iterations ? ` max (${e.iterations} journeys)` : ""} | peak ${e.peak_per_min}${U(e)}${e.observed_journey ? ` | browser follows ${e.observed_journey}` : ""} | phases ${e.phases
        .map((p: any) => p.name)
        .join(",")} | observe ${e.observe_phases.join(",") || "none"}`;
    case "phase_start":
      return `${time} PHASE_START ${e.phase} | target ${e.target_from === e.target_to ? e.target_to : `${e.target_from}->${e.target_to}`}${U(e)} | ${e.duration_s}s`;
    case "phase_ready":
      return `${time} OBSERVE_NOW phase=${e.phase} journeys=${e.journeys} max_wait=${e.max_wait_for_result_s}s max_steps=${e.max_steps} | load ${e.achieved_percent}% of target | phase ends in ${e.phase_ends_in_s}s`;
    case "observation_skipped":
      return `${time} OBSERVATION_SKIPPED phase=${e.phase} reason=${e.reason} | achieved ${e.achieved_percent}% (need ${e.min_achieved_percent}%) dropped ${e.dropped_percent}%`;
    case "tick":
      return `${time} LIVE ${e.phase ?? "-"} ${e.elapsed} | ${
        e.unit === "users" ? `users target ${e.target_users ?? "-"} active ${e.active_users ?? "-"} | journeys ${e.actual_per_min}/min` : `target ${e.target_per_min}/min actual ${e.actual_per_min}/min`
      } | p95 ${e.p95_ms_30s ?? "-"}ms | biz fails ${e.business_failed_total} | http fails ${e.http_failed_total} | chrome ${e.chrome ?? "idle"}`;
    case "phase_end":
      return `${time} PHASE_END ${e.name} | ${e.interrupted ? "INTERRUPTED (not evaluated)" : e.reached ? "LOAD_REACHED" : "LOAD_NOT_REACHED"} ${e.achieved_percent}% (${
        e.unit === "users" ? `active ${e.active_users ?? "-"}/${e.target_users} users, ${e.started}${e.planned_iterations ? `/${e.planned_iterations}` : ""} journeys` : `${e.started}/${e.expected}`
      }) dropped ${e.dropped_percent}% | p95 ${e.p95_ms ?? "-"}ms | biz fails ${e.business_failed}/${e.business_total}`;
    case "browser_first_visit":
      return `${time} BROWSER_FIRST_VISIT user ${e.user} | ${visitText(e)}`;
    case "load_not_started":
      return `${time} LOAD_NOT_STARTED no load was sent: ${e.reason}`;
    case "browser_users_start":
      return `${time} BROWSER_USERS_START phase=${e.phase} | ${e.users} k6 browser users | ${e.planned} journeys planned`;
    case "browser_journey":
      return `${time} BROWSER_JOURNEY ${e.id} user ${e.user} | ${e.ok ? "finished" : `NOT FINISHED${e.error ? `: ${e.error}` : ""}`}`;
    case "browser_skip":
      return `${time} BROWSER_SKIP ${e.id} user ${e.user} | the journey before took longer than its minute`;
    case "browser_users_end":
      return `${time} BROWSER_USERS_END ${e.state} | ${e.started}/${e.planned} started, ${e.skipped} skipped${e.error ? ` | ${e.error}` : ""}`;
    case "browser_error":
      return `${time} BROWSER_ERROR ${e.message}`;
    case "stop_requested":
      return `${time} STOP_REQUESTED by ${e.by}`;
    case "k6_error":
      return `${time} K6_ERROR ${e.message}`;
    case "run_end":
      return `${time} RUN_END state=${e.state} k6_exit=${e.k6_exit_code} thresholds_passed=${e.thresholds_passed} load_reached_all=${e.load_reached_all_phases}${
        e.phases_not_reached?.length ? ` not_reached=${e.phases_not_reached.join(",")}` : ""
      }`;
    default:
      return null;
  }
}

/** The runner writes status.json every second, so this much silence means it is gone. */
const LOST_AFTER_MS = 60_000;

/** Milliseconds since the runner last wrote anything; null before it wrote its first file. */
export function silenceMs(runId: string, now = Date.now()): number | null {
  const times = ["events.jsonl", "status.json"].map((f) => paths.runFile(runId, f)).filter((f) => existsSync(f)).map((f) => statSync(f).mtimeMs);
  return times.length ? now - Math.max(...times) : null;
}

/** Stream formatted events until run_end, or until the runner is lost. Used as the Monitor command. */
export async function watch(runId: string, fromStart: boolean): Promise<void> {
  const tail = new Tail(paths.runFile(runId, "events.jsonl"));
  if (!fromStart) tail.read();
  for (;;) {
    for (const line of tail.read()) {
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      const s = formatEvent(e);
      if (s) console.log(s);
      if (e.event === "run_end") return;
    }
    if ((silenceMs(runId) ?? 0) > LOST_AFTER_MS) {
      console.log(`RUNNER_LOST no sign of life from run ${runId} for ${LOST_AFTER_MS / 1000}s. Check that no k6 process is still sending load.`);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export function statusLine(runId: string): string {
  const s = readJson(paths.runFile(runId, "status.json"));
  if (!s) return `no status yet for ${runId}`;
  const obs = summarizeObservation(s.observation) ?? "idle";
  const lines = [
    `run ${s.run_id} [${s.state}] ${s.elapsed_s}s/${s.total_s}s phase=${s.phase ?? "-"}`,
    s.unit === "users"
      ? `  load      users target ${s.target_users ?? "-"}  active ${s.active_users ?? "-"}  journeys ${s.actual_per_min}/min (last 30s)`
      : `  load      target ${s.target_per_min}/min  actual ${s.actual_per_min}/min (last 30s)`,
    `  latency   p95 ${s.p95_ms_30s ?? "-"} ms (measured actions, last 30s)`,
    `  failures  business ${s.business_failed_total}  http ${s.http_failed_total}`,
    `  chrome    ${obs}`,
  ];
  for (const p of s.phases_done ?? []) {
    lines.push(`  phase ${p.name.padEnd(16)} ${p.interrupted ? "interrupted" : p.reached ? "reached" : "NOT reached"} ${p.achieved_percent}%  p95 ${p.p95_ms ?? "-"}ms  biz fails ${p.business_failed}/${p.business_total}`);
  }
  return lines.join("\n");
}
