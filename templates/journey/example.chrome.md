---
journey: example_search_product
start_url: "{{base_url}}/login"
stop_rule: Stop at the first step whose expected result is not visible within its wait. Mark the observation incomplete. Do not retry.
success:
  text: "results for"
  selector: ".product-card"
  capture_js: "String(document.querySelectorAll('.product-card').length)"
steps:
  - id: open_login
    kind: setup
    do: Open the login page
    action: navigate
    url: "{{base_url}}/login"
    expect_selector: "#username"
    max_wait: 20s
  - id: type_username
    kind: setup
    do: Type the username
    action: type
    selector: "#username"
    value: "{{data.username}}"
    expect_selector: "#password"
  - id: type_password
    kind: setup
    do: Type the password
    action: type
    selector: "#password"
    value: "{{data.password}}"
    expect_text: "Sign in"
  - id: login
    kind: setup
    do: Click "Sign in" and wait for the home page
    action: click
    selector: button
    text: "Sign in"
    navigates: true
    expect_selector: "#search"
  - id: type_search
    kind: setup
    do: Type the search term
    action: type
    selector: "#search"
    value: "{{data.search_term}}"
    expect_text: "Search"
  - id: search
    kind: measured
    do: Click "Search" and wait for results
    action: click
    selector: button
    text: "Search"
    expect_text: "results for"
---

# REFERENCE ONLY - Chrome steps for an example journey

The journey-preparation agent writes `journeys/<name>/chrome.md` in this shape.
The runner turns the front matter into `runs/<run-id>/chrome-plan.json`; the chrome-observer
follows that plan once per observed phase, with no exploring. The steps run back to back inside the page
(one browser call for about 12 steps); after a failed step the rest record `not_run`. One call may last at most about
2 minutes.

- `action`: `navigate` | `click` | `type` | `none`
- `{{base_url}}` comes from the environment file; `{{data.<column>}}` from the first CSV row.
- `{{data.<column>}}` needs `test_data.file` in the journey record. The first CSV row is used for every observation.
- `{{run_id}}` is the run id. `{{uid}}` is a new value for every Chrome journey (run id + time), the same in all
  steps of that journey. Use it in `value`, `expect_text` or `success.text` when the Chrome user creates data that
  must be unique and found again, e.g. `value: "PERF TEST {{uid}}"`. Not allowed in URLs.
- An unknown placeholder stops plan generation with an error; it is never typed literally.
- `navigates: true` on every click that loads a NEW DOCUMENT, and only there. The runner's script is gone after a page load
  and is put back only at these steps; without it the journey stops with a tool error. Single-page-app route changes (the URL changes
  without a page load) must leave it false, or the timing is taken from the old page load.
- `with_previous: true` on a step that needs what the step before it left open: an option in a dropdown, a day in a
  calendar, a button in a dialog. The journey is sent in a few browser calls with a pause between them, and an open list
  can close in that pause. The runner never puts the pause right before such a step.
- `commits: true` on the step that creates or changes data (Save, Submit, Pay). `chrome-dry-run` stops before it.
- `success` is checked after the LAST step: use something that stays on the page (e.g. the new row in a list),
  not a toast or message that disappears.
- `type` sets the value, fires input/change, then leaves the field (frameworks often commit on blur).
- `click` with `text` matches an element with exactly that visible text: buttons, links, options, tabs,
  comboboxes and labels first, then any element (e.g. a `span` used as a dropdown). Add `selector` to narrow it.
- Custom widgets: dropdowns = click the combobox (e.g. `[aria-label='Select Status']`), then `[role=option]` with
  `text`; number inputs with `formcontrolname` on a wrapper = `<wrapper> input`; date pickers = open, next
  month, mid-month day; dialog lists = a structural selector for the first entry.
- Every step needs `expect_text` or `expect_selector` (what must be visible when the step is done).
- `max_wait` per step is capped by `max_wait_for_result` in the profile.

| # | Step | Kind | Done when |
|---|------|------|-----------|
| 1 | Open login | setup | `#username` visible |
| 2-3 | Type username, password | setup | - |
| 4 | Sign in | setup | `#search` visible |
| 5 | Type search term | setup | - |
| 6 | Search | measured | "results for" visible; result count captured |
