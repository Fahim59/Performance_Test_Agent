# Run procedure (shared by load-test, stress-test, spike-test)

`<type>` is load, stress, spike, custom or mixed. `<j>` is the journey (for mixed: the mix name). `<project>` is the folder in `projects/`.
Commands run from the tool's root folder. Never run a command for a project the human did not name.
All runner output is compact; do not re-read files the runner already summarised.

## 1. Profile (human owns the numbers)
1. Check `projects/<project>/journeys/<j>/validation.json` exists with `"passed": true`. If not, stop and tell the human
   to run journey preparation first (`/prepare_journey <j> --project <project>`).
2. `npm run -s perf -- init-profile <j> <type> --project <project>`. It never overwrites an existing profile.
3. `npm run -s perf -- validate projects/<project>/profiles/<j>/<type>.yaml --project <project>` and show the human the phase plan it prints
   (phases, rates, observed phases, thresholds, load tolerance, warnings).
4. Ask the human with AskUserQuestion: "Start <type> test for <j> (project <project>) with this plan against <base_url>?"
   Options: "Start test", "I will edit the profile first", "Cancel".
   - Never pick or change load, thresholds or observation settings yourself. If the human tells you values
     in chat, write exactly those values into the YAML, re-run `validate`, and ask again.
   - Validation errors: show them as printed (file:line, key, message) and stop.

## 2. Pre-checks (no load, no Chrome until they pass)
`npm run -s perf -- precheck projects/<project>/profiles/<j>/<type>.yaml --project <project>`
- Prints PASS/FAIL per check and `PRECHECK PASSED run-id: <id>`.
- Any FAIL: show the failing lines, stop. Do not start k6. Do not open Chrome. Do not try to fix the
  environment or the journey.

## 3. Execution
1. Start the runner in the background (Bash, `run_in_background: true`):
   `npm run -s perf -- run projects/<project>/profiles/<j>/<type>.yaml --run-id <id> --project <project>`
2. Start a Monitor (timeout_ms 1800000, description "perf run <id> events"):
   `npm run -s perf -- watch <id> --from-start --project <project>`
   If the monitor expires before `RUN_END`, re-arm it with the same command without `--from-start`.
3. React to event lines only:
   - `RUN_START`, `PHASE_START`, `PHASE_END`, `LIVE ...`: relay to the human as one short line each
     (target vs actual load, p95, business-check failures, current Chrome step). No extra tool calls.
   - `OBSERVE_NOW phase=<p> journeys=<n>`: spawn the `chrome-observer` agent (background) with prompt
     `project=<project> run_id=<id> obs_id=<p>-1 phase=<p> journeys=<n> mode=load`. One observer at a time; if one is still
     running, do not start another: tell the human the phase was not observed because the observer was busy.
   - `OBSERVATION_SKIPPED`: tell the human the target load was not reached, so Chrome was skipped.
   - `K6_ERROR`: relay once. Do not restart k6.
   - `RUNNER_LOST`: the runner died. Tell the human at once, and that k6 may still be sending load. Do not restart
     anything; there is no trustworthy result.
   - `RUN_END`: wait for a running observer to finish, then go to step 4.
4. The human may say "stop": run `npm run -s perf -- stop <id> --project <project>` (only on the human's request).
5. No retries anywhere: a failed k6 run or an incomplete observation is evidence for the report, not
   something to repeat. Reruns are a human decision.

## 4. Report
Invoke the `investigation-report` skill with `<id> --project <project>`.
