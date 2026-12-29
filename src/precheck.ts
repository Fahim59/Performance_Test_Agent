import { healthCheckUrl } from "./schema/environment.js";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Bundle } from "./validate.js";
import { journeysOf, observedJourney } from "./schema/profile.js";
import { loadJourneyRecord, loadChromeSteps, lintK6Script } from "./validate.js";
import { browserLoginStatus } from "./browser/login.js";
import { isK6Browser } from "./browser/pace.js";
import { k6Available } from "./run/k6.js";
import { runSmoke } from "./run/smoke.js";
import { expectedJourneys } from "./phases.js";
import { paths, readJson, sha256File, projectRoot, TOOL_ROOT } from "./util/paths.js";
import type { ValidationVerdict } from "./run/smoke.js";

export interface CheckLine {
  name: string;
  ok: boolean;
  detail: string;
}

/** Pure check: the last validation passed and the journey files still hash the same. */
export function validationStatus(
  v: ValidationVerdict | undefined,
  current: { k6: string | undefined; chrome: string | undefined },
  checkChrome: boolean,
): { ok: boolean; detail: string } {
  if (!v) return { ok: false, detail: "never validated: run journey preparation" };
  if (!v.passed) return { ok: false, detail: `last validation failed: ${v.match_notes.join("; ")}` };
  const stale = v.asset_hashes.k6 !== current.k6 || (checkChrome && v.asset_hashes.chrome !== current.chrome);
  if (stale) return { ok: false, detail: "journey files changed since validation: re-validate" };
  return { ok: true, detail: `passed ${v.checked_at}` };
}

/** validationStatus for a journey on disk. */
export function journeyValidationStatus(j: string, checkChrome = true): { ok: boolean; detail: string } {
  return validationStatus(
    readJson<ValidationVerdict>(paths.journeyValidation(j)),
    { k6: sha256File(paths.journeyK6(j)), chrome: sha256File(paths.journeyChrome(j)) },
    checkChrome,
  );
}

/** Hash per file a precheck approved, so `run` cannot start with different load, scripts or data. */
export function precheckInputs(profileFile: string, b: Bundle): Record<string, string> {
  const files = [profileFile, paths.environment(b.profile.environment)];
  for (const j of journeysOf(b.profile)) {
    files.push(paths.journeyK6(j), paths.journeyRecord(j));
    const rec = loadJourneyRecord(j);
    if (rec.ok && rec.value.test_data.file) files.push(resolve(projectRoot(), rec.value.test_data.file));
  }
  if (b.profile.browser_observation.enabled) files.push(paths.journeyChrome(observedJourney(b.profile)));
  const k6Browser = isK6Browser(b.profile);
  if (k6Browser) files.push(paths.journeyLogin(observedJourney(b.profile)));
  const hash = (f: string) => sha256File(f) ?? "missing";
  const out = Object.fromEntries(files.map((f) => [relative(projectRoot(), f).replace(/\\/g, "/"), hash(f)]));
  const lib = ["perf.js", ...(k6Browser ? ["browser-users.js", "browser-core.js"] : [])];
  return { ...out, ...Object.fromEntries(lib.map((f) => [`lib/${f}`, hash(join(TOOL_ROOT, "lib", f))])) };
}

/** Why `run` may not use this precheck, or null when every file is still the same. */
export function staleInputs(saved: unknown, now: Record<string, string>): string | null {
  if (!saved || typeof saved !== "object") return "was made by an older version of this tool and does not cover all files";
  const old = saved as Record<string, string>;
  const changed = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter((f) => old[f] !== now[f]);
  return changed.length ? `no longer matches, changed since: ${changed.join(", ")}` : null;
}

