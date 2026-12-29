export const GUARD_MS: number;
export const REFUSED: number[];
export type Redactor = (text: unknown) => string;
export function secretValues(v: unknown): string[];
export function redactor(values: string[]): Redactor;
export function cleanOutput(out: string, hide: Redactor): string;
export interface LoginState { localStorage?: Record<string, string>; sessionStorage?: Record<string, string>; cookies?: Record<string, string> }
export type Send = (method: string, url: string, body: unknown, headers: Record<string, string>) => { status: number; json?: any; cookies?: Record<string, string> };
export function signIn(
  login: (c: { request: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => ReturnType<Send>; env: Record<string, string> }) => LoginState | void,
  send: Send,
  env: Record<string, string>,
): { ok: true; state: LoginState } | { ok: false; refused: boolean; status?: number; error: string };
export const TIDY_JS: string;
export function signedInJs(baseUrl: string, state: LoginState, n?: number): string;
export interface Timers { set(f: (v?: any) => void, ms: number): any; clear(id: any): void }
export function within<T>(p: Promise<T>, ms: number, timers: Timers): Promise<T>;
export function isGone(why: string, connected: boolean): boolean;
export interface Page { goto(url: string, o: object): Promise<unknown>; evaluate(code: string): Promise<unknown>; close(): Promise<unknown>; url(): string }
export interface Plan { chunks: { name: string; input: Record<string, any> }[][]; steps: { n: number; id: string; kind: string; commits?: boolean; max_wait_ms: number }[] }
export const PAGE_TEXT_JS: string;
export const FILES_JS: string;
export const FIRST_PAGE_MS: number;
export function keepEvidence(o: { page: Pick<Page, "evaluate">; opening?: boolean; hide: Redactor; text: (t: string) => void; picture: () => Promise<unknown>; timers: Timers }): Promise<boolean>;
export function firstVisitPlan(plan: Plan): Plan;
export function firstVisit(o: { page: Page; plan: Plan; idle: () => Promise<unknown>; shot?: (id: string, opening?: boolean) => Promise<void> | void; connected: () => boolean; timers: Timers; guardMs?: number }): Promise<{ error: string | null; ready_at_ms?: number; ended?: Record<string, number>; ms?: number | null; at_most?: boolean; total_ms?: number; kb?: number }>;
export function runJourney(o: {
  page: Page;
  plan: Plan;
  say: (out: string) => void;
  shot: (id: string, opening?: boolean) => Promise<void> | void;
  connected: () => boolean;
  timers: Timers;
  guardMs?: number;
}): Promise<{ error: string | null; browser_gone?: boolean }>;
