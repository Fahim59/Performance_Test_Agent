# Known issues

Small problems that are known and not fixed. As far as we know, none of them gives a wrong PASS or a wrong FAIL.

| What happens | When | How likely |
|---|---|---|
| The statement at the top names a step's time in a phase and also says that phase "was not measured". | A run with a baseline and more than one observed phase, where the browser tool failed during the journey in that phase, after some of its steps had worked. | Low to medium in spike and stress runs with a tool failure. Not possible with one observed journey. |
| A PASS says in its reason that a browser observation is "incomplete because of a browser tooling error", while the report counts the same journey as finished. | The browser tool fails after the page has confirmed the final result. The verdict is right: the journey did finish. | Low |
| A lowered verdict is shown without its reason, for example only "FAIL". | The investigation (`analysis.md`) writes only the verdict word in the first paragraph under "### Verdict" and the reason in a later one. The reason can still be read in `analysis.md`. | Low: the instructions ask for the reason in the first paragraph. |
| The browser journey takes up to 5 s longer at its end. | A step's time is only known as a range, and a call that overlaps it never finishes. Step times and the verdict do not change. | Low |
| A note under the with/without-load table says "Infinity to -Infinity journeys per step". | Observation files in the oldest format, together with a baseline, in a phase whose only step was broken off by the browser tool. | Very low: the tool no longer writes this format. |
| A saved step cannot use a multi-select box, a file upload, or a field inside an iframe or a shadow root. It fails and says so. | The form has one of these. | Medium |

## Limits of the browser times

- One browser call may last about 2 minutes. If the 12 to 14 steps of one call together take longer than that, for example
  on a very slow page where every step still ends within its own limit, the browser tool breaks the call off. The result is
  then INCONCLUSIVE (a tool error), not FAIL. Unlikely: these steps normally take a few seconds together.
- On a very heavy page (one look at the page text costs more than about 10 ms), step times can become ranges. A range gets
  no ratio and is never called a slowdown.
- The last step ends when the final result is visible. If that step is marked `setup`, its time, like that of every setup
  step, does not count toward `browser_journey_max_seconds`.

## k6 browser users (`driver: k6_browser`)

- If the runner itself is killed (not k6, not a normal stop), its hidden Chromes and the folder `perf-browser-*` in the temp folder can stay
  behind. Nothing is closed later by itself, because only the runner that started them knows them. Unlikely.
- k6 0.53 has no real mouse or keyboard here: the saved steps click and type by script, the same way as with Claude in Chrome.
- The first visit stops before the first step marked `commits: true`. What only that step or a later page downloads is still new in each user's
  first journey: every baseline journey, but only some during load. The report gives the size on both sides and warns when it differs
  clearly. Without a marked step only the start page is opened, because nobody knows which step creates data. Low.
- The first page of a first visit may take 60 s, whatever the step says; measured journeys keep the limit of the step. A first page over 20 s
  gets a note in the report.
- The list of files still loading (page text of a failure) names scripts, stylesheets and pictures of the page. A call that a script has
  open, and a file that another file asks for, is not in it. Low.
- During load a user's first journey comes later than a minute after its first visit (warm-up and settling). Later ones have the same wait as without
  load, and the report compares medians. With very few journeys during load the waits can differ; the report then warns.
- Slow first visits can make the baseline wait longer. No baseline journey starts before all first visits are over, so when a later user's visit is
  slow, an earlier user waits longer than the planned minute (seen once: 75 s instead of about 60 s). It cannot wait clearly shorter. The report
  warns when the typical wait then differs by more than 5 s from the wait during load. Low.
- When the waits differ, only third-party time is set apart. Time of the app itself is still compared, although a server can close an idle
  connection to the app too. Opening it again could then look like a slowdown of the app. The report does warn that the waits differed. Low.
- The first visits call third-party services too, as far as their steps do. Low.
- The downloaded size counts only hosts that tell the page about it: the site itself always does, an API or a map on another host often does not. Low.
- Cookies, localStorage, sessionStorage and IndexedDB are removed between the journeys of a user. Not removed: service workers and their
  caches (a returning customer has them too), and what a frame of another site stored. After a journey whose page froze, IndexedDB can stay. Low.
