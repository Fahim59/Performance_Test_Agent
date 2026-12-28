---
name: custom-test
description: Run a CUSTOM STAGES test for a prepared journey (/custom_test <journey>) - any ramp-up / hold / ramp-down traffic shape the human writes as a list of stages, in journeys per minute (k6 ramping-arrival-rate) or virtual users (k6 ramping-vus) - with one real user observed in Chrome on chosen stages.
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

Phases: one per stage, named by `name` or `stage_1`, `stage_2`, ... Default observation: the longest
stage at the highest target.

When showing the plan, point out to the human:
- The baseline: before the load, Chrome does the journey `browser_observation.baseline_journeys` times without load (default 1).
  Each time creates one more real record.
- Observed stages should be long enough for settle plus one observation (the runner warns).
- With `unit: users`, "load reached" means the planned virtual users were active; the journeys per minute
  is a result, not a target. The environment cap is checked with users x 60 / `expected_journey_seconds`.

Now follow `docs/run-procedure.md` with `<type>` = `custom` and `<j>` = the argument.
If no journey was given, list `projects/<project>/journeys/*/validation.json` with `"passed": true` and ask which one.
