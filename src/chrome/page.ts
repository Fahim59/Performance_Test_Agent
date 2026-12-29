import { CALLS_KEY, splitJs } from "./split.js";

/**
 * The shared page script: how to act, wait, time a step and record it. It is put in the page once per document, and each
 * step of the plan is then one short line that calls it. The observer retypes the whole plan for every journey, so a
 * short plan means short pauses. In the page it is ONE non-enumerable property with a name of its own; apart from the
 * noted fetch/XHR calls (split.ts) and the perf_* sessionStorage keys nothing else is changed.
 */
export const PAGE_PROPERTY = "__perfTestObserver";

/** sessionStorage keys (site origin) shared by all steps of one journey. */
export const KEY = { obs: "perf_obs", abort: "perf_abort", clickErr: "perf_click_err", uid: "perf_uid", calls: CALLS_KEY };

const q = (s: string) => JSON.stringify(s);

/** What must be visible. `text` may contain {{uid}}, which is known only in the page. */
export interface PageCondition {
  text?: string;
  selector?: string;
}
/** One step, as the plan writes it into its line. `capture` is JavaScript source and is written as a function. */
export interface PageStep extends PageCondition {
  n: number;
  id: string;
  kind: string;
  /** [selector, exact visible text]; without a text the first match of the selector. */
  click?: [string | null, string | null];
  /** [selector, value] */
  type?: [string, string];
  /** This step opened a new document: its time starts when the page was opened. */
  nav?: true;
  /** The click ran in an earlier item, in the document before this one. */
  clicked?: true;
  max_ms: number;
  capture?: string;
  success?: PageCondition & { capture?: string };
  /** dry-run: go on after a failure. */
  go_on?: true;
}

/**
 * Text that leaves the page (errors, page excerpts, captures) is reduced: anything shaped like cookie or
 * query-string data (name=value; / name=value&) becomes [redacted]. The browser tool refuses to return output
 * that looks like such data, which would otherwise lose the whole observation. Step descriptions (`do`) never
 * leave the page; they stay in the plan.
 */
const REDACT = String.raw`const redact = (t) => String(t).replace(/[\w.%-]+=[^;&\s]*[;&]/g, '[redacted] ').replace(/\?[^\s'"]*=[^\s'"]*/g, '?[redacted]');`;
const VIS = `const vis = (el) => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);`;
/**
 * Is the page really being drawn? A tab in the background, or in a minimised or covered window, draws about one frame
 * per second. document.visibilityState alone is not enough: while the browser tool is attached to the tab, a hidden
 * page says "visible". true: two frames came quickly; false: none did although timers ran on time; undefined: the page
 * was too busy to tell. Runs outside the timed part of a step.
 */
const DRAWN = `const drawn = async () => { for (let i = 0; i < 3; i++) { if (document.visibilityState === 'hidden') return false; const t = performance.now();
const v = await new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(true))); setTimeout(() => r(performance.now() - t < 300 ? false : undefined), 200); });
if (v !== undefined) return v; } };
// Was the page hidden at any time between a and b? Chrome keeps the history, so a short change is not missed.
const hiddenIn = (a, b) => { const off = Date.now() - performance.now(), es = performance.getEntriesByType('visibility-state');
return document.visibilityState === 'hidden' || es.some((e, i) => e.name === 'hidden' && e.startTime + off < b && (es[i + 1] ? es[i + 1].startTime + off : Infinity) > a + 2); };`;
/** The expected result is looked for again after this many times the cost of one look: looking takes at most 10% of the time. */
const CHECK_REST = 9;
const FALLBACK_MS = 50;
/** When the result may have been there longer than this before the script looked, the step's time is a range. */
const LATE_MS = 100;
const CLICKABLE = "button, a, [role=button], [role=option], [role=menuitem], [role=tab], [role=combobox], input[type=submit], input[type=button], label";

