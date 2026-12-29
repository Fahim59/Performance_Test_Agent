// The k6 script of the browser users. It runs in a k6 process of its own, next to the load. Every user is one iteration
// with one browser: k6 closes the browser, and with it the cache, when an iteration ends. The user first does the
// steps before the one that creates data, once, then waits until the runner says who starts when, and then does each journey in a new tab.
// Everything written here is read by the runner from the log, so it must pass `hide` first.
import { browser } from 'k6/browser';
import exec from 'k6/execution';
import http from 'k6/http';
import { setTimeout, clearTimeout } from 'k6/timers';
import { TIDY_JS, cleanOutput, firstVisit, isGone, keepEvidence, redactor, runJourney, secretValues, signIn, signedInJs, within } from './browser-core.js';

const CFG = JSON.parse(__ENV.PERF_BROWSER || '{"users":0,"env":[],"secret_env":[]}');
const ENV = Object.fromEntries(CFG.env.map((k) => [k, __ENV[k] || '']));
const timers = { set: (f, ms) => setTimeout(f, ms), clear: (id) => clearTimeout(id) };
const emit = (e) => console.log(`PERF_BROWSER ${JSON.stringify(e)}`);
/** A journey that ended this much after the user's next start was due makes the user skip that start. */
const GRACE_MS = 2000;

/** A new sign-in after this time, so that an expired session is not taken for a failure of the app. */
const SESSION_MS = 10 * 60 * 1000;

const VITALS = ['lcp', 'ttfb', 'fcp'].map((k) => `browser_web_vital_${k}`);

export function browserOptions() {
  const users = Array.from({ length: CFG.users }, (_, i) => i + 1);
  const one = { executor: 'per-vu-iterations', vus: 1, iterations: 1, maxDuration: `${CFG.max_s}s`, gracefulStop: '0s', exec: 'user', options: { browser: { type: 'chromium' } } };
  // The rules are always true: k6 reports the values of a tag only when a rule names it.
  const thresholds = Object.fromEntries(VITALS.map((v) => [`${v}{visit:return}`, ['max>=0']]));
  return { scenarios: Object.fromEntries(users.map((u) => [`user_${u}`, one])), thresholds, summaryTrendStats: ['med', 'max', 'count'] };
}

// Every secret this process learns. The runner gets them too, through the pipe and into its memory only: it cleans what
// k6 itself logs. It never writes these lines anywhere.
const secrets = CFG.secret_env.map((k) => __ENV[k] || '').filter((v) => v);
let hide = redactor(secrets);
function learn(v) {
  const fresh = secretValues(v).filter((s) => !secrets.includes(s));
  if (!fresh.length) return;
  secrets.push(...fresh);
  hide = redactor(secrets);
  console.log(`PERF_SECRET ${JSON.stringify(fresh)}`);
}

const send = (method, url, body, headers) => {
  const json = body !== undefined && body !== null && typeof body !== 'string';
  const r = http.request(method, url, json ? JSON.stringify(body) : body || null, { timeout: '30s', headers: { ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers } });
  let parsed = null;
  try { parsed = r.json(); } catch (e) { /* no JSON answer */ }
  const cookies = Object.fromEntries(Object.entries(r.cookies || {}).map(([k, v]) => [k, v[0].value]));
  learn(parsed);
  learn(cookies);
  return { status: r.status, json: parsed, cookies };
};

/** Ask the runner until it has this answer: `visit` (it is this user's turn) or `go` (who starts when). */
async function told(user, what) {
  for (;;) {
    const r = http.get(`${CFG.gate}/${user}`, { timeout: '5s' });
    const v = r.status === 200 ? r.json(what) : null;
    if (v) return v;
    await new Promise((done) => timers.set(done, 500));
  }
}

const connected = () => { try { return browser.isConnected(); } catch (e) { return false; } };
const failure = (e) => {
  const why = String((e && e.message) || e);
  return !isGone(why, connected()) ? { error: `tooling: ${why}` } : { error: `tooling: the browser closed or crashed (${why})`, browser_gone: true };
};
/** Keeps the evidence of one journey or first visit, once: the first failure is the one that matters. */
const evidenceOf = (id) => {
  const e = { taken: false, screenshot: null };
  e.keep = async (page, opening) => {
    if (e.taken || !page) return;
    e.taken = true;
    const path = `${CFG.shots}/${id}.png`;
    if (await keepEvidence({ page, opening, hide, timers, text: (text) => emit({ ev: 'page', id, text }), picture: () => page.screenshot({ path }) })) e.screenshot = path;
  };
  return e;
};
const short = (error) => (error ? hide(error).slice(0, 300) : null);

