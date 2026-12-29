---
name: load-test
description: Run a LOAD test for a prepared journey (/load_test <journey>) - steady journeys_per_minute for a duration (k6 constant-arrival-rate) while a few real users are measured in hidden browsers (or one in Chrome). Use when the QA engineer asks whether a journey meets targets at normal expected load.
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
Default observation in new profiles: 3 k6 browser users in `steady`, each one journey per minute.

"Load reached": A = journeys started vs planned. B = active virtual users vs planned users.
C, D = all planned journeys started (and users active, if k6 sampled them).

When showing the plan, point out to the human:
- The baseline: before the load, the journey is done `browser_observation.baseline_journeys` times without load (default 3 with
  `k6_browser`, 1 with `claude_in_chrome`). Each time creates one more real record.
- The browser: `driver: k6_browser` (in new load profiles; hidden browsers driven by k6, 3 users, one journey per minute each) or
  `claude_in_chrome` (one user in the human's Chrome; also when a profile has no `driver` line, and the only choice for C and D).
  Never change it yourself. For `k6_browser` repeat the plan's lines about the browser users, the first visits, the baseline time, the extra records, the
  extra third-party calls and the extra sign-ins. A slowdown is only called one with 3 good journeys without load and 5 during it.
- The steady duration should be long enough for the settle window plus one observation (the runner warns).
- The rate must stay under the environment's `max_journeys_per_minute` cap (B, C, D: estimated as
  users x 60 / `virtual_users.expected_journey_seconds`).
- B, C, D are a closed model: when the system slows down, fewer journeys start. Say so once if the human
  picks them; it is their choice.
- `browser sign-in NOT READY`: the approved `browser-login.js` is missing. Show the line and stop; never switch to Claude in Chrome instead.
- C, D can end before the settle time; then Chrome observes nothing (the runner warns).

Now follow `docs/run-procedure.md` with `<type>` = `load` and `<j>` = the argument.
If no journey was given, list `projects/<project>/journeys/*/validation.json` with `"passed": true` and ask which one.