const PAGE_JS = (hosts: string[]) => `(() => {
const G = globalThis;
if (G.${PAGE_PROPERTY}) return;
${splitJs(hosts, KEY.obs)}
${VIS}
${REDACT}
${DRAWN}
const fill = (t) => t.replace(/\\{\\{\\s*uid\\s*\\}\\}/g, () => sessionStorage.getItem(${q(KEY.uid)}) || '');
const visible = (c) => (!c.text || (document.body?.innerText || '').includes(fill(c.text))) && (!c.selector || vis(document.querySelector(c.selector)));
// With a text: an element with exactly that visible text, first among usual clickables (in selector, or buttons, links,
// options, ...), else the deepest visible element with that text (covers spans and list items used as buttons).
const click = ([sel, text]) => {
  let el;
  if (text === null) el = document.querySelector(sel);
  else { const own = (e) => vis(e) && (e.innerText || e.value || '').trim() === text;
    el = [...document.querySelectorAll(sel ?? ${q(CLICKABLE)})].find(own) || (sel ? null : [...document.querySelectorAll('body *')].filter(own).find((e) => ![...e.children].some(own))); }
  if (!el) throw new Error('click target not found: ' + (text === null ? sel : JSON.stringify(text)));
  el.click(); };
// Set the value the way a framework sees user input, then leave the field: frameworks often commit on blur.
const type = ([sel, value]) => { const el = document.querySelector(sel); if (!el) throw new Error('input not found: ' + sel);
  if (el.tagName === 'SELECT') throw new Error(sel + ' is a normal select box, which type cannot fill: use action none with capture_js, see Widget patterns in .claude/agents/journey-preparation.md');
  el.focus(); const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, fill(value));
  el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); el.blur(); };
// The click of a step that opens a new document; that step reads its error there.
const navClick = (c) => { const S = sessionStorage; if (S.getItem(${q(KEY.abort)})) return 'skipped';
  try { click(c); } catch (e) { S.setItem(${q(KEY.clickErr)}, String(e && e.message || e)); } return Date.now(); };
// One step: skip if the journey already failed, act, wait for the expected result, store the step record.
const step = async (o) => {
const S = sessionStorage;
const rec = (r) => { for (const [k, n] of [['error', 200], ['evidence', 200], ['capture', 200], ['business_result', 300]]) if (typeof r[k] === 'string') r[k] = redact(r[k]).slice(0, n);
  const a = JSON.parse(S.getItem(${q(KEY.obs)}) || '[]'); a.push(r); S.setItem(${q(KEY.obs)}, JSON.stringify(a)); return JSON.stringify(r); };
const meta = { n: o.n, id: o.id, kind: o.kind };
if (S.getItem(${q(KEY.abort)})) return rec({ ...meta, result: 'not_run' });
const drawnBefore = o.nav ? undefined : await drawn();
const t0 = o.nav ? performance.timeOrigin : Date.now();
let actionError = null;
if (o.clicked) { actionError = S.getItem(${q(KEY.clickErr)}) || null; S.removeItem(${q(KEY.clickErr)}); }
try { if (o.click) click(o.click); if (o.type) type(o.type); } catch (e) { actionError = String(e && e.message || e); }
const ok = () => { try { return visible(o) && (!o.success || visible(o.success)); } catch (e) { return false; } };
let tEnd = Date.now(), byTimer = false, range = null, late = 0;
const look = performance.now(), firstCheck = !actionError && ok(), firstRest = (performance.now() - look) * ${CHECK_REST};
// Look when the page changes: Chrome slows timers to about 1 s in a hidden tab, but not this. The timer finds what is
// no page change (a stylesheet, a typed value) and ends the wait.
const found = firstCheck || !actionError && await new Promise((done) => {
  let rest = firstRest, next = performance.now() + rest, later = 0, lastLook = Date.now();
  const end = (v) => { seen.disconnect(); clearInterval(timer); clearTimeout(later); done(v); };
  const watch = () => seen.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  // atOnce: called by the first page change since the last look, so the result was not there before. Only a result that
  // is no page change can have been: the timer finds that one, unless the script had to rest for longer than the timer.
  const check = (t, atOnce) => { if (later) { clearTimeout(later); later = 0; watch(); } const s = performance.now(); tEnd = Date.now(); if (ok()) { byTimer = t; late = atOnce && rest <= ${FALLBACK_MS} ? 0 : tEnd - lastLook; if (late > ${LATE_MS}) range = [Math.round(lastLook - t0), Math.round(tEnd - t0)]; end(true); return true; }
    lastLook = Date.now(); rest = (performance.now() - s) * ${CHECK_REST}; next = performance.now() + rest; };
  // Many changes in a row: stop watching for the rest, because Chrome's note of every change costs the page time too.
  const seen = new MutationObserver(() => { const wait = next - performance.now(); if (wait <= 0) return check(false, true); seen.disconnect(); later = setTimeout(() => check(false), wait); });
  watch();
  const timer = setInterval(() => { const over = Date.now() - t0 >= o.max_ms; if ((over || performance.now() >= next) && !check(true) && over) end(false); }, ${FALLBACK_MS});
});
// The script starts some seconds after a page opened. If the result was already visible, when it appeared is not
// known: record a range from the first moment the page could show anything to now, never one number.
const opened = o.nav && performance.getEntriesByType('navigation')[0], paints = o.nav ? performance.getEntriesByType('paint').map((e) => e.startTime) : [];
const firstPaint = Math.round(paints.length ? Math.min(...paints) : opened ? opened.responseStart : 0);
if (o.nav && firstCheck) range = [Math.min(firstPaint, tEnd - Math.round(t0)), tEnd - Math.round(t0)];
const error = actionError || (found ? null : 'expected result not visible within ' + Math.round(o.max_ms / 1000) + 's');
const r = { ...meta, started_at_ms: Math.round(t0), ended_at_ms: tEnd, ...(range ? { duration_ms: null, duration_range_ms: range, t_end_source: late ? 'late' : 'range' } : { duration_ms: tEnd - Math.round(t0), t_end_source: byTimer ? 'poll' : 'change' }),
  ...(found && !(range && !late) ? { late_ms: late } : {}), result: found ? 'ok' : (actionError ? 'failed' : 'timeout'), error, path: location.pathname.slice(0, 80) };
const text = async (f) => { try { return String(await f()); } catch (e) { return null; } };
if (o.capture && found) r.capture = await text(o.capture);
if (o.success) { r.success = found; if (found && o.success.capture) r.business_result = await text(o.success.capture); }
if (!found) r.evidence = (document.body?.innerText || '').replace(/\\s+/g, ' ').slice(0, 300);
if (opened) r.nav = { ttfb_ms: Math.round(opened.responseStart), first_paint_ms: firstPaint, dom_ms: Math.round(opened.domContentLoadedEventEnd), load_ms: Math.round(opened.loadEventEnd) };
const drawnAfter = await drawn(), states = o.nav ? [drawnAfter] : [drawnBefore, drawnAfter];
if (hiddenIn(t0, tEnd) || states.includes(false)) r.tab_visible = false; else if (!states.includes(undefined)) r.tab_visible = true;
if (!found && !o.go_on) S.setItem(${q(KEY.abort)}, '1');
return rec(r); };
Object.defineProperty(G, ${q(PAGE_PROPERTY)}, { value: Object.freeze({ step, navClick, splits, calls: total }), configurable: true });
})();`;

