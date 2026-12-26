import type { Profile } from "../schema/profile.js";
import { profileName } from "../schema/profile.js";
import { buildTimeline, type Timeline } from "../phases.js";
import { k6Duration } from "../util/duration.js";

export interface K6Options {
  scenarios: Record<string, Record<string, unknown>>;
  thresholds: Record<string, string[]>;
  summaryTrendStats: string[];
  tags: Record<string, string>;
  discardResponseBodies?: boolean;
}

/** VU pool sizing for arrival-rate executors: enough VUs to sustain the peak rate at the expected journey time. */
export function vuSizing(p: Profile, tl: Timeline | number): { preAllocatedVUs: number; maxVUs: number } {
  const peak = typeof tl === "number" ? tl : tl.peak_rate;
  const perSecond = peak / 60;
  const pre = Math.max(1, Math.ceil(perSecond * p.virtual_users.expected_journey_seconds * 1.2) + 1);
  const max = p.virtual_users.max ?? pre * 2 + 2;
  return { preAllocatedVUs: Math.min(pre, max), maxVUs: max };
}

function responseRules(p: Profile): string[] {
  const t = p.thresholds;
  const rt: string[] = [];
  if (t.response_time.avg_ms) rt.push(`avg<${t.response_time.avg_ms}`);
  if (t.response_time.p95_ms) rt.push(`p(95)<${t.response_time.p95_ms}`);
  if (t.response_time.p99_ms) rt.push(`p(99)<${t.response_time.p99_ms}`);
  return rt;
}

export function buildThresholds(p: Profile): Record<string, string[]> {
  const t = p.thresholds;
  const out: Record<string, string[]> = {
    // Only measured actions count for response time; setup calls (login, seed data) are excluded.
    "http_req_duration{kind:measured}": responseRules(p),
    business_success: [`rate>=${round(t.business_success_rate_percent / 100)}`],
    http_req_failed: [`rate<=${round(t.http_error_rate_max_percent / 100)}`],
  };
  if (p.test_type === "mixed") {
    // The same rules per journey, so one slow journey cannot hide behind a fast one.
    for (const j of p.mixed.journeys) {
      out[`http_req_duration{kind:measured,pj:${j.journey}}`] = responseRules(p);
      out[`business_success{pj:${j.journey}}`] = [`rate>=${round(t.business_success_rate_percent / 100)}`];
    }
  }
  return out;
}

const round = (n: number) => Math.round(n * 10000) / 10000;

/** Name of the exec function for a journey inside the generated mixed script. */
export const execName = (journey: string) => `j_${journey}`;

/** Warmup + steady scenarios for one rate or users target. Used by load (rate/users_duration) and mixed. */
function warmupSteady(
  p: Profile,
  key: string,
  unit: "rate" | "users",
  target: number,
  duration: number,
  warmup: number | undefined,
  extra: Record<string, unknown>,
): K6Options["scenarios"] {
  const out: K6Options["scenarios"] = {};
  const vus = unit === "rate" ? vuSizing(p, target) : null;
  if (warmup) {
    out[`${key}warmup`] =
      unit === "rate"
        ? { ...extra, executor: "ramping-arrival-rate", startRate: 0, timeUnit: "1m", stages: [{ duration: k6Duration(warmup), target }], ...vus, gracefulStop: "10s" }
        : { ...extra, executor: "ramping-vus", startVUs: 0, stages: [{ duration: k6Duration(warmup), target }], gracefulRampDown: "0s", gracefulStop: "10s" };
  }
  out[`${key}steady`] =
    unit === "rate"
      ? { ...extra, executor: "constant-arrival-rate", rate: target, timeUnit: "1m", duration: k6Duration(duration), startTime: k6Duration(warmup ?? 0), ...vus }
      : { ...extra, executor: "constant-vus", vus: target, duration: k6Duration(duration), startTime: k6Duration(warmup ?? 0) };
  return out;
}

