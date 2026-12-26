import { readFileSync, existsSync } from "node:fs";
import { parseDocument, isMap, isSeq, LineCounter, type Node } from "yaml";
import type { ZodType, core } from "zod";
import { KNOWN_KEYS, TEST_TYPES } from "./profile.js";

export interface FriendlyError {
  path: string;
  line?: number;
  message: string;
}

export type LoadResult<T> = { ok: true; value: T; raw: unknown } | { ok: false; errors: FriendlyError[] };

/** Parse YAML text and validate it, returning errors a QA engineer can act on (path + line + hint). */
export function validateYamlText<T>(text: string, schema: ZodType<T>): LoadResult<T> {
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc, prettyErrors: true });
  if (doc.errors.length) {
    return {
      ok: false,
      errors: doc.errors.map((e) => ({
        path: "(yaml syntax)",
        line: e.linePos?.[0]?.line,
        message: e.message.split("\n")[0],
      })),
    };
  }
  const raw = doc.toJS();
  const res = schema.safeParse(raw);
  if (res.success) return { ok: true, value: res.data, raw };
  return { ok: false, errors: res.error.issues.map((i) => toFriendly(i, doc.contents as Node | null, lc)) };
}

export function validateYamlFile<T>(file: string, schema: ZodType<T>): LoadResult<T> {
  if (!existsSync(file)) return { ok: false, errors: [{ path: file, message: "file not found" }] };
  return validateYamlText(readFileSync(file, "utf8"), schema);
}

function toFriendly(issue: core.$ZodIssue, root: Node | null, lc: LineCounter): FriendlyError {
  const path = issue.path.join(".") || "(root)";
  let message = issue.message;
  if (issue.code === "unrecognized_keys") {
    message = issue.keys
      .map((k) => {
        const hint = suggest(k);
        return `unknown key "${k}"${hint ? ` — did you mean "${hint}"?` : ""}`;
      })
      .join("; ");
  } else if (issue.code === "invalid_type" && /received undefined$/.test(issue.message)) {
    message = `required value is missing`;
  } else if (issue.code === "invalid_union" && "discriminator" in issue && issue.discriminator) {
    message = `test_type must be one of: ${TEST_TYPES.join(", ")}`;
  }
  return { path, line: lineOf(root, issue.path, lc), message };
}

function lineOf(root: Node | null, path: PropertyKey[], lc: LineCounter): number | undefined {
  let node: any = root;
  let last: any = root;
  for (const key of path) {
    if (isMap(node)) {
      const pair = node.items.find((p: any) => p.key?.value === key);
      if (!pair) break;
      last = pair.key;
      node = pair.value;
    } else if (isSeq(node) && typeof key === "number") {
      node = node.items[key];
      last = node;
    } else break;
  }
  const off = (last as any)?.range?.[0];
  return typeof off === "number" ? lc.linePos(off).line : undefined;
}

function suggest(key: string): string | undefined {
  let best: string | undefined;
  let bestD = Infinity;
  for (const k of KNOWN_KEYS) {
    const d = levenshtein(key, k);
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  }
  return bestD <= Math.max(2, Math.floor(key.length / 4)) ? best : undefined;
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

export function formatErrors(file: string, errors: FriendlyError[]): string {
  return errors.map((e) => `  ${file}${e.line ? `:${e.line}` : ""}  ${e.path}: ${e.message}`).join("\n");
}
