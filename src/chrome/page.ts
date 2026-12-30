import { CALLS_KEY, MAX_ITEM_CHARS, splitJs } from "./split.js";

/**
 * The shared page script: how to act, wait, time a step and record it. It is put in the page once per document, and each
 * step of the plan is then one short line that calls it. The observer retypes the whole plan for every journey, so a
 * short plan means short pauses. In the page it is ONE non-enumerable property with a name of its own; apart from the
 * noted fetch/XHR calls (split.ts) and the perf_* sessionStorage keys nothing else is changed.
 */
export const PAGE_PROPERTY = "__perfTestObserver";

/** sessionStorage keys (site origin) shared by all steps of one journey. */
export const KEY = { obs: "perf_obs", abort: "perf_abort", clickErr: "perf_click_err", clickAt: "perf_click_at", uid: "perf_uid", calls: CALLS_KEY };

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
  /** [selector of a normal select box, visible text of the option] */
  select?: [string, string];
  /** [selector of a checkbox or radio button, ticked or not] */
  check?: [string, boolean];
  /** Selector of the field in which Enter is pressed. */
  enter?: string;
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
 * The observer writes the output as it is, so tokens and passwords must go here: a JWT, and what follows a name like
 * "token". Without such a name nobody can tell a token from an order number.
 */
const NAMES = "token|secret|passw(?:or)?d|pwd|api[_-]?key|session[_-]?id";
const REDACT = String.raw`const redact = (t) => String(t).replace(/[\w.%-]+=[^;&\s]*[;&]/g, '[redacted] ').replace(/\?[^\s'"]*=[^\s'"]*/g, '?[redacted]').replace(/\beyJ[\w-]+\.[\w.-]+/g, '[redacted]').replace(/(["'][\w-]*(?:${NAMES})[\w-]*["']\s*:\s*["'])[^"']+/gi, '$1[redacted]').replace(/((?:${NAMES}|bearer)["']?\s*[:=]?\s*["']?)(?=[\w.~+/-]*\d)[\w.~+/=-]{8,}/gi, '$1[redacted]').replace(/(\bbasic\s+)(?=\S*\d)[\w+/]{16,}=*/gi, '$1[redacted]');`;
const VIS = `const vis = (el) => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);`;
/**
 * Is the page really being drawn? A tab in the background, or in a minimised or covered window, draws about one frame
 * per second. document.visibilityState alone is not enough: while the browser tool is attached to the tab, a hidden
 * page says "visible". true: two frames came quickly; false: that never happened although timers ran on time; undefined:
 * the page was too busy to tell. Runs outside the timed part of a step.
 * One missed look proves nothing: a hidden k6 Chrome that is in front now and then draws nothing for a moment (768 ms
 * measured). So it looks again for DRAWN_MS. Two frames of a background tab are about a second apart, never quick.
 * A page known not to be drawn (`dark`) is believed at once, so a journey in the background loses this time only once per page.
 * shortcut: a tab that comes to the front within DRAWN_MS after a step is not marked, unless Chrome's history shows it; note frames during the step if that matters.
 */
const DRAWN_MS = 1500;
const DRAWN = `let dark = false;
const drawn = async () => { for (let from = performance.now(), missed = false;;) { if (document.visibilityState === 'hidden') { dark = true; return false; }
const t = performance.now(), quick = () => performance.now() - t < 300;
const v = await new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(quick() || undefined))); setTimeout(() => r(quick() ? false : undefined), 200); });
if (v) { dark = false; return true; }
if (v === false) missed = true;
if (dark && missed || performance.now() - from >= ${DRAWN_MS}) { dark = missed; return missed ? false : undefined; } } };
// Was the page hidden at any time between a and b? Chrome keeps the history, so a short change is not missed.
const hiddenIn = (a, b) => { const off = Date.now() - performance.now(), es = performance.getEntriesByType('visibility-state');
return document.visibilityState === 'hidden' || es.some((e, i) => e.name === 'hidden' && e.startTime + off < b && (es[i + 1] ? es[i + 1].startTime + off : Infinity) > a + 2); };`;
/** The expected result is looked for again after this many times the cost of one look: looking takes at most 10% of the time. */
const CHECK_REST = 9;
const FALLBACK_MS = 50;
/** When the result may have been there longer than this before the script looked, the step's time is a range. */
const LATE_MS = 100;
const CLICKABLE = "button, a, [role=button], [role=option], [role=menuitem], [role=tab], [role=combobox], input[type=submit], input[type=button], label";

