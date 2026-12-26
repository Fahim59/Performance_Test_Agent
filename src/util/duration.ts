/**
 * Human-friendly durations used in YAML profiles: "45s", "2m", "1h", "1m30s".
 * A bare number is read as seconds.
 */
const PART = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
const FULL = /^(\d+(?:\.\d+)?(ms|s|m|h))+$/;

export function parseDuration(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) throw new Error(`invalid duration: ${input}`);
    return input;
  }
  const text = input.trim().toLowerCase().replace(/\s+/g, "");
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  if (!FULL.test(text)) {
    throw new Error(`invalid duration "${input}" (use e.g. 30s, 2m, 1m30s, 1h)`);
  }
  let seconds = 0;
  for (const m of text.matchAll(PART)) {
    const n = Number(m[1]);
    const unit = m[2];
    seconds += unit === "ms" ? n / 1000 : unit === "s" ? n : unit === "m" ? n * 60 : n * 3600;
  }
  return seconds;
}

/** k6 accepts "90s"; keep whole seconds to avoid float noise. */
export function k6Duration(seconds: number): string {
  return `${Math.max(0, Math.round(seconds))}s`;
}

export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m === 0) return `${r}s`;
  return r === 0 ? `${m}m` : `${m}m${r}s`;
}
