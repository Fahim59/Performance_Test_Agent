---
name: load-test
description: Run a LOAD test for a prepared journey (/load_test <journey>) - steady journeys_per_minute for a duration (k6 constant-arrival-rate) while one real user is observed in Chrome. Use when the QA engineer asks whether a journey meets targets at normal expected load.
argument-hint: <journey> --project <project>
---

# Load test

Project: `<project>` is the `--project` value (a folder in `projects/`). If the human has not named one in this
conversation, list the folders in `projects/` and ask. Never pick one yourself, even if there is only one.

Question answered: does the journey meet its thresholds at the normal expected load?

Profile: `projects/<project>/profiles/<journey>/load.yaml` (template `templates/profiles/load.yaml`).
The human chooses ONE of four ways to set the load in `load:` (never choose for them):

| Option | Keys | k6 executor (runner maps it) |
|---|---|---|
| A) rate, time-based (recommended) | `journeys_per_minute`, `duration`, optional `warmup` | `constant-arrival-rate` (warmup: `ramping-arrival-rate`) |
| B) constant virtual users, time-based | `users`, `duration`, optional `warmup` | `constant-vus` (warmup: `ramping-vus`) |
| C) fixed journeys, shared | `users`, `iterations`, optional `max_duration` (10m) | `shared-iterations` |
| D) fixed journeys per user | `users`, `iterations_per_user`, optional `max_duration` (10m) | `per-vu-iterations` |

Other human-set values: `browser_observation.*`, `thresholds.*`, `load_tolerance.*`.

Phases: `warmup` (optional), `steady`. C and D: one phase `steady` that ends when the journeys are done.
Default observation: one journey in `steady`.

"Load reached": A = journeys started vs planned. B = active virtual users vs planned users.
C, D = all planned journeys started (and users active, if k6 sampled them).

When showing the plan, point out to the human:
- The baseline: before the load, Chrome does the journey `browser_observation.baseline_journeys` times without load (default 1).
  Each time creates one more real record.
- The browser: `driver: claude_in_chrome` (default) or `k6_browser` (hidden browsers driven by k6, 3 users by default, one journey
  per minute each). It is the human's choice. For `k6_browser` repeat the plan's lines about the browser users, the first visits, the extra records, the
  extra third-party calls and the extra sign-ins. A slowdown is only called one with 3 good journeys without load and 5 during it.
- The steady duration should be long enough for the settle window plus one observation (the runner warns).
- The rate must stay under the environment's `max_journeys_per_minute` cap (B, C, D: estimated as
  users x 60 / `virtual_users.expected_journey_seconds`).
- B, C, D are a closed model: when the system slows down, fewer journeys start. Say so once if the human
  picks them; it is their choice.
- C, D can end before the settle time; then Chrome observes nothing (the runner warns).

Now follow `docs/run-procedure.md` with `<type>` = `load` and `<j>` = the argument.
If no journey was given, list `projects/<project>/journeys/*/validation.json` with `"passed": true` and ask which one.