/** Map a validated profile to k6 options. This is the ONLY place k6 executor settings are chosen. */
export function toK6Options(p: Profile, runId: string): K6Options {
  const tl = buildTimeline(p);
  let scenarios: K6Options["scenarios"] = {};
  const base = { exec: "journey", gracefulStop: "30s" };

  if (p.test_type === "load") {
    const l = p.load;
    if (l.mode === "rate") scenarios = warmupSteady(p, "", "rate", l.journeys_per_minute!, l.duration!, l.warmup, base);
    else if (l.mode === "users_duration") scenarios = warmupSteady(p, "", "users", l.users!, l.duration!, l.warmup, base);
    else if (l.mode === "shared_iterations")
      scenarios.steady = { ...base, executor: "shared-iterations", vus: l.users, iterations: l.iterations, maxDuration: k6Duration(l.max_duration!) };
    else scenarios.steady = { ...base, executor: "per-vu-iterations", vus: l.users, iterations: l.iterations_per_user, maxDuration: k6Duration(l.max_duration!) };
  } else if (p.test_type === "custom" && p.custom.unit === "users") {
    scenarios.custom = {
      ...base,
      executor: "ramping-vus",
      startVUs: tl.start_rate,
      stages: tl.stages.map((s) => ({ duration: k6Duration(s.duration), target: s.target })),
      gracefulRampDown: "30s",
    };
  } else if (p.test_type === "mixed") {
    const m = p.mixed;
    for (const j of m.journeys) {
      const unit = j.users !== undefined ? "users" : "rate";
      const extra = { exec: execName(j.journey), gracefulStop: "30s", tags: { pj: j.journey } };
      Object.assign(scenarios, warmupSteady(p, `${j.journey}_`, unit, (j.users ?? j.journeys_per_minute)!, m.duration, m.warmup, extra));
    }
  } else {
    // stress, spike, custom (journeys_per_minute)
    scenarios[p.test_type] = {
      ...base,
      executor: "ramping-arrival-rate",
      startRate: tl.start_rate,
      timeUnit: "1m",
      stages: tl.stages.map((s) => ({ duration: k6Duration(s.duration), target: s.target })),
      ...vuSizing(p, tl),
    };
  }

  return {
    scenarios,
    thresholds: buildThresholds(p),
    summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
    tags: { test_type: p.test_type, journey: profileName(p), run_id: runId },
  };
}

/**
 * Mixed tests run several journey scripts in one k6 process. The runner writes this entry script to
 * runs/<id>/mixed.k6.js; it only imports the saved journeys, it adds no logic.
 * Relative paths: projects/<project>/runs/<id>/ is two levels below the project, four below the tool.
 */
export function mixedScript(p: Profile): string {
  if (p.test_type !== "mixed") throw new Error("mixedScript needs a mixed profile");
  const lines = [
    "// GENERATED by the runner for a mixed test. Do not edit; edit journeys/<name>/k6.js instead.",
    "import { perfOptions } from '../../../../lib/perf.js';",
    "export { setup, handleSummary } from '../../../../lib/perf.js';",
    "export const options = perfOptions();",
    ...p.mixed.journeys.map((j) => `import { journey as ${execName(j.journey)} } from '../../journeys/${j.journey}/k6.js';`),
    `export { ${p.mixed.journeys.map((j) => execName(j.journey)).join(", ")} };`,
    "",
  ];
  return lines.join("\n");
}

/** One iteration, one VU: used by journey validation and the pre-check smoke run. */
export function smokeOptions(runId: string, journey: string): K6Options {
  return {
    scenarios: { smoke: { executor: "per-vu-iterations", vus: 1, iterations: 1, maxDuration: "60s", exec: "journey" } },
    thresholds: { business_success: ["rate>=1"] },
    summaryTrendStats: ["avg", "min", "med", "max", "p(95)"],
    tags: { test_type: "smoke", journey, run_id: runId },
  };
}