export function browserUser(login, plan) {
  return async function user() {
    const n = Number(exec.scenario.name.replace('user_', ''));
    let ctx = null, session = null, signedInAt = 0, signIns = 0;

    /** Sign in when there is no session or an old one. Returns null, or why it did not work. */
    const signInIfNeeded = async () => {
      if (session && Date.now() - signedInAt <= SESSION_MS) return null;
      const s = signIn(login, send, ENV);
      if (!s.ok) return s;
      session = s.state;
      signedInAt = Date.now();
      learn(session);
      await ctx.addInitScript(signedInJs(ENV.BASE_URL, session, ++signIns));
      return null;
    };
    const refused = (s) => {
      if (!s.refused) return;
      emit({ ev: 'refused', status: s.status });
      exec.test.abort('browser sign-in refused');
    };
    /** A new tab with the sign-in and nothing else of the journey before; what the browser has downloaded stays. */
    const newPage = async () => {
      await ctx.clearCookies();
      const cookies = Object.entries(session.cookies || {}).map(([name, value]) => ({ name, value, url: ENV.BASE_URL }));
      if (cookies.length) await ctx.addCookies(cookies);
      return ctx.newPage();
    };
    // Closing the page sends its web vitals.
    const close = async (page) => { if (page) await within(page.close(), 3000, timers).catch(() => {}); };

    const visit = async () => {
      let page = null, end;
      const evidence = evidenceOf(`first-visit-${n}`);
      exec.vu.metrics.tags.visit = 'first';
      try {
        ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
        const s = await signInIfNeeded();
        if (s) {
          emit({ ev: 'visit', user: n, error: `tooling: ${s.error}` });
          refused(s);
          return false;
        }
        page = await newPage();
        // A fresh Chrome first looks for a proxy, which takes up to 1 s on Windows. That is not the site's time, so it
        // happens here, with an address that never exists.
        await within(page.evaluate("async () => { try { await fetch('http://perf-warmup.invalid/', { mode: 'no-cors' }); } catch (e) { /* expected */ } }"), 5000, timers).catch(() => {});
        // A page that never stops loading must not hold up the test.
        const idle = () => within(page.waitForLoadState('networkidle', { timeout: 15000 }), 16000, timers).catch(() => {});
        end = await firstVisit({ page, plan, idle, connected, timers, shot: (id, opening) => evidence.keep(page, opening) });
      } catch (e) {
        end = failure(e);
      }
      if (end.error) await evidence.keep(page);
      await close(page);
      emit({ ev: 'visit', user: n, ...end, error: short(end.error) });
      return !end.error;
    };

    const journey = async (me) => {
      let end = { error: null }, page = null, kb = null;
      const evidence = evidenceOf(me.id);
      try {
        const s = await signInIfNeeded();
        if (s) {
          emit({ ev: 'end', id: me.id, error: `tooling: ${s.error}` });
          return refused(s);
        }
        page = await newPage();
        end = await runJourney({ page, plan, shot: (id, opening) => evidence.keep(page, opening), timers, connected, say: (out) => emit({ ev: 'out', id: me.id, out: cleanOutput(out, hide) }) });
        kb = await within(page.evaluate(`async () => (${TIDY_JS})`), 3000, timers).catch(() => null);
      } catch (e) {
        end = failure(e);
      }
      if (end.error) await evidence.keep(page);
      await close(page);
      emit({ ev: 'end', id: me.id, error: short(end.error), browser_gone: !!end.browser_gone, screenshot: evidence.screenshot, kb });
    };

    await told(n, 'visit');
    // Without its first visit this user would be a first-time visitor, so it does no journey.
    if (!(await visit())) return;
    const go = await told(n, 'go');
    exec.vu.metrics.tags.visit = 'return';
    let freeAt = 0;
    for (const me of go.starts.filter((s) => s.user === n)) {
      const due = go.t0_ms + me.at_s * 1000;
      if (freeAt > due + GRACE_MS) { emit({ ev: 'skip', id: me.id, user: n }); continue; }
      if (due > Date.now()) await new Promise((r) => timers.set(r, due - Date.now()));
      emit({ ev: 'start', id: me.id, user: n });
      await journey(me);
      freeAt = Date.now();
    }
    await within(ctx.close(), 5000, timers).catch(() => {});
  };
}

/** Only the page-load vitals of the journeys, without addresses. This process writes no raw metrics: they contain full addresses. */
export function handleSummary(data) {
  const out = {};
  for (const v of VITALS) {
    const m = data.metrics[`${v}{visit:return}`];
    if (m && m.values.count) out[v.slice(18)] = { med_ms: Math.round(m.values.med), max_ms: Math.round(m.values.max), count: m.values.count };
  }
  return { [CFG.summary]: JSON.stringify(out) };
}
