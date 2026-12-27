import type { Json } from "../../db/schema";

export type EvaluationItem = { input: Json; output: string; expected?: Json | null };

/** `score: null` means the evaluator could not judge. That is an error, not a failed answer. */
export type Outcome = { score: number | null; passed: boolean | null; reason: string };

export type JudgeRequest = {
  provider: string;
  model: string;
  messages: { role: "system" | "user"; content: string }[];
};
/** Injected by the service, so this folder never talks to the network. */
export type JudgeComplete = (request: JudgeRequest) => Promise<{ text: string }>;

export type Prepared = (item: EvaluationItem) => Outcome | Promise<Outcome>;

/** A problem with this evaluator or this case. The message is shown to the user. */
export class EvaluatorError extends Error {}

export const verdict = (passed: boolean, reason: string): Outcome => ({ score: passed ? 1 : 0, passed, reason });

export const asText = (value: Json): string => (typeof value === "string" ? value : JSON.stringify(value));

export function requireExpected(item: EvaluationItem): Json {
  if (item.expected === undefined || item.expected === null) throw new EvaluatorError("This case has no expected answer.");
  return item.expected;
}
