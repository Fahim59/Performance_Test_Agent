import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { paths, projectRoot, readJson, sha256File, writeJson } from "../util/paths.js";

/** journeys/<name>/browser-login.js: how a browser user gets signed in. Used only after a human approved this exact file. */
interface LoginApproval {
  approved_by: string;
  approved_at: string;
  sha256: string;
}

const approveHow = (j: string) => `a human must read ${paths.journeyLogin(j)} and approve it: npm run -s perf -- approve-browser-login ${j} --by <name> --project ${basename(projectRoot())}`;

export function lintBrowserLogin(j: string): string[] {
  const f = paths.journeyLogin(j);
  if (!existsSync(f)) return [`missing ${f}: it tells the k6 browser users how to sign in, because they do not have your signed-in session. To create it, type: /prepare_journey ${j} --project ${basename(projectRoot())} (only this file is written when the journey is already validated; without a sign-in it is one line: export const login = () => ({});). Then ${approveHow(j)}`];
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
  if (!a) return { ok: false, detail: `not approved yet: ${approveHow(j)}` };
  if (a.sha256 !== sha256File(paths.journeyLogin(j))) return { ok: false, detail: `changed since it was approved: ${approveHow(j)}` };
  return { ok: true, detail: `approved by ${a.approved_by}` };
}

/** For the plan and a new profile: null when the browser users can sign in. The driver is never switched for the human. */
export function browserLoginMissing(j: string): string | null {
  const s = browserLoginStatus(j);
  return s.ok ? null : `browser sign-in NOT READY, so this test cannot start: ${s.detail}. Claude in Chrome does not take over by itself; to use it, set driver: claude_in_chrome in the profile.`;
}

export function approveBrowserLogin(j: string, by: string): void {
  const lint = lintBrowserLogin(j);
  if (lint.length) throw new Error(`${paths.journeyLogin(j)} cannot be approved:\n  - ${lint.join("\n  - ")}`);
  writeJson(paths.journeyLoginApproval(j), { approved_by: by, approved_at: new Date().toISOString(), sha256: sha256File(paths.journeyLogin(j))! } satisfies LoginApproval);
}
