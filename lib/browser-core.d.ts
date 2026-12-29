export const GUARD_MS: number;
export const REFUSED: number[];
export interface Redactor { (text: unknown): string; found(text: unknown): boolean }
export function redactor(passwords: string[], state?: LoginState | null): Redactor;
export function cleanOutput(out: string, hide: Redactor): string;
export interface LoginState { localStorage?: Record<string, string>; sessionStorage?: Record<string, string>; cookies?: Record<string, string> }
export type Send = (method: string, url: string, body: unknown, headers: Record<string, string>) => { status: number; json?: any; cookies?: Record<string, string> };
export function signIn(
  login: (c: { request: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => ReturnType<Send>; env: Record<string, string> }) => LoginState | void,
  send: Send,
  env: Record<string, string>,
): { ok: true; state: LoginState } | { ok: false; refused: boolean; status?: number; error: string };
export function signedInJs(baseUrl: string, state: LoginState): string;
export interface Timers { set(f: (v?: any) => void, ms: number): any; clear(id: any): void }
export function within<T>(p: Promise<T>, ms: number, timers: Timers): Promise<T>;
export function isGone(why: string, connected: boolean): boolean;
export function runJourney(o: {
  page: { goto(url: string, o: object): Promise<unknown>; evaluate(code: string): Promise<unknown>; close(): Promise<unknown>; url(): string };
  plan: { chunks: { name: string; input: Record<string, any> }[][]; steps: { n: number; id: string; kind: string; max_wait_ms: number }[] };
  say: (out: string) => void;
  shot: (id: string) => Promise<void> | void;
  connected: () => boolean;
  timers: Timers;
  guardMs?: number;
}): Promise<{ error: string | null; browser_gone?: boolean }>;
