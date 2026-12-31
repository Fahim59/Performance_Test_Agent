# Rules behind "Where to look first"

These rules were written and committed before the code and before any test with a built-in fault. A hint says where to
look first. It never says what the cause is, and it never changes the verdict.

If a rule changes after a fault run, all fault runs are repeated.

Changed once, after the first ten fault runs and before the next ones: a hint may also follow when k6 dropped journeys while
it created extra users (section 2), and a call with failed requests is never called fine (section 1).

## 1. The data

- **k6 request:** one request in the raw file `k6.json`, with its timing parts, status and error code.
- **API:** method and address, without the host and with ids replaced by `:id`.
- **Call:** an API in one step of the journey. The same API in two steps is two calls.
- **Measured call:** a call that k6 marks `measured`. Setup calls, such as the sign-in, are only extra evidence: no hint
  rests on them.
- **Write:** every method except GET, HEAD and OPTIONS.
- **Phase:** only phases with a constant target that ran to their end. No warm-up and no ramps. A request belongs to the
  phase in which it was sent. (The other tables of the report count it where it ended.)
- **Time of a request:** sending, waiting and receiving, as in the rest of the report. Opening a connection is apart.
- **Timeouts** (k6 code 1050) and HTTP 504 are slow requests with the time they took. They are never missing data.
- Other 5xx answers and broken connections are errors. Their times are left out, because a quick error looks fast.
- **Start of the run:** the first 10 requests of a call, all sent in the first quarter of the test. With fewer, that call
  has no start value.

A call is **slow** in a phase, with at least 20 times there, when one of these is true:

- at least 25% of its times are at or over the p95 limit of the profile, or
- its median is at least 2 times its median at the start of the run, and at least 200 ms higher.

A few slow outliers are therefore not called slow.

A request **failed** when k6 did not expect its status: no answer, a timeout, or a status outside 200 to 399. When the journey
tells k6 that it expects another status (`http.setResponseCallback(http.expectedStatuses(...))`), that status is not failed. A
check in the journey alone does not tell k6, so such a status counts as failed, as it does in the error rate of the report.

A measured call is **failing** in a phase when at least 5 of its requests, and at least 2% of them, failed there. A failing call can be
slow too. Failing is no pattern of its own: it is shown next to a hint, with status and count.

A call with 20 times that is neither slow nor failing is **fine**.

## 2. What is said first

In this order, before any hint:

1. **No request data:** "No hint: request data was not saved".
2. **Load not reached:** the planned load and the load that was really sent.
3. **Load machine too busy** in any judged phase (the limits of the report: 80% CPU on average, or 95% for more than 10% of
   the time): no server hint.
4. **Load machine not measured:** "The load machine was not measured". Every hint is then marked as weak.

When the load was not reached, a server hint may follow only if all of these are true for every phase that missed it:

- k6 was short of users. Either it ran out of them: it logged `Insufficient VUs`, or as many users were active as it may use. Or
  it dropped journeys while it created extra users: in that phase journeys were dropped, and the number of users k6 had made
  (`vus_max`) rose above the number that was ready before the load;
- waiting for the server is more than half of the whole request time (with opening connections);
- the average wait per request is at least 2 times, and at least 200 ms more than, what the same calls took at the start;
- the average time to get a connection grew by at most a quarter of that growth, and at most 10% of the requests could
  not open one;
- the load machine was not too busy, or was not measured.

Otherwise there is no server hint, and the report says which condition failed. It states what was measured. It does not
suggest that the server was fine.

## 3. The patterns

At most 3 hints are shown, in the order of this list. The first ones are more specific than the later ones. A pattern
found in several phases is one hint, with the numbers of the phase where it is strongest.

### 3.1 HTTP 502, 503 or connection resets
- **Pattern:** the server side refused or broke off requests.
- **Minimum samples:** 20 requests in the phase.
- **Threshold:** at least 5 such requests, and at least 2% of all requests.
- **Where to look:** the load balancer or proxy, and whether an app instance restarted or was full.
- **Could also be:** a deployment or restart at that moment, a rate limit, a firewall or a network device.
- **To confirm:** proxy and app logs in that time window, restarts, healthy instances, queue and connection limits.

### 3.2 Opening a connection is slow, the server wait is fine
- **Minimum samples:** 20 new connections in the phase, and 5 at the start of the run for the comparison.
- **Threshold:** the median time to open one (connection and TLS) is at least 1000 ms, or at least 2 times and 200 ms more
  than at the start; or at least 5 and 2% of the requests could not open one. And no measured call is slow.
- **Where to look:** the network path, the TLS end point and the limit for new connections.
- **Could also be:** the network of the load machine, DNS, a proxy or VPN.
- **To confirm:** connection counts at the load balancer, TLS and accept-queue metrics, the same test from another network.

### 3.3 The load rises, but completed requests do not
- **Minimum samples:** tests by rate: 20 planned journeys in the second half of the phase, which lasts at least 30 s. Tests by
  users: two phases of at least 30 s with 20 completed journeys in the lower one.
- **Threshold:** by rate: in the second half of the phase, fewer than 80% of the planned journeys end. By users: the target
  rises by at least 25%, but completed journeys per minute rise by less than a quarter of that share, and the average wait
  is at least 1.2 times higher. In both, at least one measured call is slow.
