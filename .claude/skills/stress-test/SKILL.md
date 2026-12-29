---
name: stress-test
description: Run a STRESS test for a prepared journey (/stress_test <journey>) - load climbs in steps (start_rate, step_size, step_duration, max_rate; k6 ramping-arrival-rate) to find where the journey stops meeting targets, with a few real users measured in hidden browsers through all phases (or one in Chrome).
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

Phases: `step_1`, `ramp_to_step_2`, `step_2`, ... `observe_during` is only for `claude_in_chrome`. Its aliases: `first_step`, `last_step`,
`all_steps`. Default observation: `last_step`. Suggest `[first_step, last_step]` to compare a real user's
experience at low and high load; `all_steps` costs one Chrome observation per step (more tokens).

Special reporting notes for stress:
- An unreached step is a finding, not only a test problem: it can mean the system slowed down so much that
  k6 ran out of virtual users. The reporter must say which explanation the evidence supports.
- The report should name the highest step where all thresholds still held, if the data shows one. With `k6_browser` the statement
  at the top names the first level where the customers got slower or could not finish, and the last level that was fine.

When showing the plan, point out total duration and peak rate vs the environment cap.

The browser, as the profile's `driver` says; never change it yourself:
- `k6_browser` (new profiles): 3 hidden browser users do the journey through all phases, one journey per minute each.
  Repeat the plan's lines about them, the extra records, and every `too short to judge` line. The human decides whether to
  make a phase longer; never change the profile yourself.
- `claude_in_chrome`: Chrome does the journey `browser_observation.baseline_journeys` times without load (default 1), then
  once per observed phase. Say in the plan that each time creates one more real record.

Now follow `docs/run-procedure.md` with `<type>` = `stress` and `<j>` = the argument.