- An app that empties the whole sessionStorage and then opens a new document in the same journey loses its localStorage there, except the sign-in. Low.
- When a browser crashes, its user cannot get a new one: a new browser would be a first-time visitor. Its other journeys are broken off too,
  and the run is INCONCLUSIVE. Low.
- `compare` does not say when one run had returning customers and the other, older one first-time visitors. Medium for runs from before the first visits.
- A browser user signs in again only when its session is 10 minutes old. If an app's token lives shorter than that, a later journey ends at
  its first step and counts as a failed customer (FAIL). The failure screenshot then shows the sign-in page. Unlikely: few tokens live that short.
- The time of the first page open is usually a range, as with Claude in Chrome, so it gets no ratio.
- With fewer browser users than baseline journeys (for example `browser_users: 1` and 3 baseline journeys), a journey longer than its minute makes the
  baseline skip a start. The baseline then counts as failed every time. Use as many users as baseline journeys. Low.
- A run with `browser_journey_max_seconds` is FAIL when a journey took longer, also when the load machine was too busy; the report says both. Low.
- `compare` does not say that two runs used different browser drivers, or that the load machine was too busy in one of them. Medium
  when a profile was switched between the two runs.
- The runner knows the passwords and what the browser users got at sign-in, and removes exactly those values. A token that the app fetches
  by itself later, or that `k6.js` gets, is only hidden when it looks like one (`Bearer ...`, a JWT, `token=...`). Medium for apps that renew
  a token in the page; it would have to appear in an error or a page text to be written at all.
- A text that has 6 characters in common with a password or token is hidden as `[secret]` too, and no failure screenshot is taken while the
  page shows it. Low.
- When the load machine was too busy, a step that timed out is FAIL only when the server answered with HTTP 500 or higher during it. An error
  that the page only shows as text gives INCONCLUSIVE. Low.
- If the list of processes cannot be read, the temporary profile stays in the temp folder and the report does not say so. Very low on
  Windows. On macOS the clean-up is not tested and probably does not find Chrome.
- Runs made up to 2026-12-30 can have a step marked "tab was in the background" although no tab can be in front of another there: the
  hidden Chrome had only stopped drawing for a moment. That time is left out of the median of its step. New runs look again for 1.5 s.
- A tab that comes to the front within 1.5 s after a step ended, and whose hiding Chrome did not record, is not marked for that step. Very low.

### Stress, spike, custom and mixed tests

- "Back to normal" in recovery is judged by the median. If only the first seconds of the recovery were slow, that shows in the slowest time
  of the phase, not in the statement. Medium.
- A load level is judged as a whole. An app that needs some seconds to become slow can give normal times at the start of a level; the level
  is named slower only when its median is. Medium for short steps.
- When the CPU of the test computer could not be read, no phase counts as too busy. Low.
- In load tests the CPU is still judged over the whole load, not per phase. Low.
- When one phase was too busy, a response time limit that broke only for the whole run gives INCONCLUSIVE, also when the busy phase was only a
  warm-up or a short ramp, and for the limits of one journey in a mix. It can hide a FAIL, never give a PASS. Medium on a busy computer.
- When the first stress step with a broken limit was also too busy, the capacity line says "nothing is known from step N on", even if the limit
  broke because of failed journeys, which count. The verdict (FAIL) is right. Low.
- A custom test with only ramps and no held stage says "it is not known" without a reason. Low.
- With several journeys in a mix, only the observed one is measured in a browser. The others have API times only.

## Slow without load, and what the server did when a step got stuck

- With Claude in Chrome the script gets into a new page only some seconds after it opened. A page that was ready by then has a range, and it
  counts as slow without load only when even the lower end is over the limit. A slow page can therefore stay without the note. Medium.
