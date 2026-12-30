---
name: spike-test
description: Run a SPIKE test for a prepared journey (/spike_test <journey>) - normal rate, fast ramp to a peak, hold, ramp down and recovery (k6 ramping-arrival-rate) - with a few real users measured in hidden browsers through all phases (or one in Chrome).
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

Phases: `normal`, `ramp_up`, `peak`, `ramp_down`, `recovery`. With `claude_in_chrome` the default
observation is `peak` and `recovery`.

Special reporting notes for spike:
- Compare `recovery` with `normal` (p95, business failures, Chrome measured time). Recovery is the main
  question: say whether the numbers returned to the normal-phase level.
- `claude_in_chrome`: short ramps are often too short to observe; do not add them to `observe_during` unless the human asks.

The browser, as the profile's `driver` says; never change it yourself:
- `k6_browser` (new profiles): 3 hidden browser users do the journey through all phases, one journey per minute each.
  Repeat the plan's lines about them, the extra records, and every `too short to judge` line. The human decides whether to
  make a phase longer; never change the profile yourself.
- `claude_in_chrome`: Chrome does the journey `browser_observation.baseline_journeys` times without load (default 1), then
  once per observed phase. Say in the plan that each time creates one more real record.

Now follow `docs/run-procedure.md` with `<type>` = `spike` and `<j>` = the argument.