/**
 * Only the actions a plan uses are put into its script: the observer retypes the script for every page, so its size costs
 * time (fit.ts).
 */
const ACTIONS: Record<string, string> = {
  select: `// A normal select box, by the text a user sees. The options may still be loading: wait for the one that is needed.
const select = async ([sel, text], until) => { const want = fill(text).trim(), label = (o) => o ? o.label.trim() : '';
  for (;;) { const el = need('select box', sel);
    if (el.tagName !== 'SELECT') throw new Error(sel + ' is not a normal select box: open it with click, then click the option');
    if (el.multiple) throw new Error(sel + ' is a multi-select box, which is not supported');
    const all = [...el.options], o = all.find((x) => label(x) === want), off = el.matches(':disabled') || o && (o.disabled || o.parentElement.disabled);
    if (o && !off) {
      if (!o.selected) { el.focus(); el.selectedIndex = o.index; tell(el, 'input', 'change'); el.blur(); }
      return holds(sel, (e) => { const now = label(e.options[e.selectedIndex]); return now === want ? null : sel + ' did not keep ' + JSON.stringify(want) + ': it shows ' + JSON.stringify(now); }); }
    if (Date.now() >= until) throw new Error(off ? JSON.stringify(want) + ' cannot be chosen in ' + sel + ': it is disabled' : JSON.stringify(want) + ' is not in ' + sel + '. It has: ' + all.map(label).join(', '));
    await new Promise((r) => setTimeout(r, ${FALLBACK_MS})); } };`,
  check: `// Like a user, click only when the box is not yet as wanted.
const check = ([sel, on]) => { let el = need('checkbox or radio button', sel); if (el.tagName === 'LABEL') el = el.control;
  if (!el || el.type !== 'checkbox' && el.type !== 'radio') throw new Error(sel + ' is not a normal checkbox or radio button: use action click');
  if (el.matches(':disabled')) throw new Error(sel + ' cannot be changed: it is disabled');
  if (el.type === 'radio' && !on) throw new Error(sel + ' is a radio button, which cannot be unticked: tick another one');
  if (el.checked !== on) el.click();
  return holds(sel, (e) => e.checked === on ? null : sel + ' did not stay ' + (on ? 'ticked' : 'unticked')); };`,
  press_enter: `// Keys sent by a script do not submit a form, so do what the browser does after Enter, unless the page handled the key.
const enter = (sel) => { const el = need('field', sel), f = el.form; el.focus();
  const key = (n) => el.dispatchEvent(new KeyboardEvent(n, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true }));
  if (key('keydown') && key('keypress')) {
    if (el.tagName === 'BUTTON' || el.tagName === 'A') el.click();
    else if (el.tagName === 'INPUT' && f) { const own = [...f.elements], send = own.find((e) => e.type === 'submit');
      if (send) send.click(); else if (own.filter((e) => e.tagName === 'INPUT' && !/^(checkbox|radio|file|hidden|button|reset|range|color)$/.test(e.type)).length < 2) f.requestSubmit(); } }
  key('keyup'); };`,
};

