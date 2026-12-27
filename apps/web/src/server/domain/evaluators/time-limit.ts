import { createContext, Script, type Context } from "node:vm";

let context: Context | undefined;
const script = new Script("run()");

/**
 * Runs synchronous code and stops it after `ms`. Used where the cost of
 * user-supplied input has no simple bound: a short JSON Schema can describe
 * exponential work through nested `$ref`s. This is a clock, not a sandbox.
 */
export function withTimeLimit<T>(ms: number, run: () => T): T {
  context ??= createContext(Object.create(null));
  const box = context as { run?: () => T };
  box.run = run;
  try {
    return script.runInContext(context, { timeout: ms }) as T;
  } finally {
    delete box.run;
  }
}

export const isTimeout = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
