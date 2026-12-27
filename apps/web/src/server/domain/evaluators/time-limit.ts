import { createContext, Script, type Context } from "node:vm";
import { EvaluatorError } from "./types";

let context: Context | undefined;
const script = new Script("run()");

/** See `withSharedBudget`. */
type Scope = { remaining: number; size: number; made: Map<string, unknown> };
let scope: Scope | undefined;
/** Instructions of all compiled patterns together, about 40 MB. An ordinary pattern has 10 to 100. */
const MAX_PROGRAM_SIZE = 50_000;

const timeout = () => Object.assign(new Error("Out of time."), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });

/**
 * Runs synchronous code and stops it after `ms`. Used where the cost of
 * user-supplied input has no simple bound: a short JSON Schema can describe
 * exponential work through nested `$ref`s. This is a clock, not a sandbox.
 * Do not nest calls.
 */
export function withTimeLimit<T>(ms: number, run: () => T): T {
  const limit = Math.floor(Math.min(ms, scope?.remaining ?? Infinity));
  if (limit < 1) throw timeout();
  context ??= createContext(Object.create(null));
  const box = context as { run?: () => T };
  box.run = run;
  const started = performance.now();
  try {
    return script.runInContext(context, { timeout: limit }) as T;
  } finally {
    delete box.run;
    if (scope) scope.remaining -= performance.now() - started;
  }
}

/**
 * For checking or preparing all evaluators of a request. Inside `run`, which must be
 * synchronous, all `withTimeLimit` calls share `ms`, patterns share a limit of size, and
 * nothing is compiled twice. What was compiled is forgotten afterwards: a cache that
 * outlives the request could be filled until the process runs out of memory.
 */
export function withSharedBudget<T>(ms: number, run: () => T): T {
  scope = { remaining: ms, size: 0, made: new Map() };
  try {
    return run();
  } finally {
    scope = undefined;
  }
}

export function once<T extends object>(key: string, make: () => T): T {
  const known = scope?.made.get(key) as T | undefined;
  if (known) return known;
  const made = make();
  scope?.made.set(key, made);
  return made;
}

export function countProgram(size: number): void {
  if (scope && (scope.size += size) > MAX_PROGRAM_SIZE) throw new EvaluatorError("The regular expressions are too large together.");
}

/** Gives waiting network events a turn. `setImmediate` alone may run before them. */
export const nextTurn = () => new Promise<void>((resolve) => setTimeout(() => setImmediate(resolve), 0));

export const isTimeout = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
