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
/**
 * One person or API key with slow clients must not keep the others out: most installations
 * have a single workspace, so its members count one by one. No read costs more than this,
 * apart from a full dataset or payload, which can be slightly above and then goes alone.
 */
export const MAX_READS_PER_OWNER = 30_000_000;
/** Dates, numbers and names of one row, as objects. */
export const ROW_COST = 3_000;
/** Ordinary records pass at once. */
const SMALL = 500_000;
const MAX_WAIT_MS = 10_000;

/** `after` of Next.js, set by `src/instrumentation.ts`. The worker and the scripts are built without Next.js. */
const hooks = globalThis as { llmMonitorAfter?: (work: () => void) => void };

type Waiting = { cost: number; start: () => void; gone: boolean };
const line = new FairLine<Waiting>();
const readsBy = new Map<string, number>();
let reads = 0;

function startNext(): void {
  for (;;) {
    // Who has used up the own share is passed over. Who only lacks room keeps the turn, or large reads would never start.
    const next = line.heads().find(({ owner, entry }) => {
      const mine = readsBy.get(owner) ?? 0;
      return entry.gone || mine === 0 || mine + entry.cost <= MAX_READS_PER_OWNER;
    });
    if (!next) return;
    const { owner, entry } = next;
    if (!entry.gone && reads > 0 && reads + entry.cost > MAX_READS) return;
    line.take(owner);
    // Also after giving up, or an owner who keeps asking for much would hold up the line for good.
    line.toEnd(owner);
    if (entry.gone) continue;
    reads += entry.cost;
    readsBy.set(owner, (readsBy.get(owner) ?? 0) + entry.cost);
    entry.start();
  }
}

/**
 * Waits for room, and gives it back when the response has closed: until then its text is
 * in memory. A client that never finishes reading is cut off by the proxy. At most once
 * per request, or two requests could wait for each other.
 */
export async function reserveRead(owner: string, cost: number): Promise<void> {
  if (cost <= SMALL) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.gone = true;
      reject(new AppError("unavailable", "The server is busy. Try again in a moment.", { headers: { "retry-after": "5" } }));
      startNext();
    }, MAX_WAIT_MS);
    const entry: Waiting = { cost, gone: false, start: () => (clearTimeout(timer), resolve()) };
    line.add(owner, entry);
    startNext();
  });
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    reads -= cost;
    const left = readsBy.get(owner)! - cost;
    if (left > 0) readsBy.set(owner, left);
    else readsBy.delete(owner);
    startNext();
  };
  try {
    if (!hooks.llmMonitorAfter) throw new Error("not in the web server");
    hooks.llmMonitorAfter(release);
  } catch {
    // Not in a request of Next.js: the worker, a script or a test. The caller parses in this turn.
    setImmediate(release);
  }
}

export const readerOf = (ctx: { userId: string } | { apiKeyId: string }): string => ("userId" in ctx ? `user:${ctx.userId}` : `key:${ctx.apiKeyId}`);

/** What these JSON texts will cost as objects. */
export const parseCost = (texts: (string | null)[]): number =>
  texts.reduce((sum, text) => sum + (text === null ? 0 : text.length * 3 + separatorsIn(text) * 120), 0);
