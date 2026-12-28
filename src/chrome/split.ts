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
const note = (u) => { const n = { url: clean(u), s: P.now() }; if (n.url) notes.push(n); return n; };
const mask = (p) => p.split('/').map((x) => (/^v\\d+$/i.test(x) || !/[\\d@%=;]/.test(x) && x.length <= 40 ? x : ':id')).join('/').slice(0, 60);
const off = () => Date.now() - P.now();
const all = P.getEntriesByType('resource');
if (all.length >= ${DEFAULT_BUFFER}) lost.push([Math.max(...all.map((e) => e.startTime + e.duration)) + off(), Date.now()]);
let size = 2000; const grow = () => P.setResourceTimingBufferSize && P.setResourceTimingBufferSize(size); grow();
P.addEventListener && P.addEventListener('resourcetimingbufferfull', () => { if (size < ${MAX_BUFFER}) { size *= 2; grow(); } else lost.push([Date.now(), null]); });
if (G.fetch) { const f = G.fetch; G.fetch = function (...a) { const n = note(a[0]), p = f.apply(this, a); p.then((r) => { n.e = P.now(); n.r = r; }, () => { n.e = P.now(); }); return p; }; }
if (G.XMLHttpRequest) { const X = G.XMLHttpRequest.prototype, open = X.open, send = X.send, urls = new WeakMap();
  X.open = function (...a) { urls.set(this, a[1]); return open.apply(this, a); };
  X.send = function (...a) { const n = note(urls.get(this)); this.addEventListener('loadend', () => { n.e = P.now(); }); return send.apply(this, a); }; }
const read = () => { const o = off(), listed = new Set();
  const es = P.getEntriesByType('resource').filter((e) => e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest');
  const call = (url, s, e) => { const u = new URL(url); return [Math.round(s + o), Math.round(e + o), HOSTS.includes(u.host) ? 1 : 0, mask(u.pathname)]; };
  const calls = es.map((e) => call(e.name, e.startTime, e.startTime + e.duration));
  for (const e of es) { const n = notes.findLast((n) => !listed.has(n) && n.url === clean(e.name) && n.s <= e.startTime + 5); if (n) listed.add(n); }
  const pending = [];
  // Not listed: ended when the answer came, unless the app is still reading its body.
  for (const n of notes) if (!listed.has(n)) { if (n.e !== undefined && !(n.r && n.r.bodyUsed)) calls.push(call(n.url, n.s, n.e)); else pending.push([Math.round(n.s + o), null]); }
  return { calls, pending, lost }; };
const stored = () => JSON.parse(sessionStorage.getItem('${CALLS_KEY}') || '{"calls":[],"pending":[],"lost":[]}');
const total = () => { const a = stored(), b = read(); return { calls: [...a.calls, ...b.calls], pending: [...a.pending, ...b.pending], lost: [...a.lost, ...b.lost] }; };
G.addEventListener && G.addEventListener('pagehide', () => { try { const t = total(), now = Date.now(); const end = (x) => x.map(([s, e]) => [s, e === null ? now : e]);
  sessionStorage.setItem('${CALLS_KEY}', JSON.stringify({ calls: t.calls, pending: end(t.pending), lost: end(t.lost) })); } catch (e) {} });
G.__perfSplit = { total }; })();`;
}

/**
 * One item per STEPS_PER_ITEM steps. Each returns {"splits":[[id, app_api_ms, third_party_ms, other_ms, app calls,
 * third-party calls, slowest path, slowest ms, slowest is app], ...]}, or [id, reason] when the split is unknown.
 * The three times never overlap and add up to the step's duration: time with an app call running is app API, also
 * when a third-party call runs at the same moment; third party is the time when only third-party calls ran.
 */
export function splitsJs(ids: string[], obsKey: string): string[] {
  const groups: string[][] = [];
  for (let i = 0; i < ids.length; i += STEPS_PER_ITEM) groups.push(ids.slice(i, i + STEPS_PER_ITEM));
  return groups.map(
    (g) => `await (async () => { const D = globalThis.__perfSplit; if (!D) return JSON.stringify({ splits: [] });
const recs = JSON.parse(sessionStorage.getItem(${JSON.stringify(obsKey)}) || '[]').filter((r) => ${JSON.stringify(g)}.includes(r.id) && r.result !== 'not_run');
const hits = (r) => ([s, e]) => s < r.ended_at_ms && (e === null || e > r.started_at_ms);
D.until ??= Date.now() + ${LATE_CALL_WAIT_MS}; // one wait for the whole journey
while (Date.now() < D.until && D.total().pending.some((p) => p[1] === null && recs.some((r) => hits(r)(p)))) await new Promise((r) => setTimeout(r, 100));
const t = D.total();
const union = (cs, r) => { let ms = 0, to = r.started_at_ms; for (const [s, e] of [...cs].sort((a, b) => a[0] - b[0])) { const a = Math.max(s, to), b = Math.min(e, r.ended_at_ms); if (b > a) { ms += b - a; to = b; } } return ms; };
const splits = recs.map((r) => {
  if (t.pending.some(hits(r))) return [r.id, 'pending'];
  if (t.lost.some(hits(r))) return [r.id, 'buffer'];
  if (r.nav && r.result !== 'ok') return [r.id, 'page'];
  const cs = t.calls.filter(hits(r)), app = cs.filter((c) => c[2]), a = union(app, r), any = union(cs, r);
  const x = [r.id, a, any - a, r.duration_ms - any, app.length, cs.length - app.length];
  if (!cs.length) return x;
  const m = cs.reduce((p, c) => (c[1] - c[0] > p[1] - p[0] ? c : p)); return [...x, m[3], m[1] - m[0], m[2]]; });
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
  /** The call's whole time, also when only part of it was inside the step. Path without query string, ids masked. */
  slowest_call?: { path: string; ms: number; party: "app" | "third party" } | null;
  /** Set instead of the numbers when they cannot be known. */
  split_unknown?: string;
}

const UNKNOWN: Record<string, string> = {
  pending: "a call never finished",
  buffer: "the browser's list of calls was full",
  page: "the page did not open as expected",
};

/** Reads one output of splitsJs; anything else gives no entries. */
export function parseSplits(v: any): [string, StepSplit][] {
  if (!Array.isArray(v?.splits)) return [];
  return v.splits.flatMap((s: any): [string, StepSplit][] => {
    if (!Array.isArray(s) || typeof s[0] !== "string") return [];
    if (typeof s[1] === "string") return [[s[0], { split_unknown: UNKNOWN[s[1]] ?? s[1] }]];
    if (!s.slice(1, 6).every((n) => typeof n === "number") || s.length < 6) return [];
    const slowest_call = typeof s[7] === "number" ? { path: s[6] || "(path left out)", ms: s[7], party: s[8] ? ("app" as const) : ("third party" as const) } : null;
    return [[s[0], { app_api_ms: s[1], third_party_ms: s[2], other_ms: s[3], app_calls: s[4], third_party_calls: s[5], slowest_call }]];
  });
}
