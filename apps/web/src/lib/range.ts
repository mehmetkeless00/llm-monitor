import { z } from "zod";

export const RANGES = [
  { value: "24h", label: "Last 24 hours", hours: 24 },
  { value: "7d", label: "Last 7 days", hours: 24 * 7 },
  { value: "30d", label: "Last 30 days", hours: 24 * 30 },
  { value: "90d", label: "Last 90 days", hours: 24 * 90 },
] as const;
export const DEFAULT_RANGE = "7d";

const day = z.iso.date();
export type SearchParams = Record<string, string | string[] | undefined>;
/** The first value of a search parameter, trimmed. Empty means absent. */
export const one = (params: SearchParams, key: string, max = 200) => {
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value)?.trim().slice(0, max) || undefined;
};

export type PageFilter = {
  projectId?: string;
  model?: string;
  provider?: string;
  environment?: string;
  from: Date;
  to: Date;
  /** A preset, or "custom" when from and to come from the address. */
  range: string;
};

/** Reads filters from the address. Anything malformed falls back to the default instead of failing. */
export function readFilter(params: SearchParams, now = new Date()): PageFilter {
  const common = {
    projectId: one(params, "project"),
    model: one(params, "model"),
    provider: one(params, "provider"),
    environment: one(params, "env"),
  };
  const from = day.safeParse(one(params, "from"));
  const to = day.safeParse(one(params, "to"));
  if (from.success && to.success && from.data <= to.data) {
    const start = new Date(`${from.data}T00:00:00Z`);
    // `to` is a day the user can see, so include all of it.
    const end = new Date(Date.parse(`${to.data}T00:00:00Z`) + 86_400_000);
    if (end.getTime() - start.getTime() <= 400 * 86_400_000) return { ...common, from: start, to: end, range: "custom" };
  }
  const preset = RANGES.find((r) => r.value === one(params, "range")) ?? RANGES.find((r) => r.value === DEFAULT_RANGE)!;
  return { ...common, from: new Date(now.getTime() - preset.hours * 3_600_000), to: now, range: preset.value };
}

/** The current address with some parameters changed. For links that keep the filters. */
export function withParams(path: string, params: SearchParams, changes: Record<string, string | undefined>): string {
  const next = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key in changes) continue;
    for (const item of Array.isArray(value) ? value : [value]) if (item) next.append(key, item);
  }
  for (const [key, value] of Object.entries(changes)) if (value) next.set(key, value);
  const query = next.toString();
  return query ? `${path}?${query}` : path;
}
