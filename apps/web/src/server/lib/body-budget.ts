import "server-only";
import { AppError } from "./errors";

/** Bytes of all request bodies that are being read, waiting or in work. */
const MAX_BUFFERED = 128_000_000;
/** Estimated memory of the bodies that are being worked on. More than this waits. */
const MAX_WORKING = 96_000_000;
let buffered = 0;
let working = 0;
const waiting: { cost: number; start: () => void }[] = [];

/** A few bytes of JSON such as `{},` become a whole object, and most values are copied once or twice. */
const costOf = (bytes: number, values: number) => bytes * 3 + values * 120;

/**
 * What one request may keep in memory for its body. A limit per body is not enough:
 * a handful of bodies at once, each within its limit, could use up the process.
 */
export class BodyLease {
  #bytes = 0;
  #cost = 0;

  /** For each piece that was read. */
  hold(bytes: number): void {
    if (buffered + bytes > MAX_BUFFERED) {
      throw new AppError("unavailable", "The server is busy. Try again in a moment.", { headers: { "retry-after": "2" } });
    }
    buffered += bytes;
    this.#bytes += bytes;
  }

  /** Before the body is parsed. A body that is larger than the whole budget goes alone. */
  async startWork(bytes: number, values: number): Promise<void> {
    const cost = costOf(bytes, values);
    if (!waiting.length && (working === 0 || working + cost <= MAX_WORKING)) working += cost;
    else await new Promise<void>((start) => waiting.push({ cost, start }));
    this.#cost = cost;
  }

  /** For work that goes on for long with a body known to be small in memory. */
  endWork(): void {
    working -= this.#cost;
    this.#cost = 0;
    while (waiting.length && (working === 0 || working + waiting[0]!.cost <= MAX_WORKING)) {
      const next = waiting.shift()!;
      working += next.cost;
      next.start();
    }
  }

  release(): void {
    buffered -= this.#bytes;
    this.#bytes = 0;
    this.endWork();
  }
}

/** Counts the values in JSON text without parsing it, and stops above `max`. Exact enough: separators and brackets outside strings. */
export function countValues(json: Uint8Array, max: number): number {
  let count = 1;
  let inString = false;
  for (let i = 0; i < json.length && count <= max; i++) {
    const byte = json[i];
    if (inString) {
      if (byte === 0x5c) i++;
      else if (byte === 0x22) inString = false;
    } else if (byte === 0x22) inString = true;
    else if (byte === 0x2c || byte === 0x7b || byte === 0x5b) count++;
  }
  return count;
}
