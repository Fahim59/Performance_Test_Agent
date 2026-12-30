// Browser users during load: everything that needs no k6 module, so the tests can run it. lib/browser-users.js connects
// it to k6. The steps are the saved plan (chrome-plan.json); nothing here knows a site or a journey.

/** A page may answer this much later than a step's own limit before it counts as frozen. */
export const GUARD_MS = 15000;
/** An answer to a refused sign-in: repeating it can lock the account. Some servers refuse a wrong password with 400. */
export const REFUSED = [400, 401, 403, 423, 429];
const HIDDEN = '[secret]';

// ---------------------------------------------------------------------------------------------- secrets

/** A cut-off part of a secret is hidden from this length on. */
const PART = 6;
const SECRET_NAME = /token|secret|passw|pwd|auth|session|jwt|cred|csrf|xsrf|cookie|^sid$|api_?key|otp|pin$/i;

/**
 * The values of a sign-in (its answers, and what the page keeps of it) that must stay hidden. Under a name like "token"
 * every value is one. Under another name it must look like one: names, e-mail addresses, numbers, dates and words of the user are shown
 * by the page, and hiding them would hide the evidence.
 */
export function secretValues(v) {
  const out = [];
  const add = (s, named) => {
    if (named ? s.length >= 4 && !/^(true|false|null|bearer|basic|token)$/i.test(s) : s.length >= PART && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(s) && !/^[\d.,:TZ+-]+$/.test(s) && (/\d/.test(s) || /[a-z][A-Z]/.test(s) || s.length >= 16)) out.push(s);
  };
  const walk = (x, named) => {
    if (x && typeof x === 'object') return Object.keys(x).forEach((k) => walk(x[k], (named && Array.isArray(x)) || SECRET_NAME.test(k)));
    if (typeof x === 'number' && named) return add(String(x), true);
    if (typeof x !== 'string') return;
    let inner = null;
    try { inner = JSON.parse(x); } catch (e) { /* plain text */ }
    if (inner && typeof inner === 'object') return walk(inner, named);
    if (/^https?:/i.test(x)) return (x.split('?')[1] || '').split(/[&#]/).forEach((p) => add(p.slice(p.indexOf('=') + 1), SECRET_NAME.test(p.split('=')[0])));
    if (/\s/.test(x)) x.split(/\s+/).forEach((p) => add(p, named));
    else add(x, named);
  };
  walk(v, false);
  return out;
}

/**
 * Hides exactly these values in a text, in every form they are written in, and every part of 6 or more characters
 * of them: a text can be cut in the middle of a token. Whatever else looks like a token is the second layer.
 */
export function redactor(values) {
  const parts = new Set(), short = new Set();
  for (const t of values) {
    if (!t) continue;
    const url = encodeURIComponent(t);
    for (const f of [t, JSON.stringify(t).slice(1, -1), url, url.toLowerCase()]) {
      if (f.length < PART) short.add(f);
      for (let i = 0; i + PART <= f.length; i++) parts.add(f.slice(i, i + PART));
    }
  }
  return (text) => {
    let s = String(text), out = '', from = 0;
    for (const k of short) s = s.split(k).join(HIDDEN);
    for (let i = 0; i + PART <= s.length; i++) {
      if (!parts.has(s.slice(i, i + PART))) continue;
      let end = i + PART;
      while (end < s.length && parts.has(s.slice(end - PART + 1, end + 1))) end++;
      out += s.slice(from, i) + HIDDEN;
      from = end;
      i = end - 1;
    }
    s = out + s.slice(from);
    return s
      .replace(/\beyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, HIDDEN)
      .replace(/\b(Bearer|Basic)\s+[^\s"'\\]+/gi, `$1 ${HIDDEN}`)
      .replace(/([?&;][\w-]*(?:token|secret|passw|key|code|auth|session)[\w-]*=)[^&\s"'\\]+/gi, `$1${HIDDEN}`)
      .replace(/\[+secret\]+/g, HIDDEN);
  };
}

const KEEP = ['id', 'kind', 'result', 't_end_source', 'no_script'];
/** Hide secrets in one output of the plan. Step ids and results stay as they are: the runner matches them. */
export function cleanOutput(out, hide) {
  let v;
  try { v = JSON.parse(out); } catch (e) { return hide(out); }
  if (!v || typeof v !== 'object') return hide(out);
  const walk = (x, key, at) => {
    if (typeof x === 'string') return KEEP.includes(key) || (key === 'splits' && at === 0) ? x : hide(x);
    if (Array.isArray(x)) return x.map((y, i) => walk(y, key, i));
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y, k)]));
    return x;
  };
  return JSON.stringify(walk(v));
}

// ---------------------------------------------------------------------------------------------- sign-in

/**
 * Run the journey's approved browser-login.js. It gets `request` and `env` only and returns what a signed-in page holds:
 * { localStorage, sessionStorage, cookies }, each an object of names and values. An error never carries an answer or a message of
 * the login file: both can contain a token.
 */
export function signIn(login, send, env) {
  let failed = null;
  const request = (method, url, body, headers) => {
    const r = send(method, url, body, headers || {});
    if (r.status < 200 || r.status >= 300) {
      failed = r.status;
      throw new Error('login');
    }
    return r;
  };
  try {
    const state = login({ request, env }) || {};
    // An answer without a token would open the site signed out, and that would look like a failure of the app.
    for (const store of ['localStorage', 'sessionStorage', 'cookies'])
      for (const [k, v] of Object.entries(state[store] || {}))
        if (v === undefined || v === null || v === '' || typeof v === 'object' || /(^|\s)(undefined|null|NaN)$/.test(String(v))) return { ok: false, refused: false, error: `sign-in did not work: the answer had no usable value for ${store}.${k}` };
    return { ok: true, state };
  } catch (e) {
    if (failed === null) return { ok: false, refused: false, error: `sign-in did not work: browser-login.js stopped with ${(e && e.name) || 'an error'}` };
    const refused = REFUSED.includes(failed);
    return { ok: false, refused, status: failed, error: `sign-in ${refused ? 'was refused' : 'did not work'}: ${failed ? `HTTP ${failed}` : 'no answer'}` };
  }
}

/** localStorage key: the site's databases, noted when a journey ends, so that the next one can remove them before the site opens them. */
const LEFT_DBS = 'perf_databases';
/** At the end of a journey. Returns how much the page downloaded, in KB, from hosts that tell it (the site itself always does). */
export const TIDY_JS = `(async () => { try { localStorage.setItem('${LEFT_DBS}', JSON.stringify((await indexedDB.databases()).map((d) => d.name))); } catch (e) { /* no storage */ }
return Math.round([...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')].reduce((a, e) => a + (e.transferSize || 0), 0) / 1024); })()`;

/**
 * Puts the sign-in into the site's own storage before its scripts run. Never into a frame of another site. A new tab is
 * a new journey: what the journey before left in the storage is removed first; the browser's cache stays. `n` counts the
 * user's sign-ins: the script of an older one stays in the browser and must do nothing any more.
 */
export function signedInJs(baseUrl, state, n = 1) {
  const origin = (baseUrl.match(/^https?:\/\/[^/?#]+/i) || [''])[0].toLowerCase().replace(/^(http:\/\/.*):80$|^(https:\/\/.*):443$/, '$1$2');
  return `(() => { if (location.origin !== ${JSON.stringify(origin)}) return;
const was = Number(sessionStorage.getItem('perf_session') || 0); if (was > ${n}) return;
if (was < ${n}) { try { for (const d of JSON.parse(localStorage.getItem('${LEFT_DBS}') || '[]')) indexedDB.deleteDatabase(d); } catch (e) { /* none */ }
localStorage.clear(); sessionStorage.clear(); sessionStorage.setItem('perf_session', '${n}'); }
const put = (store, o) => { for (const k of Object.keys(o)) if (store.getItem(k) === null) store.setItem(k, o[k]); };
put(localStorage, ${JSON.stringify(state.localStorage || {})}); put(sessionStorage, ${JSON.stringify(state.sessionStorage || {})}); })()`;
}

// ---------------------------------------------------------------------------------------------- one journey

const LATE = 'no answer in time';
/** The promise, or an error after `ms`. The timer is always cleared: k6 keeps an iteration open while one is left. */
export function within(promise, ms, timers) {
  return new Promise((done, fail) => {
    const id = timers.set(() => fail(new Error(LATE)), ms);
    promise.then((v) => { timers.clear(id); done(v); }, (e) => { timers.clear(id); fail(e); });
  });
}

const STEP = /\bstep\(\{n:(\d+),/;
const FINAL = /\.splits\(/;
const text = (e) => String((e && e.message) || e);

/** Did the browser or its tab go away? k6 can still call it connected for a moment after the connection broke. */
export const isGone = (why, connected) => !connected || /has crashed|target crashed|(read|write) tcp|wsarecv|wsasend|broken pipe/i.test(why.replace(/"[^"]*"|'[^']*'|\bhttps?:\S+/g, '')); // an address can contain any word

/**
 * Do the plan's items in order in one page and pass every output to `say`. Returns { error, browser_gone }.
 * What the site did wrong becomes the record of the step: page not opened, no answer, frozen. What the browser did wrong
 * becomes `error`; `browser_gone` marks a browser or tab that crashed or was closed, which says nothing about the site.
 */
export async function runJourney({ page, plan, say, shot, connected, timers, guardMs = GUARD_MS }) {
  const items = plan.chunks.flat();
  const stepAt = (i) => {
    for (let k = i; k < items.length; k++) {
      const m = STEP.exec(items[k].input.text || '');
      if (m) return plan.steps[Number(m[1]) - 1];
    }
    return plan.steps[plan.steps.length - 1];
  };
  const pause = (ms) => new Promise((r) => timers.set(r, ms));
  const gone = (why) => ({ error: `tooling: the browser closed or crashed (${why})`, browser_gone: true });
  const evaluate = (code, ms) => within(page.evaluate(`async () => (${code})`), ms, timers);
  let failed = false;
  /** The page itself cannot write a record: write the one it would have written. */
  const record = (s, result, error, t0, server) => {
    const now = Date.now();
    failed = true;
    say(JSON.stringify({ n: s.n, id: s.id, kind: s.kind, started_at_ms: t0, ended_at_ms: now, duration_ms: now - t0, t_end_source: 'poll', result, error, server }));
  };
  const notOpened = (s, t0) => record(s, 'failed', 'the page did not open: the connection was refused, reset or not possible', t0);
  const isError = () => String(page.url()).startsWith('chrome-error:');

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const s = stepAt(i);
    const t0 = Date.now();
    if (it.name === 'navigate') {
      try {
        // The own limit is needed: while the server does not answer, k6 does not end a page open at its timeout.
        await within(page.goto(it.input.url, { waitUntil: 'domcontentloaded', timeout: s.max_wait_ms }), s.max_wait_ms, timers);
      } catch (e) {
        if (isGone(text(e), connected())) return gone(text(e));
        if (text(e) !== LATE && !/timed? ?out/i.test(text(e))) return { error: `tooling: ${text(e)}` };
        record(s, 'timeout', `the page did not open within ${Math.round(s.max_wait_ms / 1000)}s`, t0, { why: 'page' });
        await shot(s.id, true);
        return { error: null };
      }
      // A refused or reset connection is no error for k6: it shows Chrome's own error page.
      if (isError()) { notOpened(s, t0); return { error: null }; }
      continue;
    }
    if (it.name !== 'javascript_tool') continue; // the waits are for the pauses of Claude in Chrome
    const code = it.input.text;
    const opensPage = code.includes('.navClick(');
    let out;
    try {
      out = await evaluate(code, s.max_wait_ms + guardMs);
    } catch (e) {
      const why = text(e);
      if (isGone(why, connected())) return gone(why);
      if (why === LATE) {
        // Frozen or crashed? Only closing a crashed tab says so.
        try { await within(page.close(), 3000, timers); } catch (c) { if (isGone(text(c), true)) return gone(text(c)); }
        if (!connected()) return gone(why);
        if (!items.slice(i).some((x) => STEP.test(x.input.text || ''))) return { error: null }; // every step has its record already
        record(s, 'timeout', 'the page stopped responding', t0, { why: 'frozen' });
        return { error: null };
      }
      // The click of a step that opens a page can take the script's page away before it answers.
      if (!(opensPage && /navigated|destroyed|context/i.test(why))) return { error: `tooling: ${why}` };
    }
    if (opensPage) {
      while (Date.now() - t0 < s.max_wait_ms) {
        let state = 'old';
        try { state = await evaluate(`globalThis.__perfTestObserver ? (sessionStorage.getItem('perf_click_err') || sessionStorage.getItem('perf_abort') ? 'stop' : 'old') : document.readyState`, 2000); } catch (e) { if (!connected()) return gone(text(e)); }
        if (isError()) { notOpened(s, t0); return { error: null }; }
        if (state !== 'old' && state !== 'loading') break;
        await pause(50);
      }
      continue;
    }
    if (out === undefined || out === null) continue;
    let r = null;
    try { r = JSON.parse(out); } catch (e) { /* not a record */ }
    if (r && r.result === 'timeout') {
      // Did the server answer with an error meanwhile? Then the step did not just take too long.
      try {
        const status = await evaluate(`Math.max(0, ...performance.getEntries().filter((e) => performance.timeOrigin + (e.responseEnd || 0) >= ${Number(r.started_at_ms) || 0}).map((e) => e.responseStatus || 0))`, 2000);
        if (status >= 500) out = JSON.stringify({ ...r, http_error: status });
      } catch (e) { /* not known */ }
    }
    say(typeof out === 'string' ? out : JSON.stringify(out));
    if (r && r.no_script) return { error: null };
    if (r && (r.result === 'failed' || r.result === 'timeout') && !failed) {
      failed = true;
      await shot(r.id);
      // Nothing more to do on the site; only read where the time went.
      while (i + 1 < items.length && !FINAL.test(items[i + 1].input.text || '')) i++;
    }
  }
  return { error: null };
}

// ---------------------------------------------------------------------------------------------- evidence

/** What the page shows and what its fields hold (never a password field), for the moment something failed. */
export const PAGE_TEXT_JS = `() => location.pathname + '\\n\\n' + (document.body ? document.body.innerText : '') + '\\n\\n--- fields ---\\n' + [...document.querySelectorAll('input:not([type=password]),textarea,select')].map((e) => (e.id || e.name || e.getAttribute('formcontrolname') || e.placeholder || e.tagName) + ': ' + e.value).join('\\n')`;

/**
 * The files of the page, for the moment something failed: which are still loading, and the slowest finished ones. Host and
 * path only, never the query string. Chrome lists a file only when it has ended, so an open one is a file the page names
 * that is not in that list; when it was asked for is not known, at the earliest when the page itself began to arrive.
 */
export const FILES_JS = `() => {
  const s = (ms) => (Math.max(0, ms) / 1000).toFixed(1) + ' s', now = performance.now();
  const name = (u) => { try { const x = new URL(u, location.href); return /^https?:$/.test(x.protocol) ? x.host + x.pathname : null; } catch (e) { return null; } };
  if (!/^http/.test(location.protocol)) return '--- files still loading ---\\nthe page itself: no answer yet';
  const nav = performance.getEntriesByType('navigation')[0], from = nav ? nav.responseStart : 0;
  const ended = performance.getEntriesByType('resource'), seen = new Set(ended.map((e) => e.name.split('#')[0]));
  const named = [...document.querySelectorAll('script[src],link[rel~=stylesheet][href],link[rel=modulepreload][href]')].map((e) => e.src || e.href).concat([...document.images].filter((e) => !e.complete).map((e) => e.currentSrc || e.src));
  const open = [...new Set(named.map((u) => u.split('#')[0]))].filter((u) => !seen.has(u)).map(name).filter(Boolean).map((n) => n + ': not finished, up to ' + s(now - from) + ' so far');
  if (nav && !nav.responseEnd) open.unshift(name(location.href) + ' (the page itself): not finished, ' + s(now) + ' so far');
  const done = ended.filter((e) => name(e.name)).sort((a, b) => b.duration - a.duration);
  return '--- files still loading ---\\n' + (open.slice(0, 40).join('\\n') || 'none') + '\\n\\n--- slowest finished files (' + Math.min(20, done.length) + ' of ' + done.length + ') ---\\n' + done.slice(0, 20).map((e) => name(e.name) + ': ' + s(e.duration) + ', started at ' + s(e.startTime)).join('\\n');
}`;

/**
 * Keep the page text, without secrets, and a picture of a page on which something failed. A picture cannot be cleaned, so
 * none is taken when the page shows a secret; the text says so. Never throws. Returns whether there is a picture.
 */
export async function keepEvidence({ page, hide, text, picture, timers, opening = false }) {
  let seen;
  try {
    seen = String(await within(page.evaluate(PAGE_TEXT_JS), 3000, timers));
  } catch (e) {
    // While the server has not sent anything, the tab answers nothing. Never ask it for page.url() here: k6 would wait for good.
    text(`(the page did not answer, so there is no text and no picture)${opening ? '\n\n--- files still loading ---\nthe page itself: no answer from the server yet' : ''}`);
    return false;
  }
  const clean = hide(seen), secret = clean !== seen;
  let files = '(not known: the page did not answer)';
  try { files = hide(await within(page.evaluate(FILES_JS), 3000, timers)); } catch (e) { /* said above */ }
  text(clean.slice(0, 20000) + '\n\n' + files + (secret ? '\n\n(no picture: the page showed something that must stay secret)' : ''));
  if (secret) return false;
  try { await within(picture(), 10000, timers); return true; } catch (e) { return false; }
}

// ---------------------------------------------------------------------------------------------- first visit

/** The first page of a first visit may take this long: everything is new to the browser, and it is no measured time. */
export const FIRST_PAGE_MS = 60000;
const patient = (s) => ({ ...s, max_wait_ms: Math.max(FIRST_PAGE_MS, s.max_wait_ms) });

/**
 * The steps of a first visit: those of a dry run, up to the first step that creates data (`commits`). The last item kept
 * is the step before it, so nothing that belongs to the creating step can run. When no step is marked, nobody knows which
 * one creates data: then only the start page is opened. The first page gets FIRST_PAGE_MS; the plan itself stays as it is.
 */
export function firstVisitPlan(saved) {
  const plan = { ...saved, steps: saved.steps.map((s, i) => (i ? s : patient(s))) };
  const items = saved.chunks.flat(), at = items.findIndex((x) => STEP.test(x.input.text || ''));
  if (opensPage(items[at])) items[at] = { ...items[at], input: { ...items[at].input, text: items[at].input.text.replace(/\bmax_ms:\d+/, `max_ms:${plan.steps[0].max_wait_ms}`) } };
  const stop = plan.steps.findIndex((s) => s.commits);
  if (stop > 0) {
    const last = items.findIndex((x) => { const m = STEP.exec(x.input.text || ''); return m && Number(m[1]) === plan.steps[stop - 1].n; });
    return { steps: plan.steps.slice(0, stop), chunks: [items.slice(0, last + 1)] };
  }
  const step = items.findIndex((x) => STEP.test(x.input.text || ''));
  const before = items.slice(0, step);
  return stop < 0 && opensPage(items[step]) && before.filter((x) => x.name === 'navigate').length === 1
    ? { steps: [plan.steps[0]], chunks: [items.slice(0, step + 1)] }
    : { steps: [], chunks: [items.slice(0, items.findIndex((x) => x.name === 'javascript_tool') + 1)] };
}
const opensPage = (item) => !!item && /\bnav:true\b/.test(item.input.text) && !/\bclicked:true\b/.test(item.input.text);

/**
 * A user's first visit: do these steps with an empty cache, before anything is measured, so that the journeys are those
 * of a returning customer. `idle` waits until the page has stopped downloading. Returns { error }, or the time until the
 * start page was ready (`ms`, null when no step waits for it), the time for all steps (`total_ms`), `kb`, the moment the
 * start page was ready (`ready_at_ms`), and when each step ended (`ended`).
 */
export async function firstVisit({ page, plan, idle, shot = () => {}, connected, timers, guardMs = GUARD_MS }) {
  const visit = firstVisitPlan(plan), recs = [], t0 = Date.now();
  const say = (out) => { try { recs.push(JSON.parse(out)); } catch (e) { /* not a record */ } };
  // runJourney needs a step for its time limit, also when only the start page is opened.
  const end = await runJourney({ page, plan: visit.steps.length ? visit : { ...visit, steps: [patient(plan.steps[0])] }, say, shot, connected, timers, guardMs });
  if (end.error) return { error: end.error };
  const bad = recs.find((r) => r.result !== 'ok');
  if (bad) return { error: bad.no_script ? `the test script was no longer in the page at step ${bad.no_script}` : `step ${bad.id} ${bad.result === 'timeout' ? 'did not end in time' : 'failed'}: ${bad.error}` };
  if (recs.length < visit.steps.length) return { error: `only ${recs.length} of ${visit.steps.length} steps gave a result` };
  const total_ms = Date.now() - t0;
  await idle();
  const first = visit.steps.length && opensPage(visit.chunks[0].find((x) => STEP.test(x.input.text || ''))) ? recs[0] : null;
  const range = first && first.duration_ms === null ? first.duration_range_ms : null;
  const ready_at_ms = (first ? first.ended_at_ms : recs.length ? recs[0].started_at_ms : t0 + total_ms) || t0 + total_ms;
  const ended = Object.fromEntries(recs.filter((r) => r.ended_at_ms).map((r) => [r.id, r.ended_at_ms]));
  return { error: null, ready_at_ms, ended, ms: range ? range[1] : first ? first.duration_ms : null, at_most: !!range, total_ms, kb: Number(await within(page.evaluate(`async () => (${TIDY_JS})`), 3000, timers)) };
}
