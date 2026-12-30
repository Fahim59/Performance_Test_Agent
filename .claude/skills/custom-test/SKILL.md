---
name: custom-test
description: Run a CUSTOM STAGES test for a prepared journey (/custom_test <journey>) - any ramp-up / hold / ramp-down traffic shape the human writes as a list of stages, in journeys per minute (k6 ramping-arrival-rate) or virtual users (k6 ramping-vus) - with a few real users measured in hidden browsers through all phases (or one in Chrome).
argument-hint: <journey> --project <project>
---

# Custom stages test

Project: `<project>` is the `--project` value (a folder in `projects/`). If the human has not named one in this
conversation, list the folders in `projects/` and ask. Never pick one yourself, even if there is only one.

Question answered: how does the journey behave under the traffic shape the human describes?

Profile: `projects/<project>/profiles/<journey>/custom.yaml` (template `templates/profiles/custom.yaml`).
Human-set values: `custom.unit` (`journeys_per_minute` or `users`), `custom.start_at`,
`custom.stages[]` (`name` optional, `duration`, `target`), `browser_observation.*`, `thresholds.*`,
`load_tolerance.*`.

Mapping (done by the runner, never by you):
- `unit: journeys_per_minute` -> one k6 `ramping-arrival-rate` scenario, stages as written.
- `unit: users` -> one k6 `ramping-vus` scenario, stages as written.

Phases: one per stage, named by `name` or `stage_1`, `stage_2`, ... With `claude_in_chrome` the default
observation is the longest stage at the highest target.

The browser, as the profile's `driver` says; never change it yourself:
- `k6_browser` (new profiles): 3 hidden browser users do the journey through all phases, one journey per minute each.
  Repeat the plan's lines about them, the extra records, and every `too short to judge` line. The human decides whether to
  make a phase longer; never change the profile yourself.
- `claude_in_chrome`: Chrome does the journey `browser_observation.baseline_journeys` times without load (default 1), then
  once per observed phase. Say in the plan that each time creates one more real record.

When showing the plan, point out to the human:
- With `unit: users`, "load reached" means the planned virtual users were active; the journeys per minute
  is a result, not a target. The environment cap is checked with users x 60 / `expected_journey_seconds`.

Now follow `docs/run-procedure.md` with `<type>` = `custom` and `<j>` = the argument.
If no journey was given, list `projects/<project>/journeys/*/validation.json` with `"passed": true` and ask which one.
