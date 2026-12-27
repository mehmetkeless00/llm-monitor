import type { AlertMetric } from "@/server/services/alerts";
import { compact, count, duration, percent, usd } from "./format";

export const METRICS: Record<AlertMetric, { label: string; short: string; units: { value: string; label: string; factor: number }[]; help: string }> = {
  error_rate: { label: "Error rate", short: "error rate", units: [{ value: "percent", label: "%", factor: 0.01 }], help: "Failed calls out of all finished calls. Use a value from 0 to below 100." },
  latency_p95: {
    label: "P95 latency",
    short: "P95 latency",
    units: [{ value: "s", label: "seconds", factor: 1000 }, { value: "ms", label: "milliseconds", factor: 1 }],
    help: "19 of 20 finished calls are faster than this.",
  },
  cost: { label: "Cost", short: "cost", units: [{ value: "usd", label: "USD", factor: 1 }], help: "Known cost of all calls in the window. Unpriced calls are not included." },
  tokens: { label: "Tokens", short: "tokens", units: [{ value: "tokens", label: "tokens", factor: 1 }], help: "Input and output tokens of all calls in the window." },
};

export function metricValue(metric: AlertMetric, value: number | null, full = false): string {
  if (metric === "error_rate") return percent(value);
  if (metric === "latency_p95") return duration(value);
  if (metric === "cost") return usd(value);
  return full ? count(value) : compact(value);
}

/** Stored value to what the form shows, and back. Rounded, so 0.07 does not become 7.000000000000001. */
export const fromStored = (stored: number, factor: number) => Number((stored / factor).toPrecision(12));
export const toStored = (shown: number, factor: number) => Number((shown * factor).toPrecision(12));

export const WINDOWS = [
  [5, "5 minutes"], [15, "15 minutes"], [30, "30 minutes"], [60, "1 hour"], [120, "2 hours"], [360, "6 hours"],
  [1440, "24 hours"], [10_080, "7 days"], [43_200, "30 days"],
] as const;

export function windowLabel(minutes: number): string {
  const known = WINDOWS.find(([value]) => value === minutes);
  if (known) return known[1];
  if (minutes % 1440 === 0) return `${minutes / 1440} days`;
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return `${minutes} minutes`;
}
