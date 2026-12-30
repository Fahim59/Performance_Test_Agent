import type { Environment } from "../schema/environment.js";

/**
 * Splits the time of each Chrome step into app API, third-party calls, and the rest ("browser and other").
 *
 * The page's Resource Timing entries give the finished fetch/XHR calls, but never a call that is still running. So
 * `splitJs` also notes the start and end of every call, without touching the call itself. The end is needed too:
 * Chrome does not list a finished fetch whose body the app never read. The splits are computed once, at
 * the end of the journey (`splits`): by then a call that outlived its step has normally finished, and its part
 * inside the step can be counted.
 */

/** sessionStorage key: calls of documents the journey has already left (a navigation clears Resource Timing). */
export const CALLS_KEY = "perf_calls";
/** Steps per output item, so an item stays below the browser tool's cut of about 1000 characters. */
export const STEPS_PER_ITEM = 5;
export const MAX_ITEM_CHARS = 950;
/** How long the end of the journey waits for calls that are still running. */
const LATE_CALL_WAIT_MS = 5000;
const DEFAULT_BUFFER = 250;
const MAX_BUFFER = 20000;

/** Hosts of the system under test: base_url and every URL in the environment's variables. All others are third party. */
export function appHosts(env: Pick<Environment, "base_url" | "variables">): string[] {
  const hosts = [env.base_url, ...Object.values(env.variables)].flatMap((v) => (/^https?:\/\//i.test(v) && URL.canParse(v) ? [new URL(v).host] : []));
  return [...new Set(hosts)];
}

/**
 * The part of the shared page script (page.ts) that notes the calls. Defines `total` and `splits`.
 *
 * A call is noted as [start, end, is app, path, method, status, state]. States: "a" answered, "b" the answer began but did
 * not end, "o" still open, "x" ended without an answer, "?" not known. Status 0: not known.
 *
 * splits(ids) returns {"splits":[[id, app_api_ms, third_party_ms, other_ms, app calls, third-party calls, then for the
 * call that ran longest inside the step: path, whole ms, is app, method, ms inside the step, carried over; then the
 * number of calls carried over], ...]}, or [id, reason] when the split is unknown.
 * Carried over: the call had already started before the step.
 * The three times never overlap and add up to the step's duration: time with an app call running is app API, also
 * when a third-party call runs at the same moment; third party is the time when only third-party calls ran.
 */
export function splitJs(hosts: string[], obsKey: string): string {
  return `const P = performance;
const HOSTS = ${JSON.stringify(hosts)}, notes = [], lost = [];
const clean = (u) => { try { const x = new URL(u && u.url || u, location.href); x.hash = ''; return /^http/.test(x.protocol) ? x.href : null; } catch (e) { return null; } };
const note = (u, m) => { const n = { url: clean(u), m: String(m || 'GET').toUpperCase().slice(0, 10), s: P.now() }; if (n.url) notes.push(n); return n; };
// Hidden: what looks like an id or random text, and what follows a word like "token" or "reset".
const odd = (x) => /[\\d@%=;]|[A-Z]{8}|[bcdfghjklmnpqrstvwxz]{7}/.test(x) || x.length > 40 || x.length >= 12 && (x.match(/[a-z][A-Z]/g) || []).length * 4 > x.length;
const mask = (p) => p.split('/').map((x, i, a) => (/^v\\d+$/i.test(x) || !odd(x) && !(x && /token|secret|passw|invit|reset|verif|activat|confirm|magic|otp|session|api-?key|share|code/i.test(a[i - 1])) && !(/[._]/.test(x) && /^(user|member|customer|account|profile)s?$/i.test(a[i - 1])) ? x : ':id')).join('/').slice(0, 60);
const born = P.now(); let loose = false;
const off = () => Date.now() - P.now();
const all = P.getEntriesByType('resource');
if (all.length >= ${DEFAULT_BUFFER}) lost.push([Math.max(...all.map((e) => e.startTime + e.duration)) + off(), Date.now()]);
let size = 2000; const grow = () => P.setResourceTimingBufferSize && P.setResourceTimingBufferSize(size); grow();
P.addEventListener && P.addEventListener('resourcetimingbufferfull', () => { if (size < ${MAX_BUFFER}) { size *= 2; grow(); } else lost.push([Date.now(), null]); });
if (G.fetch) { const f = G.fetch; G.fetch = function (...a) { const n = note(a[0], a[1] && a[1].method || a[0] && a[0].method);
  // The app gets the promise that follows this note. Handing out the original would hide failures the app ignores:
  // it would count as handled here, and the browser would not raise unhandledrejection.
  // A call that throws at once never runs: without an end it would look like one that never finished.
  let p; try { p = f.apply(this, a); } catch (e) { n.e = P.now(); throw e; }
  return p.then((r) => { n.e = P.now(); n.r = r; n.st = r && r.status; return r; }, (e) => { n.e = P.now(); n.x = 1; throw e; }); }; }
if (G.XMLHttpRequest) { const X = G.XMLHttpRequest.prototype, open = X.open, send = X.send, reqs = new WeakMap();
  X.open = function (...a) { reqs.set(this, a); return open.apply(this, a); };
  // The app may already use the object for its next call when this one ends: then the status counts that was noted when the answer began.
  X.send = function (...a) { const q = reqs.get(this), [m, u] = q || [], n = note(u, m), mine = () => reqs.get(this) === q; this.addEventListener('readystatechange', () => { if (mine() && this.readyState > 1 && this.status) n.st = this.status; }); this.addEventListener('loadend', () => { n.e ??= P.now(); if (mine()) n.st = this.status; if (!n.st) n.x = 1; }, { once: true }); try { return send.apply(this, a); } catch (e) { n.e = P.now(); throw e; } }; }
const read = () => { const o = off(), listed = new Set();
  const es = P.getEntriesByType('resource').filter((e) => e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest');
  const call = (url, s, e, m, st, how) => { const u = new URL(url); return [Math.round(s + o), e === null ? null : Math.round(e + o), HOSTS.includes(u.host) ? 1 : 0, mask(u.pathname), m, st || 0, how || (st ? 'a' : '?')]; };
  // Chrome's list has no method: it is known only for calls noted here, so not for calls made before this script.
  // Several calls to one address at the same moment: the one that ended, with this status, comes first.
  const calls = es.map((e) => { const fits = (n) => !listed.has(n) && n.url === clean(e.name) && n.s <= e.startTime + 5, n = notes.findLast((n) => fits(n) && n.e !== undefined && (!e.responseStatus || n.st === e.responseStatus)) || notes.findLast(fits); if (n) listed.add(n); else if (e.startTime > born) loose = true;
    return call(e.name, e.startTime, e.startTime + e.duration, n ? n.m : '', n && n.st || e.responseStatus, n && n.x ? 'x' : ''); });
  const pending = [];
  // Not listed: ended when the answer came, unless the app is still reading its body.
  for (const n of notes) if (!listed.has(n)) { if (n.e !== undefined && !(n.r && n.r.bodyUsed)) calls.push(call(n.url, n.s, n.e, n.m, n.st, n.x ? 'x' : '')); else pending.push(call(n.url, n.s, null, n.m, n.st, !n.st ? 'o' : lost.length ? 'a' : 'b')); }
  return { calls, pending, lost }; };
const stored = () => JSON.parse(sessionStorage.getItem('${CALLS_KEY}') || '{"calls":[],"pending":[],"lost":[]}');
const total = () => { const a = stored(), b = read(); return { calls: [...a.calls, ...b.calls], pending: [...a.pending, ...b.pending], lost: [...a.lost, ...b.lost] }; };
G.addEventListener && G.addEventListener('pagehide', () => { try { const t = total(), now = Date.now(); const end = (x) => x.map(([s, e, ...more]) => [s, e === null ? now : e, ...more]);
  sessionStorage.setItem('${CALLS_KEY}', JSON.stringify({ calls: t.calls, pending: end(t.pending), lost: end(t.lost) })); } catch (e) {} });
// What the server did while a step waited in vain from \`since\` to \`to\`: the last call, and the last other one that did not
// answer normally. A third-party call counts only when it went wrong, or when the app made none. \`blind\`: a call that was
// still open may have been missed, because the script came late or the app calls a fetch of its own.
const server = (since, to, late) => {
  const t = total(), bad = (c) => c[6] !== 'a' || c[5] >= 400;
  let cs = [...t.calls, ...t.pending.map((p) => (p[1] === null ? p : [...p.slice(0, 6), 'x']))].filter((c) => c[0] < to && (c[1] === null || c[1] > since)).sort((a, b) => a[0] - b[0]);
  if (cs.some((c) => c[2])) cs = cs.filter((c) => c[2] || bad(c) && c[6] !== '?');
  const last = cs.at(-1), other = cs.filter((c) => c !== last && bad(c)).at(-1);
  const row = (c) => [c[4], c[3], c[2], c[6], c[5], c[0] < since - 2 ? 1 : 0, c[1] !== null && to - c[1] < 500 ? 1 : 0];
  return { n: cs.length, bad: cs.filter(bad).length, blind: late || loose ? 1 : 0, calls: [last, other].filter(Boolean).map(row) }; };
// One wait for the whole journey.
let until;
const splits = async (ids) => {
const recs = JSON.parse(sessionStorage.getItem(${JSON.stringify(obsKey)}) || '[]').filter((r) => ids.includes(r.id) && r.result !== 'not_run');
// The two clocks round differently by up to 1 ms: a call that starts right after a step must not count as inside it.
const hits = (r) => ([s, e]) => s < r.ended_at_ms - 2 && (e === null || e > r.started_at_ms);
until ??= Date.now() + ${LATE_CALL_WAIT_MS};
while (Date.now() < until && total().pending.some((p) => p[1] === null && recs.some((r) => hits(r)(p)))) await new Promise((r) => setTimeout(r, 100));
const t = total();
const union = (cs, r) => { let ms = 0, to = r.started_at_ms; for (const [s, e] of [...cs].sort((a, b) => a[0] - b[0])) { const a = Math.max(s, to), b = Math.min(e, r.ended_at_ms); if (b > a) { ms += b - a; to = b; } } return ms; };
const splits = recs.map((r) => {
  if (r.duration_ms === null) return [r.id, 'range'];
  if (t.pending.some(hits(r))) return [r.id, 'pending'];
  if (t.lost.some(hits(r))) return [r.id, 'buffer'];
  if (r.nav && r.result !== 'ok') return [r.id, 'page'];
  const cs = t.calls.filter(hits(r)), app = cs.filter((c) => c[2]), a = union(app, r), any = union(cs, r);
  const x = [r.id, a, any - a, r.duration_ms - any, app.length, cs.length - app.length];
  if (!cs.length) return x;
  const inside = (c) => Math.min(c[1], r.ended_at_ms) - Math.max(c[0], r.started_at_ms), carried = (c) => (c[0] < r.started_at_ms - 2 ? 1 : 0);
  const m = cs.reduce((p, c) => (inside(c) > inside(p) ? c : p));
  return [...x, m[3], m[1] - m[0], m[2], m[4], inside(m), carried(m), cs.filter(carried).length]; });
let out = JSON.stringify({ splits });
for (const s of splits) if (out.length > ${MAX_ITEM_CHARS} && s[6]) { s[6] = ''; out = JSON.stringify({ splits }); }
return out; };`;
}

export interface StepSplit {
  /** Never overlap; with other_ms they add up to duration_ms. */
  app_api_ms?: number;
  third_party_ms?: number;
  other_ms?: number;
  app_calls?: number;
  third_party_calls?: number;
  /** Calls that had already started before the step. Not in files recorded before this was noted. */
  carried_calls?: number;
  /**
   * The call that ran longest inside the step. `ms` is its whole time. Path without query string, ids masked. `method`
   * is "" for a call made before the script was in the page. The optional fields are not in older files, where this
   * was the call with the longest whole time.
   */
  slowest_call?: { path: string; ms: number; party: "app" | "third party"; method?: string; in_step_ms?: number; carried?: boolean } | null;
  /** Set instead of the numbers when they cannot be known. */
  split_unknown?: string;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * What is known about the server while a step waited in vain for its result, or null. Facts only, never a cause. Reads the
 * `server` of a step record (see `server` in splitJs); anything unexpected gives null, and older records have none.
 */
export function serverText(v: any): string | null {
  if (v?.why === "page") return "the page itself did not open in that time, so nothing is known about its API calls";
  if (v?.why === "frozen") return "the page stopped responding, so it is not known what the server answered";
  if (!Number.isInteger(v?.n) || !Array.isArray(v.calls)) return null;
  const { n, bad, blind } = v;
  if (!n) return blind ? "no finished API call was seen; whether one was still open is not known" : "no API call was seen in this step";
  const calls = v.calls.filter((c: any) => Array.isArray(c) && c.length >= 7);
  if (!calls.length) return null;
  const name = ([method, path, app, , , carried]: any[]) =>
    `${/^[A-Z]{1,10}$/.test(method) ? `${method} ` : ""}${/^\/[^\s?#]*$/.test(path) ? path : "(path left out)"}${app ? "" : " (third party)"}${carried ? " (begun in an earlier step)" : ""}`;
  const did = ([, , , how, status, , late]: any[]) =>
    how === "a" ? `answered with HTTP ${Number(status)}${late ? " only just before the time limit" : ""}`
    : how === "b" ? `began to answer with HTTP ${Number(status)}, but the answer never finished`
    : how === "o" ? "never finished: there was no answer when the time was over"
    : how === "x" ? "ended without an answer the page could read (connection failed, cancelled or blocked by the browser)"
    : "ended, but its status is not known";
  const [last, other] = calls;
  const hidden = ", but the page did not show the result", more = blind ? "; whether another call was still open is not known" : "";
  if (n === 1) return `${name(last)} ${did(last)}${bad ? "" : hidden}${more}`;
  if (!bad) return `all ${n} ${last[2] ? "app API" : "third-party"} calls answered without an HTTP error (the last: ${name(last)}, HTTP ${Number(last[4])})${hidden}${more}`;
  const lastBad = last[3] !== "a" || last[4] >= 400, rest = bad - (lastBad ? 1 : 0) - (other ? 1 : 0);
  return `${n} API calls ran and it is not clear which one matters: the last, ${name(last)}, ${did(last)}${other ? `; before it, ${name(other)} ${did(other)}` : ""}${rest > 0 ? `; ${count(rest, "more call")} did not answer normally` : ""}${more}`;
}

const UNKNOWN: Record<string, string> = {
  pending: "a call never finished",
  buffer: "the browser's list of calls was full",
  page: "the page did not open as expected",
  range: "the step's end is only known as a range",
};

/** Reads one output of splits(); anything else gives no entries. */
export function parseSplits(v: any): [string, StepSplit][] {
  if (!Array.isArray(v?.splits)) return [];
  return v.splits.flatMap((s: any): [string, StepSplit][] => {
    if (!Array.isArray(s) || typeof s[0] !== "string") return [];
    if (typeof s[1] === "string") return [[s[0], { split_unknown: UNKNOWN[s[1]] ?? s[1] }]];
    if (!s.slice(1, 6).every((n) => typeof n === "number") || s.length < 6) return [];
    const slowest_call = typeof s[7] === "number" ? { path: s[6] || "(path left out)", ms: s[7], party: s[8] ? ("app" as const) : ("third party" as const), ...(typeof s[10] === "number" ? { method: String(s[9] ?? ""), in_step_ms: s[10], carried: !!s[11] } : {}) } : null;
    return [[s[0], { app_api_ms: s[1], third_party_ms: s[2], other_ms: s[3], app_calls: s[4], third_party_calls: s[5], ...(typeof s[12] === "number" ? { carried_calls: s[12] } : {}), slowest_call }]];
  });
}
