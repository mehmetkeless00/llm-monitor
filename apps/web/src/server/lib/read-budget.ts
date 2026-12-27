import "server-only";
import { separatorsIn } from "../domain/payload";
import { AppError } from "./errors";
import { FairLine } from "./fair-line";

/**
 * Stored JSON becomes objects only through here, or one item at a time. A request that
 * names a record is tiny, but the record can be megabytes of tiny values, which need
 * twenty times their size as objects. Lists, exports and comparisons take text from
 * PostgreSQL instead.
 */
const MAX_READS = 80_000_000;
/** Ordinary records pass at once. */
const SMALL = 500_000;
const MAX_WAIT_MS = 10_000;
/** A client that reads the answer slowly must not keep others waiting. */
const MAX_HOLD_MS = 30_000;

/** `after` of Next.js, set by `src/instrumentation.ts`. The worker and the scripts are built without Next.js. */
const hooks = globalThis as { llmMonitorAfter?: (work: () => void) => void };

type Waiting = { cost: number; gone: boolean; start: () => void };
const line = new FairLine<Waiting>();
let reads = 0;

const fits = (cost: number) => reads === 0 || reads + cost <= MAX_READS;

function startNext(): void {
  for (let next = line.peek(); next && (next.entry.gone || fits(next.entry.cost)); next = line.peek()) {
    line.take();
    if (next.entry.gone) continue;
    line.toEnd(next.owner);
    reads += next.entry.cost;
    next.entry.start();
  }
}

/** Waits for room, and gives it back when the answer was sent. At most once per request, or two requests could wait for each other. */
export async function reserveRead(owner: string, cost: number): Promise<void> {
  if (cost <= SMALL) return;
  if (!line.size && fits(cost)) reads += cost;
  else {
    await new Promise<void>((resolve, reject) => {
      const entry: Waiting = { cost, gone: false, start: () => (clearTimeout(timer), resolve()) };
      const timer = setTimeout(() => {
        entry.gone = true;
        reject(new AppError("unavailable", "The server is busy. Try again in a moment.", { headers: { "retry-after": "5" } }));
        startNext();
      }, MAX_WAIT_MS);
      line.add(owner, entry);
    });
  }
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    clearTimeout(limit);
    reads -= cost;
    startNext();
  };
  const limit = setTimeout(release, MAX_HOLD_MS);
  limit.unref();
  try {
    if (!hooks.llmMonitorAfter) throw new Error("not in the web server");
    hooks.llmMonitorAfter(release);
  } catch {
    // Not in a request of Next.js: the worker, a script or a test. The caller parses in this turn.
    setImmediate(release);
  }
}

/** What these JSON texts will cost as objects. */
export const parseCost = (texts: (string | null)[]): number =>
  texts.reduce((sum, text) => sum + (text === null ? 0 : text.length * 3 + separatorsIn(text) * 120), 0);
