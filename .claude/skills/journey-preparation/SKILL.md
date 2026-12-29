---
name: journey-preparation
description: Step 2 of a performance test (/prepare_journey <journey>). Creates projects/<project>/journeys/<name>/k6.js and projects/<project>/journeys/<name>/chrome.md from the approved discovery record, proves the Chrome steps with a dry run, then validates that the API result and the UI result both meet the success condition. Stops with the failing step and evidence if not.
argument-hint: <journey> --project <project>
---

# Journey preparation and validation

Project: `<project>` is the `--project` value (a folder in `projects/`). If the human has not named one in this
conversation, list the folders in `projects/` and ask. Never pick one yourself, even if there is only one.

1. Check `projects/<project>/journeys/<j>/journey.yaml` has `approval` set. If not, stop: run `/discover_journey <j> --project <project>` first.
   If `validation-status <j>` says the journey is validated and only `browser-login.js` is missing: ask the agent for that file
   only, then do the approval in step 2 and stop. `k6.js`, `chrome.md` and the validation stay as they are.
2. Spawn the `journey-preparation` agent with the project and the journey name. It writes both files, lints them, proves the
   Chrome steps with a dry run (stops before the `commits: true` step, so nothing is saved, and reports every
   failing step at once), and runs the API half of validation (`validate-journey`). It returns the `run-id`.
   - If it reports a failure (lint, dry run or API): show the failing check and evidence path to the human
     and STOP. Do not ask the agent to "make it pass".
   Ask the agent for `browser-login.js` too: new load profiles use the k6 browser users, and those need it (skip it only when the
   human does not want them). Show the human the whole file and ask with AskUserQuestion whether they approve it. Only after a yes:
   `npm run -s perf -- approve-browser-login <j> --by <their name> --project <project>`. Any later edit needs a new approval.
3. Chrome half of validation: spawn the `chrome-observer` agent with
   `project=<project> run_id=<run-id> obs_id=validate-1 phase=validation journeys=1 mode=validate`.
4. `npm run -s perf -- validation-verdict <j> <run-id> --project <project>`.
   - PASSED: tell the human; show API business result and UI business result side by side.
   - FAILED: show the printed failing step, error, page-text excerpt and screenshot path. STOP. The human
     decides whether the journey, the steps or the system is wrong, and whether to rerun.
5. If the human decides to fix only the Chrome steps: fix them, run `chrome-dry-run` + `dry-run-report`
   first (no data created), then `validate-journey <j> --chrome-only` (reuses the passed API result when the
   k6 script is unchanged, so no new API data), then steps 3-4.
6. Any later edit to `k6.js` or `chrome.md` invalidates the validation (hash check in precheck); validate
   again after edits.
7. Next step for the human: `/load_test <j> --project <project>`, `/stress_test <j> --project <project>` or `/spike_test <j> --project <project>`.
