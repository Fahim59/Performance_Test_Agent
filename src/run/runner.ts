import { existsSync, openSync, readSync, closeSync, statSync, readFileSync, writeFileSync } from "node:fs";
import type { Bundle } from "../validate.js";
import { toK6Options, mixedScript } from "../mapping/k6.js";
import { profileName, observedJourney, journeysOf } from "../schema/profile.js";
import { startK6, stopK6, freePort, type LogEvent } from "./k6.js";
import { Stats, type Point, type PhaseStats } from "./stats.js";
import { LAG_S, phaseAt, phasesRun } from "../phases.js";
import { paths, ensureDir, writeJson, appendJsonl, readJson, sha256File } from "../util/paths.js";
import { formatDuration } from "../util/duration.js";
import { writeChromePlan } from "../chrome/write.js";
import { startBrowserUsers, type BrowserUsers, type BrowserUsersResult } from "../browser/users.js";
import { JOURNEY_GUESS_S, everyPhase, isK6Browser, starts, startsInLoad } from "../browser/pace.js";
import { sampleMachine } from "../browser/machine.js";
import { baselineJourneys, journeySeconds } from "../baseline.js";

/** In place of a phase name, for browser users that go through the whole test. */
const ALL_PHASES = "all_phases";
/** Browser journeys still running this long after the load ended are cut off. */
const BROWSER_WAIT_S = 45;

const KEEP = new Set(["journey_started", "dropped_iterations", "http_req_duration", "business_success", "http_req_failed", "vus"]);

/** Incrementally read new complete lines from a growing file. */
export class Tail {
  private offset = 0;
  private rest = "";
  constructor(private file: string) {}
  read(): string[] {
    if (!existsSync(this.file)) return [];
    const size = statSync(this.file).size;
    if (size <= this.offset) return [];
    const fd = openSync(this.file, "r");
    const buf = Buffer.alloc(size - this.offset);
    readSync(fd, buf, 0, buf.length, this.offset);
    closeSync(fd);
    this.offset = size;
    const text = this.rest + buf.toString("utf8");
    const lines = text.split("\n");
    this.rest = lines.pop() ?? "";
    return lines.filter((l) => l.trim());
  }
}

export interface RunState {
  run_id: string;
  state: "starting" | "running" | "finished" | "failed" | "stopped";
  elapsed_s: number;
  total_s: number;
  phase: string | null;
  unit: "journeys_per_minute" | "users";
  /** journeys_per_minute tests: journeys started per minute (last 30s). */
  target_per_min: number;
  actual_per_min: number;
  /** users tests: average target and active virtual users (last 30s). */
  target_users: number | null;
  active_users: number | null;
  p95_ms_30s: number | null;
  business_failed_total: number;
  http_failed_total: number;
  phases_done: PhaseStats[];
  observation: unknown;
  updated_at: string;
}

/**
 * Run k6 for a validated profile and emit phase events. Never retries, never self-fixes:
 * when k6 fails the run is marked failed and the evidence stays in runs/<id>/.
 */
