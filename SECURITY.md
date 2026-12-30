# Security

What this tool does with your data, and what it cannot protect. Each statement names the file that proves it. What the code does
not prove is marked **not verified**.

## What goes to Claude

Claude Code runs this tool, so what Claude reads or a command prints becomes part of the conversation with Claude:

- **Pages, during discovery, preparation and validation.** The agents read page text, form fields and network requests in your own
  Chrome, with your sign-in (`.claude/agents/journey-discovery.md`, `journey-preparation.md`). The agents are told not to record tokens or
  personal data. That is an instruction, not a technical block.
- **Browser journeys with `driver: claude_in_chrome`.** Every step's result, with page text when a step fails
  (`.claude/agents/chrome-observer.md`). With `driver: k6_browser` the runner does these journeys itself.
- **Reports and evidence.** Printed runner output, `report-data.json`, and when needed the end of `k6.log`, `failed-samples.json`, `events.jsonl`
  and observations (`.claude/agents/investigation-reporter.md`).
- **Project files Claude works on:** environment files, journeys, profiles, test data. `source_repo` or `--repo`: your application's source code.

The runner itself sends requests only to the health check addresses and to k6 on this computer (`src/precheck.ts`, `src/run/k6.ts`). k6 and
Chrome call the site and whatever the journey uses, third-party services too. k6's own usage report is off (`K6_NO_USAGE_REPORT`).

**Not verified:** how long Anthropic keeps a conversation and whether it is used for training. That depends on your plan and settings.

## Where secrets and results are stored

All of it is plain text on your computer, in `projects/<project>/`. The tool encrypts nothing.

| What | Where |
|---|---|
| passwords, API keys | `.env`, or your shell. The environment file holds only their names (`required_env_vars`) |
| test data, which can hold personal data or logins | `data/*.csv`; the first row's values can also be in `runs/<id>/chrome-plan.json` |
| raw results, logs, page text, screenshots of failures | `runs/<id>/` |
| reports | `reports/<journey>/<id>/` |

- Git ignores `.env` and all of `projects/` (`.gitignore`). `git add -f` would still add them.
- **OneDrive and other synced folders:** `projects/` is always inside the tool folder (`src/util/paths.ts`). When the tool folder is in OneDrive,
  Dropbox or similar, `projects/` is in the synced folder too, with `.env`, test data and reports. The tool does not check for this or warn.
  Not verified: what your sync settings leave out, who can open the synced copy, and how long old versions stay there.

## What k6 gets

k6 does not get your whole shell environment (`k6Env` in `src/run/k6.ts`). It gets the variables in `required_env_vars` and `variables`, proxy
settings, `K6_*`, and what k6 and Chrome need from the system. The browser users' k6 gets no `K6_*` except the path of Chrome
(`browserEnv` in `src/browser/users.ts`).

- A journey script can read every variable it gets and send it anywhere. Read `k6.js` and `browser-login.js` before you use them.
- `K6_*` can hold a secret (`K6_CLOUD_TOKEN`) or send results elsewhere (`K6_OUT`). A proxy address can hold a password.

## Known limits of secret masking

The runner replaces known secrets with `[secret]` (`redactor` in `lib/browser-core.js`). It is a safety net, not a guarantee.

- It covers `k6.log`, `browser.log`, k6's errors and check results, and the observations and page text of the k6 browser users.
- `k6.json` and `summary.json` are written by k6 itself, so nothing can clean them. `j.request` leaves the query (`?token=...`) out of the
  request name (`lib/perf.js`). Headers, answers and error texts do not reach these files (tested). **Still written as they are:** a token in
  the path of an address, in a `name` or check name that the script sets itself, and addresses that a script calls without `j.request`.
- Claude in Chrome observations: the page script removes JWTs, `Bearer` and `Basic` values, and what follows a name like `token` or `password`
  (`REDACT` in `src/chrome/page.ts`). **Still written as they are:** a token that the page shows without such a name, or in the path of the
  page's address, and everything visible in a failure screenshot. Claude itself sees the whole page.
- Runs made before 2026-12-31 were not cleaned: their files can still hold such values.
- Known are only the values of `required_env_vars`, and what the browser users got at sign-in. Names that end in `USER`, `USERNAME`, `EMAIL` or
  `LOGIN` do not count as secret (`secretNames` in `src/schema/environment.ts`). Values in `variables`, `K6_*`, proxy settings and `data/*.csv` are not known.
- Any other token is hidden only when it looks like one: `Bearer ...`, a JWT, `token=...` in an address.
- Personal data (names, e-mail addresses, orders) is not masked.

## What the settings block, and what they do not

`.claude/settings.json` denies Claude reading `.env` in the tool folder and in `projects/`. Tried on Windows with a fake file: the Read tool
and `cat` were refused, `.env.example` stayed readable. **These rules do not block:**

- a script or program that opens the file. Tried: `node` could still read it. The runner has to read it as well (`loadDotEnv`).
- a command that reads files without naming them, such as `grep -r` over a folder (from the Claude Code documentation, not tried).
- secrets under another file name, such as `.env.local` or a copy, or in your shell environment.
- anyone or anything else with access to your computer or the synced folder.

`type` in the environment file stops tests against `production` (`src/schema/environment.ts`). The tool cannot know whether it is true. It
does not check the addresses in `variables` or in the scripts, and it cannot stop a person who runs k6 directly.

## Rules for safe use

1. Test only with the owner's agreement, never on production. Set `type` yourself.
2. Use test accounts with few rights, made for this, and invented test data. Change a password that has appeared in a chat, log or report.
3. Never type a password in the chat. Put it in `.env`, and only its name in `required_env_vars`.
4. Keep the tool folder out of synced folders, or make sure that only you can open the synced copy.
5. Look through a report and its evidence before you share it: addresses, page text and screenshots are in there.
6. Read `k6.js` and `browser-login.js` before the first run, and whenever they change.
7. When you no longer need a project, remove it (`/remove_project`). Synced copies and backups are not removed with it.

## Report a problem

Tell the owner of this repository privately. Put no secrets, addresses or customer data in an issue.