/** Pre-test checks. Any failure means: do not start k6, do not open Chrome. */
export async function precheck(b: Bundle, runId: string): Promise<CheckLine[]> {
  const out: CheckLine[] = [];
  const add = (name: string, ok: boolean, detail: string) => out.push({ name, ok, detail });

  const k6 = k6Available();
  add("k6 installed", k6.ok, k6.version ?? "k6 not found on PATH");

  const missing = b.env.required_env_vars.filter((v) => !process.env[v]);
  add("environment variables", missing.length === 0, missing.length ? `missing: ${missing.join(", ")} (set in shell or .env)` : `${b.env.required_env_vars.length} required, all set`);

  for (const h of b.env.health_check) {
    const url = healthCheckUrl(b.env, h);
    const label = h.name ? `environment reachable (${h.name})` : "environment reachable";
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(h.timeout_seconds * 1000), redirect: "follow" });
      add(label, res.status === h.expect_status, `GET ${url} -> ${res.status} (expect ${h.expect_status})`);
    } catch (e: any) {
      add(label, false, `GET ${url} failed: ${e?.cause?.code ?? e?.message ?? e}`);
    }
  }

  const journeys = journeysOf(b.profile);
  const observed = observedJourney(b.profile);
  const tag = (name: string, jn: string) => (journeys.length > 1 ? `${name} [${jn}]` : name);
  const planned = b.timeline.iterations ?? expectedJourneys(b.timeline, 0, b.timeline.total_s);

  for (const jn of journeys) {
    const rec = loadJourneyRecord(jn);
    add(tag("journey record", jn), rec.ok && !!rec.value.approval, rec.ok ? (rec.value.approval ? `approved by ${rec.value.approval.approved_by}` : "not approved by a human yet") : rec.report);

    const lint = lintK6Script(jn);
    add(tag("k6 script lint", jn), lint.length === 0, lint.length ? lint.join("; ") : paths.journeyK6(jn));

    const chrome = b.profile.browser_observation.enabled && jn === observed;
    if (chrome) {
      const cs = loadChromeSteps(jn);
      const tooMany = cs.ok && cs.value.steps.length > b.profile.browser_observation.max_steps;
      add(
        tag("chrome steps", jn),
        cs.ok && !tooMany,
        cs.ok ? (tooMany ? `${cs.value.steps.length} steps > max_steps ${b.profile.browser_observation.max_steps}` : `${cs.value.steps.length} saved steps`) : cs.report,
      );
    }

    if (chrome && isK6Browser(b.profile)) {
      const login = browserLoginStatus(jn);
      add(tag("browser sign-in", jn), login.ok, login.detail);
    }

    const vs = journeyValidationStatus(jn, chrome);
    add(tag("journey validation", jn), vs.ok, vs.detail);

    if (rec.ok && rec.value.test_data.file) {
      const f = resolve(projectRoot(), rec.value.test_data.file);
      if (!existsSync(f)) add(tag("test data", jn), false, `missing ${rec.value.test_data.file}`);
      else {
        const rows = readFileSync(f, "utf8").split(/\r?\n/).filter((l) => l.trim()).length - 1;
        const unique = rec.value.test_data.unique_per_iteration;
        if (unique && b.timeline.unit === "users" && !b.timeline.iterations) {
          add(tag("test data", jn), rows > 0, `${rows} rows; users + duration cannot predict how many unique rows are needed (k6 stops with "test data exhausted" if they run out)`);
        } else {
          const need = unique ? Math.ceil(planned * 1.1) + 5 : 1;
          add(tag("test data", jn), rows >= need, `${rows} rows, need >= ${need}${unique ? " (unique per iteration)" : ""}`);
        }
      }
    } else add(tag("test data", jn), true, "journey uses no data file");
  }

  // API smoke only if everything static passed: one iteration per journey, proves each journey works right now.
  for (const jn of journeys) {
    if (out.every((c) => c.ok)) {
      const s = await runSmoke(jn, b.env, journeys.length > 1 ? `${runId}-precheck-${jn}` : `${runId}-precheck`, "smoke");
      add(tag("api smoke (1 journey)", jn), s.ok, s.ok ? `ok in ${s.results[0]?.ms}ms` : `failed: ${JSON.stringify(s.results[0]?.failures ?? s.errors).slice(0, 300)}`);
    } else add(tag("api smoke (1 journey)", jn), false, "skipped: fix the failures above first");
  }

  return out;
}
