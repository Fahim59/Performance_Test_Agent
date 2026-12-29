---
name: spike-test
description: Run a SPIKE test for a prepared journey (/spike_test <journey>) - normal rate, fast ramp to a peak, hold, ramp down and recovery (k6 ramping-arrival-rate) - with one real user observed in Chrome during peak and recovery.
argument-hint: <journey> --project <project>
---

# Spike test

Project: `<project>` is the `--project` value (a folder in `projects/`). If the human has not named one in this
conversation, list the folders in `projects/` and ask. Never pick one yourself, even if there is only one.

Question answered: does the journey survive a sudden burst, and does it recover afterwards?

Profile: `projects/<project>/profiles/<journey>/spike.yaml` (template `templates/profiles/spike.yaml`).
Human-set values: `spike.normal_rate`, `spike.peak_rate`, `spike.normal_duration`, `spike.ramp_speed`,
`spike.peak_duration`, `spike.recovery_duration`, `browser_observation.*`, `thresholds.*`, `load_tolerance.*`.

Mapping (done by the runner): one k6 `ramping-arrival-rate` scenario with stages
normal (hold) -> ramp_up (ramp_speed) -> peak (hold) -> ramp_down (ramp_speed) -> recovery (hold at normal).

Phases: `normal`, `ramp_up`, `peak`, `ramp_down`, `recovery`. Default observation: `peak` and `recovery`.

Special reporting notes for spike:
- Compare `recovery` with `normal` (p95, business failures, Chrome measured time). Recovery is the main
  question: say whether the numbers returned to the normal-phase level.
- Short ramps are often too short to observe; do not add them to `observe_during` unless the human asks.

Before the load, Chrome does the journey `browser_observation.baseline_journeys` times without load (default 1): say in the
plan that each time creates one more real record.

Now follow `docs/run-procedure.md` with `<type>` = `spike` and `<j>` = the argument.
