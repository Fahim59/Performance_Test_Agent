import { z } from "zod";
import { durationField } from "./profile.js";

const ApiCall = z
  .object({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]),
    path: z.string().startsWith("/"),
    expect_status: z.number().int().default(200),
    notes: z.string().optional(),
  })
  .strict();

const Action = z
  .object({
    id: z.string().regex(/^[a-z0-9_]+$/),
    name: z.string(),
    kind: z.enum(["setup", "measured"]),
    apis: z.array(ApiCall).default([]),
  })
  .strict();

/** journeys/<name>/journey.yaml — the discovery record the human approves. */
export const JourneyRecord = z
  .object({
    name: z.string().regex(/^[a-z0-9_]+$/),
    title: z.string(),
    user_story: z.string(),
    default_environment: z.string(),
    start: z.object({ path: z.string().startsWith("/"), description: z.string() }).strict(),
    end: z.object({ description: z.string() }).strict(),
    success_condition: z
      .object({
        business: z.string(),
        ui: z.string(),
        api: z.string(),
      })
      .strict(),
    actions: z.array(Action).min(1),
    test_data: z
      .object({
        file: z.string().optional(),
        unique_per_iteration: z.boolean().default(false),
        columns: z.array(z.string()).default([]),
      })
      .strict()
      .prefault({}),
    open_questions: z.array(z.string()).default([]),
    approval: z
      .object({
        approved_by: z.string(),
        approved_at: z.string(),
        approved_items: z.array(z.enum(["start", "end", "success_condition"])),
      })
      .strict()
      .nullable()
      .default(null),
  })
  .strict();
export type JourneyRecord = z.infer<typeof JourneyRecord>;

const ChromeStep = z
  .object({
    id: z.string().regex(/^[a-z0-9_]+$/),
    kind: z.enum(["setup", "measured"]),
    /** Plain-language description for humans. The observer does not interpret it. */
    do: z.string(),
    /** What the browser does. The runner turns this into page JS; no AI reasoning at run time. */
    action: z.enum(["navigate", "click", "type", "select", "check", "press_enter", "none"]),
    /** navigate: URL, may use {{base_url}} */
    url: z.string().optional(),
    /** CSS selector of the element the action works on (optional for click when `text` is given). */
    selector: z.string().optional(),
    /** click: visible text of the element; select: visible text of the option (exact match after trim). */
    text: z.string().optional(),
    /** type: value to enter. May use {{data.<column>}} for test data. A date box needs YYYY-MM-DD, a time box HH:MM. */
    value: z.string().optional(),
    /** check: false to untick the box; without it the box or radio button is ticked. */
    checked: z.boolean().optional(),
    /**
     * click and press_enter: true only when it loads a NEW DOCUMENT (full page load). Timing then uses the navigation start.
     * Single-page-app route changes (URL changes without a page load) must leave this false.
     */
    navigates: z.boolean().default(false),
    /**
     * true when the step needs something the step before it left open (a dropdown, calendar or dialog). Between two
     * browser calls there is a pause of 40 s or more in which such a thing can close, so no call ends right before it.
     */
    with_previous: z.boolean().default(false),
    /** true for the action that creates or changes data (e.g. Save, Submit, Pay). A dry run stops before it. */
    commits: z.boolean().default(false),
    /** Done when this text is visible on the page (preferred: cheapest). */
    expect_text: z.string().optional(),
    /** ...or when this CSS selector matches a visible element. */
    expect_selector: z.string().optional(),
    /** Optional JS expression evaluated after success; its string value is the business result. */
    capture_js: z.string().optional(),
    /** Per-step wait cap; the profile's max_wait_for_result is the upper bound. */
    max_wait: durationField("max_wait").optional(),
  })
  .strict()
  .refine((s) => s.expect_text || s.expect_selector, { message: "each step needs expect_text or expect_selector" })
  .refine((s) => s.action !== "navigate" || s.url, { message: "navigate needs url" })
  .refine((s) => s.action !== "click" || s.selector || s.text, { message: "click needs selector or text" })
  .refine((s) => s.action !== "type" || (s.selector && s.value !== undefined), { message: "type needs selector and value" })
  .refine((s) => s.action !== "select" || (s.selector && s.text), { message: "select needs selector and text (the visible text of the option)" })
  .refine((s) => (s.action !== "check" && s.action !== "press_enter") || s.selector, { message: "check and press_enter need selector" })
  .refine((s) => s.checked === undefined || s.action === "check", { message: "checked is only for action check" })
  .refine((s) => !s.navigates || (s.action !== "select" && s.action !== "check"), { message: "navigates works only with click and press_enter" });

/** Front matter of journeys/<name>/chrome.md */
export const ChromeSteps = z
  .object({
    journey: z.string(),
    start_url: z.string(),
    stop_rule: z.string(),
    /** Business success: checked after the last step. */
    success: z
      .object({ text: z.string().optional(), selector: z.string().optional(), capture_js: z.string().optional() })
      .strict()
      .refine((s) => s.text || s.selector, { message: "success needs text or selector" }),
    steps: z.array(ChromeStep).min(1),
  })
  .strict();
export type ChromeSteps = z.infer<typeof ChromeSteps>;
export type ChromeStep = z.infer<typeof ChromeStep>;
