# Performance Test Agent

A performance testing tool for QA engineers, with a human in control. You describe what a user does on a website. The AI
prepares the test in Chrome, k6 sends the load, and a few browsers measure what real users see. You get a report and make the decision.

**New here, or not technical? Read only [section 1: How to use this tool](#1-how-to-use-this-tool-start-here).**

The detailed sections (from section 3) use one example journey, **add an item to the catalogue** (`item_creation`), on the dev
environment of an invented web shop, Acme (`acme`). Its files are not in this repository. This manual writes its
addresses as `https://<acme-frontend>` and `https://<acme-backend>`.

**Projects:** each system you test has its own folder, `projects/<project>/`. Paths in this manual such as
`profiles/...` or `reports/...` are inside that folder. Every command needs `--project <project>`; there is no
default, so a test never goes to the wrong system.

---

## Contents

1. [**How to use this tool (start here)**](#1-how-to-use-this-tool-start-here)
2. [Before you start (one-time setup)](#2-before-you-start-one-time-setup)
3. [Which files you work with](#3-which-files-you-work-with)
4. [The 6 steps at a glance](#4-the-6-steps-at-a-glance)
5. [Step 1: Describe the journey](#5-step-1-describe-the-journey)
6. [Step 2: Prepare and check the test](#6-step-2-prepare-and-check-the-test)
7. [Step 3 (optional): Recommendations](#7-step-3-optional-recommendations)
8. [Step 4: Choose a test type](#8-step-4-choose-a-test-type)
9. [Step 4 (continued): Set the load, every option](#9-step-4-continued-set-the-load-every-option)
10. [Settings that every test has](#10-settings-that-every-test-has)
11. [Step 5: Run the test](#11-step-5-run-the-test)
12. [Step 6: Read the report](#12-step-6-read-the-report)
13. [Running again and changing things](#13-running-again-and-changing-things)
14. [Projects and git](#14-projects-and-git)
15. [Troubleshooting](#15-troubleshooting)
16. [Rules the tool always follows](#16-rules-the-tool-always-follows)
17. [Quick reference](#17-quick-reference)
18. [For engineers](#18-for-engineers)

---

## 1. How to use this tool (start here)

You do not need to write code. You type short commands to an AI assistant (Claude Code), answer its questions, and
read a report at the end.

**What the tool does:** it checks if a website stays fast and correct when many people use it at the same time.
- A program called **k6** plays the many users.
- **Claude in Chrome** works in your browser before and after the test: it learns the journey, prepares and checks it, and helps to find
  out what went wrong.
- **k6 browser** plays **a few real users** in hidden browsers during the test and measures what they see. Profiles without the line
  `driver: k6_browser` use Claude in Chrome as one real user instead.
- **The AI** prepares the test and writes the report.
- **You** decide what to test, how many users, what counts as "fast enough", and what to do with the result.

### Words you will see

| Word | Meaning |
|---|---|
| project | the folder for one website or system you test, for example `shop` |
| journey | one thing a user does from start to end, for example "place an order" |
| environment | the copy of the website you test, for example the test site. Its address is in a small settings file |
| load | how many journeys start every minute |
| profile | the settings file with your load and your pass/fail rules |
| baseline | the same journey without load, done just before the test. It shows what is normal |
| first visit | the first time a browser opens the site. It must download everything, so it is slow |
| p95 | "95% of the requests were faster than this". 800 ms is 0.8 seconds |

### Before the first test

Ask a technical colleague to do these once. It is the only technical part.

1. Install the tool on your computer ([section 2.1](#21-per-computer)).
2. Create the project, and fill in the website address, the safety limit and the test login
   ([section 2.2](#22-new-project-from-start-to-first-report), steps 1 to 3).

> **Only test a website when its owner agrees.** A test sends real traffic and creates real records, such as orders.
> Use a test site, not the live site.

### Run a test

The examples use the project `shop` and the journey `checkout`. Use your own names.

1. **Open Chrome** and log in to the website yourself, if it needs a login. The AI never types your password, and you
   should never type a password in the chat.
2. **Open Claude Code in the tool folder.** In File Explorer, open the tool folder, click the address bar, type `cmd`
   and press Enter. In the black window, type `claude` and press Enter.
3. **Describe the journey.** Type this and press Enter:
   ```
   /discover_journey checkout shop --project shop
   ```
   Tell the AI in normal words what the user does and how you know it worked. Example: "The user adds one item to the
   cart and pays. It worked when an order number is shown." The AI does it once in Chrome and shows you what it
   found. Choose **Approve** if it is right, or **Change something**.
4. **Let the AI prepare the test.** Type:
   ```
   /prepare_journey checkout --project shop
   ```
   The AI also shows you a small file that says how the test browsers sign in. Read it and approve it.
   Wait for **Validation PASSED**. If it fails, the AI stops and shows what went wrong. Show that to your technical
   colleague.
5. **Set your numbers.** Type:
   ```
   /load_test checkout --project shop
   ```
   Choose **I will edit the profile first**. Open the file `projects/shop/profiles/checkout/load.yaml` in Notepad.
   Change only the numbers, keep the spaces at the start of each line, and save:

   | Line in the file | Question to answer |
   |---|---|
   | `journeys_per_minute: 30` | How many times per minute do users do this on a normal day? |
   | `duration: 5m` | How long should the test run? `5m` is 5 minutes |
   | `p95_ms: 800` | How fast must the website answer? `800` is 0.8 seconds |
   | `business_success_rate_percent: 99` | How many of 100 journeys must work? |

   Not sure about the load? Type `/recommendation checkout --project shop` first. The AI suggests numbers; you decide.
6. **Start the test.** Type the `/load_test` command from step 5 again. Check the plan it shows, then choose
   **Start test**. Do not use the computer for heavy work or start another test until it ends. To end early, type `stop`.
7. **Read the report.** Open `projects/shop/reports/checkout/`, then the newest folder, and double-click
   `report.html`.

Next time, only do steps 1, 2, 6 and 7. Steps 3 and 4 are needed again only when the journey on the website changes.

### What the result means

| Result | Meaning | What you can do |
|---|---|---|
| **PASS** | the website handled the load within your rules | share the report |
| **FAIL** | something broke one of your rules: too slow, errors, or a step that did not work | send the report folder to the developers |
| **INCONCLUSIVE** | the test could not measure enough to decide | read the reason in the report, fix it, run again |

The result is a suggestion. You make the final decision.

### Which test do I need?

| Your question | Type |
|---|---|
| Is it fast enough on a normal day? | `/load_test checkout --project shop` |
| How much can it take before it becomes too slow? | `/stress_test checkout --project shop` |
| Does it survive a sudden rush, for example a sale? | `/spike_test checkout --project shop` |
| How does it behave with my own traffic pattern? | `/custom_test checkout --project shop` |
| What if users do different things at the same time? | `/mixed_test shop_mix --project shop` |

### If something goes wrong

- Copy the message into the chat and ask "What does this mean?", or look in [section 15](#15-troubleshooting).
- The tool never repeats a failed test by itself. You decide when to run it again.
- To delete a project you no longer need, type `/remove_project --project shop`. It shows what will be deleted and
  asks first. **Deleted reports cannot be restored.**

The sections below explain every step and setting in detail.

---

## 2. Before you start (one-time setup)

### 2.1 Per computer

1. Install **Node.js 22.12 or newer** and **k6**. Check both:
   ```
   node -v
   k6 version
   ```
2. Clone the repository:
   ```
   git clone https://github.com/Fahim59/Performance_Test_Agent.git
   cd Performance_Test_Agent
   ```
3. In the same folder, run:
   ```
   npm install
   ```
4. Open Chrome. Make sure the **Claude in Chrome** extension is installed and connected.
5. Open **Claude Code** in that folder (type `claude` in a terminal there). Always start it in this folder: it loads
   the tool's commands from `.claude/`. Log in with the same account as the Chrome extension.

### 2.2 New project, from start to first report

Do this for every new system you test. The example project is called `shop` and its journey `checkout`; use your
own names. Use letters, digits, `_` and `-` for the project, and lowercase letters, digits and `_` for the journey.

1. Create the project folder. In a terminal, in the tool folder:
   ```
   npm run -s perf -- init-project shop
   ```
   This creates `projects/shop/` with an environment file, an `.env` file and empty folders. It never changes an
   existing project.
2. Fill in `projects/shop/environments/shop.yaml`. The new file holds example values, so set every line of this table
   ([section 2.3](#23-per-website-environment) shows a full example):

   | Line | What to write |
   |---|---|
   | `name` | `shop`, the same as the file name |
   | `type` | `dev`, `staging` or `test`. Ask the owner of the website. `production` is always refused |
   | `base_url` | the address of the website |
   | `health_check` | a page that answers without a login, and the status it answers with |
   | `max_journeys_per_minute` | the safety cap. Ask the owner of the website; `120` is only an example |
   | `required_env_vars` | the names of the secrets. If the site needs no login or other secrets: `[]` |
3. Put the secret values in `projects/shop/.env`. Never type them in the chat.
4. If the site needs a login, log in to it in Chrome yourself. The AI never types credentials.
5. In Claude Code, run these commands one at a time:

   | Type | What you do | More |
   |---|---|---|
   | `/discover_journey checkout shop --project shop` | describe the journey, then approve start, end and success condition | [Step 1](#5-step-1-describe-the-journey) |
   | `/prepare_journey checkout --project shop` | wait for "Validation PASSED". This runs the journey for real and creates real test data | [Step 2](#6-step-2-prepare-and-check-the-test) |
   | `/recommendation checkout --project shop` | optional: get suggested load numbers | [Step 3](#7-step-3-optional-recommendations) |
   | `/load_test checkout --project shop` | first time: choose "I will edit the profile first" and set your numbers in `projects/shop/profiles/checkout/load.yaml`. Then run the command again and choose "Start test" | [Step 4](#8-step-4-choose-a-test-type) |

6. Open the report: `projects/shop/reports/checkout/<run-id>/report.html` ([Step 6](#12-step-6-read-the-report)).
7. Back up `projects/shop/`: git ignores it, so it exists only on your computer ([section 14.2](#142-project-data-stays-out-of-git)).

In `/discover_journey checkout shop --project shop`, the first `shop` is the environment file and the second is the
project. They differ when a project has several environments, for example
`/discover_journey checkout staging --project shop`.

**Another journey in the same project:** repeat steps 4 to 6 with a new journey name.

**How many projects?** As many as you want. Run only one test at a time: two tests share your computer, network and
Chrome, so their results are not reliable.

### 2.3 Per website (environment)

Every website you test needs one environment file. One project can hold several, for example dev and staging.
This example is the Acme file:

1. `init-project` already created `environments/<project>.yaml`. For a second site in the same project, copy
   `templates/environment.yaml` to `environments/<site>.yaml`.
2. Fill it in:
   ```yaml
   name: acme
   type: dev                      # dev, staging or test; production is always refused
   base_url: https://<acme-frontend>
   health_check:                  # the tool runs every check before every test
     - name: frontend
       path: /login
       expect_status: 200
       timeout_seconds: 10
     - name: backend              # no health endpoint exists; 401 without login = backend app is up
       url: "{{API_BASE_URL}}/api/items"
       expect_status: 401
       timeout_seconds: 15
   max_journeys_per_minute: 100   # SAFETY CAP: the tool refuses any test above this
   required_env_vars: [PERF_USER, PERF_PASSWORD]   # names of secrets the test needs
   variables:                     # non-secret values, available as __ENV.<KEY> in k6
     API_BASE_URL: https://<acme-backend>
   # source_repo: [C:/code/shop-backend, C:/code/shop-frontend]   # optional, see Step 3
   ```

**`type` is required.** Without it, or with `production`, the tool stops before it opens the site or sends load: `validate`,
`precheck`, `baseline`, `run`, `validate-journey` and `chrome-dry-run` all refuse. The tool never guesses it from the address and
cannot check that it is true, so ask the owner. Environment files from before this rule need the line added by hand, and then a new precheck.

**Why two health checks?** Acme's frontend and backend run on different hosts. A single-page app
answers 200 for every page, even when its backend is down, so the backend is checked too: `url` uses the
`API_BASE_URL` variable, and any cheap request the backend itself answers will do.
Prefer a real health endpoint (for example `/health` returning 200). Ask the developers for its address. If there is none, use
the sign-in page. To see which status an address answers with: `curl -s -o NUL -w "%{http_code}" <address>` (on Mac and Linux
`/dev/null` instead of `NUL`).
One check or several: the new file has one check, without the `-`. For several, write a list with `-` as above.
Every check must pass, or nothing starts.

**Secrets (passwords, API keys) never go in this file.**
- List only their **names** in `required_env_vars`, for Acme `[PERF_USER, PERF_PASSWORD]`.
- Put the **values** in the `.env` file in your project folder (`projects/<project>/.env`):
  ```
  PERF_USER=...
  PERF_PASSWORD=...
  ```
- `.env` is never committed to git, like everything in `projects/`.
- k6 gets only the variables named in `required_env_vars` and `variables`, `K6_*` and proxy settings, and what k6 and Chrome need
  from the system. A variable that `k6.js` reads as `__ENV.<NAME>` but that is not named here is empty.
- What is stored where, and what Claude gets to see: [SECURITY.md](SECURITY.md).

Agree `max_journeys_per_minute` with whoever owns the environment (Acme dev: 100). On public demo sites, keep it small.

---

## 3. Which files you work with

| Folder / file | You... | What it holds |
|---|---|---|
| `environments/<site>.yaml` | create once per site | site address, health check, safety cap |
| `.env` | create once | secret values |
| `data/<journey>.csv` | create if needed | test data, e.g. `data/item_creation.csv` (name, category, price) |
| `journeys/` | review and approve | journey files written by the AI |
| `recommendations/<journey>/` | read (optional step) | proposed starting profiles; copy one to `profiles/` |
| `recommendations/critical-flows.md` | read (optional, with `--repo`) | flows in the app that most need a load test |
| `profiles/<journey>/<test>.yaml` | **edit before every test** | load, duration, pass/fail rules |
| `reports/<journey>/` | read | the final reports |
| `runs/<run-id>/` | usually ignore | raw evidence of each run |
| `src/`, `lib/`, `test/`, `docs/`, `templates/`, `.claude/`, `node_modules/` | never edit | the tool itself |

---

## 4. The 6 steps at a glance

| Step | You type | What happens | Done once or every time? |
|---|---|---|---|
| 1 | `/discover_journey <journey> <environment> --project <project>` | AI follows the journey in Chrome; **you approve** it | once per journey |
| 2 | `/prepare_journey <journey> --project <project>` | AI writes the test files and checks them | once per journey (again after edits) |
| 3 (optional) | `/recommendation <journey> --project <project>` and/or `--repo <path>` | AI proposes starting values as draft profiles, and with `--repo` lists the critical flows; you may skip this | when you want a starting point |
| 4 | `/load_test <journey> --project <project>` (or another test type) | **you set the load** in a YAML file | every test |
| 5 | (you confirm "Start test") | prechecks, the journey without load, then k6 runs while browser users are measured | every test |
| 6 | (automatic) | report with a proposed verdict; **you decide** | every test |

---

## 5. Step 1: Describe the journey

Type:
```
/discover_journey item_creation acme --project acme
```
- `item_creation` is the journey name. Use lowercase letters, digits and `_` only.
- The first `acme` is the environment file name (without `.yaml`).
- `--project acme` is the project folder in `projects/`.

Claude asks for anything missing. Answer in plain business words:
- **User story:** "As a signed-in Acme user, I open the form for a new item, fill in its name, category
  and price, and save it."
- **Success:** "The item is confirmed and appears in the item list."

What happens next:
1. The AI opens the site in Chrome **once** and follows the journey.
2. It shows you:
   - the **start** (`/items/new`, the *New item* form) and the **end** (message *Item saved*,
     back on `/items`),
   - the **success condition** in 3 forms: business, what the screen shows, and what the API returns,
   - each **action**, marked **setup** (not timed) or **measured** (timed),
   - the **API calls** behind each action (here: `POST /api/login`, `POST /api/items`,
     `GET /api/items`).
3. It asks only **business questions**. Example answers:
   - "Is login part of the measured time?" Answer: **Setup only**.
   - "Is finding the new item in the list part of the timed journey?" Answer: **Verification only, not timed**.
   - "The *Suggest price* button calls a third-party price service. Load it with k6?" Answer:
     **Browser only**; k6 sends a fixed price.
4. Choose **Approve** (or **Change something**).

**Result:** `journeys/item_creation/journey.yaml`

---

## 6. Step 2: Prepare and check the test

Type:
```
/prepare_journey item_creation --project acme
```

What happens:
1. The AI writes these files:
   - `journeys/item_creation/k6.js`: the API calls k6 repeats under load (login once per k6 user, then
     create an item and find it in the list)
   - `journeys/item_creation/chrome.md`: the saved browser steps for the real user (12 steps: fill the form,
     suggest a price, Save, then find the item in the list)
   - `journeys/item_creation/browser-login.js`: how the k6 browser users sign in. **You read and approve it**
     (see [10.2](#k6-browser-users-the-default-in-new-profiles))
2. **Dry run in Chrome**: the saved browser steps run up to, but not including, the step that saves data
   (marked `commits: true`). You do not need to click Claude's tab here: "tab was in the background" concerns only times, and
   nothing is timed in this step. Every step runs, even after a failure, so one dry run shows every broken
   selector. Nothing is saved. The AI fixes failing steps and dry-runs again (max 3 times).
3. The journey runs **once through the API** and **once in Chrome**. This creates one real item each.
4. Both must meet the success condition:
   ```
   Validation PASSED for item_creation
     API: ok result={"name":"PERF TEST validate-item_creation-...-v1-i0","id":204,"status":"active"}
     UI : complete, success_condition_met=true, result="205 PERF TEST validate-item_creation-... Toys 12.50 Active"
   ```
   The two items have different numbers and names (each run adds a unique suffix). That is fine:
   both created an item that the list shows.

**Result:** `journeys/item_creation/validation.json`

**If validation fails**, Claude stops and shows the failing step, the error, a page-text excerpt and a
screenshot. Nothing runs under load until validation passes. You decide what is wrong: the journey, the
saved steps, or the website, and whether to rerun.

If only the browser steps were wrong, the rerun does not need a new API journey:
```
npm run -s perf -- chrome-dry-run item_creation --project acme          # check the fixed steps, nothing saved (stops before Save)
npm run -s perf -- validate-journey item_creation --chrome-only --project acme
```
`--chrome-only` reuses the last passed API result as long as the `.k6.js` file is unchanged.

### 6.1 Which form controls work

The AI writes the steps; this table is for checking them, or for editing `chrome.md` by hand. Claude in Chrome and the k6 browser
users do the same.

| Control | Step in `chrome.md` |
|---|---|
| text, number, email, password, text area | `action: type` with `value` |
| date | `action: type`, `value: "2027-01-15"` (always year-month-day) |
| time | `action: type`, `value: "09:30"` |
| normal select box | `action: select` with `text`, the option as you see it |
| checkbox | `action: check`; `checked: false` unticks it |
| radio button | `action: check` |
| search box that needs Enter | `action: type`, then `action: press_enter` |
| custom dropdown | `action: click` to open it, then `action: click` with the `text` of the option |

```yaml
  - id: choose_category
    kind: measured
    do: Choose the category Toys
    action: select
    selector: "#category"
    text: Toys
    expect_selector: "#category"
```
`select`, `check`, dates and times also check that the page kept the value. If not, the step fails and says why.

**Not supported:** multi-select boxes, file upload, and fields inside an iframe or a shadow root. A step on one of these fails with
"... is not supported". A closed shadow root, or an iframe of another website, cannot be looked into: then the message says "not found".

---

## 7. Step 3 (optional): Recommendations

Skip this step if you already know your numbers and flows. It never runs a test and never changes `profiles/`.

Give a journey name, `--repo`, or both. At least one is required:

| You type | You get |
|---|---|
| `/recommendation item_creation --project acme` | draft profiles with starting values for `item_creation` |
| `/recommendation --repo C:/code/shop-backend --project acme` | `recommendations/critical-flows.md`: the flows in Acme that most need a load test (no journey needed) |
| `/recommendation item_creation --repo C:/code/shop-backend --project acme` | both |

Type the journey name without `<` `>`. Separate backend and frontend code? Repeat `--repo`:
```
/recommendation item_creation --repo C:/code/shop-backend --repo C:/code/shop-frontend --project acme
```
The folder paths are examples: use where the Acme code is cloned on your machine.
`/recommendation` with neither only shows these forms. An unknown journey name lists the folders in `journeys/`.

### 7.1 With a journey: draft profiles
1. Claude checks that Step 2 passed and the journey files did not change since
   (`npm run -s perf -- validation-status <journey> --project <project>`). If not, it stops: run `/prepare_journey` again.
2. It asks up to 4 optional questions: normal traffic, peak traffic, agreed targets (SLA), and the app's source
   folder. "I don't know" is fine; it then uses small, safe values and marks them `assumed`.
3. It reads the journey files, the measured journey time from validation, the environment cap and your
   existing profiles.
4. If a source folder is known, it reads the code behind each API in the journey (database writes, external
   calls, limits) and uses it to lower the numbers and list concerns, each with `file:line`. It never runs or
   changes that code. No folder: this part is skipped.
5. It writes draft profiles and checks each with `validate`.

**Result:** `recommendations/item_creation/recommendation.md` plus `load.yaml`, `stress.yaml`,
`spike.yaml`, `custom.yaml` (and `recommendations/<mix>/mixed.yaml` when two or more validated journeys exist).
Every number shows where it came from: `measured`, `supplied`, `derived`, `assumed` or `code`.
Thresholds are copied from your profile, never proposed.
For `item_creation` with no traffic answers, expect a provisional normal rate of 10 items/min
(10% of the cap of 100), every rate at or below 100, `max_steps: 50` (the journey has 12 browser steps),
and a note on how many items each test will create on dev.

To use a draft: copy it to `profiles/item_creation/<test>.yaml`, edit it, then run Step 4.
The drafts are only proposals; the final numbers are yours.

### 7.2 With `--repo`: critical flows
Claude scans the whole project (read only) and writes `recommendations/critical-flows.md`:
- the business flows (for Acme, for example create item, login, search items, checkout), ranked High / Medium / Low by business impact,
  likely use and cost per request, with code evidence (`file:line`),
- which flows already have a journey (`covered`, `partly`, `not covered`; create item is covered by `item_creation`),
- for each important flow without a journey, a ready draft for `/discover_journey` (name, user story, success
  condition, start page),
- risks no flow covers, and what could not be determined.

Code never gives real traffic numbers, so the file says "likely frequent", never a rate. Claude does not start
discovery: you choose which flows to add with `/discover_journey`.
With a journey and `--repo`, a failed Step 2 check still lets the critical-flows scan run; only the drafts are skipped.

### 7.3 Source folder
- `--repo <path>` on the command: used for the journey cost check **and** starts the critical-flows scan.
- `source_repo` in `environments/<site>.yaml` (one path or a list): used only for the journey cost check.
  It never starts the critical-flows scan.
  ```yaml
  source_repo: [C:/code/shop-backend, C:/code/shop-frontend]
  ```
- The path is for your machine only. If the folder was moved, Claude says so and asks whether to continue
  without it or stop so you can fix the path. Claude never edits the environment file.

---

## 8. Step 4: Choose a test type

| Your question | Command | Profile file |
|---|---|---|
| Does it meet targets at **normal** load? | `/load_test item_creation --project acme` | `profiles/item_creation/load.yaml` |
| At what load does it **stop** meeting targets? | `/stress_test item_creation --project acme` | `.../stress.yaml` |
| Does it survive a **sudden burst** and recover? | `/spike_test item_creation --project acme` | `.../spike.yaml` |
| How does it behave under **my own traffic shape**? | `/custom_test item_creation --project acme` | `.../custom.yaml` |
| Do **several journeys together** meet targets? | `/mixed_test items_mix --project acme` | `profiles/items_mix/mixed.yaml` |

The first time, Claude copies a commented template into the profile file and shows you the plan.
Choose **"I will edit the profile first"**, open the file, change the values, then tell Claude you are done.

Claude checks the file and shows the plan again:
```
OK  profiles/item_creation/load.yaml  (load, journey item_creation, env acme https://<acme-frontend>)
Load model: 30 journeys/min for 300s after 30s warmup (k6 constant-arrival-rate)
Total 5m30s, peak 30 journeys/min (env cap 100)
Phases:
  warmup               0s - 30s    0->30/min
  steady              30s - 5m30s  30/min  <- 3 k6 browser users, about 13 journeys
Thresholds: response_time {"p95_ms":800,"p99_ms":1500}, business_success >= 99%, http errors <= 1%
Load counted as reached when >= 90% of target and <= 5% dropped.
NOTE  extra records: about 16 more real records (3 without load + 13 during it), on top of about 158 from the load and 1 from the precheck.
```
Lines with `NOTE` are normal facts about this test. Lines with `WARN` need your attention.

When it looks right, choose **Start test**.

---

## 9. Step 4 (continued): Set the load, every option

There are two ways to express load:

| Way | Meaning | When to use |
|---|---|---|
| **journeys per minute** | k6 **starts** this many journeys every minute, even if the site slows down | Recommended. Matches business numbers such as "1,800 new items per hour = 30 per minute". |
| **users** (virtual users) | this many users repeat the journey back to back | When your target is stated as concurrent users. If the site slows down, fewer journeys start. |

All numbers are whole numbers. Durations look like `30s`, `2m`, `1m30s`, `1h`.

### 9.1 Load test: 4 options

In `load.yaml`, **keep exactly one option** and delete (or comment out with `#`) the others.

#### Option A: journeys per minute for a fixed time (recommended)
```yaml
load:
  journeys_per_minute: 30   # 30 new items are started every minute
  duration: 5m              # hold for 5 minutes
  warmup: 30s               # optional: ramp from 0 to 30 first
```
- k6 executor: `constant-arrival-rate` (warmup: `ramping-arrival-rate`)
- Phases: `warmup`, `steady`
- "Load reached": at least 90% of the planned journeys started

#### Option B: constant users for a fixed time
```yaml
load:
  users: 2                  # 2 users create items again and again
  duration: 5m
  warmup: 30s               # optional: add users gradually
```
- k6 executor: `constant-vus` (warmup: `ramping-vus`)
- Phases: `warmup`, `steady`
- "Load reached": at least 90% of the planned users were active

#### Option C: a fixed number of journeys, shared by the users
```yaml
load:
  users: 2
  iterations: 30            # 30 items in total, then the test ends
  max_duration: 5m          # safety stop (default 10m)
```
- k6 executor: `shared-iterations`
- Phase: `steady` (ends when the 30 journeys are done)
- "Load reached": all 30 journeys started

#### Option D: a fixed number of journeys per user
```yaml
load:
  users: 2
  iterations_per_user: 15   # each user creates 15 items (30 in total)
  max_duration: 5m
```
- k6 executor: `per-vu-iterations`
- Phase: `steady` (ends when every user is done)
- "Load reached": all 30 journeys started

**Notes for options B, C, D**
- The safety cap still applies. The tool estimates the rate as `users × 60 ÷ expected_journey_seconds`.
  Example: 2 users × 60 ÷ 5s = 24 journeys per minute.
- Options C and D can finish in seconds. If the test ends before the Chrome `settle` time, Chrome observes
  nothing and the report is INCONCLUSIVE. Use option A or B if you need the browser measurement.

### 9.2 Stress test: load climbs in steps
```yaml
stress:
  start_rate: 10            # journeys/min on the first step
  step_size: 10             # added on each next step
  step_duration: 2m         # how long each step is held
  max_rate: 60              # last step (steps: 10, 20, 30, 40, 50, 60)
  ramp_between_steps: 10s
```
- k6 executor: `ramping-arrival-rate`
- Phases: `step_1`, `ramp_to_step_2`, `step_2`, and so on
- The report names the highest step where all thresholds still held. Its first sentence names the first load level where the customers got
  clearly slower or could not finish, and the last level that was fine.

### 9.3 Spike test: sudden burst, then recovery
```yaml
spike:
  normal_rate: 10           # journeys/min before and after the spike
  peak_rate: 60             # journeys/min at the top
  normal_duration: 2m
  ramp_speed: 20s           # time to climb to the peak (and to come back down)
  peak_duration: 2m
  recovery_duration: 2m
```
- k6 executor: `ramping-arrival-rate`
- Phases: `normal`, `ramp_up`, `peak`, `ramp_down`, `recovery`
- The report says what happened to the customers at the peak, and whether it was back to normal in recovery.

### 9.4 Custom stages: your own ramp-up / hold / ramp-down
`/custom_test item_creation --project acme`
```yaml
custom:
  unit: journeys_per_minute   # or: users
  start_at: 0                 # value at the very start
  stages:
    - { name: ramp_up,   duration: 2m, target: 30 }   # 0 -> 30 in 2 minutes
    - { name: hold,      duration: 5m, target: 30 }   # same target = hold
    - { name: ramp_up_2, duration: 1m, target: 50 }   # 30 -> 50
    - { name: hold_2,    duration: 3m, target: 50 }
    - { name: ramp_down, duration: 1m, target: 0 }    # 50 -> 0
```
- Each stage moves in a straight line from the previous value to `target` over `duration`.
- `name` is optional. Without it, stages are called `stage_1`, `stage_2`, and so on.
- k6 executor: `ramping-arrival-rate` (`unit: journeys_per_minute`) or `ramping-vus` (`unit: users`)
- The report names the phase with the clearest problem for the customers.

### 9.5 Mixed: several journeys at the same time (scenarios)
`/mixed_test items_mix --project acme`

The name after the command (`items_mix`) names the **mix**, not a journey. Reports go to
`reports/items_mix/`. **Every journey in the mix must be prepared first** (Step 2). Here, a second
journey `item_list` (search the item list) is assumed to exist; it is not prepared yet.

```yaml
name: items_mix
mixed:
  duration: 5m
  warmup: 30s
  journeys:
    - { journey: item_list,     journeys_per_minute: 21 }   # 70% of traffic
    - { journey: item_creation, journeys_per_minute: 9 }    # 30% of traffic
browser_observation:
  journey: item_creation   # the journey the browser users follow (default: the first)
```
- Use the **same unit** for every journey: all `journeys_per_minute`, or all `users`.
- Each journey becomes its own k6 scenario (`constant-arrival-rate` or `constant-vus`).
- Thresholds apply to the whole mix **and** to each journey separately.
- With journeys per minute, the load counts as reached only if **every** journey reached its own rate.
- The report has one row per journey, so you can see which journey failed.

---

## 10. Settings that every test has

### 10.1 Pass/fail rules: `thresholds`
```yaml
thresholds:
  response_time:          # measured actions only; setup actions are not counted
    p95_ms: 800           # 95% of requests faster than 800 ms
    p99_ms: 1500          # optional
    avg_ms: 400           # optional
  business_success_rate_percent: 99   # journeys whose business checks all passed
  http_error_rate_max_percent: 1      # failed HTTP requests
  browser_journey_max_seconds: 10     # optional: measured time of the real user in Chrome
```
Set at least one of `p95_ms`, `p99_ms`, `avg_ms`. The AI never changes these values.

### 10.2 The real users in the browser: `browser_observation`

| Work | Who does it |
|---|---|
| Discover, prepare, validate and investigate a journey | Claude in Chrome, always |
| Measure during baseline and load | k6 browser: the default in new profiles of every type |
| Measure in profiles without a `driver` line, and in load tests with a fixed number of journeys | Claude in Chrome, one user |

A profile without a `driver` line uses Claude in Chrome. The tool never switches the driver by itself.

#### Claude in Chrome (`driver: claude_in_chrome`)
```yaml
browser_observation:
  enabled: true             # false = no Chrome, k6 only
  observe_during: [steady]  # which phases Chrome watches
  journeys_per_phase: 1     # real-user journeys per watched phase (1 to 5)
  baseline_journeys: 1      # real-user journeys without load, before the test (0 to 5, 0 = off)
  max_wait_for_result: 30s  # per step: give up after this long (1s to 60s)
  max_steps: 50             # safety limit on browser steps (item_creation has 12)
  settle: 30s               # wait after a phase starts before Chrome begins
  # journey: ...            # mixed tests only: which journey Chrome follows
```
Each browser observation costs AI tokens. Keep `journeys_per_phase` at 1 unless you need more.
Each baseline journey also creates **one more real record** (for example one item). A profile without
`baseline_journeys` uses 1.

#### k6 browser users: the default in new profiles

```yaml
browser_observation:
  driver: k6_browser        # without this line: claude_in_chrome
  browser_users: 3          # 1-5 users, each starts one journey per minute
  # baseline_journeys: 3    # default 3 with k6_browser
```

The runner then starts hidden Chromes itself, with a temporary profile, never your own Chrome. They do the same saved steps from
`chrome.md`, first without load and then during it. You click nothing. The report shows the median, the slowest and the number of journeys, and one
journey that cannot finish means FAIL. It calls a step slower only with at least 3 good times of that step without load and 5 during it.

**When do they run?** In a load test they start when the load is reached. In stress, spike, custom and mixed tests they start with the load
and go on through all phases until it ends. Every phase is then judged alone:
- A journey counts in every phase it really ran in. A step counts for a phase only if it ran completely inside it.
- A phase needs 5 good journeys, so with 3 users it must last about 2 minutes. If one is shorter, the plan says `too short to judge` and
  how long it would have to be. The tool never changes your profile.
- The test computer's CPU is recorded per phase. A phase where it was too busy is not judged.
- `observe_during` is not used there: remove the line.

**What is a first visit?** The first time a browser opens a website, it downloads all pictures, styles and programs. That is slow. The browser
keeps these files, so the next visit is faster. Most of your customers have been on the site before. So every browser user first makes one
visit that is not measured, before the baseline and again before the load. It signs in and does the saved steps, but stops before the step
that creates data (`commits: true`). The report shows its time separately. If a first visit fails, no load is sent. Between its journeys a
user keeps the downloaded files; cookies and stored data are removed.

**Why does the baseline wait?** During load, each user starts one journey per minute. In a pause of about a minute a server may close the
connection to the browser, and opening it again takes time. If the baseline had shorter pauses, its connections would still be open. The test
would then look slower during load, although the load did not cause it. So the baseline waits a minute too, and takes up to 55 s longer. It looks as
if nothing happens; that is normal. If the waits still differ clearly, the report warns and does not call slower third-party time a slowdown.

- **They need `journeys/<journey>/browser-login.js`**, which tells them how to sign in. If it is missing or not approved, the plan says
  `browser sign-in NOT READY` and the test does not start. Type `/prepare_journey <journey> --project <project>`: the AI writes it. You read it and approve it with
  `npm run perf -- approve-browser-login <journey> --by <name> --project <project>`. Passwords stay in `.env`.
- Every browser journey creates one more real record and counts toward `max_journeys_per_minute`; over it, the message names the highest load that is allowed. The plan before "Start test" shows how many.
- If the test computer is too busy (80% CPU on average), the report says so and compares no times. A step or journey that only took
  too long is then INCONCLUSIVE, an error of the app is still FAIL.
- If a browser crashes, or a result is missing, the test is INCONCLUSIVE, never PASS.
- They do not work with a fixed number of journeys (load test options C and D). For these set `driver: claude_in_chrome`.

### 10.3 When the load counts as reached: `load_tolerance`
```yaml
load_tolerance:
  min_achieved_percent: 90   # journeys started (or users active) vs planned
  max_dropped_percent: 5     # journeys k6 could not start (journeys-per-minute tests)
```
If the load is not reached in a phase, Claude in Chrome skips that phase. The k6 browser users go on in stress, spike, custom and mixed
tests, and a customer who cannot finish there still means FAIL. Otherwise the verdict is FAIL if a threshold broke anyway
(the system could not even take the lower load), otherwise INCONCLUSIVE.

### 10.4 Load generator sizing: `virtual_users`
```yaml
virtual_users:
  expected_journey_seconds: 5   # rough time of one journey (item_creation API journey: about 3s)
  # max: 200                    # journeys-per-minute tests: cap on k6 virtual users
```
- In journeys-per-minute tests, this sizes the pool of k6 virtual users.
- In users tests, it estimates journeys per minute for the safety cap.

### 10.5 Live line frequency
```yaml
live_summary_every: 30s
```

---

## 11. Step 5: Run the test

After you choose **Start test**, Claude runs the steps below. You are needed for two things:
- **Only with `driver: claude_in_chrome`: click Claude's new Chrome tab once** each time it opens: for the baseline, and again during
  the load (see 11.2). With the k6 browser users there is nothing to click.
- **Decide if the baseline fails.** Claude then stops and asks you; it does not start the load by itself.

### 11.1 Prechecks
If any precheck fails, the test stops. **No load is sent and Chrome is not opened.**
```
PASS  k6 installed             k6 v0.53.0
PASS  environment variables    2 required, all set
PASS  environment reachable (frontend)  GET https://<acme-frontend>/login -> 200 (expect 200)
PASS  environment reachable (backend)   GET https://<acme-backend>/api/items -> 401 (expect 401)
PASS  journey record           approved by QA engineer
PASS  k6 script lint           journeys/item_creation/k6.js
PASS  chrome steps             12 saved steps
PASS  journey validation       passed 2026-12-06T...
PASS  test data                data/item_creation.csv: 20 rows
PASS  api smoke (1 journey)    ok in 4271ms
PRECHECK PASSED run-id: item_creation-load-20261205-230421
```
If the profile, environment, journey files, test data or `lib/perf.js` change after this, the run does not start. The
message names the changed file; run the precheck again.

### 11.2 Baseline without load
Before the load starts, the same journey is done without load (`baseline_journeys`): 3 times by the k6 browser users, or once by Claude in
Chrome. The report then shows, per
step, the time without load next to the time during load. It never changes the verdict. If the baseline fails, Claude shows
you the failed step and asks; it does not repeat it and does not start the load by itself.

A step that is slow even then gets its own note, for example "Also slow without load: Save Item, 2.2 s, mostly in third-party services". Slow
means a median over 1 s inside a page, or over 2.5 s for opening one. Change it with `slow_without_load` in the profile. It is a note, not a load
problem, and never changes the verdict. The three slowest are at the top of the report, all of them in `technical.html`.

When a customer gets stuck, the report also says what the server did meanwhile, for example "GET /api/items answered with HTTP 200, but the page
did not show the result". That is a fact, not the cause.

With the k6 browser users there is a pause of about a minute after the first visits ([why](#k6-browser-users-the-default-in-new-profiles)).

Only with Claude in Chrome: **click Claude's new tab once when it opens, for the baseline and again during the load.** Claude cannot put its own tab
in front. Then leave Chrome alone: not minimised, not covered by another window, no other tab in front. Chrome slows a
page in the background, so the report marks such a step "tab was in the background, not reliable" and gives it no ratio.
The verdict does not change.

### 11.3 Live lines
Claude shows short lines in chat while the test runs. The times are your computer's local time. With the k6 browser users:
```
23:06:51 RUN_START item_creation load | 330s | peak 30/min | browser follows item_creation | phases warmup,steady | observe steady
23:06:55 BROWSER_FIRST_VISIT user 1 | start page 2.1 s, all steps 6.4 s, 900 KB downloaded
23:07:00 PHASE_START warmup | target 0->30/min | 30s
23:07:30 PHASE_START steady | target 30/min | 300s
23:08:03 BROWSER_USERS_START phase=steady | 3 k6 browser users | 13 journeys planned
23:08:14 BROWSER_JOURNEY steady-01 user 1 | finished
23:12:20 BROWSER_USERS_END finished | 13/13 started, 0 skipped
23:12:30 PHASE_END steady | LOAD_REACHED 100% (150/150) dropped 0% | p95 377ms | biz fails 0/150
23:12:30 RUN_END state=finished k6_exit=0 thresholds_passed=true load_reached_all=true
```
With Claude in Chrome:
```
23:04:53 PHASE_START warmup | target 0->30/min | 30s
23:05:23 PHASE_START steady | target 30/min | 300s
23:05:53 OBSERVE_NOW phase=steady journeys=1 ... | load 100% of target
23:06:23 LIVE steady 1m30s/5m30s | target 30/min actual 30/min | p95 375ms | biz fails 0 | http fails 0 | chrome steady-1: running
23:10:24 PHASE_END steady | LOAD_REACHED 100% (150/150) dropped 0% | p95 377ms | biz fails 0/150
23:10:24 RUN_END state=finished k6_exit=0 thresholds_passed=true load_reached_all=true
```

| Line | Meaning |
|---|---|
| `PHASE_START` | a new phase began, with its target |
| `BROWSER_FIRST_VISIT` | a browser user made its first visit, which is not measured ([why](#k6-browser-users-the-default-in-new-profiles)) |
| `LOAD_NOT_STARTED` | a first visit failed, so no load was sent. The line says why |
| `BROWSER_USERS_START` | the k6 browser users start their journeys |
| `BROWSER_JOURNEY` | one browser journey ended: `finished`, or `NOT FINISHED` with the reason |
| `BROWSER_SKIP` | a journey was left out, because the one before took longer than a minute |
| `BROWSER_USERS_END` | how many browser journeys started and how many were left out |
| `BROWSER_ERROR` | an error from the browser users |
| `OBSERVE_NOW` | Claude in Chrome only: the load is reached; Chrome now does the journey once as a real user |
| `OBSERVATION_SKIPPED` | the load was not reached, so Chrome was not opened for this phase |
| `LIVE` | last 30 seconds: target vs actual load, p95, failures, Chrome step |
| `PHASE_END` | phase result: `LOAD_REACHED`, `LOAD_NOT_REACHED`, or `INTERRUPTED` when the run ended inside the phase |
| `K6_ERROR` | an error from k6 (it is reported, never retried) |
| `RUNNER_LOST` | the test runner stopped working; check that no k6 process is still running |
| `RUN_END` | the test is over |

Users tests show users instead, for example `users target 2 active 2 | journeys 24/min`.

### 11.4 Stopping early
Type **stop** in chat. New journeys stop within about a second, and k6 ends within about 10 seconds. Phases that never started are left out, and the
phase that was cut off is marked interrupted and not judged. The report is still written and says the run
was stopped.

### 11.5 No automatic retries
- A failed browser step ends that observation as **incomplete**, with a screenshot as evidence.
- A failed k6 run is reported, not restarted.
- Running again is always **your** decision.

---

## 12. Step 6: Read the report

Claude writes the report when the test ends:
```
reports/item_creation/item_creation-load-<date>-<time>/report.html     <- open this one (summary)
reports/item_creation/item_creation-load-<date>-<time>/technical.md   <- details for engineers
reports/item_creation/item_creation-load-<date>-<time>/technical.html
```

### 12.1 Report sections
| Section | What it tells you |
|---|---|
| Header | load model, which journey the browser followed, run time, **proposed verdict** |
| What did the customer feel? | under the verdict, short lines by fixed rules: did the customer get stuck or which step was slower during load, where the extra time went or what the server did, and what is slow without load too. The small grey line says how sure that is: number of journeys, slowest values, "could be chance". A step without an exact time is named only when it could hide something slow; otherwise it is only in `technical.html`. A step counts as slower from +300 ms and +20%. It never changes the verdict |
| Where to look first | in `report.html` and `technical.html`: at most 3 hints by fixed rules, the most specific first, each with its evidence, what it could also be and what to check. They say where to look, never what the cause is, and never change the verdict. Failed requests are always listed with status, API and phase, and an API that often fails is never called fine. "No clear pattern" lists the server data that is needed; "not enough data" does not mean "no problem". The rules and their limits: [docs/hint-rules.md](docs/hint-rules.md) |
| 1. Was the target load achieved? | per phase: target vs actual. Mixed tests add one row per journey. Charts. |
| 2. Thresholds | every rule you set, marked pass or **FAIL** |
| 3. API results | response times, business success, HTTP errors, failed checks with examples |
| 4. Real-user observations | each Chrome step: time, result, the phase it ran in; time without and during load; screenshot on failure |
| 5. Verdict reasoning | why the verdict was proposed, plus a root-cause **hypothesis** from evidence only |
| 6. Human decision | empty table for **your** release / risk / rerun decision |

### 12.2 Verdicts
| Verdict | When |
|---|---|
| **PASS** | load reached in every phase, all thresholds passed, every Chrome journey reached its result |
| **PASS** with a note | as PASS, but Chrome ran partly outside its phase: "browser not fully measured in <phase>". Its timings do not describe that phase. |
| **FAIL** | a threshold failed over the whole run or in any held phase (each stress step, peak, recovery), even if the load was not reached; the website did not show the expected result in Chrome, or Chrome was slower than `browser_journey_max_seconds`. A Chrome step that got stuck counts even if another phase missed its load |
| **INCONCLUSIVE** | load not reached with no threshold broken, k6 did not finish, no usable browser observation, the browser tool failed before the result was checked, or a Chrome time is only known as a range and `browser_journey_max_seconds` lies inside it |

The verdict is a **proposal**. The release decision is always yours.

### 12.3 Raw data
Everything from the run stays in `runs/<run-id>/`: k6 output, events, Chrome results, screenshots.
You only need it to check a number in the report.

---

## 13. Running again and changing things

| You want to... | Do this |
|---|---|
| run the same test again | edit nothing (or change the YAML), then run `/load_test item_creation --project acme` again |
| check if a new build got slower | run the same profile on both builds, then `/compare_runs <old-run-id> <new-run-id> --project <project>` |
| change the load or rules | edit `profiles/item_creation/<test>.yaml`, then run the command again |
| try a different test type | run its command; a new profile is created next to the others |
| change the journey itself | run `/discover_journey` again, then `/prepare_journey` |
| edit `.k6.js` or `.chrome.md` by hand | run `/prepare_journey item_creation --project acme` again. The precheck refuses changed files that have not been revalidated. |
| test another website | same system: add `environments/<site>.yaml`; then start at Step 1. Another system: create a new project ([section 2.2](#22-new-project-from-start-to-first-report)) |

Existing profiles are never overwritten.

**Comparing two builds:** `/compare_runs` refuses runs with a different journey, load, target system or k6 script. It
flags, per held phase, times that grew more than 20% (`--tolerance` changes this), more failures, and load that is no
longer reached. Two runs of the same build can differ by almost 20%, so repeat a flagged test.

---

## 14. Projects and git

The tool and the project data are separate.

| Where | Holds |
|---|---|
| tool repository | `src/`, `lib/`, `test/`, `docs/`, `templates/`, `.claude/`, this manual. No project names, addresses or data |
| `projects/<project>/` | `.env`, `environments/`, `journeys/`, `profiles/`, `data/`, `recommendations/`, `runs/`, `reports/` |

### 14.1 Start a new project

Follow [section 2.2](#22-new-project-from-start-to-first-report).

### 14.2 Project data stays out of git

Git ignores the whole `projects/` folder: it holds your system's addresses, test data and reports. It exists only on
your computer, so back it up yourself. The folder also holds the passwords (`.env`): read [SECURITY.md](SECURITY.md) before you put it
in a synced folder.

### 14.3 Update or fix the tool

`git pull` in the tool folder, then `npm install` and `npm test`. The update applies to every project at once.
Fixes to the tool are committed in the tool repository only.

### 14.4 Remove a project

`/remove_project --project <project>` lists everything in `projects/<project>/`, asks you, and then deletes that folder
only. It refuses while a test is running in that project. Git has no copy, so save anything you still need first.

### 14.5 What not to commit

| File or folder | Why |
|---|---|
| `projects/` | private project data and secret values (`.env`). Git already ignores it. |
| `.claude/settings.local.json` | your personal Claude Code settings. Git already ignores it. |

### 14.6 Line endings

The repository forces LF line endings (`.gitattributes`). Do not change this. On Windows, CRLF line endings break the tool's YAML handling and 8 of its tests.

---

## 15. Troubleshooting

| Message | Meaning | Fix |
|---|---|---|
| `unknown key "journey_per_minute" — did you mean "journeys_per_minute"?` | typo in the YAML | fix the key on the line shown |
| `set exactly ONE of journeys_per_minute (rate) or users` | two load options left in `load.yaml` | keep one option, delete the other |
| `with users, set exactly ONE of duration, iterations or iterations_per_user` | options B, C, D mixed | keep one |
| `peak rate 120/min exceeds environment cap max_journeys_per_minute=100` | load too high for this site | lower the load, or ask the environment owner to raise the cap |
| `... = about 120 journeys/min, above the environment cap` | users test too high for the cap | lower `users`, or set `expected_journey_seconds` to the real journey time |
| `missing: PERF_PASSWORD (set in shell or .env)` | secret not set | add it to `.env` |
| `type: the type of this environment is missing` | the environment file does not say what kind of site it is | add `type: dev`, `staging` or `test` to `environments/<site>.yaml`; ask the owner |
| `type: this is a production environment` | the tool never tests production | use a dev, staging or test copy of the site |
| a value from `__ENV.<NAME>` is empty in `k6.js` | the name is not in the environment file | add it to `required_env_vars` (secret) or `variables` |
| `environment reachable ... failed` | site down or wrong `base_url` | check the site and `environments/<site>.yaml` |
| `not approved by a human yet` | Step 1 not approved | run `/discover_journey` and approve |
| `never validated: run journey preparation` | Step 2 not done | run `/prepare_journey <journey> --project <project>` |
| `journey files changed since validation: re-validate` | `.k6.js` or `.chrome.md` edited | run `/prepare_journey <journey> --project <project>` |
| `browser sign-in NOT READY` / `FAIL browser sign-in` | the k6 browser users have no approved `browser-login.js` | the message says what is missing: `/prepare_journey <journey> --project <project>` writes it, you approve it. Or set `driver: claude_in_chrome` yourself |
| `missing --project <name>` / `unknown project` | the command does not say which project | add `--project <project>`; the message lists the projects |
| `... is not inside project ...` | the profile belongs to another project | use a profile from the project you named |
| `browser_observation.observe_during has unknown phase(s)` | wrong phase name | use a name listed in the plan |
| `OBSERVATION_SKIPPED ... load_not_reached` | k6 could not reach the target | see report section 1; often too few k6 users (`virtual_users.max`) or a slow site |
| `run ... has no usable baseline: ...` | the Chrome journey without load is missing, failed, or belongs to another precheck | take it with `baseline`, or tell Claude to start without one |
| `... is not supported` in a browser step | the form has a control the saved steps cannot use | see [6.1](#61-which-form-controls-work); change the journey, or ask a developer |
| `... did not keep ...` / `... did not stay ticked` | the page put its own value back after the step chose one | check by hand whether the page accepts that value |
| `... use action select` / `check` / `click` | the saved step uses the wrong action for this control | run `/prepare_journey` again and show the AI this message |
| `test data exhausted` | not enough CSV rows for unique data | add rows to `data/<journey>.csv` |
| Chrome observation incomplete, cause "tooling" | the browser extension failed, not the website | reconnect Claude in Chrome; rerun if you decide to |

---

## 16. Rules the tool always follows

- Your own Chrome is driven only by Claude in Chrome. The k6 browser users have their own hidden browsers. No Playwright, Puppeteer or Selenium.
- The AI never chooses or changes load, durations, thresholds or observation settings.
- No automatic retries or self-fixing during a test.
- No load and no Chrome when a precheck fails.
- The environment safety cap is always enforced.
- An environment without a `type`, or with `type: production`, is refused.
- Secrets stay in `.env`, never in YAML files.
- Release, risk and rerun decisions belong to you.

---

## 17. Quick reference

### Create a project
```
npm run -s perf -- init-project <project>
```

### Commands
| Command | Purpose |
|---|---|
| `/discover_journey <journey> <environment> --project <project>` | Step 1: record and approve a journey |
| `/prepare_journey <journey> --project <project>` | Step 2: write test files and validate |
| `/recommendation <journey> --project <project>` | Step 3 (optional): draft profiles with proposed starting values |
| `/recommendation --repo <path> --project <project>` | Step 3 (optional): critical flows to load-test (`recommendations/critical-flows.md`) |
| `/recommendation <journey> --repo <path> --project <project>` | Step 3 (optional): both |
| `/load_test <journey> --project <project>` | load test (options A, B, C, D) |
| `/stress_test <journey> --project <project>` | stepped load up to `max_rate` |
| `/spike_test <journey> --project <project>` | burst and recovery |
| `/custom_test <journey> --project <project>` | your own stages |
| `/mixed_test <mix-name> --project <project>` | several journeys at once |
| `/perf_report <run-id> --project <project>` | rebuild the report for a run |
| `/compare_runs <baseline-id> <new-id> --project <project>` | same test on two builds: what got slower or worse |
| `/remove_project --project <project>` | permanently delete one project and all its data (asks first) |
| `stop` (in chat, during a run) | end the test early |

### Which k6 executor each setting uses (the tool maps it; you never write k6 options)
| You write | k6 executor |
|---|---|
| `journeys_per_minute` + `duration` | `constant-arrival-rate` |
| `users` + `duration` | `constant-vus` |
| `users` + `iterations` | `shared-iterations` |
| `users` + `iterations_per_user` | `per-vu-iterations` |
| `warmup` | `ramping-arrival-rate` or `ramping-vus` |
| stress / spike / custom (journeys per minute) | `ramping-arrival-rate` |
| custom (`unit: users`) | `ramping-vus` |
| mixed | one scenario per journey |

### Check browser steps without saving anything
```
npm run -s perf -- chrome-dry-run <journey> --project <project>      # then the observer runs it; then:
npm run -s perf -- dry-run-report <run-id> --project <project>
```

### Check a profile without running it
```
npm run -s perf -- validate profiles/item_creation/load.yaml --project acme
```

### Files created for the Acme example
| File | Created in |
|---|---|
| `environments/acme.yaml` | setup (you) |
| `.env` (`PERF_USER`, `PERF_PASSWORD`) and `data/item_creation.csv` | setup (you) |
| `journeys/item_creation/journey.yaml` | Step 1 |
| `journeys/item_creation/k6.js` | Step 2 |
| `journeys/item_creation/chrome.md` | Step 2 |
| `journeys/item_creation/browser-login.js` | Step 2 (you approve) |
| `journeys/item_creation/validation.json` | Step 2 |
| `recommendations/item_creation/` | Step 3 (optional) |
| `recommendations/critical-flows.md` | Step 3 (optional, with `--repo`) |
| `profiles/item_creation/<test>.yaml` | Step 4 (you edit) |
| `reports/item_creation/<run-id>/report.html`, `technical.md`, `technical.html` | Step 6 |

---

## 18. For engineers

### 18.1 Runner commands (for CI or manual use)
```
npm run -s perf -- help
npm run -s perf -- init-project <project>              # new projects/<project>/ folder
npm run -s perf -- remove-project --project <project>  # list its data; add --confirm <project> to delete it for good
npm run -s perf -- validation-status <j> --project <project>                # last validation passed and journey files unchanged
npm run -s perf -- validate profiles/<j>/<type>.yaml --project <project>   # validate + phase plan
npm run -s perf -- plan profiles/<j>/<type>.yaml --project <project>       # generated k6 options JSON
npm run -s perf -- precheck profiles/<j>/<type>.yaml --project <project>
npm run -s perf -- baseline profiles/<j>/<type>.yaml --run-id <id> --project <project>   # then the observer runs it; then:
npm run -s perf -- baseline-check <id> --project <project>
npm run -s perf -- run profiles/<j>/<type>.yaml --run-id <id> --project <project>
npm run -s perf -- watch <id> --project <project>       # also: status <id>, stop <id>
npm run -s perf -- summarize <id> --project <project>
npm run -s perf -- report <id> --project <project>
```
For CI, `compare` exits 0 (no regression), 3 (slower or worse) or 2 (not comparable).

Run artifacts in `runs/<id>/` (the baseline has its own folder, `runs/<id>-baseline/`, which is not a run):
- inputs: `profile.resolved.json`, `timeline.json`, `k6-options.json`, `chrome-plan.json`
- run data: `k6.json` (raw), `summary.json`, `events.jsonl`, `phases.json`, `timeseries.json`, `machine.json` (CPU and memory of the load machine), `observations/*.json`
- report inputs: `report-data.json`, `analysis.md` (the final reports go to `reports/<journey>/<run-id>/`)

### 18.2 Keeping AI (token) cost low
- Runs follow saved steps from `runs/<id>/chrome-plan.json`. The runner generates this plan; there is no
  re-exploring. Each step is one batched browser call, and timing is measured inside the page.
- Page text and in-page checks, not screenshots. One screenshot only when a step fails.
- One observation per phase by default (`journeys_per_phase: 1`). Hard caps: `max_steps`, `max_wait_for_result` (60s or less).
- The observer is a subagent (small, cheap model), so the main conversation stays small.
- No browser starts when the prechecks fail. Claude in Chrome also skips a phase whose target load is not reached.

### 18.3 Example journey files
`templates/journey/` holds reference examples (`example.journey.yaml`, `example.k6.js`, `example.chrome.md`,
`example.csv`). They show the file shapes the AI agents produce. They are not a real journey and are never run.

### 18.4 Changing the agents
If you change files in `.claude/agents/`, restart Claude Code: agents load at session start.

### 18.5 Limits (v0.1)
- The browsers that are measured run on the tester's machine. Its timings include that
  machine's network.
- Chrome clicks are done by page JavaScript (`element.click()`), which fires the same handlers as a user
  click. Typed input uses native value setters plus input/change events.
  Enter is sent as key events; if the page does not handle them, the script submits the form as a browser would.
- Phase boundaries use the k6 setup timestamp (±1s).
- The live monitor keeps the metric points it needs in memory. For very long, high-rate runs, prefer
  shorter phases or raise `live_summary_every`.
