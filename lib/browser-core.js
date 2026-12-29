// Browser users during load: everything that needs no k6 module, so the tests can run it. lib/browser-users.js connects
// it to k6. The steps are the saved plan (chrome-plan.json); nothing here knows a site or a journey.

/** A page may answer this much later than a step's own limit before it counts as frozen. */
export const GUARD_MS = 15000;
/** An answer to a refused sign-in: repeating it can lock the account. */
export const REFUSED = [401, 403, 423, 429];
const HIDDEN = '[secret]';

// ---------------------------------------------------------------------------------------------- secrets

/**
 * What must stay hidden of a signed-in state: every value, also inside JSON, that can be a token. Names, addresses and
 * flags of the user ("Ann Lee", "a@b.c", "true") are not: the page shows them, and hiding them would hide the evidence.
 */
function tokensIn(state) {
  const out = [];
  const walk = (x) => {
    if (x && typeof x === 'object') return Object.keys(x).forEach((k) => walk(x[k]));
    if (typeof x !== 'string') return;
    let inner = null;
    try { inner = JSON.parse(x); } catch (e) { /* plain text */ }
    if (inner && typeof inner === 'object') return walk(inner);
    if (/\s/.test(x)) out.push(...x.split(/\s+/).filter((p) => p.length >= 16));
    else if (x.length >= 8 && !/@|^https?:/i.test(x)) out.push(x);
  };
  walk(state);
  return out;
}

/** Replaces the passwords, the tokens of the sign-in and anything shaped like a token in a text. */
export function redactor(passwords, state) {
  const known = new Set();
  for (const t of [...passwords.filter((p) => p), ...tokensIn(state)]) for (const f of [t, JSON.stringify(t).slice(1, -1), encodeURIComponent(t)]) known.add(f);
  const all = [...known].sort((a, b) => b.length - a.length);
  const hide = (text) => {
    let s = String(text);
    for (const k of all) s = s.split(k).join(HIDDEN);
    return s.replace(/\beyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, HIDDEN).replace(/\bBearer\s+[^\s"'\\]+/gi, `Bearer ${HIDDEN}`);
  };
  hide.found = (text) => all.some((k) => String(text).includes(k));
  return hide;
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
    return { ok: true, state };
  } catch (e) {
    if (failed === null) return { ok: false, refused: false, error: `sign-in did not work: browser-login.js stopped with ${(e && e.name) || 'an error'}` };
    const refused = REFUSED.includes(failed);
    return { ok: false, refused, status: failed, error: `sign-in ${refused ? 'was refused' : 'did not work'}: ${failed ? `HTTP ${failed}` : 'no answer'}` };
  }
}

/** Puts the sign-in into the site's own storage before its scripts run. Never into a frame of another site. */
export function signedInJs(baseUrl, state) {
  const origin = (baseUrl.match(/^https?:\/\/[^/?#]+/i) || [''])[0].toLowerCase().replace(/^(http:\/\/.*):80$|^(https:\/\/.*):443$/, '$1$2');
  return `(() => { if (location.origin !== ${JSON.stringify(origin)}) return;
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
export const isGone = (why, connected) => !connected || /crash|(read|write) tcp|wsarecv|wsasend|broken pipe/i.test(why);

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
  const gone = (why) => ({ error: `tooling: the browser closed or crashed (${why.slice(0, 160)})`, browser_gone: true });
  const evaluate = (code, ms) => within(page.evaluate(`async () => (${code})`), ms, timers);
  let failed = false;
  /** The page itself cannot write a record: write the one it would have written. */
  const record = (s, result, error, t0) => {
    const now = Date.now();
    failed = true;
    say(JSON.stringify({ n: s.n, id: s.id, kind: s.kind, started_at_ms: t0, ended_at_ms: now, duration_ms: now - t0, t_end_source: 'poll', result, error }));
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
        if (text(e) !== LATE && !/timed? ?out/i.test(text(e))) return { error: `tooling: ${text(e).slice(0, 200)}` };
        record(s, 'timeout', `the page did not open within ${Math.round(s.max_wait_ms / 1000)}s`, t0);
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
        try { await within(page.close(), 3000, timers); } catch (c) { if (/crash/i.test(text(c))) return gone(text(c)); }
        if (!connected()) return gone(why);
        if (!STEP.test(code) && !opensPage) return { error: null }; // every step has its record already
        record(s, 'timeout', 'the page stopped responding', t0);
        return { error: null };
      }
      // The click of a step that opens a page can take the script's page away before it answers.
      if (!(opensPage && /navigated|destroyed|context/i.test(why))) return { error: `tooling: ${why.slice(0, 200)}` };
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
    say(typeof out === 'string' ? out : JSON.stringify(out));
    let r = null;
    try { r = JSON.parse(out); } catch (e) { /* not a record */ }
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
