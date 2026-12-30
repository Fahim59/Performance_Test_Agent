// Shared k6 helpers for every journey script.
// Journey scripts describe WHAT a user does; the runner decides HOW MUCH load (via PERF_OPTIONS).
// Rules: no retries, no sleeps-to-recover. A failed business check ends the journey as failed.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { Rate, Counter, Trend } from 'k6/metrics';
import { SharedArray } from 'k6/data';

export const businessSuccess = new Rate('business_success');
export const journeyStarted = new Counter('journey_started');
export const journeyDuration = new Trend('journey_duration', true);

export const BASE_URL = (__ENV.BASE_URL || '').replace(/\/$/, '');
export const MODE = __ENV.PERF_MODE || 'load'; // load | validate | smoke

/** Load options produced by the runner. Never hand-write scenarios in a journey script. */
export function perfOptions() {
  if (!__ENV.PERF_OPTIONS) {
    throw new Error('PERF_OPTIONS not set. Start tests with the runner: npm run perf -- run <profile>');
  }
  return JSON.parse(__ENV.PERF_OPTIONS);
}

/** Marks scenario start time (T0) so the runner can map timestamps to phases precisely. */
export function setup() {
  console.log(`PERF_T0 ${Date.now()}`);
  return {};
}

/** Write the full end-of-test summary as JSON for the runner. No console summary. */
export function handleSummary(data) {
  const out = {};
  if (__ENV.PERF_SUMMARY_FILE) out[__ENV.PERF_SUMMARY_FILE] = JSON.stringify(data, null, 2);
  return out;
}

/** Simple CSV loader (header row, comma separated, optional double quotes). Shared across VUs. */
export function loadCsv(name, path) {
  // The path is part of the key: in a mixed test two journeys may use the same name for different files.
  return new SharedArray(`${name}:${path}`, () => {
    const lines = open(path).split(/\r?\n/).filter((l) => l.trim() !== '');
    const head = splitCsv(lines[0]);
    return lines.slice(1).map((l) => {
      const cells = splitCsv(l);
      const row = {};
      head.forEach((h, i) => (row[h] = cells[i]));
      return row;
    });
  });
}

function splitCsv(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
    } else if (c === ',' && !q) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** Pick a row: unique per iteration across the whole test, or round-robin per VU. */
export function pickRow(rows, unique) {
  if (!rows.length) throw new Error('test data is empty');
  if (unique) {
    const i = exec.scenario.iterationInTest;
    if (i >= rows.length) throw new Error(`test data exhausted: need row ${i + 1}, have ${rows.length}`);
    return rows[i];
  }
  return rows[(exec.vu.idInTest + exec.vu.iterationInScenario) % rows.length];
}

/**
 * Wrap the journey body. The body receives a context `j`:
 *   j.request(method, path, body, { step, kind, headers, redirects }) -> k6 response, tagged for phase/step analysis
 *   j.expect(name, condition, evidence) -> boolean; a false value marks the journey failed
 *   j.result(obj) -> business result (logged in validate mode for API vs UI comparison)
 *   j.stopRun(reason) -> fail this journey and end the whole test (k6 exit 108), for failures that more load
 *     makes worse, such as refused logins that lock the account. Never put secrets in the reason.
 * Return early after a failed expect: there is no retry.
 */
export function defineJourney(body) {
  return function journey() {
    journeyStarted.add(1);
    const t0 = Date.now();
    let ok = true;
    let result = null;
    let stop = null;
    const failures = [];
    const j = {
      request(method, path, payload, o = {}) {
        // k6 writes the name (and as url the same) into k6.json: without the query, which can hold a token.
        const tags = { step: o.step || 'unnamed', kind: o.kind || 'measured', name: o.name || `${method} ${path.split(/[?#]/)[0]}` };
        const params = { headers: o.headers || {}, tags, timeout: o.timeout || '30s' };
        if (o.redirects !== undefined) params.redirects = o.redirects;
        const url = path.startsWith('http') ? path : `${BASE_URL}${path}`;
        const b = payload == null ? null : typeof payload === 'string' ? payload : JSON.stringify(payload);
        if (b && typeof payload !== 'string' && !params.headers['Content-Type']) params.headers['Content-Type'] = 'application/json';
        return http.request(method, url, b, params);
      },
      expect(name, condition, evidence) {
        const passed = !!condition;
        check(null, { [name]: () => passed });
        if (!passed) {
          ok = false;
          failures.push({ check: name, evidence: evidence === undefined ? null : evidence });
        }
        return passed;
      },
      result(obj) {
        result = obj;
      },
      stopRun(reason) {
        ok = false;
        stop = String(reason);
      },
    };
    try {
      body(j);
    } catch (e) {
      ok = false;
      failures.push({ check: 'exception', evidence: String(e && e.message ? e.message : e) });
    }
    journeyDuration.add(Date.now() - t0);
    businessSuccess.add(ok);
    if (MODE !== 'load' || !ok) {
      // Validation and smoke runs log every result; load runs log failures only (first 50 per VU).
      if (MODE !== 'load' || exec.vu.iterationInScenario < 50) {
        console.log(`PERF_RESULT ${JSON.stringify({ ok, result, failures, ms: Date.now() - t0 })}`);
      }
    }
    if (stop) exec.test.abort(stop);
  };
}
