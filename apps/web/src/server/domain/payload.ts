import type { Json, JsonObject } from "../db/schema";

export const TOO_DEEP = "[TRUNCATED:depth]";
const MAX_DEPTH = 32;
/** Later keys of an object are dropped, with a marker. */
const MAX_KEYS = 1_000;

/** PostgreSQL text and jsonb refuse NUL, and UTF-8 has no form for half a surrogate pair. */
export const cleanString = (value: string): string => value.replaceAll("\u0000", "\uFFFD").toWellFormed();

/** Shortens at a word boundary when one is near, so a secret is not cut in half and missed by redaction. */
export function cutString(value: string, max: number): string {
  if (value.length <= max) return value;
  const kept = value.slice(0, max);
  const space = Math.max(kept.lastIndexOf(" "), kept.lastIndexOf("\n"));
  const text = max - space < 1024 && space > 0 ? kept.slice(0, space) : kept;
  return `${text.toWellFormed()}…[TRUNCATED: ${value.length} characters originally]`;
}

/**
 * Makes parsed JSON safe to store: valid strings, bounded nesting, and no single
 * string longer than `maxString`. Runs first, so later steps may recurse freely.
 */
export function cleanJson(value: unknown, maxString: number, depth = 0): Json {
  if (typeof value === "string") return cutString(cleanString(value), maxString);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (typeof value !== "object") return null;
  if (depth >= MAX_DEPTH) return TOO_DEEP;
  if (Array.isArray(value)) return value.map((item) => cleanJson(item, maxString, depth + 1));
  const all = Object.entries(value);
  const kept = all
    .slice(0, MAX_KEYS)
    .map(([name, item]): [string, Json] => [cutString(cleanString(name), 500), cleanJson(item, maxString, depth + 1)]);
  if (all.length > MAX_KEYS) kept.push(["_truncated", `[TRUNCATED: ${all.length} keys originally]`]);
  // fromEntries defines own properties, so a "__proto__" key stays plain data.
  return Object.fromEntries(kept);
}

/**
 * Keeps the beginning of a value that is over `maxBytes` when written as JSON, with
 * its structure intact and a visible marker where content was dropped.
 */
export function truncateJson<T extends Json>(value: T, maxBytes: number): T | Json {
  const size = Buffer.byteLength(JSON.stringify(value));
  if (size <= maxBytes) return value;
  const note = `[TRUNCATED: ${size} bytes originally]`;
  let left = maxBytes - 200;

  const walk = (node: Json): Json => {
    if (typeof node === "string") {
      const cost = Buffer.byteLength(JSON.stringify(node));
      if (cost <= left) {
        left -= cost;
        return node;
      }
      const text = fit(node, left);
      left = 0;
      return `${text}…${note}`;
    }
    if (node === null || typeof node !== "object") {
      left -= 8;
      return node;
    }
    if (Array.isArray(node)) {
      const items: Json[] = [];
      for (const item of node) {
        if (left <= 0) {
          items.push(note);
          break;
        }
        left -= 2;
        items.push(walk(item));
      }
      return items;
    }
    const entries: [string, Json][] = [];
    for (const [name, item] of Object.entries(node)) {
      if (left <= 0) {
        entries.push(["_truncated", note]);
        break;
      }
      left -= Buffer.byteLength(JSON.stringify(name)) + 2;
      entries.push([name, walk(item)]);
    }
    return Object.fromEntries(entries);
  };
  return walk(value);
}

/** The longest prefix that fits, by halving: escapes and multi-byte characters make length a poor guide. */
function fit(text: string, bytes: number): string {
  let low = 0;
  let high = Math.max(0, Math.min(text.length, bytes));
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(text.slice(0, middle))) <= bytes) low = middle;
    else high = middle - 1;
  }
  return text.slice(0, low).toWellFormed();
}

export const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An upper bound for the values in JSON text, because it also counts inside strings. Stops above `max`. */
export function separatorsIn(text: string, max = Infinity): number {
  let count = 0;
  for (let i = 0; i < text.length && count <= max; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x2c || code === 0x7b || code === 0x5b) count++;
  }
  return count;
}

/** Stops counting at the limit, so the check itself stays cheap. */
export function hasMoreValues(input: unknown, max: number): boolean {
  const left: unknown[] = [input];
  for (let seen = 1; left.length; seen++) {
    if (seen + left.length > max) return true;
    const value = left.pop();
    if (Array.isArray(value)) {
      if (value.length > max) return true;
      for (const entry of value) left.push(entry);
    } else if (value !== null && typeof value === "object") {
      for (const key in value) {
        left.push((value as Record<string, unknown>)[key]);
        if (left.length > max) return true;
      }
    }
  }
  return false;
}
