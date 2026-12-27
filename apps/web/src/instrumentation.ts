/**
 * Next.js prints an uncaught page error with console.error. Drizzle's messages end in
 * the query parameters, which can hold what a person searched for, so they are cleaned.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { safeError } = await import("./server/lib/http");
  const original = console.error;
  console.error = (...args: unknown[]) =>
    original(...args.map((arg) => (arg instanceof Error && arg.message.startsWith("Failed query") ? safeError(arg) : arg)));

  // For `server/lib/read-budget.ts`, which the worker also contains, without Next.js.
  const { after } = await import("next/server");
  (globalThis as { llmMonitorAfter?: typeof after }).llmMonitorAfter = after;
}
