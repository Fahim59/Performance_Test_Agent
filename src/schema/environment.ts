import { z } from "zod";

/**
 * One precheck request. `path` is relative to base_url; `url` is a full URL instead, and may use
 * {{NAME}} for a key in `variables` (e.g. "{{API_BASE_URL}}/api/items"), to check a separate backend.
 */
const HealthCheck = z
  .object({
    name: z.string().optional(),
    path: z.string().default("/"),
    url: z.string().optional(),
    expect_status: z.number().int().default(200),
    timeout_seconds: z.number().positive().default(10),
  })
  .strict();
export type HealthCheck = z.infer<typeof HealthCheck>;

const TYPES = ["dev", "staging", "test"] as const;
/** Never guessed from the address. Every command that opens the site or sends load reads the environment, so all of them stop here. */
const EnvironmentType = z.enum(TYPES, {
  error: ({ input }) =>
    input === "production"
      ? "this is a production environment: the tool refuses to test it. Use a dev, staging or test copy of the site"
      : input === undefined || input === null
        ? `the type of this environment is missing: add a line "type: <value>", with one of ${TYPES.join(", ")} (production is always refused). Ask its owner when you are not sure`
        : `must be one of: ${TYPES.join(", ")} (production is always refused)`,
});

export const Environment = z
  .object({
    name: z.string().min(1),
    type: EnvironmentType,
    base_url: z.string().url("base_url must be a full URL, e.g. https://staging.example.com"),
    /** One check or a list; every check must pass before k6 or Chrome start. */
    health_check: z
      .union([HealthCheck, z.array(HealthCheck).min(1)])
      .prefault({})
      .transform((h) => (Array.isArray(h) ? h : [h])),
    /** Hard safety cap. The runner refuses profiles whose peak rate exceeds it. */
    max_journeys_per_minute: z.number().positive(),
    /** Names only. Values come from the shell or .env, never from this file. */
    required_env_vars: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).default([]),
    /** Non-secret values passed to k6 as __ENV.<KEY>. */
    variables: z.record(z.string(), z.string()).default({}),
    notes: z.string().optional(),
    /** Optional local folder(s) of the application's source, read only by /recommendation. Machine-specific. */
    source_repo: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    e.health_check.forEach((h, i) => {
      if (!h.url) return;
      for (const m of h.url.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g))
        if (!(m[1] in e.variables)) ctx.addIssue({ code: "custom", path: ["health_check", i, "url"], message: `{{${m[1]}}} is not in variables` });
    });
  });

export type Environment = z.infer<typeof Environment>;

/** The full URL a health check calls. */
/** Names of the required variables that hold a secret; a user name alone is none. */
export const secretNames = (env: { required_env_vars: string[] }): string[] => env.required_env_vars.filter((v) => !/(^|_)(USER|USERNAME|USER_NAME|EMAIL|LOGIN)$/i.test(v));

export function healthCheckUrl(env: Environment, h: HealthCheck): string {
  if (h.url) return h.url.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, k) => env.variables[k] ?? "");
  return env.base_url.replace(/\/$/, "") + h.path;
}
