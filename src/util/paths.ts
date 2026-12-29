import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, copyFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";

/** The tool itself: src/, lib/, templates/. */
export const TOOL_ROOT = resolve(import.meta.dirname, "..", "..");
export const PROJECTS_DIR = join(TOOL_ROOT, "projects");

const PROJECT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
let root: string | undefined;

export function listProjects(dir = PROJECTS_DIR): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
}

/** Select the project all paths below belong to. There is no default: a wrong guess could load the wrong system. */
export function useProject(name: string | undefined, dir = PROJECTS_DIR): void {
  const known = listProjects(dir);
  const hint = known.length ? `Projects: ${known.join(", ")}` : "No projects yet: run init-project <name>";
  if (!name || name.startsWith("--")) throw new Error(`missing --project <name>. ${hint}`);
  if (!known.includes(name)) throw new Error(`unknown project "${name}". ${hint}`);
  root = join(dir, name);
}

/** Create projects/<name>/ with an environment file and .env to fill in. */
export function initProject(name: string | undefined, dir = PROJECTS_DIR): string {
  if (!name || !PROJECT_NAME.test(name)) throw new Error("usage: init-project <name>  (letters, digits, _ and - only)");
  const p = join(dir, name);
  if (existsSync(p)) throw new Error(`project "${name}" already exists: ${p} (not changed)`);
  for (const d of ["environments", "journeys", "profiles", "data"]) mkdirSync(join(p, d), { recursive: true });
  copyFileSync(join(TOOL_ROOT, "templates", "environment.yaml"), join(p, "environments", `${name}.yaml`));
  copyFileSync(join(TOOL_ROOT, ".env.example"), join(p, ".env"));
  writeFileSync(join(p, ".gitignore"), ".env\nruns/\nreports/\n", "utf8");
  return p;
}

/** What projects/<name>/ holds: one line per entry, with file count and size. */
export function projectContents(name: string, dir = PROJECTS_DIR): { entry: string; files: number; bytes: number }[] {
  const p = join(dir, name);
  return readdirSync(p, { withFileTypes: true }).map((d) => {
    const files = d.isDirectory()
      ? readdirSync(join(p, d.name), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name))
      : [join(p, d.name)];
    return { entry: d.isDirectory() ? `${d.name}/` : d.name, files: files.length, bytes: files.reduce((a, f) => a + statSync(f).size, 0) };
  });
}

/** Delete projects/<name>/ and nothing else. The name must be given twice, and no test may be running in it. */
export function removeProject(name: string, confirm: string | undefined, dir = PROJECTS_DIR): string {
  if (!PROJECT_NAME.test(name) || !listProjects(dir).includes(name)) throw new Error(`unknown project "${name}" (nothing deleted)`);
  if (confirm !== name) throw new Error(`--confirm must repeat the project name "${name}" (nothing deleted)`);
  const p = join(dir, name);
  const runs = join(p, "runs");
  for (const id of existsSync(runs) ? readdirSync(runs) : []) {
    const f = join(runs, id, "status.json");
    // The runner writes status.json every second: an old "running" is a crashed run, not a live one.
    if (["starting", "running"].includes(readJson(f)?.state) && Date.now() - statSync(f).mtimeMs < 60_000)
      throw new Error(`a test is running in "${name}": ${id} (nothing deleted). Wait until it ends, or stop it first`);
  }
  rmSync(p, { recursive: true, maxRetries: 3 });
  return p;
}

export function projectRoot(): string {
  if (!root) throw new Error("no project selected: call useProject first");
  return root;
}

const inProject = (...parts: string[]) => join(projectRoot(), ...parts);

/** A profile path, relative to the project or to the current folder. Never outside the selected project. */
export function projectFile(file: string): string {
  const inside = (f: string) => !relative(projectRoot(), f).startsWith("..") && !isAbsolute(relative(projectRoot(), f));
  const f = existsSync(resolve(file)) ? resolve(file) : [resolve(file), resolve(projectRoot(), file)].find(inside);
  if (!f || !inside(f)) throw new Error(`${file} is not inside project ${projectRoot()}`);
  return f;
}

export const paths = {
  profileTemplates: join(TOOL_ROOT, "templates", "profiles"),
  reportTemplate: join(TOOL_ROOT, "templates", "report.md"),
  /** Every journey has its own folder: journeys/<name>/{journey.yaml,k6.js,chrome.md,validation.json} */
  journeyRecord: (n: string) => inProject("journeys", n, "journey.yaml"),
  journeyK6: (n: string) => inProject("journeys", n, "k6.js"),
  journeyChrome: (n: string) => inProject("journeys", n, "chrome.md"),
  journeyValidation: (n: string) => inProject("journeys", n, "validation.json"),
  journeyLogin: (n: string) => inProject("journeys", n, "browser-login.js"),
  journeyLoginApproval: (n: string) => inProject("journeys", n, "browser-login.approval.json"),
  environment: (n: string) => inProject("environments", `${n}.yaml`),
  profile: (j: string, t: string) => inProject("profiles", j, `${t}.yaml`),
  run: (id: string) => inProject("runs", id),
  runFile: (id: string, f: string) => inProject("runs", id, f),
  /** Final reports live apart from raw run data: reports/<journey>/<run-id>/{report.html,technical.md,technical.html} */
  reportDir: (journey: string, id: string) => inProject("reports", journey, id),
  reportFile: (journey: string, id: string, name: "report.html" | "technical.md" | "technical.html") => inProject("reports", journey, id, name),
};

export function ensureDir(d: string): string {
  mkdirSync(d, { recursive: true });
  return d;
}

export function readJson<T = any>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function writeJson(file: string, data: unknown): void {
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export function appendJsonl(file: string, data: unknown): void {
  appendFileSync(file, JSON.stringify(data) + "\n", "utf8");
}

export function sha256File(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
}

export function timestampId(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Minimal loader for the project's .env (KEY=VALUE lines). Shell environment wins over .env. */
export function loadDotEnv(): void {
  const f = inProject(".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const v = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
