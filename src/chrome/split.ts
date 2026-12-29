import type { Environment } from "../schema/environment.js";

/**
 * Splits the time of each Chrome step into app API, third-party calls, and the rest ("browser and other").
 *
 * The page's Resource Timing entries give the finished fetch/XHR calls, but never a call that is still running. So
 * `installJs` also notes the start and end of every call, without touching the call itself. The end is needed too:
 * Chrome does not list a finished fetch whose body the app never read. The splits are computed once, at
 * the end of the journey (`splitsJs`): by then a call that outlived its step has normally finished, and its part
 * inside the step can be counted.
 */

/** sessionStorage key: calls of documents the journey has already left (a navigation clears Resource Timing). */
export const CALLS_KEY = "perf_calls";
/** Steps per output item, so an item stays below the browser tool's cut of about 1000 characters. */
const STEPS_PER_ITEM = 5;
const MAX_ITEM_CHARS = 950;
/** How long the end of the journey waits for calls that are still running. */
const LATE_CALL_WAIT_MS = 5000;
const DEFAULT_BUFFER = 250;
const MAX_BUFFER = 20000;

/** Hosts of the system under test: base_url and every URL in the environment's variables. All others are third party. */
export function appHosts(env: Pick<Environment, "base_url" | "variables">): string[] {
  const hosts = [env.base_url, ...Object.values(env.variables)].flatMap((v) => (/^https?:\/\//i.test(v) && URL.canParse(v) ? [new URL(v).host] : []));
  return [...new Set(hosts)];
}

/** Run once per document, as early as possible. Defines globalThis.__perfSplit. */
export function installJs(hosts: string[]): string {
  return `(() => { const G = globalThis, P = performance; if (G.__perfSplit) return;
const HOSTS = ${JSON.stringify(hosts)}, notes = [], lost = [];
const clean = (u) => { try { const x = new URL(u && u.url || u, location.href); x.hash = ''; return /^http/.test(x.protocol) ? x.href : null; } catch (e) { return null; } };
const note = (u, m) => { const n = { url: clean(u), m: String(m || 'GET').toUpperCase().slice(0, 10), s: P.now() }; if (n.url) notes.push(n); return n; };
const mask = (p) => p.split('/').map((x) => (/^v\\d+$/i.test(x) || !/[\\d@%=;]/.test(x) && x.length <= 40 ? x : ':id')).join('/').slice(0, 60);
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
  return p.then((r) => { n.e = P.now(); n.r = r; return r; }, (e) => { n.e = P.now(); throw e; }); }; }
if (G.XMLHttpRequest) { const X = G.XMLHttpRequest.prototype, open = X.open, send = X.send, reqs = new WeakMap();
  X.open = function (...a) { reqs.set(this, a); return open.apply(this, a); };
  X.send = function (...a) { const [m, u] = reqs.get(this) || [], n = note(u, m); this.addEventListener('loadend', () => { n.e ??= P.now(); }); try { return send.apply(this, a); } catch (e) { n.e = P.now(); throw e; } }; }
const read = () => { const o = off(), listed = new Set();
  const es = P.getEntriesByType('resource').filter((e) => e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest');
  const call = (url, s, e, m) => { const u = new URL(url); return [Math.round(s + o), Math.round(e + o), HOSTS.includes(u.host) ? 1 : 0, mask(u.pathname), m]; };
  // Chrome's list has no method: it is known only for calls noted here, so not for calls made before this script.
  const calls = es.map((e) => { const n = notes.findLast((n) => !listed.has(n) && n.url === clean(e.name) && n.s <= e.startTime + 5); if (n) listed.add(n);
    return call(e.name, e.startTime, e.startTime + e.duration, n ? n.m : ''); });
  const pending = [];
  // Not listed: ended when the answer came, unless the app is still reading its body.
  for (const n of notes) if (!listed.has(n)) { if (n.e !== undefined && !(n.r && n.r.bodyUsed)) calls.push(call(n.url, n.s, n.e, n.m)); else pending.push([Math.round(n.s + o), null]); }
  return { calls, pending, lost }; };
const stored = () => JSON.parse(sessionStorage.getItem('${CALLS_KEY}') || '{"calls":[],"pending":[],"lost":[]}');
const total = () => { const a = stored(), b = read(); return { calls: [...a.calls, ...b.calls], pending: [...a.pending, ...b.pending], lost: [...a.lost, ...b.lost] }; };
G.addEventListener && G.addEventListener('pagehide', () => { try { const t = total(), now = Date.now(); const end = (x) => x.map(([s, e]) => [s, e === null ? now : e]);
  sessionStorage.setItem('${CALLS_KEY}', JSON.stringify({ calls: t.calls, pending: end(t.pending), lost: end(t.lost) })); } catch (e) {} });
G.__perfSplit = { total }; })();`;
}

/**
 * One item per STEPS_PER_ITEM steps. Each returns {"splits":[[id, app_api_ms, third_party_ms, other_ms, app calls,
 * third-party calls, then for the call that ran longest inside the step: path, whole ms, is app, method, ms inside the
 * step, carried over; then the number of calls carried over], ...]}, or [id, reason] when the split is unknown.
 * Carried over: the call had already started before the step.
 * The three times never overlap and add up to the step's duration: time with an app call running is app API, also
 * when a third-party call runs at the same moment; third party is the time when only third-party calls ran.
 */
export function splitsJs(ids: string[], obsKey: string): string[] {
  const groups: string[][] = [];
  for (let i = 0; i < ids.length; i += STEPS_PER_ITEM) groups.push(ids.slice(i, i + STEPS_PER_ITEM));
  return groups.map(
    (g) => `await (async () => { const D = globalThis.__perfSplit; if (!D) return JSON.stringify({ splits: [] });
const recs = JSON.parse(sessionStorage.getItem(${JSON.stringify(obsKey)}) || '[]').filter((r) => ${JSON.stringify(g)}.includes(r.id) && r.result !== 'not_run');
// The two clocks round differently by up to 1 ms: a call that starts right after a step must not count as inside it.
const hits = (r) => ([s, e]) => s < r.ended_at_ms - 2 && (e === null || e > r.started_at_ms);
D.until ??= Date.now() + ${LATE_CALL_WAIT_MS}; // one wait for the whole journey
while (Date.now() < D.until && D.total().pending.some((p) => p[1] === null && recs.some((r) => hits(r)(p)))) await new Promise((r) => setTimeout(r, 100));
const t = D.total();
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
return out; })()`,
  );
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

const UNKNOWN: Record<string, string> = {
  pending: "a call never finished",
  buffer: "the browser's list of calls was full",
  page: "the page did not open as expected",
  range: "the step's end is only known as a range",
};

/** Reads one output of splitsJs; anything else gives no entries. */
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
