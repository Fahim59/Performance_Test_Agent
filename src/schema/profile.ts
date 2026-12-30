import { z } from "zod";
import { parseDuration } from "../util/duration.js";

/** Message for a value of the wrong type. A missing value keeps the default message, which load.ts rewrites. */
const wrongType = (message: string) => ({ error: (i: { input?: unknown }) => (i.input === undefined ? undefined : message) });

/** "30s" | "2m" | 45 -> seconds (number). */
export const durationField = (label = "duration") =>
  z
    .union([z.string(), z.number()])
    .transform((v, ctx) => {
      try {
        return parseDuration(v);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} must look like 30s, 2m, 1m30s or 1h` });
        return z.NEVER;
      }
    });

const rate = (label: string) =>
  z
    .number(wrongType(`${label} must be a whole number (journeys per minute)`))
    .int(`${label} must be a whole number of journeys per minute`)
    .positive(`${label} must be > 0`);

const percent = (label: string) =>
  z.number(wrongType(`${label} must be a number between 0 and 100`)).min(0).max(100);

const users = (label: string) =>
  z
    .number(wrongType(`${label} must be a whole number (virtual users)`))
    .int(`${label} must be a whole number of virtual users`)
    .positive(`${label} must be > 0`);

const count = (label: string) =>
  z.number(wrongType(`${label} must be a whole number`)).int(`${label} must be a whole number`).positive(`${label} must be > 0`);

export type LoadMode = "rate" | "users_duration" | "shared_iterations" | "per_user_iterations";

/**
 * Load test: pick ONE way to set the load.
 *   A) journeys_per_minute + duration            -> k6 constant-arrival-rate (recommended)
 *   B) users + duration                          -> k6 constant-vus
 *   C) users + iterations (shared total)         -> k6 shared-iterations
 *   D) users + iterations_per_user               -> k6 per-vu-iterations
 */
export const LoadShape = z
  .object({
    journeys_per_minute: rate("journeys_per_minute").optional(),
    users: users("users").optional(),
    duration: durationField().optional(),
    iterations: count("iterations").optional(),
    iterations_per_user: count("iterations_per_user").optional(),
    max_duration: durationField("max_duration").optional(),
    warmup: durationField("warmup").optional(),
  })
  .strict()
  .superRefine((l, ctx) => {
    const bad = (message: string, path: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: [path] });
    const byRate = l.journeys_per_minute !== undefined;
    const byUsers = l.users !== undefined;
    if (byRate === byUsers) return bad("set exactly ONE of journeys_per_minute (rate) or users (virtual users)", byRate ? "users" : "journeys_per_minute");
    const ends = [l.duration !== undefined, l.iterations !== undefined, l.iterations_per_user !== undefined].filter(Boolean).length;
    if (byRate) {
      if (l.duration === undefined) bad("journeys_per_minute needs a duration", "duration");
      if (l.iterations !== undefined || l.iterations_per_user !== undefined) bad("iterations work only with users, not with journeys_per_minute", "iterations");
      if (l.max_duration !== undefined) bad("max_duration works only with iterations", "max_duration");
      return;
    }
    if (ends !== 1) return bad("with users, set exactly ONE of duration, iterations or iterations_per_user", "duration");
    if (l.duration === undefined && l.warmup !== undefined) bad("warmup works only with a duration, not with iterations", "warmup");
    if (l.duration !== undefined && l.max_duration !== undefined) bad("max_duration works only with iterations", "max_duration");
  })
  .transform((l) => {
    const mode: LoadMode =
      l.journeys_per_minute !== undefined ? "rate" : l.duration !== undefined ? "users_duration" : l.iterations !== undefined ? "shared_iterations" : "per_user_iterations";
    return { ...l, mode, max_duration: l.max_duration ?? (mode.endsWith("iterations") ? 600 : undefined) };
  });

export const StressShape = z
  .object({
    start_rate: rate("start_rate"),
    step_size: rate("step_size"),
    step_duration: durationField("step_duration"),
    max_rate: rate("max_rate"),
    ramp_between_steps: durationField("ramp_between_steps").default(10),
  })
  .strict()
  .refine((s) => s.max_rate >= s.start_rate, { message: "max_rate must be >= start_rate", path: ["max_rate"] });

export const SpikeShape = z
  .object({
    normal_rate: rate("normal_rate"),
    peak_rate: rate("peak_rate"),
    normal_duration: durationField("normal_duration").default(60),
    ramp_speed: durationField("ramp_speed"),
    peak_duration: durationField("peak_duration"),
    recovery_duration: durationField("recovery_duration"),
  })
  .strict()
  .refine((s) => s.peak_rate > s.normal_rate, { message: "peak_rate must be > normal_rate", path: ["peak_rate"] });

const snake = (label: string) => z.string().regex(/^[a-z0-9_]+$/, `${label} must be snake_case (a-z, 0-9, _)`);

/** Custom stages: any ramp-up / hold / ramp-down shape, like k6 `stages`. */
export const CustomShape = z
  .object({
    unit: z.enum(["journeys_per_minute", "users"]).default("journeys_per_minute"),
    start_at: z.number().int().min(0).default(0),
    stages: z
      .array(
        z
          .object({
            name: snake("stage name").optional(),
            duration: durationField("stage duration"),
            target: z.number(wrongType("target must be a whole number")).int("target must be a whole number").min(0),
          })
          .strict(),
      )
      .min(1, "add at least one stage"),
  })
  .strict()
  .superRefine((c, ctx) => {
    const names = c.stages.map((s, i) => s.name ?? `stage_${i + 1}`);
    names.forEach((n, i) => {
      if (names.indexOf(n) !== i) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `stage name "${n}" is used twice`, path: ["stages", i, "name"] });
    });
    if (Math.max(c.start_at, ...c.stages.map((s) => s.target)) <= 0)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "at least one stage needs target > 0", path: ["stages"] });
  });

/** Mixed: several journeys at the same time (k6 scenarios), each with its own rate or users. */
export const MixedShape = z
  .object({
    duration: durationField(),
    warmup: durationField("warmup").optional(),
    journeys: z
      .array(
        z
          .object({
            journey: snake("journey"),
            journeys_per_minute: rate("journeys_per_minute").optional(),
            users: users("users").optional(),
          })
          .strict()
          .refine((j) => (j.journeys_per_minute === undefined) !== (j.users === undefined), {
            message: "set exactly ONE of journeys_per_minute or users for each journey",
          }),
      )
      .min(1, "add at least one journey")
      .max(10, "at most 10 journeys in one mixed test"),
  })
  .strict()
  .superRefine((m, ctx) => {
    const names = m.journeys.map((j) => j.journey);
    names.forEach((n, i) => {
      if (names.indexOf(n) !== i) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `journey "${n}" is listed twice`, path: ["journeys", i, "journey"] });
    });
    const units = new Set(m.journeys.map((j) => (j.users !== undefined ? "users" : "rate")));
    if (units.size > 1)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "use the same unit for every journey: all journeys_per_minute, or all users", path: ["journeys"] });
  });

export const VirtualUsers = z
  .object({
    expected_journey_seconds: z.number().positive().default(5),
    max: z.number().int().positive().optional(),
  })
  .strict()
  .prefault({});

export const LoadTolerance = z
  .object({
    min_achieved_percent: percent("min_achieved_percent").default(90),
    max_dropped_percent: percent("max_dropped_percent").default(5),
  })
  .strict()
  .prefault({});

/** From these times on, a step counts as slow without load. A note in the report, never part of the verdict. */
export const SLOW_WITHOUT_LOAD = { step_seconds: 1, page_seconds: 2.5 };

export const BrowserObservation = z
  .object({
    enabled: z.boolean().default(true),
    /** Who plays the real user: Claude in Chrome (one user) or hidden browsers driven by k6 (load tests only). */
    driver: z.enum(["claude_in_chrome", "k6_browser"]).default("claude_in_chrome"),
    /** k6_browser only: users at the same time, each starting one journey per minute. */
    browser_users: z.number().int().min(1).max(5, "browser_users is capped at 5: every user is a whole Chrome on the load machine").default(3),
    observe_during: z.array(z.string()).min(1, "observe_during needs at least one phase").optional(),
    journeys_per_phase: z.number().int().min(1).max(5, "journeys_per_phase is capped at 5 to control Chrome cost").default(1),
    /** Journeys Chrome does without load, between the precheck and the run. 0 = no baseline. Default 1; k6_browser 3. */
    baseline_journeys: z.number().int().min(0).max(5, "baseline_journeys is capped at 5 to control Chrome cost").optional(),
    max_wait_for_result: durationField("max_wait_for_result")
      .refine((v) => v >= 1 && v <= 60, "max_wait_for_result must be between 1s and 60s (one in-page wait per step)")
      .default(30),
    max_steps: z.number().int().min(1).max(50).default(20),
    settle: durationField("settle").default(30),
    /** A median over this, measured without load, gets a note: a step inside a page, and a step that opens a page. */
    slow_without_load: z
      .object({ step_seconds: z.number().positive().default(SLOW_WITHOUT_LOAD.step_seconds), page_seconds: z.number().positive().default(SLOW_WITHOUT_LOAD.page_seconds) })
      .strict()
      .prefault({}),
    /** Mixed tests only: which journey Chrome follows. Default: the first journey in the list. */
    journey: z.string().optional(),
  })
  .strict()
  .transform((b) => ({ ...b, baseline_journeys: b.baseline_journeys ?? (b.driver === "k6_browser" ? 3 : 1) }))
  .prefault({});

export const Thresholds = z
  .object({
    response_time: z
      .object({
        p95_ms: z.number().positive().optional(),
        p99_ms: z.number().positive().optional(),
        avg_ms: z.number().positive().optional(),
      })
      .strict()
      .refine((r) => r.p95_ms ?? r.p99_ms ?? r.avg_ms, { message: "set at least one of p95_ms, p99_ms, avg_ms" }),
    business_success_rate_percent: percent("business_success_rate_percent"),
    http_error_rate_max_percent: percent("http_error_rate_max_percent").default(1),
    browser_journey_max_seconds: z.number().positive().optional(),
  })
  .strict();

const journeyName = z.string().regex(/^[a-z0-9_]+$/, "journey must be snake_case (a-z, 0-9, _)");

const common = {
  environment: z.string().min(1),
  virtual_users: VirtualUsers,
  load_tolerance: LoadTolerance,
  browser_observation: BrowserObservation,
  thresholds: Thresholds,
  live_summary_every: durationField("live_summary_every").default(30),
};

export const LoadProfile = z.object({ test_type: z.literal("load"), journey: journeyName, ...common, load: LoadShape }).strict();
export const StressProfile = z.object({ test_type: z.literal("stress"), journey: journeyName, ...common, stress: StressShape }).strict();
export const SpikeProfile = z.object({ test_type: z.literal("spike"), journey: journeyName, ...common, spike: SpikeShape }).strict();
export const CustomProfile = z.object({ test_type: z.literal("custom"), journey: journeyName, ...common, custom: CustomShape }).strict();
export const MixedProfile = z
  .object({ test_type: z.literal("mixed"), name: z.string().regex(/^[a-z0-9_]+$/, "name must be snake_case (a-z, 0-9, _)"), ...common, mixed: MixedShape })
  .strict();

export const Profile = z.discriminatedUnion("test_type", [LoadProfile, StressProfile, SpikeProfile, CustomProfile, MixedProfile]);

export type LoadProfile = z.infer<typeof LoadProfile>;
export type StressProfile = z.infer<typeof StressProfile>;
export type SpikeProfile = z.infer<typeof SpikeProfile>;
export type CustomProfile = z.infer<typeof CustomProfile>;
export type MixedProfile = z.infer<typeof MixedProfile>;
export type Profile = z.infer<typeof Profile>;
export type TestType = Profile["test_type"];
export const TEST_TYPES: TestType[] = ["load", "stress", "spike", "custom", "mixed"];

/** Name used for run ids and the reports/<name>/ folder: the journey, or the mix name. */
export function profileName(p: Profile): string {
  return p.test_type === "mixed" ? p.name : p.journey;
}

/** Every journey whose k6 script runs in this test. */
export function journeysOf(p: Profile): string[] {
  return p.test_type === "mixed" ? p.mixed.journeys.map((j) => j.journey) : [p.journey];
}

/** The journey Chrome follows during the run. */
export function observedJourney(p: Profile): string {
  if (p.test_type === "mixed") return p.browser_observation.journey ?? p.mixed.journeys[0].journey;
  return p.journey;
}

export const KNOWN_KEYS: string[] = [
  "test_type", "journey", "name", "environment", "virtual_users", "expected_journey_seconds", "max",
  "load_tolerance", "min_achieved_percent", "max_dropped_percent",
  "browser_observation", "enabled", "driver", "browser_users", "observe_during", "journeys_per_phase", "baseline_journeys", "max_wait_for_result", "max_steps", "settle", "slow_without_load", "step_seconds", "page_seconds",
  "thresholds", "response_time", "p95_ms", "p99_ms", "avg_ms", "business_success_rate_percent",
  "http_error_rate_max_percent", "browser_journey_max_seconds", "live_summary_every",
  "load", "journeys_per_minute", "duration", "warmup", "users", "iterations", "iterations_per_user", "max_duration",
  "stress", "start_rate", "step_size", "step_duration", "max_rate", "ramp_between_steps",
  "spike", "normal_rate", "peak_rate", "normal_duration", "ramp_speed", "peak_duration", "recovery_duration",
  "custom", "unit", "start_at", "stages", "target",
  "mixed", "journeys",
];