const PAGE_JS = (hosts: string[], actions: string[]) => `(() => {
const G = globalThis;
if (G.${PAGE_PROPERTY}) return;
${splitJs(hosts, KEY.obs)}
${VIS}
${REDACT}
${DRAWN}
const fill = (t) => t.replace(/\\{\\{\\s*uid\\s*\\}\\}/g, () => sessionStorage.getItem(${q(KEY.uid)}) || '');
const visible = (c) => (!c.text || (document.body?.innerText || '').includes(fill(c.text))) && (!c.selector || vis(document.querySelector(c.selector)));
// Why nothing was found: the steps look only at the page itself, not into an iframe or a shadow root.
const missing = (msg, sel) => {
  const within = (d) => { for (const e of d.querySelectorAll('*')) { const f = e.tagName === 'IFRAME', r = f ? e.contentDocument : e.shadowRoot;
    if (r && (r.querySelector(sel) || within(r))) return f ? 'an iframe' : 'a shadow root'; } };
  const at = sel && within(document);
  return at ? sel + ' is inside ' + at + ', which is not supported' : msg + (document.querySelector('iframe') ? ' (the page has an iframe: what is inside one is not supported)' : ''); };
const need = (what, sel) => { const el = document.querySelector(sel); if (!el) throw new Error(missing(what + ' not found: ' + sel, sel)); return el; };
// With a text: an element with exactly that visible text, first among usual clickables (in selector, or buttons, links,
// options, ...), else the deepest visible element with that text (covers spans and list items used as buttons).
const click = ([sel, text]) => {
  let el;
  if (text === null) el = document.querySelector(sel);
  else { const own = (e) => vis(e) && (e.innerText || e.value || '').trim() === text;
    el = [...document.querySelectorAll(sel ?? ${q(CLICKABLE)})].find(own) || (sel ? null : [...document.querySelectorAll('body *')].filter(own).find((e) => ![...e.children].some(own))); }
  if (!el) throw new Error(missing('click target not found: ' + (text === null ? sel : JSON.stringify(text)), sel));
  if (el.type === 'file') throw new Error('file upload is not supported: ' + sel);
  el.click(); };
const tell = (el, ...names) => { for (const n of names) el.dispatchEvent(new Event(n, { bubbles: true })); };
// Says null, or why the control does not hold what the step chose. Looked at again and again: a framework may put its own
// value back a moment later, or draw a new control. When the control is gone, the page has moved on.
const holds = (sel, why) => () => { let el = document.querySelector(sel); if (el && el.tagName === 'LABEL') el = el.control; return el ? why(el) : null; };
const FORMAT = { date: 'YYYY-MM-DD', time: 'HH:MM', 'datetime-local': 'YYYY-MM-DDTHH:MM', month: 'YYYY-MM', week: 'YYYY-Www' };
// Set the value the way a framework sees user input, then leave the field: frameworks often commit on blur.
const type = ([sel, value]) => { const el = need('input', sel), v = fill(value), format = FORMAT[el.type];
  if (el.tagName === 'SELECT') throw new Error(sel + ' is a select box: use action select with the visible text of the option');
  if (el.type === 'checkbox' || el.type === 'radio') throw new Error(sel + ' is a checkbox or radio button: use action check');
  if (el.type === 'file') throw new Error('file upload is not supported: ' + sel);
  el.focus(); const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  try { Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); } catch (e) { throw new Error(sel + ' is not an input box or text area, so type cannot fill it'); }
  if (v && el.value === '') throw new Error(sel + ' did not take ' + (format ? JSON.stringify(v) + ': a ' + el.type + ' box needs ' + format : 'the value: it does not fit a box of type ' + el.type));
  tell(el, 'input', 'change'); el.blur();
  return format ? holds(sel, (e) => e.value === v ? null : sel + ' did not keep ' + JSON.stringify(v) + ': it holds ' + JSON.stringify(e.value)) : null; };
${Object.entries(ACTIONS).filter(([a]) => actions.includes(a)).map(([, code]) => code).join("\n")}
// The click, or the Enter, of a step that opens a new document; that step reads its error there.
const navClick = (c) => { const S = sessionStorage; if (S.getItem(${q(KEY.abort)})) return 'skipped'; S.setItem(${q(KEY.clickAt)}, Date.now());
  try { if (c[2]) enter(c[0]); else click(c); } catch (e) { S.setItem(${q(KEY.clickErr)}, String(e && e.message || e)); } return Date.now(); };
// One step: skip if the journey already failed, act, wait for the expected result, store the step record.
const step = async (o) => {
const S = sessionStorage;
const rec = (r) => { for (const [k, n] of [['error', 200], ['evidence', 200], ['capture', 200], ['business_result', 300]]) if (typeof r[k] === 'string') r[k] = redact(r[k]).slice(0, n);
  // The browser tool cuts an output at about 1000 characters: the page text gives way.
  while (r.server && r.evidence && JSON.stringify(r).length > ${MAX_ITEM_CHARS}) r.evidence = r.evidence.slice(0, -10);
  const a = JSON.parse(S.getItem(${q(KEY.obs)}) || '[]'); a.push(r); S.setItem(${q(KEY.obs)}, JSON.stringify(a)); return JSON.stringify(r); };
const meta = { n: o.n, id: o.id, kind: o.kind };
if (S.getItem(${q(KEY.abort)})) return rec({ ...meta, result: 'not_run' });
const drawnBefore = o.nav ? undefined : await drawn();
const t0 = o.nav ? performance.timeOrigin : Date.now();
let actionError = null, unset = null;
if (o.clicked) { actionError = S.getItem(${q(KEY.clickErr)}) || null; S.removeItem(${q(KEY.clickErr)}); }
try { if (o.click) click(o.click); if (o.type) unset = type(o.type); if (o.select) unset = await select(o.select, t0 + o.max_ms); if (o.check) unset = check(o.check); if (o.enter) enter(o.enter); } catch (e) { actionError = String(e && e.message || e); }
const ok = () => { try { return visible(o) && (!o.success || visible(o.success)) && !(unset && unset()); } catch (e) { return false; } };
let tEnd = Date.now(), byTimer = false, range = null, late = 0;
const look = performance.now(), firstCheck = !actionError && ok(), firstRest = (performance.now() - look) * ${CHECK_REST};
// Look when the page changes: Chrome slows timers to about 1 s in a hidden tab, but not this. The timer finds what is
// no page change (a stylesheet, a typed value) and ends the wait.
let found = firstCheck || !actionError && await new Promise((done) => {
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
// A page can put its own value back a moment after the change. This look is not part of the step's time.
if (unset) { if (found) await new Promise((r) => setTimeout(r, 100)); actionError = unset(); if (actionError) found = false; }
const error = actionError || (found ? null : 'expected result not visible within ' + Math.round(o.max_ms / 1000) + 's');
const r = { ...meta, started_at_ms: Math.round(t0), ended_at_ms: tEnd, ...(range ? { duration_ms: null, duration_range_ms: range, t_end_source: late ? 'late' : 'range' } : { duration_ms: tEnd - Math.round(t0), t_end_source: byTimer ? 'poll' : 'change' }),
  ...(found && !(range && !late) ? { late_ms: late } : {}), result: found ? 'ok' : (actionError ? 'failed' : 'timeout'), error, path: location.pathname.slice(0, 80) };
const text = async (f) => { try { return String(await f()); } catch (e) { return null; } };
if (o.capture && found) r.capture = await text(o.capture);
if (o.success) { r.success = found; if (found && o.success.capture) r.business_result = await text(o.success.capture); }
// From the click on, also when it opened a new page. In a new page the script comes late and cannot see an older open call.
const since = o.clicked && Number(S.getItem(${q(KEY.clickAt)})) || t0;
if (!found && !actionError) r.server = server(since, tEnd, o.nav && performance.timeOrigin >= since - 2);
if (!found) r.evidence = (document.body?.innerText || '').replace(/\\s+/g, ' ').slice(0, 300);
if (opened) r.nav = { ttfb_ms: Math.round(opened.responseStart), first_paint_ms: firstPaint, dom_ms: Math.round(opened.domContentLoadedEventEnd), load_ms: Math.round(opened.loadEventEnd) };
const drawnAfter = await drawn(), states = o.nav ? [drawnAfter] : [drawnBefore, drawnAfter];
if (hiddenIn(t0, tEnd) || states.includes(false)) r.tab_visible = false; else if (!states.includes(undefined)) r.tab_visible = true;
if (!found && !o.go_on) S.setItem(${q(KEY.abort)}, '1');
return rec(r); };
Object.defineProperty(G, ${q(PAGE_PROPERTY)}, { value: Object.freeze({ step, navClick, splits, calls: total }), configurable: true });
})();`;

/** The shared script, without what only a reader of this file needs: whole-line comments and indentation. */
export const installJs = (hosts: string[], actions: string[] = []): string =>
  PAGE_JS(hosts, actions)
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

export const navClickJs = (target: [string | null, string | null, "enter"?], id: string): string => call(`navClick(${JSON.stringify(target)})`, id);

/** The time splits of these steps. Every step is recorded by now, so a missing script only leaves the splits out. */
export const splitsJs = (ids: string[]): string => `globalThis.${PAGE_PROPERTY}?await ${PAGE_PROPERTY}.splits(${JSON.stringify(ids)}):'{"splits":[]}'`;

/** Reset the journey state and set a new {{uid}}. Runs right after opening the start URL (tab is on the site). */
export const beginJs = (runId: string, install: string): string =>
  `(() => { ${install}
const S = sessionStorage; for (const k of ${JSON.stringify(Object.values(KEY))}) S.removeItem(k); S.setItem(${q(KEY.uid)}, ${q(runId ? runId + "-" : "")} + Date.now().toString(36)); return 'journey start'; })()`;