/** The shared script, without what only a reader of this file needs: whole-line comments and indentation. */
export const installJs = (hosts: string[]): string =>
  PAGE_JS(hosts)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("//"))
    .join("\n");

const objectJs = (o: object): string =>
  `{${Object.entries(o)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}:${k === "capture" ? `async()=>(${v})` : k === "success" ? objectJs(v) : JSON.stringify(v)}`)
    .join(",")}}`;

/**
 * A call to the shared script. Without the script in the page nothing can be done or timed: that is a problem of the
 * tool, so it is reported as one (observation.ts), and the journey stops.
 */
const call = (code: string, id: string) =>
  `globalThis.${PAGE_PROPERTY}?await ${PAGE_PROPERTY}.${code}:(sessionStorage.setItem(${q(KEY.abort)},"1"),'${JSON.stringify({ no_script: id })}')`;

/** The line of one step. With `install` the shared script comes first: the step opened a new document. */
export function stepJs(s: PageStep, install = ""): string {
  const line = call(`step(${objectJs(s)})`, s.id);
  return install ? `await (async () => { ${install}\nreturn ${line}; })()` : line;
}

export const navClickJs = (target: [string | null, string | null], id: string): string => call(`navClick(${JSON.stringify(target)})`, id);

/** The time splits of these steps. Every step is recorded by now, so a missing script only leaves the splits out. */
export const splitsJs = (ids: string[]): string => `globalThis.${PAGE_PROPERTY}?await ${PAGE_PROPERTY}.splits(${JSON.stringify(ids)}):'{"splits":[]}'`;

/** Reset the journey state and set a new {{uid}}. Runs right after opening the start URL (tab is on the site). */
export const beginJs = (runId: string, install: string): string =>
  `(() => { ${install}
const S = sessionStorage; for (const k of ${JSON.stringify(Object.values(KEY))}) S.removeItem(k); S.setItem(${q(KEY.uid)}, ${q(runId ? runId + "-" : "")} + Date.now().toString(36)); return 'journey start'; })()`;
