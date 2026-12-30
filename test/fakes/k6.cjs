// Stands in for k6 in the tests. node k6.cjs <mode> run ... --address <host:port>
const { appendFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { createServer, get } = require("node:http");
const [mode, ...args] = process.argv.slice(2);
if (mode === "env") {
  // Beside summary.json for the load, beside the script for the browser users.
  writeFileSync(join(dirname(process.env.PERF_SUMMARY_FILE ?? args.at(-1)), "child-env.json"), JSON.stringify(process.env));
  process.exit(0);
}
const out = (e) => console.log(JSON.stringify({ level: "info", source: "console", msg: typeof e === "string" ? e : `PERF_BROWSER ${JSON.stringify(e)}` }));
const [host, port] = args[args.indexOf("--address") + 1].split(":");
createServer((q, r) => { q.resume(); r.end("{}"); setTimeout(() => process.exit(105), 50); }).listen(Number(port), host, () => {
  if (mode.startsWith("load")) {
    // The run is 16 s old already, so its hold phase has reached the load.
    const t0 = Date.now() - 16000;
    const file = args.find((a) => a.startsWith("json=")).slice(5);
    const point = (t) => appendFileSync(file, JSON.stringify({ type: "Point", metric: "journey_started", data: { time: new Date(t).toISOString(), value: 1, tags: {} } }) + "\n");
    out(`PERF_T0 ${t0}`);
    for (let t = t0; t < Date.now(); t += 1000) point(t);
    setInterval(() => point(Date.now()), 1000);
    if (mode === "load") setTimeout(() => process.exit(0), 5000);
    if (mode === "load-crash") setTimeout(() => process.exit(107), 4000);
    return;
  }
  if (mode === "log-password") {
    const pw = process.env.BU_PASSWORD;
    console.log(JSON.stringify({ level: "error", msg: `login with ${pw} failed` }));
    out(`PERF_RESULT ${JSON.stringify({ ok: false, failures: [{ check: "c", evidence: pw }] })}`);
    process.exit(0);
  }
  browser(JSON.parse(process.env.PERF_BROWSER));
});

async function browser({ users, gate }) {
  // Like the real script: each user waits for its turn, opens the start page, then waits for the starts.
  const ask = (user) => new Promise((r) => get(`${gate}/${user}`, (q) => { let t = ""; q.on("data", (d) => (t += d)).on("end", () => r(JSON.parse(t))); }));
  const told = async (user, what) => { for (;;) { const v = (await ask(user))[what]; if (v) return v; await new Promise((r) => setTimeout(r, 50)); } };
  if (mode === "browser-visit-hang") return;
  if (mode === "browser-visit-crash") process.exit(2);
  const bad = mode === "browser-visit-fails" ? 2 : 0;
  for (let u = 1; u <= users; u++) {
    await told(u, "visit");
    if (u === bad) out({ ev: "page", id: `first-visit-${u}`, text: `Order form ${process.env.BU_PASSWORD}` });
    out(u === bad ? { ev: "visit", user: u, error: `the start page was not ready for ${process.env.BU_PASSWORD}` } : { ev: "visit", user: u, error: null, ms: 2000 + u, at_most: u === 1, total_ms: 9000, kb: 3000 });
  }
  const { starts } = await told(1, "go");
  const step = (id, result = "ok", more = {}) => JSON.stringify({ n: 1, id, kind: "measured", started_at_ms: Date.now(), ended_at_ms: Date.now() + 5, duration_ms: 5, t_end_source: "change", result, error: result === "ok" ? null : "expected result not visible", tab_visible: true, ...more });
  const journey = (s, ...outs) => { out({ ev: "start", id: s.id, user: s.user }); for (const o of outs) out({ ev: "out", id: s.id, out: o }); };
  const [a, b, c] = starts;
  if (mode === "browser-token") {
    const token = "opaque-tok_77-k9k9";
    out(`PERF_SECRET ${JSON.stringify([token])}`);
    console.log(JSON.stringify({ level: "warning", error: `Get "http://127.0.0.1:1/s/${token}?q=${token}": refused`, msg: "Request Failed" }));
    journey(a, step("fill", "ok", { evidence: `cut ${token.slice(0, 9)}` }));
    out({ ev: "end", id: a.id, error: `tooling: got ${token}` });
    console.log(JSON.stringify({ level: "error", msg: `boom ${token.slice(4, 14)}` }));
    process.exit(3);
  }
  journey(a, step("fill"), step("save", "ok", { success: true }));
  out({ ev: "end", id: a.id, error: null, kb: 12 });
  if (mode === "browser") {
    console.log(JSON.stringify({ level: "error", source: "browser-console-api", msg: "app says TOPSECRET-token-of-the-page" }));
    console.log(JSON.stringify({ level: "error", msg: `failed for ${process.env.BU_PASSWORD}` }));
    if (b) { journey(b, step("fill", "timeout", { max_wait_ms: 10000 })); out({ ev: "end", id: b.id, error: null }); }
    if (c) out({ ev: "skip", id: c.id, user: c.user });
    process.exit(0);
  }
  if (b) journey(b, step("fill"));
  if (mode === "browser-crash") setTimeout(() => process.exit(2), 100);
  if (mode === "browser-refused") { out({ ev: "refused", status: 401 }); setTimeout(() => process.exit(108), 100); }
  // browser-hang: runs until it is stopped
}
