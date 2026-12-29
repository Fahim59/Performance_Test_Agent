# Run procedure (shared by load-test, stress-test, spike-test)

`<type>` is load, stress, spike, custom or mixed. `<j>` is the journey (for mixed: the mix name). `<project>` is the folder in `projects/`.
Commands run from the tool's root folder. Never run a command for a project the human did not name.
All runner output is compact; do not re-read files the runner already summarised.

## 1. Profile (human owns the numbers)
1. Check `projects/<project>/journeys/<j>/validation.json` exists with `"passed": true`. If not, stop and tell the human
   to run journey preparation first (`/prepare_journey <j> --project <project>`).
2. `npm run -s perf -- init-profile <j> <type> --project <project>`. It never overwrites an existing profile.
3. `npm run -s perf -- validate projects/<project>/profiles/<j>/<type>.yaml --project <project>` and show the human the phase plan it prints
   (phases, rates, observed phases, thresholds, load tolerance, warnings). Always repeat the `baseline:` warning when it
   is there: each baseline journey creates one more real record, on top of the load, the precheck and the observations.
   Always repeat the `Chrome tab:` warning too: only the human can put Claude's tab in front.
   With `driver: k6_browser` there is no such warning. Repeat the lines `browser users:`, `first visits:`, `extra records:`,
   `baseline time:`, `extra third-party calls:` and `extra sign-ins:` instead, before you ask for "Start test".
   `too short to judge:` (stress, spike, custom, mixed): always repeat it. It says how long the phase must last. Never change the profile
   yourself. After the baseline, `baseline-check` prints it again with the measured time of a journey.
   `browser sign-in NOT READY`: show that line, say what is missing and how to create it, and stop. Do not ask for "Start test" and
   do not change the `driver`; that is the human's choice.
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
- `FAIL browser sign-in` (only `driver: k6_browser`): show the human `projects/<project>/journeys/<j>/browser-login.js` and what the line says.
  Only after their explicit yes to this file: `npm run -s perf -- approve-browser-login <j> --by <their name> --project <project>`,
  then a new precheck. A missing file: `/prepare_journey <j> --project <project>` writes it. Never switch the `driver` instead.

The last line says whether a baseline comes next. No `NEXT: baseline` line (Chrome is off, or `baseline_journeys: 0`): go to step 3.

### Baseline: the same browser journey without load
So the report can say how much slower each step was during load. It never changes the verdict.
1. `npm run -s perf -- baseline projects/<project>/profiles/<j>/<type>.yaml --run-id <id> --project <project>`
   With `driver: k6_browser` this command does the journeys itself, in hidden browsers (Bash `timeout: 600000`). It looks idle for
   about a minute after the first visits: the users wait as long as between two journeys during load. Skip 2: no
   observer and nothing to click.
2. Spawn the `chrome-observer` agent with the prompt values it prints (`run_id=<id>-baseline obs_id=baseline-1
   phase=baseline journeys=<n> mode=baseline`) and wait until it has finished. k6 must not run yet.
   Tell the human at once: "Click Claude's new tab once, then leave Chrome alone until I say it is done."
3. `npm run -s perf -- baseline-check <id> projects/<project>/profiles/<j>/<type>.yaml --project <project>`
   - `BASELINE COMPLETE`: tell the human in one line and go to step 3 (Execution).
   - `BASELINE FAILED`: show the failing step and its error, then ask with AskUserQuestion. Never repeat it and never start
     load by yourself. Options: "Cancel the test", "Start load without a baseline" (add `--without-baseline` to the `run`
     command; the report then says there is no comparison, or shows only the steps that worked), "Try again from the precheck"
     (a new precheck with a new run id, then a new baseline: both create real records again).
   - `CHROME DOES NOT FIT`: the journey would end less than 30s before the observed phase does, or after it. Show the line
     (it says how long the phase needs to be) and ask with AskUserQuestion. Never change the profile yourself. Options:
     "Cancel the test", "I will make the phase longer" (then start again from the precheck: it creates real records again),
     "Start anyway" (add `--chrome-may-not-fit` to the `run` command).
Without a baseline (it is off, or the human said yes to going without), `run` makes the same check from an estimate and stops
with the same kind of message: ask in the same way.
`--without-baseline` and `--chrome-may-not-fit` are only for a human's explicit yes in this conversation. An earlier yes for another run does not count.

## 3. Execution
1. Start the runner in the background (Bash, `run_in_background: true`):
   `npm run -s perf -- run projects/<project>/profiles/<j>/<type>.yaml --run-id <id> --project <project>`
2. Start a Monitor (timeout_ms 1800000, description "perf run <id> events"):
   `npm run -s perf -- watch <id> --from-start --project <project>`
   If the monitor expires before `RUN_END`, re-arm it with the same command without `--from-start`.
3. React to event lines only:
   - `RUN_START`, `PHASE_START`, `PHASE_END`, `LIVE ...`: relay to the human as one short line each
     (target vs actual load, p95, business-check failures, Chrome running or done). No extra tool calls.
   - `OBSERVE_NOW phase=<p> journeys=<n>`: spawn the `chrome-observer` agent (background) with prompt
     `project=<project> run_id=<id> obs_id=<p>-1 phase=<p> journeys=<n> mode=load`. One observer at a time; if one is still
     running, do not start another: tell the human the phase was not observed because the observer was busy.
     Tell the human at once to click Claude's new tab once and then leave Chrome alone.
   - `BROWSER_FIRST_VISIT` (only `driver: k6_browser`): a browser user did its first visit, before the load. These lines come before the
     first `PHASE_START`, so the load starts up to about a minute later than `RUN_START`. Relay as one short line.
   - `LOAD_NOT_STARTED`: a first visit failed, so k6 was not started and no load was sent. Show the exact reason and stop. Never start it again.
     What the page showed is in `observations/first-visit-<user>.page.txt` and `.png`; for a failed journey in `<obs_id>.page.txt` and `.png`.
     There is no picture when the page showed a secret. The text ends with the files still loading and the slowest finished ones.
   - `BROWSER_USERS_START`, `BROWSER_JOURNEY`, `BROWSER_SKIP`, `BROWSER_USERS_END`, `BROWSER_ERROR` (only `driver: k6_browser`):
     relay as one short line each. In a load test they start in `steady`; in the other types with the load, and go on through all phases
     (`phase=all_phases`). The runner does these journeys itself: never spawn the observer, never start them again.
     The load goes on when the browser users fail, and the report says so.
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
