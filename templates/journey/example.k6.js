// REFERENCE ONLY - shows the shape of a journey k6 script. Not a real journey.
// The journey-preparation agent writes journeys/<name>/k6.js in this shape.
// Load settings (rate, duration, VUs) come from the runner via perfOptions(): never set them here.
// No retries: after a failed expect, return.
import { defineJourney, perfOptions, loadCsv, pickRow } from '../../../../lib/perf.js';
export { setup, handleSummary } from '../../../../lib/perf.js';

export const options = perfOptions();

// Test data: header row + one row per user. Path is relative to this script.
const USERS = loadCsv('users', '../../data/example_search_product.csv');

export const journey = defineJourney((j) => {
  const row = pickRow(USERS, false); // true = every iteration needs its own row

  // setup: login (excluded from response-time thresholds)
  const login = j.request('POST', '/api/login', { username: row.username, password: row.password }, { step: 'login', kind: 'setup' });
  if (!j.expect('login returns 200', login.status === 200, { status: login.status })) {
    // Refused logins can lock the account: end the test. Timeouts and 5xx are load findings, so they do not stop it.
    if ([400, 401, 403, 423, 429].includes(login.status)) j.stopRun(`login refused: HTTP ${login.status}`);
    return;
  }
  const token = login.json('token');

  // measured: search
  const res = j.request('GET', `/api/products?q=${encodeURIComponent(row.search_term)}`, null, {
    step: 'search',
    kind: 'measured',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!j.expect('search returns 200', res.status === 200, { status: res.status })) return;
  const items = (res.json('items') || []);
  if (!j.expect('search has results', items.length > 0, { body: String(res.body).slice(0, 200) })) return;

  // business result: compared with the UI result during validation
  j.result({ results: items.length });
});
