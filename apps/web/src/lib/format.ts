/** Every number in the interface goes through here. A missing value is a dash, never a zero. */
export const MISSING = "–";

const whole = new Intl.NumberFormat("en-US");
const short = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export const count = (value: number | null | undefined) => (value == null ? MISSING : whole.format(value));

export const compact = (value: number | null | undefined) =>
  value == null ? MISSING : Math.abs(value) < 10_000 ? whole.format(Math.round(value)) : short.format(value);

/** Small amounts keep enough digits to stay different from zero. */
export function usd(value: number | null | undefined): string {
  if (value == null) return MISSING;
  const size = Math.abs(value);
  if (size === 0) return "$0";
  if (size < 0.000001) return "<$0.000001";
  const digits = size >= 1 ? 2 : size >= 0.01 ? 3 : 6;
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: digits === 3 ? 3 : 2, maximumFractionDigits: digits })}`;
}

export function duration(ms: number | null | undefined): string {
  if (ms == null) return MISSING;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const seconds = Math.round(ms / 1000);
  return seconds % 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds / 60} min`;
}

export function percent(ratio: number | null | undefined, digits = 1): string {
  if (ratio == null) return MISSING;
  if (ratio > 0 && ratio < 0.001) return "<0.1%";
  return `${(ratio * 100).toFixed(digits).replace(/\.0+$/, "")}%`;
}

const stamp = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const day = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric" });

/** UTC everywhere, the same as the daily buckets. The year appears when it is not the current one. */
export function dateTime(value: Date | string | null | undefined, now = new Date()): string {
  if (value == null) return MISSING;
  const at = new Date(value);
  const [date, time] = stamp.format(at).split(", ");
  return `${date}${at.getUTCFullYear() === now.getUTCFullYear() ? "" : ` ${at.getUTCFullYear()}`} ${time} UTC`;
}
export const date = (value: Date | string | null | undefined) => (value == null ? MISSING : day.format(new Date(value)));

/** A score or pass mark from 0 to 1. */
export const score = (value: number | null | undefined) => (value == null ? MISSING : String(Number(value.toFixed(3))));

export const plural = (n: number, one: string, many = `${one}s`) => `${whole.format(n)} ${n === 1 ? one : many}`;

/** Text for a JSON value: strings as they are, everything else as JSON. */
export const jsonText = (value: unknown, indent?: number): string => (typeof value === "string" ? value : (JSON.stringify(value, null, indent) ?? ""));

/** For one line in a table. */
export function preview(value: unknown, max = 160): string {
  const text = jsonText(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
