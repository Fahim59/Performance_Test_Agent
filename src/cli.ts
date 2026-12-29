#!/usr/bin/env -S npx tsx
import { stepTime } from "./chrome/duration.js";
import { existsSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadBundle, loadJourneyRecord, loadChromeSteps, lintK6Script, lintK6Warnings, lintChromeSteps, estimatedPeakRate, expectedJourneys, expectedPerPhase, planLine, shortPhases } from "./validate.js";
import { TEST_TYPES, profileName, observedJourney } from "./schema/profile.js";
import { unitLabel } from "./phases.js";
import { toK6Options } from "./mapping/k6.js";
import { validateYamlFile, formatErrors } from "./schema/load.js";
import { Environment } from "./schema/environment.js";
import { runTest } from "./run/runner.js";
import { watch, statusLine } from "./run/watch.js";
import { runSmoke, validationVerdict, type SmokeResult, type ValidationVerdict } from "./run/smoke.js";
import { precheck, precheckInputs, journeyValidationStatus } from "./precheck.js";
import { baselineId, baselineJourneys, baselineTime, doesNotFit, notARun, prepareBaseline, readBaseline, runBlocked, takeBaseline } from "./baseline.js";
import { approveBrowserLogin, browserLoginMissing, browserLoginStatus } from "./browser/login.js";
import { isK6Browser } from "./browser/pace.js";
import { visitText } from "./browser/users.js";
import { summarize, describeLoad } from "./report/summarize.js";
import { compareRunIds } from "./report/compare.js";
import { writeReport, observationSentence } from "./report/render.js";
import { paths, useProject, initProject, projectContents, removeProject, listProjects, projectFile, ensureDir, timestampId, loadDotEnv, readJson, writeJson, sha256File } from "./util/paths.js";
import { formatDuration } from "./util/duration.js";
import { writeChromePlan } from "./chrome/write.js";
import type { ChromePlan } from "./chrome/plan.js";
import { readObservations } from "./chrome/observation.js";

const HELP = `perf — runner for human-in-the-loop performance tests (k6 + Claude in Chrome)

Every command except init-project and help needs --project <name> (a folder in projects/). Paths are inside that folder.

Projects
  init-project <name>                           create projects/<name>/ with an environment file and .env to fill in
  remove-project --project <name> [--confirm <name>]
                                                without --confirm: list what would be deleted (nothing is deleted);
                                                with it: permanently delete projects/<name>/ and nothing else

Profiles
  init-profile <journey> <load|stress|spike|custom> [--env <name>]  copy a commented template to profiles/<journey>/<type>.yaml
  init-profile <mix-name> mixed [--env <name>]  mixed test (several journeys): profiles/<mix-name>/mixed.yaml
  validate <profile.yaml>                       validate YAML, print the phase plan (no load sent)
  plan <profile.yaml>                           print the generated k6 options JSON
Journeys
  lint-journey <journey>                        check journey record, k6 script and Chrome steps
  approve-browser-login <journey> --by <name>   k6 browser users: record that a human read and approved browser-login.js
  validation-status <journey>                   last validation passed and k6.js / chrome.md unchanged since (read only)
  chrome-dry-run <journey> [--env <name>] [--all]
                                                Chrome steps up to (not incl.) the first commits: true step; every step
                                                runs and every failure is reported; nothing is saved
  dry-run-report <run-id>                       print each step of a dry run (ok / failed + error)
  validate-journey <journey> [--env <name>] [--chrome-only]
                                                step 2 validation, part 1: one API journey (k6, 1 VU, 1 iteration);
                                                --chrome-only reuses the last passed API result when the k6 script is unchanged
  validation-verdict <journey> <run-id>         step 2 validation, part 2: compare API result with the Chrome observation
Runs
  precheck <profile.yaml> [--run-id <id>]       environment, test data, journey validation, 1 API smoke journey
  new-run-id <profile.yaml>                     print a fresh run id
  baseline <profile.yaml> --run-id <id>         after precheck, before run: prepare runs/<id>-baseline/ (the same Chrome journey
                                                without load; browser_observation.baseline_journeys, 0 = off).
                                                With driver k6_browser it also does the journeys (hidden, no observer)
  baseline-check <run-id> [<profile.yaml>]      print each baseline step; exit 0 when complete, 3 when not (ask the human);
                                                with the profile: also 3 when Chrome would not fit into the observed phase
  run <profile.yaml> --run-id <id> [--without-baseline] [--chrome-may-not-fit]
                                                start k6 and emit phase events (run in background); refuses without a complete
                                                baseline, or when Chrome would end less than 30s before its phase
                                                does. Each flag skips one check, only after the human said yes
  watch <run-id> [--from-start]                 stream one line per event until the run ends (Monitor command)
  status <run-id>                               live summary table
  stop <run-id>                                 ask the runner to end k6 early (human request only)
  summarize <run-id>                            build runs/<id>/report-data.json (+ proposed verdict)
  report <run-id>                               render reports/<journey>/<id>/report.html (summary) + technical.md/.html
  compare <baseline-id> <new-id> [--tolerance <percent>]
                                                same test on two builds: what got slower or worse (default 20%)
                                                exit 0 no regression, 3 slower or worse, 2 not comparable
`;

