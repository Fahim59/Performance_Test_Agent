import { cpus, freemem, totalmem } from "node:os";

/**
 * How busy the load machine was. k6 and the browsers run on it, so when it is too busy the measured times grow although
 * the system under test is not slower.
 */
export const BUSY_AVG_PERCENT = 80;
export const BUSY_PEAK_PERCENT = 95;
/** Too busy as well: at BUSY_PEAK_PERCENT for more than this share of the time. */
export const BUSY_PEAK_SHARE = 0.1;

export interface Machine {
  samples: number;
  cpu_avg_percent: number;
  cpu_max_percent: number;
  /** Share of the seconds at or above BUSY_PEAK_PERCENT. */
  peak_share: number;
  memory_max_percent: number;
}

export function judgeMachine(cpu: number[], mem: number[] = []): Machine | null {
  if (!cpu.length) return null;
  return {
    samples: cpu.length,
    cpu_avg_percent: Math.round(cpu.reduce((a, b) => a + b, 0) / cpu.length),
    cpu_max_percent: Math.round(Math.max(...cpu)),
    peak_share: Math.round((cpu.filter((c) => c >= BUSY_PEAK_PERCENT).length / cpu.length) * 100) / 100,
    memory_max_percent: Math.round(Math.max(0, ...mem)),
  };
}

export const tooBusy = (m: Machine | null | undefined): boolean => !!m && (m.cpu_avg_percent >= BUSY_AVG_PERCENT || m.peak_share > BUSY_PEAK_SHARE);

const times = () => cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, all: 0 });

/** Whole-machine CPU and memory, once per second until `stop`. */
export function sampleMachine(everyMs = 1000): { stop: () => Machine | null; by: (nameOf: (at_ms: number) => string | undefined) => Record<string, Machine> } {
  const cpu: number[] = [], mem: number[] = [], seen: { at_ms: number; cpu: number; mem: number }[] = [];
  let last = times();
  const timer = setInterval(() => {
    const now = times();
    mem.push(100 * (1 - freemem() / totalmem()));
    if (now.all > last.all) {
      cpu.push(100 * (1 - (now.idle - last.idle) / (now.all - last.all)));
      seen.push({ at_ms: Date.now(), cpu: cpu.at(-1)!, mem: mem.at(-1)! });
    }
    last = now;
  }, everyMs);
  return {
    stop: () => (clearInterval(timer), judgeMachine(cpu, mem)),
    by: (nameOf) => {
      const parts = new Map<string, typeof seen>();
      for (const s of seen) { const n = nameOf(s.at_ms); if (n) parts.set(n, [...(parts.get(n) ?? []), s]); }
      return Object.fromEntries([...parts].map(([n, s]) => [n, judgeMachine(s.map((x) => x.cpu), s.map((x) => x.mem))!]));
    },
  };
}
