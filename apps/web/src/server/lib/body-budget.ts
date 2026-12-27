import "server-only";
import { AppError } from "./errors";
import { FairLine } from "./fair-line";

/** Bytes of all request bodies that are being read, waiting or in work. */
const MAX_BUFFERED = 128_000_000;
/** The part of it that one workspace may use, so that it cannot keep the others out. */
const MAX_BUFFERED_PER_OWNER = 32_000_000;
/** Estimated memory of the bodies that are being worked on. More than this waits. */
const MAX_WORKING = 96_000_000;
/**
 * The same for evaluation runs. They can wait long for their turn, so they do not take
 * from the budget above, and are refused instead of waiting when this one is used up.
 */
const MAX_RUNS = 80_000_000;
const MAX_RUNS_PER_OWNER = 20_000_000;
let runs = 0;
const runsBy = new Map<string, number>();
let buffered = 0;
let working = 0;
const bufferedBy = new Map<string, number>();
const line = new FairLine<{ cost: number; start: () => void }>();

/** A few bytes of JSON such as `{},` become a whole object, and most values are copied once or twice. */
const costOf = (bytes: number, values: number) => bytes * 3 + values * 120;

/**
 * What one request may keep in memory for its body. A limit per body is not enough:
 * a handful of bodies at once, each within its limit, could use up the process.
 */
export class BodyLease {
  /** The workspace. Set it as soon as it is known, before the body is read. */
  owner = "";
  #bytes = 0;
  #cost = 0;
  #run = 0;

  /** For each piece that was read. */
  hold(bytes: number): void {
    const mine = (bufferedBy.get(this.owner) ?? 0) + bytes;
    if (buffered + bytes > MAX_BUFFERED || (mine > MAX_BUFFERED_PER_OWNER && mine > this.#bytes + bytes)) {
      throw new AppError("unavailable", "The server is busy. Try again in a moment.", { headers: { "retry-after": "2" } });
    }
    buffered += bytes;
    bufferedBy.set(this.owner, mine);
    this.#bytes += bytes;
  }

  /** Before the body is parsed. A body that is larger than the whole budget goes alone. */
  async startWork(bytes: number, values: number): Promise<void> {
    const cost = costOf(bytes, values);
    if (!line.size && (working === 0 || working + cost <= MAX_WORKING)) working += cost;
    else await new Promise<void>((start) => line.add(this.owner, { cost, start }));
    this.#cost = cost;
  }

  /** When a field of the body holds JSON text of its own, which is about to be parsed. */
  async startNested(text: string, maxValues: number): Promise<void> {
    this.endWork();
    await this.startWork(this.#bytes, countValues(Buffer.from(text), maxValues));
  }

  /** `nested` is JSON text in a field of the body, see `startNested`. */
  startRun(nested = "", maxValues = 0): void {
    const cost = this.#cost + costOf(0, nested ? countValues(Buffer.from(nested), maxValues) : 0);
    this.endWork();
    const mine = runsBy.get(this.owner) ?? 0;
    // One run is always possible, also when it is larger than a share.
    if ((runs && runs + cost > MAX_RUNS) || (mine && mine + cost > MAX_RUNS_PER_OWNER)) {
      throw new AppError("unavailable", "Too many evaluations are running. Try again in a moment.", { headers: { "retry-after": "5" } });
    }
    runs += cost;
    runsBy.set(this.owner, mine + cost);
    this.#run = cost;
  }

  endWork(): void {
    working -= this.#cost;
    this.#cost = 0;
    for (let next = line.peek(); next && (working === 0 || working + next.entry.cost <= MAX_WORKING); next = line.peek()) {
      line.take();
      line.toEnd(next.owner);
      working += next.entry.cost;
      next.entry.start();
    }
  }

  release(): void {
    buffered -= this.#bytes;
    runs -= this.#run;
    giveBack(bufferedBy, this.owner, this.#bytes);
    giveBack(runsBy, this.owner, this.#run);
    this.#bytes = 0;
    this.#run = 0;
    this.endWork();
  }
}

function giveBack(from: Map<string, number>, owner: string, amount: number): void {
  const left = (from.get(owner) ?? 0) - amount;
  if (left > 0) from.set(owner, left);
  else from.delete(owner);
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
