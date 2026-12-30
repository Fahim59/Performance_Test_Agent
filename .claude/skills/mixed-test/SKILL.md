---
name: mixed-test
description: Run a MIXED test (/mixed_test <mix-name>) - several prepared journeys at the same time, each with its own journeys per minute or virtual users (k6 scenarios, one per journey) - with a few real users measured in hidden browsers (or one in Chrome) on one chosen journey. Use when the QA engineer asks how journeys behave together, e.g. 70% browse + 30% checkout.
argument-hint: <mix-name> --project <project>
---

# Mixed test (multiple traffic patterns)

Project: `<project>` is the `--project` value (a folder in `projects/`). If the human has not named one in this
conversation, list the folders in `projects/` and ask. Never pick one yourself, even if there is only one.

Question answered: do the journeys meet their targets when they run at the same time?

Profile: `projects/<project>/profiles/<mix-name>/mixed.yaml` (template `templates/profiles/mixed.yaml`).
The argument is a NAME for the mix (snake_case), not a journey. Reports go to `projects/<project>/reports/<mix-name>/`.
Human-set values: `mixed.duration`, `mixed.warmup`, `mixed.journeys[]` (`journey` + `journeys_per_minute`
or `users`, the same unit for all), `browser_observation.journey` (which journey the browser follows; default:
the first), `browser_observation.*`, `thresholds.*`, `load_tolerance.*`.

Before the profile: every journey in the list must have `projects/<project>/journeys/<j>/validation.json` with
`"passed": true`. If one is missing, stop and name it; the human runs `/prepare_journey <j> --project <project>` first.
Never add, remove or re-weight journeys yourself.

Mapping (done by the runner, never by you): one k6 scenario per journey (`<j>_steady`, plus `<j>_warmup`
when warmup is set), `constant-arrival-rate` or `constant-vus`; each scenario runs that journey's own
script through a generated entry script `projects/<project>/runs/<id>/mixed.k6.js`. Thresholds apply to the whole mix AND to
each journey (`{pj:<journey>}`).

Phases: `warmup` (optional), `steady`. Default observation: `steady`, on the chosen journey only.

Reporting notes for mixed:
- The report has a per-journey table. Name the journey that fails, not only "the mix".
- With journeys_per_minute, the load counts as reached only if EVERY journey reached its own rate.
  With users, k6 only reports active users for the whole mix, so per-journey reachability is not checked.

The browser, as the profile's `driver` says; never change it yourself:
- `k6_browser` (new profiles): 3 hidden browser users do the chosen journey through all phases, one journey per minute each.
  Repeat the plan's lines about them, the extra records, and every `too short to judge` line. The human decides whether to
  make a phase longer; never change the profile yourself.
- `claude_in_chrome`: Chrome does the journey `browser_observation.baseline_journeys` times without load (default 1), then
  once per observed phase. Say in the plan that each time creates one more real record.

Now follow `docs/run-procedure.md` with `<type>` = `mixed` and `<j>` = the mix name, with these changes:
step 1.1 checks the validation of every journey in `mixed.journeys` (after the profile exists), and
step 1.2 is `npm run -s perf -- init-profile <mix-name> mixed --project <project>`; the human then fills in the journeys.