export async function runTest(b: Bundle, runId: string, commands: { k6?: string[]; browser?: string[] } = {}): Promise<number> {
  const dir = ensureDir(paths.run(runId));
  ensureDir(paths.runFile(runId, "observations"));
  const options = toK6Options(b.profile, runId);
  writeJson(paths.runFile(runId, "profile.resolved.json"), b.profile);
  writeJson(paths.runFile(runId, "timeline.json"), { ...b.timeline, observe_phases: b.observePhases });
  writeJson(paths.runFile(runId, "k6-options.json"), options);
  // Mixed tests run several journeys in one k6 process through a generated entry script.
  const script = b.profile.test_type === "mixed" ? paths.runFile(runId, "mixed.k6.js") : paths.journeyK6(b.profile.journey);
  if (b.profile.test_type === "mixed") writeFileSync(script, mixedScript(b.profile), "utf8");
  if (b.profile.browser_observation.enabled) {
    writeChromePlan(observedJourney(b.profile), b.env, runId, b.profile.browser_observation.max_wait_for_result, b.profile.browser_observation.max_steps);
  }

  // Taken before k6 starts: `compare` uses it to refuse runs of different scripts.
  const k6Scripts = Object.fromEntries(journeysOf(b.profile).map((j) => [j, sha256File(paths.journeyK6(j))]));
  const eventsFile = paths.runFile(runId, "events.jsonl");
  const emit = (event: string, data: Record<string, unknown> = {}) => {
    const e = { event, at: new Date().toISOString(), run_id: runId, ...data };
    appendJsonl(eventsFile, e);
  };

  const stats = new Stats(b.timeline, b.profile.load_tolerance);
  let t0: number | null = null;
  let firstPointMs: number | null = null;
  const failedSamples: unknown[] = [];
  let k6Errors = 0;
  let stopRequested = false;

  const onLog = (e: LogEvent) => {
    if (e.t0) t0 = e.t0;
    if (e.result && !e.result.ok && failedSamples.length < 20) failedSamples.push(e.result);
    if (e.error && !(stopRequested && /stopped from REST API/.test(e.error)) && k6Errors++ < 20) emit("k6_error", { message: e.error.slice(0, 300) });
  };

  emit("run_start", {
    journey: profileName(b.profile),
    test_type: b.profile.test_type,
    unit: b.timeline.unit,
    total_s: b.timeline.total_s,
    peak_per_min: b.timeline.peak_rate,
    iterations: b.timeline.iterations ?? null,
    observed_journey: b.profile.browser_observation.enabled ? observedJourney(b.profile) : null,
    phases: b.timeline.phases.map((p) => ({ name: p.name, start_s: p.start_s, end_s: p.end_s, from: p.rate_from, to: p.rate_to })),
    observe_phases: b.observePhases,
  });

  const k6Browser = isK6Browser(b.profile), allPhases = everyPhase(b.profile);
  let live: BrowserUsers | null = null;
  let usersResult: BrowserUsersResult | null = null;
  /** Hidden k6 browsers in a process of their own: whatever happens to them, the load goes on. */
  const openBrowserUsers = (phase: string, window_s: number, from_ms?: number) => {
    const journey_s = (baselineJourneys(b.profile) ? journeySeconds(runId) : undefined) ?? JOURNEY_GUESS_S;
    const list = allPhases ? startsInLoad(b, journey_s) : starts(bo.browser_users, phase, { window_s, journey_s });
    if (!live || usersResult) return emit("browser_error", { message: `no browser journey starts: ${usersResult?.error ?? "the browser users could not start"}` });
    if (!list.length) return live.stop(`no time was left in the ${allPhases ? "test" : "phase"} for a browser journey`);
    emit("browser_users_start", { phase, users: bo.browser_users, planned: list.length });
    live.go(list, from_ms);
  };
  /**
   * The first visits of the browser users, before k6 starts, so that their downloads do not disturb the load. Returns why
   * one did not work, or null. Then no load is sent: the answer the human wants could not come out of it any more.
   */
  const firstVisits = async (): Promise<string | null> => {
    let problem: string | null;
    const beat = setInterval(() => writeStatus("starting", 0), 5000); // or `watch` reports a lost runner
    try {
      const u = await startBrowserUsers({ folder: runId, journey: observedJourney(b.profile), env: b.env, users: bo.browser_users, phase: allPhases ? ALL_PHASES : b.observePhases[0], max_s: Math.round(b.timeline.total_s + 2 * BROWSER_WAIT_S), emit, command: commands.browser });
      live = u;
      void u.done.then((r) => {
        usersResult = r;
        emit("browser_users_end", { state: r.state, planned: r.planned, started: r.started, skipped: r.skipped.length, error: r.error });
      });
      const ask = setInterval(() => existsSync(stopFile) && u.stop("stopped by the human"), 500);
      problem = await u.ready;
      clearInterval(ask);
    } catch (e) {
      problem = `the browser users could not start: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
    }
    clearInterval(beat);
    return problem;
  };
  let exitCode: number | null = null;
  /** When load ended early: the stop request, or k6 exiting on a failure. Null while running and after a normal end. */
  let endedMs: number | null = null;
  const endedAt = () => (endedMs === null ? null : Math.max(0, (endedMs - (t0 ?? firstPointMs ?? endedMs)) / 1000));

  const tail = new Tail(paths.runFile(runId, "k6.json"));
  const ingest = () => {
    for (const line of tail.read()) {
      let j: any;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      if (j.type !== "Point" || !KEEP.has(j.metric)) continue;
      const ms = Date.parse(j.data.time);
      if (firstPointMs === null) firstPointMs = ms;
      const zero = t0 ?? firstPointMs;
      stats.add({ metric: j.metric, t: (ms - zero) / 1000, value: j.data.value, tags: j.data.tags ?? {} } as Point);
    }
  };

  const bo = b.profile.browser_observation;
  const started = new Set<string>();
  const readied = new Set<string>();
  const ended = new Set<string>();
  const done: PhaseStats[] = [];
  let lastTick = 0;
  const tickEvery = b.profile.live_summary_every;

  const statusFile = paths.runFile(runId, "status.json");
  const writeStatus = (state: RunState["state"], elapsed: number) => {
    const ph = phaseAt(b.timeline, elapsed);
    const w = stats.window(Math.max(0, elapsed - LAG_S - 30), Math.max(0, elapsed - LAG_S));
    const s: RunState = {
      run_id: runId,
      state,
      elapsed_s: Math.round(elapsed),
      total_s: b.timeline.total_s,
      phase: ph?.name ?? null,
      unit: b.timeline.unit,
      target_users: w.target_users,
      active_users: w.active_users,
      target_per_min: Math.round(w.expected * 2 * 10) / 10,
      actual_per_min: w.started * 2,
      p95_ms_30s: w.p95_ms,
      business_failed_total: stats.window(0, 1e9).business_failed,
      http_failed_total: stats.window(0, 1e9).http_failed,
      phases_done: done,
      observation: (live ? { text: live.live() } : readJson(paths.runFile(runId, "observations/current.json"))) ?? null,
      updated_at: new Date().toISOString(),
    };
    writeJson(statusFile, s);
    return s;
  };

  const step = (final: boolean) => {
    ingest();
    if (t0 === null && firstPointMs === null) return;
    const zero = (t0 ?? firstPointMs)!;
    const elapsed = endedAt() ?? (final ? b.timeline.total_s + LAG_S + 1 : (Date.now() - zero) / 1000);
    // They go on whatever the load does: a phase that misses its load is judged later, in the report.
    if (allPhases && !readied.size && !final && endedMs === null) {
      readied.add(ALL_PHASES);
      openBrowserUsers(ALL_PHASES, b.timeline.total_s, zero);
    }

    for (const { phase: ph, interrupted } of phasesRun(b.timeline, final ? endedAt() : null)) {
      if (!started.has(ph.name) && elapsed >= ph.start_s) {
        started.add(ph.name);
        emit("phase_start", { phase: ph.name, unit: b.timeline.unit, target_from: ph.rate_from, target_to: ph.rate_to, duration_s: ph.end_s - ph.start_s });
      }
      const observed = !allPhases && b.observePhases.includes(ph.name);
      const settle = Math.min(bo.settle, (ph.end_s - ph.start_s) * 0.2);
      if (observed && !readied.has(ph.name) && elapsed >= ph.start_s + settle + LAG_S && !final && endedMs === null) {
        readied.add(ph.name);
        // Reachability so far: from the start of this phase (or the settle point for long phases).
        const w = stats.window(ph.start_s, ph.start_s + Math.max(settle, 5));
        if (w.reached && k6Browser) openBrowserUsers(ph.name, ph.end_s - elapsed);
        else if (w.reached) {
          emit("phase_ready", {
            phase: ph.name,
            observe: true,
            journeys: bo.journeys_per_phase,
            max_wait_for_result_s: bo.max_wait_for_result,
            max_steps: bo.max_steps,
            achieved_percent: w.achieved_percent,
            phase_ends_in_s: Math.round(ph.end_s - elapsed),
          });
        } else {
          live?.stop("the planned load was not reached");
          emit("observation_skipped", {
            phase: ph.name,
            reason: "load_not_reached",
            achieved_percent: w.achieved_percent,
            dropped_percent: w.dropped_percent,
            min_achieved_percent: b.profile.load_tolerance.min_achieved_percent,
          });
        }
      }
      // The last phase closes when k6 exits: journeys it started may still be running (gracefulStop).
      const last = ph === b.timeline.phases[b.timeline.phases.length - 1];
      if (!ended.has(ph.name) && (final || (elapsed >= ph.end_s + LAG_S && !last))) {
        ended.add(ph.name);
        const s = stats.phaseStats(ph.name, interrupted ? elapsed : undefined, final && endedAt() === null);
        done.push(s);
        emit("phase_end", { ...s });
      }
    }

    if (!final && elapsed - lastTick >= tickEvery) {
      lastTick = elapsed;
      const st = writeStatus("running", elapsed);
      emit("tick", {
        phase: st.phase,
        elapsed: `${formatDuration(st.elapsed_s)}/${formatDuration(st.total_s)}`,
        unit: st.unit,
        target_users: st.target_users,
        active_users: st.active_users,
        target_per_min: st.target_per_min,
        actual_per_min: st.actual_per_min,
        p95_ms_30s: st.p95_ms_30s,
        business_failed_total: st.business_failed_total,
        http_failed_total: st.http_failed_total,
        chrome: summarizeObservation(st.observation),
      });
    } else if (!final) {
      writeStatus("running", elapsed);
    }
  };

  const stopFile = paths.runFile(runId, "STOP");
  const askedToStop = () => {
    if (stopRequested || !existsSync(stopFile)) return false;
    stopRequested = true;
    endedMs = Date.now();
    emit("stop_requested", { by: readFileSync(stopFile, "utf8").trim() || "human" });
    live?.stop("stopped by the human");
    return true;
  };
  const noLoad = k6Browser ? await firstVisits() : null;
  let machine: ReturnType<typeof sampleMachine> | null = null;
  // A stop or a failure during the first visits: no load is sent at all.
  if (!askedToStop() && noLoad) {
    endedMs = Date.now();
    emit("load_not_started", { reason: noLoad });
  } else if (!stopRequested) {
    machine = k6Browser ? sampleMachine() : null;
    const apiPort = await freePort();
    const child = startK6({ script, options, env: b.env, runDir: dir, mode: "load", runId, apiPort, command: commands.k6 }, onLog);
    child.on("close", (c) => {
      exitCode = c ?? 1;
      if (exitCode !== 0 && exitCode !== 99) endedMs ??= Date.now();
    });
    const timer = setInterval(() => {
      if (askedToStop())
        void stopK6(child, apiPort).then((killed) => {
          if (killed) emit("k6_error", { message: "k6 did not stop in time and was killed: there is no k6 summary" });
        });
      step(false);
    }, 1000);
    await new Promise<void>((res) => child.on("close", () => res()));
    clearInterval(timer);
  }
  await new Promise((r) => setTimeout(r, 500));
  step(true);
  if (live) {
    const alive = setInterval(() => writeStatus("running", b.timeline.total_s), 5000); // or `watch` reports a lost runner
    await endBrowserUsers(live, endedAt() !== null || !readied.size, () => existsSync(stopFile));
    clearInterval(alive);
  }
  if (machine) {
    const whole = machine.stop(), zero = t0 ?? firstPointMs, cut = endedAt() ?? Infinity;
    const phaseOf = (ms: number) => { const t = (ms - zero!) / 1000; return t < cut ? phaseAt(b.timeline, t)?.name : undefined; };
    if (whole) writeJson(paths.runFile(runId, "machine.json"), { ...whole, phases: zero === null ? {} : machine.by(phaseOf) });
  }

  const summary = readJson(paths.runFile(runId, "summary.json"));
  const thresholds = summary ? thresholdResults(summary) : null;
  writeJson(paths.runFile(runId, "phases.json"), done);
  if (b.timeline.parts) writeJson(paths.runFile(runId, "journeys.json"), stats.journeyStats(endedAt()));
  writeJson(paths.runFile(runId, "timeseries.json"), stats.buckets(endedAt()));
  writeJson(paths.runFile(runId, "failed-samples.json"), failedSamples);
  const finalState = stopRequested ? "stopped" : exitCode === 0 || exitCode === 99 ? "finished" : "failed";
  const zero = t0 ?? firstPointMs;
  writeJson(paths.runFile(runId, "run-meta.json"), {
    run_id: runId,
    t0_ms: zero,
    t0_source: t0 ? "setup" : "first_point",
    base_url: b.env.base_url,
    k6_scripts: k6Scripts,
    k6_exit_code: exitCode,
    state: finalState,
    ended_early_s: (endedAt() ?? Infinity) < b.timeline.total_s ? endedAt() : null,
    finished_at: new Date().toISOString(),
  });
  writeStatus(finalState, Math.min(endedAt() ?? Infinity, b.timeline.total_s));
  emit("run_end", {
    state: finalState,
    k6_exit_code: exitCode,
    ...(usersResult ? { browser_users: (usersResult as BrowserUsersResult).state } : {}),
    thresholds_passed: thresholds ? thresholds.every((t) => t.ok) : null,
    load_reached_all_phases: loadReached(done, b.timeline.phases.length),
    phases_not_reached: done.filter((p) => isEvaluated(p) && !p.reached).map((p) => p.name),
  });
  return exitCode ?? 1;
}

/** Load that ended early leaves nothing to observe; after a normal end the last journeys may finish. */
async function endBrowserUsers(u: BrowserUsers, early: boolean, stopAsked: () => boolean): Promise<void> {
  if (early) u.stop(stopAsked() ? "stopped by the human" : "stopped because the load had ended early");
  const cut = setTimeout(() => u.stop(`stopped because the journey was still running ${BROWSER_WAIT_S}s after the load had ended`), BROWSER_WAIT_S * 1000);
  const ask = setInterval(() => stopAsked() && u.stop("stopped by the human"), 500);
  await u.done;
  clearTimeout(cut);
  clearInterval(ask);
}

/** The steps run inside one browser call, so how far the journey is cannot be known: only running or done. */
export function summarizeObservation(o: any): string | null {
  if (!o) return null;
  if (o.text) return o.text;
  if (o.state === "done") return `${o.obs_id}: done (${o.status})`;
  return `${o.obs_id}: running`;
}

export function thresholdResults(summary: any): { metric: string; rule: string; ok: boolean }[] {
  const out: { metric: string; rule: string; ok: boolean }[] = [];
  for (const [metric, m] of Object.entries<any>(summary.metrics ?? {})) {
    for (const [rule, r] of Object.entries<any>(m.thresholds ?? {})) out.push({ metric, rule, ok: !!r.ok });
  }
  return out;
}


/** Warmup is a ramp-in and only informational; an interrupted phase has no full result. Neither decides anything. */
export function isEvaluated(p: { name: string; interrupted?: boolean }): boolean {
  return p.name !== "warmup" && !p.interrupted;
}

/** Every planned phase ran to its end and reached its target. */
export function loadReached(phases: PhaseStats[], planned: number): boolean {
  return phases.length > 0 && phases.length === planned && phases.every((p) => !p.interrupted) && phases.filter(isEvaluated).every((p) => p.reached);
}
