import { existsSync, readFileSync } from "node:fs";
import { paths, readJson, sha256File, writeJson } from "../util/paths.js";

/** journeys/<name>/browser-login.js: how a browser user gets signed in. Used only after a human approved this exact file. */
interface LoginApproval {
  approved_by: string;
  approved_at: string;
  sha256: string;
}

export function lintBrowserLogin(j: string): string[] {
  const f = paths.journeyLogin(j);
  if (!existsSync(f)) return [`missing ${f}: the k6 browser users do not have your signed-in session. The preparation agent writes this file (without a sign-in: export const login = () => ({});)`];
  const src = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, "$1");
  const out: string[] = [];
  if (!/export\s+(function\s+login\b|const\s+login\s*=)/.test(src)) out.push("must export `login`");
  if (/\bimport\b|\brequire\s*\(|\bopen\s*\(|__ENV|\bhttp\s*\./.test(src)) out.push("may use only the `request` and `env` it is given (no import, open, __ENV or http)");
  if (/\bconsole\s*\./.test(src)) out.push("must not log anything: an answer can contain a token");
  if (/\b(password|passwd|pwd|secret|token|api_?key)["']?\s*:\s*["'`][^"'`]+["'`]/i.test(src)) out.push("contains a literal secret: use env.<NAME> and list the name in required_env_vars");
  return out;
}

export function browserLoginStatus(j: string): { ok: boolean; detail: string } {
  const lint = lintBrowserLogin(j);
  if (lint.length) return { ok: false, detail: lint.join("; ") };
  const a = readJson<LoginApproval>(paths.journeyLoginApproval(j));
  const how = `a human must read ${paths.journeyLogin(j)} and approve it (approve-browser-login ${j} --by <name>)`;
  if (!a) return { ok: false, detail: `not approved yet: ${how}` };
  if (a.sha256 !== sha256File(paths.journeyLogin(j))) return { ok: false, detail: `changed since it was approved: ${how}` };
  return { ok: true, detail: `approved by ${a.approved_by}` };
}

export function approveBrowserLogin(j: string, by: string): void {
  const lint = lintBrowserLogin(j);
  if (lint.length) throw new Error(`${paths.journeyLogin(j)} cannot be approved:\n  - ${lint.join("\n  - ")}`);
  writeJson(paths.journeyLoginApproval(j), { approved_by: by, approved_at: new Date().toISOString(), sha256: sha256File(paths.journeyLogin(j))! } satisfies LoginApproval);
}
