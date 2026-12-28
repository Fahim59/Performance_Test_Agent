---
name: stress-test
description: Run a STRESS test for a prepared journey (/stress_test <journey>) - load climbs in steps (start_rate, step_size, step_duration, max_rate; k6 ramping-arrival-rate) to find where the journey stops meeting targets, with one real user observed in Chrome on chosen steps.
argument-hint: <journey> --project <project>
---

# Stress test

Project: `<project>` is the `--project` value (a folder in `projects/`). If the human has not named one in this
conversation, list the folders in `projects/` and ask. Never pick one yourself, even if there is only one.

Question answered: at what load does the journey stop meeting its thresholds, and how does it fail?

Profile: `projects/<project>/profiles/<journey>/stress.yaml` (template `templates/profiles/stress.yaml`).
Human-set values: `stress.start_rate`, `stress.step_size`, `stress.step_duration`, `stress.max_rate`,
`stress.ramp_between_steps`, `browser_observation.*`, `thresholds.*`, `load_tolerance.*`.

Mapping (done by the runner): one k6 `ramping-arrival-rate` scenario. Each step is a ramp stage
(`ramp_to_step_N`) followed by a hold stage (`step_N`).

Phases: `step_1`, `ramp_to_step_2`, `step_2`, ... Aliases in `observe_during`: `first_step`, `last_step`,
`all_steps`. Default observation: `last_step`. Suggest `[first_step, last_step]` to compare a real user's
experience at low and high load; `all_steps` costs one Chrome observation per step (more tokens).

Special reporting notes for stress:
- An unreached step is a finding, not only a test problem: it can mean the system slowed down so much that
  k6 ran out of virtual users. The reporter must say which explanation the evidence supports.
- The report should name the highest step where all thresholds still held, if the data shows one.

When showing the plan, point out total duration and peak rate vs the environment cap.

Before the load, Chrome does the journey `browser_observation.baseline_journeys` times without load (default 1): say in the
plan that each time creates one more real record.

Now follow `docs/run-procedure.md` with `<type>` = `stress` and `<j>` = the argument.