- **Where to look:** something with a fixed size in the app: workers, threads or a connection pool.
- **Could also be:** a rate limit, full CPU on the server, a slow service behind it, too few users in k6.
- **To confirm:** busy and waiting workers, pool use, queue length and server CPU in that time window.

### 3.4 Times keep growing at constant load
- **Minimum samples:** a phase of at least 60 s that reached its load, cut into 4 equal parts, 10 times per call in each.
- **Threshold:** the median of the last part is at least 2 times and 200 ms more than that of the first. No part is more than
  10% below the one before. At least two of the three changes are at least 15% and 50 ms (one jump is not growth).
- **Where to look:** something that fills up while the test runs: a queue, a table, memory, open connections.
- **Could also be:** caches or data that grow because of the test itself, a background job, a noisy neighbour.
- **To confirm:** memory and garbage collection, queue length, open connections and row counts over the same time.

### 3.5 Only third-party calls are slow
- **Source:** browser steps only, with and without load. k6 times never lead to this hint.
- **Minimum samples:** 3 good times of a step without load and 5 during load.
- **Threshold:** the step became slower by at least 300 ms and 20%, at least 60% of that is third-party time, the browser
  users had waited equally long on both sides, and no measured k6 call is slow in that phase.
- **Where to look:** the outside service that this step calls.
- **Could also be:** the internet connection of the load machine, a limit for the test account at that service.
- **To confirm:** the status page and usage limits of the service, and the times of its calls in the browser.

### 3.6 Only writes are slow, reads are fine
- **Minimum samples:** 20 times for at least one write call and one read call.
- **Threshold:** every measured write call with enough times is slow, no measured read call with enough times is slow, and at least
  one of those reads is fine.
- **Where to look:** what happens only when data is saved.
- **Could also be:** a slow check, mail or outside call during the save. With a single write call in the journey, it can also
  be just that one API: the two cannot be told apart, and the hint says so.
- **To confirm:** database lock waits, slow write statements, index and disk times, calls made during a save.

### 3.7 One API is slow, the others are fine
- **Minimum samples:** 20 times for the slow call and for at least one other measured call.
- **Threshold:** all slow calls belong to one API, at least one measured call is fine, and pattern 3.6 does not fit.
- **Where to look:** the code and the queries of that API.
- **Could also be:** larger answers or special test data for that call, a service that only this API uses.
- **To confirm:** server traces and slow queries for that API, answer size, the same call by hand with the same data.

### 3.8 All APIs are slow together
- **Minimum samples:** 20 times for calls of at least two different APIs.
- **Threshold:** every measured call with enough times is slow.
- **Where to look:** what all APIs share: server CPU and memory, the database, the proxy, the network.
- **Could also be:** the network of the load machine, other traffic on the same server.
- **To confirm:** CPU, memory and database load of the server in that time window, and server-side times of the same requests.

## 4. No hint

- **No pattern fits:** "No clear pattern". The report then lists the slow calls it did see, and which server data is needed.
- **Failed requests** are always listed with status, API and phase, also below hints and when no hint is allowed. This list covers
  every phase and the setup calls too.
- **Too few samples:** the pattern is listed as "not enough data", with the reason. It is never reported as "no problem".

## 5. Expected results of the fault runs

On a small local test shop, whose journey opens a list, saves an item, loads the list again and searches for the item.
A result is **correct** when the first hint is the expected one and every further hint is in the column "Further hints". A missing or
different first hint, or any other further hint, is wrong. Any hint in a run without a fault is wrong.

| Nr | Run | Said first | First hint | Further hints that are also true | Failed requests listed |
|---|---|---|---|---|---|
| 1 | No fault | - | none ("No clear pattern") | none | none |
| 2 | One slow API: the search | - | 3.7, for the search call | none | none |
| 3 | All APIs slow | - | 3.8 | none | none |
| 4 | Writes wait on one lock | - | 3.6 | none | none |
| 5 | Delay grows with time | - | 3.4 | 3.8 | none |
| 6 | Small worker pool, k6 must create extra users | load not reached | 3.3 | 3.8 | timeouts possible |
| 7 | Small worker pool, k6 runs out of users | load not reached | 3.3 | 3.8 | timeouts possible |
| 8 | Every fifth answer is a 503 | - | 3.1 | none | HTTP 503 |
| 9 | Slow third party during load | - | 3.5 | none | none |
| 10 | Healthy shop, too few k6 users | load not reached | none, with the reason | none | none |
| 11 | Small worker pool, enough ready k6 users | - | 3.3 | 3.4, 3.8 | timeouts possible |
| 12 | Healthy shop with a steady answer time, k6 must create extra users | load not reached | none, with the reason | none | none |
| 13 | Slow search, and every fourth save quickly gets HTTP 500 | - | 3.7, for the search call; the save is shown as failing, not as fine | none | HTTP 500 at the save |

Slow connecting (3.2) cannot be shown on a local shop: connections on one machine open at once. Pattern 3.3 for tests by
users is not part of these runs either. Both are only covered by tests with made-up data.
