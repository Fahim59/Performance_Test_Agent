// Does the plans of the test "form controls in a real k6 browser", each in a new tab, and logs the step records.
import { browser } from 'k6/browser';
import { setTimeout, clearTimeout } from 'k6/timers';
import { runJourney } from '../../lib/browser-core.js';

export const options = { scenarios: { controls: { executor: 'shared-iterations', vus: 1, iterations: 1, options: { browser: { type: 'chromium' } } } } };
const plans = JSON.parse(open(__ENV.PLANS));
const timers = { set: (f, ms) => setTimeout(f, ms), clear: (id) => clearTimeout(id) };

export default async function () {
  const ctx = await browser.newContext();
  for (const plan of plans) {
    const page = await ctx.newPage();
    const end = await runJourney({ page, plan, timers, shot: async () => {}, connected: () => browser.isConnected(), say: (out) => out.startsWith('{') && console.log(`RECORD ${out}`) });
    if (end.error) console.log(`RECORD ${JSON.stringify({ id: 'browser', result: end.error })}`);
    await page.close();
  }
  await ctx.close();
}
