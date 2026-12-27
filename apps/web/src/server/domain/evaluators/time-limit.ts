import { createContext, Script, type Context } from "node:vm";

let context: Context | undefined;
const script = new Script("run()");
/** What is left of the budget that `withSharedBudget` set. */
let remaining = Infinity;

const timeout = () => Object.assign(new Error("Out of time."), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });

/**
 * Runs synchronous code and stops it after `ms`. Used where the cost of
 * user-supplied input has no simple bound: a short JSON Schema can describe
 * exponential work through nested `$ref`s. This is a clock, not a sandbox.
 * Do not nest calls.
 */
export function withTimeLimit<T>(ms: number, run: () => T): T {
  const limit = Math.floor(Math.min(ms, remaining));
  if (limit < 1) throw timeout();
  context ??= createContext(Object.create(null));
  const box = context as { run?: () => T };
  box.run = run;
  const started = performance.now();
  try {
    return script.runInContext(context, { timeout: limit }) as T;
  } finally {
    delete box.run;
    remaining -= performance.now() - started;
  }
}

/** All `withTimeLimit` calls inside `run`, which must be synchronous, share `ms`. */
export function withSharedBudget<T>(ms: number, run: () => T): T {
  remaining = ms;
  try {
    return run();
  } finally {
    remaining = Infinity;
  }
}

export const isTimeout = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
