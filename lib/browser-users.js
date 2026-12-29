// The k6 script of the browser users. It runs in a k6 process of its own, next to the load. The runner decides who
// starts when (PERF_BROWSER.starts); every user has one scenario, every journey is one iteration with a fresh browser.
// Everything written here is read by the runner from the log, so it must pass `hide` first.
import { browser } from 'k6/browser';
import exec from 'k6/execution';
import http from 'k6/http';
import { setTimeout, clearTimeout } from 'k6/timers';
import { cleanOutput, isGone, redactor, runJourney, secretValues, signIn, signedInJs, within } from './browser-core.js';

const CFG = JSON.parse(__ENV.PERF_BROWSER || '{"starts":[],"env":[],"secret_env":[]}');
const ENV = Object.fromEntries(CFG.env.map((k) => [k, __ENV[k] || '']));
const timers = { set: (f, ms) => setTimeout(f, ms), clear: (id) => clearTimeout(id) };
const emit = (e) => console.log(`PERF_BROWSER ${JSON.stringify(e)}`);
/** A journey that ended this much after the user's next start was due makes the user skip that start. */
const GRACE_MS = 2000;

/** A new sign-in after this time, so that an expired session is not taken for a failure of the app. */
const SESSION_MS = 10 * 60 * 1000;

export function browserOptions() {
  const users = [...new Set(CFG.starts.map((s) => s.user))];
  const one = (u) => ({ executor: 'per-vu-iterations', vus: 1, iterations: CFG.starts.filter((s) => s.user === u).length, maxDuration: `${CFG.max_s}s`, gracefulStop: '0s', exec: 'user', options: { browser: { type: 'chromium' } } });
  return { scenarios: Object.fromEntries(users.map((u) => [`user_${u}`, one(u)])), summaryTrendStats: ['med', 'max', 'count'] };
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

export function browserUser(login, plan) {
  let session = null; // kept for the user's journeys, renewed when it gets old
  let signedInAt = 0;
  let freeAt = 0;
  return async function user() {
    const n = Number(exec.scenario.name.replace('user_', ''));
    const me = CFG.starts.filter((s) => s.user === n)[exec.scenario.iterationInTest];
    if (!me) return;
    const due = new Date(exec.scenario.startTime).getTime() + me.at_s * 1000;
    if (freeAt > due + GRACE_MS) return emit({ ev: 'skip', id: me.id, user: n });
    if (due > Date.now()) await new Promise((r) => timers.set(r, due - Date.now()));
    emit({ ev: 'start', id: me.id, user: n });
    let end = { error: null }, screenshot = null, ctx = null, page = null;
    try {
      if (!session || Date.now() - signedInAt > SESSION_MS) {
        const s = signIn(login, send, ENV);
        if (!s.ok) {
          emit({ ev: 'end', id: me.id, error: `tooling: ${s.error}` });
          if (s.refused) {
            emit({ ev: 'refused', status: s.status });
            exec.test.abort('browser sign-in refused');
          }
          return;
        }
        session = s.state;
        signedInAt = Date.now();
        learn(session);
      }
      ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
      await ctx.addInitScript(signedInJs(ENV.BASE_URL, session));
      const cookies = Object.entries(session.cookies || {}).map(([name, value]) => ({ name, value, url: ENV.BASE_URL }));
      if (cookies.length) await ctx.addCookies(cookies);
      page = await ctx.newPage();
      // A fresh Chrome first looks for a proxy, which takes up to 1 s on Windows. No customer waits for that in an open
      // browser, so it happens here, with an address that never exists, and not in the first measured step.
      await within(page.evaluate("async () => { try { await fetch('http://perf-warmup.invalid/', { mode: 'no-cors' }); } catch (e) { /* expected */ } }"), 5000, timers).catch(() => {});
      const shot = async () => {
        try {
          // A picture cannot be cleaned: none is taken when the page shows a secret.
          const seen = await within(page.evaluate(`() => document.body.innerText + ' ' + [...document.querySelectorAll('input:not([type=password]),textarea')].map((e) => e.value).join(' ')`), 3000, timers);
          if (hide(seen) !== seen) return;
          const path = `${CFG.shots}/${me.id}.png`;
          await within(page.screenshot({ path }), 10000, timers);
          screenshot = path;
        } catch (e) { /* no picture; the step record says what went wrong */ }
      };
      end = await runJourney({ page, plan, shot, timers, connected: () => browser.isConnected(), say: (out) => emit({ ev: 'out', id: me.id, out: cleanOutput(out, hide) }) });
    } catch (e) {
      const why = String((e && e.message) || e);
      const alive = (() => { try { return browser.isConnected(); } catch (x) { return false; } })();
      end = !isGone(why, alive) ? { error: `tooling: ${why}` } : { error: `tooling: the browser closed or crashed (${why})`, browser_gone: true };
    } finally {
      // Closing the page sends its web vitals; closing the context ends whatever still hangs.
      if (page) await within(page.close(), 3000, timers).catch(() => {});
      if (ctx) await within(ctx.close(), 5000, timers).catch(() => {});
    }
    freeAt = Date.now();
    emit({ ev: 'end', id: me.id, error: end.error ? hide(end.error).slice(0, 300) : null, browser_gone: !!end.browser_gone, screenshot });
  };
}

/** Only the page-load vitals, without addresses. This process writes no raw metrics: they contain full addresses. */
export function handleSummary(data) {
  const out = {};
  for (const [k, m] of Object.entries(data.metrics)) if (/^browser_web_vital_(lcp|ttfb|fcp)$/.test(k) && m.values.count) out[k.slice(18)] = { med_ms: Math.round(m.values.med), max_ms: Math.round(m.values.max), count: m.values.count };
  return { [CFG.summary]: JSON.stringify(out) };
}