function arg(name: string, args: string[]): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function fail(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

function profileArg(file: string | undefined): string {
  if (!file) fail("missing <profile.yaml>");
  try {
    return projectFile(file);
  } catch (e) {
    fail((e as Error).message, 2);
  }
}

function bundleOrExit(file: string | undefined) {
  const b = loadBundle(profileArg(file));
  if (!b.ok) fail(b.report, 2);
  return b.value;
}

function envOrExit(name: string) {
  const r = validateYamlFile(paths.environment(name), Environment);
  if (!r.ok) fail(`Environment "${name}" is not valid:\n${formatErrors(paths.environment(name), r.errors)}`, 2);
  return r.value;
}

const stepLine = (s: any) =>
  `${String(s.result).padEnd(8)} ${String(s.id).padEnd(24)} ${s.result === "ok" ? stepTime(s, (ms) => `${ms}ms`) : `${s.error ?? ""}${s.evidence ? ` | page: ${String(s.evidence).slice(0, 120)}` : ""}`}`;

async function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--project");
  const project = at >= 0 ? argv.splice(at, 2)[1] : undefined;
  const [cmd, ...args] = argv;
  if (cmd && !["init-project", "help", "--help"].includes(cmd)) {
    try {
      useProject(project);
    } catch (e) {
      fail((e as Error).message, 2);
    }
    loadDotEnv();
  }
  // A baseline folder is not a run: no command may read it, stop it or start load in it as one.
  if (["precheck", "baseline", "baseline-check", "run", "watch", "status", "stop", "summarize", "report", "compare", "dry-run-report", "validation-verdict"].includes(cmd ?? ""))
    for (const a of args.filter((a) => /-baseline$/.test(a) && !a.startsWith("--"))) {
      const why = notARun(a);
      if (why) fail(why, 2);
    }
  switch (cmd) {
    case "init-project": {
      try {
        console.log(`created: ${initProject(args[0])}\nNEXT: fill in environments/${args[0]}.yaml and .env there, then /discover_journey <journey> ${args[0]} --project ${args[0]}`);
      } catch (e) {
        fail((e as Error).message, 2);
      }
      return;
    }
    case "remove-project": {
      if (args.length && !(args.length === 2 && args[0] === "--confirm")) fail("usage: remove-project --project <name> [--confirm <name>]", 2);
      const size = (b: number) => (b < 1e6 ? `${Math.ceil(b / 1e3)} KB` : `${(b / 1e6).toFixed(1)} MB`);
      const contents = projectContents(project!);
      const total = `${contents.reduce((a, c) => a + c.files, 0)} files, ${size(contents.reduce((a, c) => a + c.bytes, 0))}`;
      if (!args.length) {
        console.log(`Project ${project}: ${total}`);
        for (const c of contents) console.log(`  ${c.entry.padEnd(18)} ${String(c.files).padStart(5)} files  ${size(c.bytes)}`);
        console.log(`Nothing deleted. This data is not in git and cannot be restored from there.\nTo delete it all: remove-project --project ${project} --confirm ${project}`);
        return;
      }
      try {
        console.log(`deleted: ${removeProject(project!, args[1])} (${total})\nProjects left: ${listProjects().join(", ") || "none"}`);
      } catch (e) {
        fail((e as Error).message, 2);
      }
      return;
    }
    case "init-profile": {
      const [journey, type] = args;
      if (!journey || !(TEST_TYPES as string[]).includes(type)) fail(`usage: init-profile <journey> <${TEST_TYPES.join("|")}>  (for mixed: <mix-name> mixed)`);
      const target = paths.profile(journey, type);
      if (existsSync(target)) {
        console.log(`exists: ${target} (not overwritten)`);
        return;
      }
      const rec = loadJourneyRecord(journey);
      const env = arg("env", args) ?? (rec.ok ? rec.value.default_environment : "CHANGE_ME");
      ensureDir(dirname(target));
      copyFileSync(`${paths.profileTemplates}/${type}.yaml`, target);
      const text = readFileSync(target, "utf8")
        .replace(type === "mixed" ? /^name: .*$/m : /^journey: .*$/m, type === "mixed" ? `name: ${journey}` : `journey: ${journey}`)
        .replace(/^environment: .*$/m, `environment: ${env}`);
      writeFileSync(target, text, "utf8");
      console.log(`created: ${target}`);
      // Which journey the browser users of a mix follow is not known yet: `validate` checks it.
      const missing = type === "mixed" ? null : browserLoginMissing(journey);
      if (missing) console.log(`WARN ${missing}`);
      return;
    }
    case "validate": {
      const b = bundleOrExit(args[0]);
      const p = b.profile;
      const tl = b.timeline;
      const u = unitLabel(tl.unit);
      console.log(`OK  ${args[0]}  (${p.test_type}, ${p.test_type === "mixed" ? `mix ${p.name}` : `journey ${p.journey}`}, env ${p.environment} ${b.env.base_url})`);
      console.log(`Load model: ${describeLoad(p)}`);
      if (tl.unit === "users")
        console.log(
          `${tl.iterations ? `Up to ${formatDuration(tl.total_s)} (ends when ${tl.iterations} journeys are done)` : `Total ${formatDuration(tl.total_s)}`}, peak ${tl.peak_rate} users, about ${estimatedPeakRate(p, tl)} journeys/min at ${p.virtual_users.expected_journey_seconds}s per journey (env cap ${b.env.max_journeys_per_minute})`,
        );
      else console.log(`Total ${formatDuration(tl.total_s)}, peak ${tl.peak_rate} journeys/min (env cap ${b.env.max_journeys_per_minute})`);
      if (tl.parts) for (const part of tl.parts) console.log(`  journey ${part.journey.padEnd(24)} ${part.timeline.peak_rate}${u}${part.journey === observedJourney(p) && p.browser_observation.enabled ? `  <- ${isK6Browser(p) ? "the browser users follow" : "Chrome follows"} this journey` : ""}`);
      console.log("Phases:");
      const perPhase = expectedPerPhase(b);
      for (const [i, ph] of tl.phases.entries()) {
        const rate = ph.rate_from === ph.rate_to ? `${ph.rate_to}${u}` : `${ph.rate_from}->${ph.rate_to}${u}`;
        const obs = b.observePhases.includes(ph.name) ? isK6Browser(p) ? `  <- ${p.browser_observation.browser_users} k6 browser user${p.browser_observation.browser_users === 1 ? "" : "s"}, about ${perPhase ? perPhase[i].planned : expectedJourneys(b)} journeys${perPhase ? " inside this phase" : ""}` : `  <- Chrome observes ${p.browser_observation.journeys_per_phase}x` : "";
        console.log(`  ${ph.name.padEnd(16)} ${formatDuration(ph.start_s).padStart(6)} - ${formatDuration(ph.end_s).padEnd(6)} ${rate}${obs}`);
      }
      const t = p.thresholds;
      console.log(
        `Thresholds: response_time ${JSON.stringify(t.response_time)}, business_success >= ${t.business_success_rate_percent}%, http errors <= ${t.http_error_rate_max_percent}%${
          t.browser_journey_max_seconds ? `, browser journey <= ${t.browser_journey_max_seconds}s` : ""
        }`,
      );
      console.log(
        tl.unit === "users"
          ? `Load counted as reached when active virtual users >= ${p.load_tolerance.min_achieved_percent}% of target${tl.iterations ? " and all planned journeys were started" : ""}.`
          : `Load counted as reached when >= ${p.load_tolerance.min_achieved_percent}% of target and <= ${p.load_tolerance.max_dropped_percent}% dropped.`,
      );
      for (const w of b.warnings) console.log(planLine(w));
      return;
    }
    case "plan": {
      const b = bundleOrExit(args[0]);
      console.log(JSON.stringify(toK6Options(b.profile, "plan"), null, 2));
      return;
    }
    case "lint-journey": {
      const j = args[0] ?? fail("usage: lint-journey <journey>");
      const problems: string[] = [];
      const rec = loadJourneyRecord(j);
      if (!rec.ok) problems.push(rec.report);
      else if (!rec.value.approval) problems.push("journey record not approved by a human yet (approval: null)");
      if (!problems.length && !existsSync(paths.journeyChrome(j)) && !existsSync(paths.journeyK6(j))) {
        console.log(`OK  journey ${j}: record valid and approved. Not prepared yet. NEXT: /prepare_journey ${j} --project ${project} writes chrome.md and k6.js`);
        return;
      }
      const cs = loadChromeSteps(j);
      if (!cs.ok) problems.push(cs.report);
      const cl = cs.ok ? lintChromeSteps(cs.value, rec.ok ? rec.value : null) : { errors: [], warnings: [] };
      problems.push(...cl.errors.map((e) => `${paths.journeyChrome(j)}: ${e}`));
      problems.push(...lintK6Script(j).map((p) => (p.startsWith("missing ") ? p : `${paths.journeyK6(j)}: ${p}`)));
      for (const w of [...cl.warnings, ...lintK6Warnings(j)]) console.log(`WARN  ${w}`);
      if (problems.length) fail(`Journey "${j}" has problems:\n  - ${problems.join("\n  - ")}`, 2);
      console.log(`OK  journey ${j}: record approved, ${cs.ok ? cs.value.steps.length : 0} Chrome steps, k6 script lint clean`);
      return;
    }
    case "approve-browser-login": {
      const j = args[0] ?? fail("usage: approve-browser-login <journey> --by <name>");
      const by = arg("by", args) ?? fail("approve-browser-login needs --by <name of the human who read the file>");
      try {
        approveBrowserLogin(j, by);
      } catch (e) {
        fail((e as Error).message, 2);
      }
      console.log(`OK  journey ${j}: browser sign-in ${browserLoginStatus(j).detail}`);
      return;
    }
    case "validation-status": {
      const j = args[0] ?? fail("usage: validation-status <journey>");
      const vs = journeyValidationStatus(j);
      if (!vs.ok) fail(`Journey "${j}": ${vs.detail}`, 2);
      console.log(`OK  journey ${j}: validation ${vs.detail}, k6.js and chrome.md unchanged`);
      return;
    }
    case "chrome-dry-run": {
      const j = args[0] ?? fail("usage: chrome-dry-run <journey> [--env name] [--all]");
      const rec = loadJourneyRecord(j);
      const env = envOrExit(arg("env", args) ?? (rec.ok ? rec.value.default_environment : fail(rec.report, 2)));
      const cs = loadChromeSteps(j);
      if (!cs.ok) fail(cs.report, 2);
      if (!cs.value.steps.some((s) => s.commits) && !args.includes("--all"))
        fail(
          `no step in ${paths.journeyChrome(j)} has commits: true, so a dry run would run every step and may create data. Mark the Save/Submit step, or pass --all if the journey creates nothing.`,
          2,
        );
      const runId = `dryrun-${j}-${timestampId()}`;
      let plan: ChromePlan;
      try {
        plan = writeChromePlan(j, env, runId, 10, 50, "dry-run");
      } catch (e) {
        fail(String((e as Error).message ?? e), 2);
      }
      console.log(`run-id: ${runId}`);
      console.log(
        `Dry-run plan: ${paths.runFile(runId, "chrome-plan.json")} (${plan.steps.length} steps in ${plan.chunks.length} batch call(s)${plan.stopped_before ? `, stops before ${plan.stopped_before}` : ", runs every step"})`,
      );
      console.log(`NEXT: run the chrome-observer with project=${project} run_id=${runId} obs_id=dry-1 phase=dry-run mode=dry-run, then: dry-run-report ${runId} --project ${project}`);
      return;
    }
    case "dry-run-report": {
      const runId = args[0] ?? fail("usage: dry-run-report <run-id>");
      const o: any = readObservations(runId).find((x) => x.obs_id === "dry-1") ?? fail(`no observations/dry-1.json in ${paths.run(runId)}`);
      const steps: any[] = o.steps ?? [];
      const failed = steps.filter((s) => s.result !== "ok" && s.result !== "not_run");
      for (const s of steps) console.log(stepLine(s));
      if (o.error && !steps.some((s) => s.result !== "not_run")) console.log(`observation error: ${o.error}`);
      console.log(
        failed.length
          ? `DRY RUN: ${failed.length} of ${steps.length} steps failed: ${failed.map((s) => s.id).join(", ")}`
          : `DRY RUN: ${o.status === "complete" ? `all ${steps.length} steps ok` : `incomplete (${o.error ?? "steps not run"})`}${o.stopped_before ? `, stopped before ${o.stopped_before}` : ""}`,
      );
      process.exit(o.status === "complete" ? 0 : 3);
    }
    case "validate-journey": {
      const j = args[0] ?? fail("usage: validate-journey <journey> [--env name]");
      const rec = loadJourneyRecord(j);
      const envName = arg("env", args) ?? (rec.ok ? rec.value.default_environment : fail(rec.report, 2));
      if (rec.ok && !rec.value.approval) fail(`journey ${j} is not approved yet: a human must approve start, end and success condition first`, 2);
      const env = envOrExit(envName);
      const lint = lintK6Script(j);
      if (lint.length) fail(`k6 script problems:\n  - ${lint.join("\n  - ")}`, 2);
      const cs = loadChromeSteps(j);
      if (!cs.ok) fail(cs.report, 2);
      const runId = `validate-${j}-${timestampId()}`;
      ensureDir(paths.runFile(runId, "observations"));
      try {
        writeChromePlan(j, env, runId, 30, 50);
      } catch (e) {
        fail(`Chrome steps cannot be planned: ${String((e as Error).message ?? e)}`, 2);
      }
      let s: SmokeResult;
      if (args.includes("--chrome-only")) {
        // Reuse the API half only when it passed for exactly this k6 script: no new API order for a Chrome-only fix.
        const prev = readJson<ValidationVerdict>(paths.journeyValidation(j));
        const prevApi = prev ? readJson<SmokeResult>(paths.runFile(prev.run_id, "api-result.json")) : undefined;
        if (!prev || !prevApi?.ok || prev.asset_hashes.k6 !== sha256File(paths.journeyK6(j)))
          fail(`--chrome-only needs a passed API result for the current k6 script (${paths.journeyValidation(j)}); run validate-journey without it`, 2);
        s = prevApi;
        writeJson(paths.runFile(runId, "api-result.json"), { ...prevApi, reused_from: prev.run_id });
        console.log(`API journey reused from ${prev.run_id} (k6 script unchanged, no new API call)`);
      } else s = await runSmoke(j, env, runId, "validate");
      const r = s.results[0];
      console.log(`run-id: ${runId}`);
      console.log(`API journey: ${s.ok ? "OK" : "FAILED"} (k6 exit ${s.exit_code}${r ? `, ${r.ms}ms` : ""})`);
      if (r?.result !== undefined) console.log(`API business result: ${JSON.stringify(r.result)}`);
      if (!s.ok) {
        console.log(`Failing checks: ${JSON.stringify(r?.failures ?? [])}`);
        if (s.errors.length) console.log(`k6 errors: ${s.errors.slice(0, 3).join(" | ")}`);
        console.log(`Evidence: ${paths.runFile(runId, "k6.log")}`);
        console.log("STOP: fix the journey (human decision) before the Chrome validation.");
        process.exit(3);
      }
      console.log(`Chrome plan: ${paths.runFile(runId, "chrome-plan.json")}`);
      console.log(`NEXT: run the chrome-observer once with project=${project}, run_id=${runId}, obs_id=validate-1, phase=validation, then: validation-verdict ${j} ${runId} --project ${project}`);
      return;
    }
    case "validation-verdict": {
      const [j, runId] = args;
      if (!j || !runId) fail("usage: validation-verdict <journey> <run-id>");
      const v = validationVerdict(j, runId);
      console.log(`Validation ${v.passed ? "PASSED" : "FAILED"} for ${j}`);
      console.log(`  API: ${v.api.ok ? "ok" : "failed"} result=${JSON.stringify(v.api.result)}`);
      console.log(`  UI : ${v.ui ? `${v.ui.status}, success_condition_met=${v.ui.success_condition_met}, result=${JSON.stringify(v.ui.business_result)}` : "no observation"}`);
      for (const n of v.match_notes) console.log(`  - ${n}`);
      if (v.ui?.failing_step) console.log(`  failing step: ${JSON.stringify(v.ui.failing_step)}`);
      console.log(`  written: ${paths.journeyValidation(j)}`);
      process.exit(v.passed ? 0 : 3);
    }
    case "new-run-id": {
      const b = bundleOrExit(args[0]);
      console.log(`${profileName(b.profile)}-${b.profile.test_type}-${timestampId()}`);
      return;
    }
    case "precheck": {
      const b = bundleOrExit(args[0]);
      const runId = arg("run-id", args) ?? `${profileName(b.profile)}-${b.profile.test_type}-${timestampId()}`;
      // Taken before the checks: an edit while they run must not count as checked.
      const inputs = precheckInputs(profileArg(args[0]), b);
      const lines = await precheck(b, runId);
      for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${l.name.padEnd(24)} ${l.detail}`);
      for (const w of b.warnings) console.log(planLine(w));
      const ok = lines.every((l) => l.ok);
      ensureDir(paths.run(runId));
      writeJson(paths.runFile(runId, "precheck.json"), { passed: ok, checked_at: new Date().toISOString(), inputs, checks: lines });
      console.log(ok ? `PRECHECK PASSED run-id: ${runId}` : "PRECHECK FAILED: do not start k6 or Chrome");
      if (ok && baselineJourneys(b.profile)) console.log(`NEXT: baseline ${args[0]} --run-id ${runId} --project ${project}`);
      process.exit(ok ? 0 : 3);
    }
    case "baseline": {
      const b = bundleOrExit(args[0]);
      const runId = arg("run-id", args) ?? fail("baseline needs --run-id (from precheck)");
      if (!baselineJourneys(b.profile)) {
        console.log("NO BASELINE NEEDED: Chrome is off or baseline_journeys is 0. Start the run.");
        return;
      }
      let plan: ChromePlan;
      try {
        plan = prepareBaseline(b, profileArg(args[0]), runId);
      } catch (e) {
        fail((e as Error).message, 3);
      }
      const id = baselineId(runId);
      const commits = plan.steps.some((s) => s.commits);
      console.log(`Baseline plan: ${paths.runFile(id, "chrome-plan.json")} (${plan.steps.length} steps, no load${commits ? ", each journey creates one real record" : ""})`);
      if (isK6Browser(b.profile)) {
        console.log(`The k6 browser users do their first visit, one after the other, then ${baselineJourneys(b.profile)} journeys without load. Each user waits about a minute before its journey, as during load...`);
        const r = await takeBaseline(b, runId);
        for (const v of r.first_visits ?? []) console.log(`  first visit of user ${v.user}: ${visitText(v)}`);
        for (const v of r.first_visits ?? []) if (v.error) console.log(`  page text and picture, if the page answered: ${paths.runFile(baselineId(runId), "observations")} (first-visit-${v.user}.*)`);
        console.log(`Browser users ${r.state}: ${r.started} of ${r.planned} journeys started${r.error ? ` (${r.error})` : ""}. Load machine CPU ${r.machine?.cpu_avg_percent ?? "?"}% on average.`);
        console.log(`NEXT: baseline-check ${runId} ${args[0]} --project ${project}`);
        return;
      }
      console.log(`NEXT: run the chrome-observer with project=${project} run_id=${id} obs_id=baseline-1 phase=baseline journeys=${baselineJourneys(b.profile)} mode=baseline, then: baseline-check ${runId} ${args[0]} --project ${project}`);
      return;
    }
    case "baseline-check": {
      const runId = args[0] ?? fail("usage: baseline-check <run-id>");
      const r = readBaseline(runId);
      for (const o of r.list) {
        console.log(`${o.obs_id}: ${o.status}, expected result ${o.success_condition_met ? "appeared" : "did not appear"}`);
        for (const s of o.steps) console.log(`  ${stepLine(s)}`);
      }
      const problem = r.invalid ?? r.incomplete;
      console.log(problem ? `BASELINE FAILED: ${problem}. Do not start load and do not repeat it: show this to the human and ask` : `BASELINE COMPLETE run-id: ${runId}`);
      const time = baselineTime(r);
      if (time && r.list.some((o) => o.mode === "k6_browser")) console.log(`The longest browser journey took ${Math.round(time.journey_s)}s`);
      else if (time) console.log(`Chrome needed ${Math.round(time.setup_s)}s to start and ${Math.round(time.journey_s)}s for the journey`);
      const checked = !problem && args[1] ? bundleOrExit(args[1]) : null;
      const late = checked ? doesNotFit(checked, runId) : null;
      // Now with the measured time of a journey.
      if (checked) for (const s of shortPhases(checked, time?.journey_s)) console.log(planLine(s));
      if (late) console.log(`CHROME DOES NOT FIT: ${late}. Do not start load: show this to the human and ask`);
      process.exit(problem || late ? 3 : 0);
    }
    case "run": {
      const b = bundleOrExit(args[0]);
      const runId = arg("run-id", args) ?? fail("run needs --run-id (from precheck)");
      if (existsSync(paths.runFile(runId, "events.jsonl"))) fail(`run ${runId} already has events; use a new run id`);
      const blocked = runBlocked(b, profileArg(args[0]), runId, args.includes("--without-baseline"), args.includes("--chrome-may-not-fit"));
      if (blocked) fail(blocked, 3);
      const code = await runTest(b, runId);
      const none = !existsSync(paths.runFile(runId, "k6.log"));
      console.log(none ? `run ${runId}: NO LOAD WAS SENT. ${summarize(runId).browser_users?.error ?? ""}` : `run ${runId} finished, k6 exit code ${code}`);
      if (none) process.exitCode = 3;
      return;
    }
    case "watch": {
      const runId = args[0] ?? fail("usage: watch <run-id>");
      await watch(runId, args.includes("--from-start"));
      return;
    }
    case "stop": {
      const runId = args[0] ?? fail("usage: stop <run-id>");
      if (!existsSync(paths.run(runId))) fail(`no such run ${runId}`);
      writeFileSync(paths.runFile(runId, "STOP"), "human", "utf8");
      console.log(`stop requested for ${runId}; the runner ends k6 within about 10s`);
      return;
    }
    case "status": {
      console.log(statusLine(args[0] ?? fail("usage: status <run-id>")));
      return;
    }
    case "summarize": {
      const d = summarize(args[0] ?? fail("usage: summarize <run-id>"));
      console.log(`Proposed verdict: ${d.verdict_proposal.verdict}`);
      for (const r of d.verdict_proposal.reasons) console.log(`  - ${r}`);
      console.log(observationSentence(d).replace(/\*\*/g, ""));
      console.log(`written: ${paths.runFile(d.run_id, "report-data.json")}`);
      return;
    }
    case "report": {
      const runId = args[0] ?? fail("usage: report <run-id>");
      const d = summarize(runId);
      const out = writeReport(d);
      console.log(`written: ${out.summary}\nwritten: ${out.md}\nwritten: ${out.html}`);
      return;
    }
    case "compare": {
      const [base, next] = args;
      if (!base || !next || base.startsWith("--") || next.startsWith("--")) fail("usage: compare <baseline-id> <new-id> [--tolerance <percent>]");
      const tolerance = Number(arg("tolerance", args) ?? 20);
      if (!Number.isFinite(tolerance) || tolerance <= 0) fail("--tolerance must be a number above 0, e.g. --tolerance 20");
      const c = compareRunIds(base, next, tolerance);
      console.log(c.markdown);
      console.log(`written: ${c.file}`);
      process.exitCode = { NO_REGRESSION: 0, SLOWER_OR_WORSE: 3, NOT_COMPARABLE: 2 }[c.comparison.result];
      return;
    }
    default:
      console.log(HELP);
      if (cmd && cmd !== "help" && cmd !== "--help") process.exit(1);
  }
}

main().catch((e) => fail(`error: ${e?.stack ?? e}`));