- With one journey without load (the default with Claude in Chrome) the note rests on a single sample. It says so.
- "Loading the page and other browser work" also contains the time the server needs to send the page itself. Low.
- Only fetch and XHR calls of the page itself are seen, not those of a web worker, an iframe, a WebSocket or a form that the browser sends.
  The report then says "no API call was seen", not that there was none. Low.
- An app that keeps its own copy of `fetch` from before the script came can hide a call that is still open. When a finished call shows that the
  app does so, the report says that open calls are not known. When it made no finished call, it cannot say so. Low.
- HTTP 200 with an error inside the answer is told as "answered with HTTP 200": the answer itself is never read.
- Ids in a path are hidden when they contain a digit, `@`, `%`, `=` or `;`, are long, look random, or follow a word like "token", "reset" or
  "session". After "users", "accounts" and the like, a name with a dot or underscore is hidden too. Other names and codes made of letters only,
  like `/users/john` or `/orders/abcdef`, stay visible. Low.
- An answer from the browser cache or a service worker also counts as "answered with HTTP 200", although the server may not have been asked. Low.
- Two calls to the same address at the same moment with the same status can swap their times. Low.
- A step that could not act (for example a button that was not found) and a first visit that failed do not say what the server did. Low.

## "Where to look first"

- No hint when k6 had to create more users during the test, but did not reach its maximum. k6 drops one journey for each user it creates on demand.
  With enough of them the load counts as not reached, and the rules then allow a server hint only when k6 ran out of users. The report says
  "nothing shows that the server held it back", which is too strong when the times had clearly grown. Seen once, in the fault run "small worker
  pool, load reached": 8 of 80 journeys were dropped, 56 users were active, 49 were ready at the start and 200 were allowed. Raising
  `virtual_users.expected_journey_seconds` gives k6 more users from the start. Medium for a server that gets much slower than expected.
- Runs without `k6.json` never get a hint. Runs from before the load machine was always measured get weak hints only. Certain for old runs.
- A slowdown of fewer than 25% of the requests of a call, that does not double its median, is not called slow. Medium for rare slow answers.
- A call that is slow from the first request on, but under the p95 limit of the profile, is not noticed. Without a p95 limit only a rise counts. Low.
- A journey with a single write call cannot tell "only writes are slow" from "this one API is slow". The hint says so.
- Other errors, such as HTTP 500 or 429, have no pattern of their own. They are listed under "No clear pattern". Medium.
- Requests that k6 cut off when the test ended are not in its data, so the slowest ones at the very end can be missing. Low.
- `technical.md` and `compare` do not show the hints.

## Secrets in raw files

- `k6.json` can hold a token that is part of the path of an address (`/reset/<token>`), that `k6.js` puts into a request or check name, or that is in an
  address called without `j.request`. k6 writes this file itself. Low.
- A Claude in Chrome observation can hold a token that the page shows without a name like "token" next to it, or that is in the path of the
  page's address. A failure screenshot shows whatever the page shows. Low.
- Text after a word like "token" or "password" that has 8 or more characters and a digit is hidden as `[redacted]` in those observations, also when it is no
  secret. No text of the runs saved so far would have changed. Low.

## Not yet proven

- The hints were tried in fault runs on a small local shop only, each fault once. Shown there: one slow API, all APIs slow, only writes slow,
  growing times, HTTP 503, slow third party, a small worker pool when k6 runs out of users, and no hint for a healthy shop, also with too few
  k6 users. Not shown: the small worker pool while the load is reached (see above), slow connecting, HTTP 502 and connection resets, and
  completed requests that do not follow the load in tests by users. These are only covered by tests with made-up data.

- The k6 browser users have run against one real app so far (sign-in, first visits, baseline and load). Other kinds of sign-in, and how their
  times compare with those of Claude in Chrome, are not proven yet.

- A comparison of the baseline with the load, made with the shared page script (one script per page, short steps), has not
  been seen on a real site yet. In the one real load run with it, the site stopped answering in time and the browser
  journey ended at its first step, so there was nothing to compare. The baseline itself, the check that the journey fits
  and the report worked in that run, and the comparison is covered by tests.
