import { isDeepStrictEqual } from "node:util";
import { RE2JS } from "re2js";
import { z } from "zod";
import type { EvaluatorConfig, EvaluatorResult, JsonObject } from "../../db/schema";
import { characters, evaluateExpression, ExpressionError, parseExpression, words } from "./expression";
import { checkSchema, prepareJsonSchema } from "./json-schema";
import { judge } from "./judge";
import { EVALUATORS, LIMITS, type EvaluatorMeta, type EvaluatorType } from "./metadata";
import { asText, EvaluatorError, requireExpected, verdict, type EvaluationItem, type JudgeComplete, type Outcome, type Prepared } from "./types";

export { EVALUATORS, LIMITS } from "./metadata";
export type { EvaluatorField, EvaluatorMeta, EvaluatorType } from "./metadata";
export { EvaluatorError } from "./types";
export type { EvaluationItem, JudgeComplete, JudgeRequest, Outcome } from "./types";

type Deps = { complete?: JudgeComplete };
type Definition<P> = { params: z.ZodType<P>; prepare: (params: P, deps: Deps) => Prepared };
const define = <P>(definition: Definition<P>) => definition;

const flag = (fallback: boolean) => z.boolean().default(fallback);
const passScore = (fallback: number) => z.number().min(0).max(1).default(fallback);
const bound = z.number().int().min(0).max(1_000_000).optional();

const REGEX_FLAGS: Record<string, number> = { i: RE2JS.CASE_INSENSITIVE, m: RE2JS.MULTILINE, s: RE2JS.DOTALL };

function compileRegex(pattern: string, flags: string): RE2JS {
  const bits = [...flags].reduce((sum, letter) => sum | REGEX_FLAGS[letter]!, 0);
  return RE2JS.compile(RE2JS.translateRegExp(pattern), bits);
}

function regexProblem(pattern: string, flags: string): string | null {
  try {
    compileRegex(pattern, flags);
    return null;
  } catch (error) {
    // RE2 says "error parsing regexp: missing closing ): `(abc`".
    const reason = /^error parsing regexp: (.{1,200})$/s.exec(error instanceof Error ? error.message : "")?.[1];
    const hint = reason?.startsWith("invalid or unsupported Perl syntax") || /`\\\d/.test(reason ?? "") ? " Lookahead, lookbehind and backreferences are not supported." : "";
    return `This is not a valid regular expression${reason ? `: ${reason}` : ""}.${hint}`;
  }
}

/** Turns a problem found by `check` into a zod issue, so forms and the API report it like any other. */
const checked = (path: string, check: () => string | null, ctx: z.RefinementCtx) => {
  const message = check();
  if (message) ctx.addIssue({ code: "custom", path: [path], message });
};
const problem = (run: () => unknown, fallback: string) => (): string | null => {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message.slice(0, 300) : fallback;
  }
};

const definitions = {
  exact_match: define({
    params: z.strictObject({ ignoreCase: flag(false), trim: flag(true) }),
    prepare: ({ ignoreCase, trim }) => {
      const fold = (value: string) => {
        const text = (trim ? value.trim() : value).normalize("NFC");
        return ignoreCase ? text.toLowerCase() : text;
      };
      return (item) => {
        const expected = requireExpected(item);
        if (typeof expected !== "string") {
          let value: unknown;
          try {
            value = JSON.parse(item.output);
          } catch {
            return verdict(false, "The expected answer is JSON but the answer is not.");
          }
          const same = isDeepStrictEqual(value, expected);
          return verdict(same, same ? "Same JSON as expected." : "The JSON differs from the expected answer.");
        }
        const same = fold(item.output) === fold(expected);
        return verdict(same, same ? "Same as expected." : "Differs from the expected answer.");
      };
    },
  }),

  contains: define({
    params: z.strictObject({
      values: z.array(z.string().min(1, "Remove the empty text.").max(LIMITS.valueLength)).max(LIMITS.values).default([]),
      mode: z.enum(["all", "any"]).default("all"),
      ignoreCase: flag(false),
    }),
    prepare: ({ values, mode, ignoreCase }) => {
      const fold = (value: string) => (ignoreCase ? value.normalize("NFC").toLowerCase() : value.normalize("NFC"));
      return (item) => {
        let wanted = values;
        if (!wanted.length) {
          const expected = requireExpected(item);
          wanted = (Array.isArray(expected) ? expected.map(asText) : [asText(expected)]).filter(Boolean);
          if (!wanted.length) throw new EvaluatorError("The expected answer of this case is empty.");
        }
        const output = fold(item.output);
        const found = wanted.filter((value) => output.includes(fold(value))).length;
        const passed = mode === "all" ? found === wanted.length : found > 0;
        // Partial credit for "all": 3 of 4 is a better answer than 0 of 4.
        return { score: mode === "all" ? found / wanted.length : passed ? 1 : 0, passed, reason: `Found ${found} of ${wanted.length}.` };
      };
    },
  }),

  regex: define({
    params: z
      .strictObject({
        pattern: z.string().min(1, "Enter a pattern.").max(LIMITS.pattern),
        flags: z
          .string()
          .regex(/^[ims]{0,3}$/, "Use only the flags i, m and s.")
          .default(""),
      })
      .superRefine(({ pattern, flags }, ctx) =>
        checked("pattern", () => regexProblem(pattern, flags), ctx),
      ),
    prepare: ({ pattern, flags }) => {
      const regex = compileRegex(pattern, flags);
      return ({ output }) => {
        const matched = regex.test(output);
        return verdict(matched, matched ? "The pattern matches." : "The pattern does not match.");
      };
    },
  }),

  json_schema: define({
    params: z
      .strictObject({ schema: z.record(z.string(), z.unknown(), "Enter a JSON object.") })
      .superRefine(({ schema }, ctx) => checked("schema", () => checkSchema(schema as JsonObject), ctx))
      .transform(({ schema }) => ({ schema: schema as JsonObject })),
    prepare: prepareJsonSchema,
  }),

  length: define({
    params: z
      .strictObject({ unit: z.enum(["characters", "words"]).default("characters"), min: bound, max: bound })
      .refine(({ min, max }) => min !== undefined || max !== undefined, { path: ["min"], message: "Set a minimum or a maximum." })
      .refine(({ min, max }) => min === undefined || max === undefined || min <= max, {
        path: ["max"],
        message: "The maximum is below the minimum.",
      }),
    prepare:
      ({ unit, min = 0, max = Infinity }) =>
      ({ output }) => {
        const count = unit === "words" ? words(output) : characters(output);
        const range = max === Infinity ? `at least ${min}` : `${min} to ${max}`;
        return verdict(count >= min && count <= max, `${count} ${unit}; wanted ${range}.`);
      },
  }),

  custom: define({
    params: z
      .strictObject({ expression: z.string().trim().min(1, "Enter an expression.").max(LIMITS.expression), passScore: passScore(0.5) })
      .superRefine(({ expression }, ctx) =>
        checked("expression", problem(() => parseExpression(expression), "The expression is not valid."), ctx),
      ),
    prepare: (params) => {
      const tree = parseExpression(params.expression);
      return ({ input, output, expected }) => {
        try {
          const score = evaluateExpression(tree, {
            output,
            input: asText(input),
            expected: expected === undefined || expected === null ? null : asText(expected),
          });
          return { score, passed: score >= params.passScore, reason: `The expression gave ${Number(score.toFixed(4))}.` };
        } catch (error) {
          throw error instanceof ExpressionError ? new EvaluatorError(`${error.message}.`) : error;
        }
      };
    },
  }),

  llm_judge: define({
    params: z.strictObject({
      rubric: z.string().trim().min(1, "Enter a rubric.").max(LIMITS.rubric),
      provider: z.string().trim().min(1, "Choose a provider.").max(50),
      model: z.string().trim().min(1, "Enter a model.").max(200),
      passScore: passScore(0.7),
    }),
    prepare: (params, { complete }) => {
      if (!complete) throw new EvaluatorError("The LLM judge is not available here.");
      return (item) => judge(params, item, complete);
    },
  }),
} satisfies Record<EvaluatorType, unknown>;

const definitionOf = (type: EvaluatorType) => definitions[type] as unknown as Definition<unknown>;

export const evaluatorMeta = (type: string): EvaluatorMeta | undefined => EVALUATORS.find((entry) => entry.type === type);
export const isEvaluatorType = (type: string): type is EvaluatorType => Object.hasOwn(definitions, type);
export const paramsSchema = (type: EvaluatorType): z.ZodType => definitionOf(type).params;

/** Checks a list of evaluators from a form or the API and fills in every default. */
export const evaluatorConfigsSchema = z
  .array(
    z
      .strictObject({
        type: z.string().refine(isEvaluatorType, "Unknown evaluator."),
        weight: z.number().gt(0, "The weight must be above 0.").max(100).default(1),
        params: z.record(z.string(), z.unknown()).default({}),
      })
      .transform((config, ctx): Required<EvaluatorConfig> => {
        const parsed = isEvaluatorType(config.type) ? paramsSchema(config.type).safeParse(config.params) : undefined;
        for (const issue of parsed?.error?.issues ?? []) {
          ctx.addIssue({ code: "custom", path: ["params", ...issue.path], message: issue.message });
        }
        // Undefined values would vanish in jsonb anyway; dropping them here keeps one shape.
        const params = parsed?.success ? (JSON.parse(JSON.stringify(parsed.data)) as JsonObject) : {};
        return { type: config.type, weight: config.weight, params };
      }),
  )
  .min(1, "Add at least one evaluator.")
  .max(LIMITS.evaluators, `Use at most ${LIMITS.evaluators} evaluators.`);

export const usesModel = (configs: readonly EvaluatorConfig[]): boolean => configs.some((config) => evaluatorMeta(config.type)?.usesModel);

/** Scores one answer with one evaluator. Throws on invalid parameters. */
export async function evaluate(
  type: EvaluatorType,
  { params, ...item }: EvaluationItem & { params?: Record<string, unknown> },
  deps: Deps = {},
): Promise<Outcome> {
  const { params: schema, prepare } = definitionOf(type);
  return attempt(prepare(schema.parse(params ?? {}), deps), item);
}

async function attempt(prepared: Prepared, item: EvaluationItem): Promise<Outcome> {
  try {
    return await prepared(item);
  } catch (error) {
    if (error instanceof EvaluatorError) return { score: null, passed: null, reason: error.message };
    throw error;
  }
}

export type ItemScore = {
  /** Weighted mean of the scores that exist. NULL when no evaluator gave one. */
  score: number | null;
  /** NULL when an evaluator could not judge: the item is errored, neither passed nor failed. */
  passed: boolean | null;
  error: string | null;
  details: EvaluatorResult[];
};

/** Compiles the evaluators once and returns a function that scores one item. */
export function createScorer(configs: readonly EvaluatorConfig[], passThreshold: number, deps: Deps = {}) {
  const prepared = configs.map((config) => {
    if (!isEvaluatorType(config.type)) throw new EvaluatorError(`Unknown evaluator "${config.type}".`);
    const { params, prepare } = definitionOf(config.type);
    return { type: config.type, weight: config.weight ?? 1, run: prepare(params.parse(config.params ?? {}), deps) };
  });
  return async (item: EvaluationItem): Promise<ItemScore> => {
    const details: EvaluatorResult[] = [];
    for (const { type, run } of prepared) details.push({ type, ...(await attempt(run, item)) });
    return combine(details, prepared.map(({ weight }) => weight), passThreshold);
  };
}

export function combine(details: EvaluatorResult[], weights: number[], passThreshold: number): ItemScore {
  let total = 0;
  let weight = 0;
  details.forEach(({ score }, i) => {
    if (score === null) return;
    total += score * weights[i]!;
    weight += weights[i]!;
  });
  const score = weight > 0 ? total / weight : null;
  const failed = details.filter((detail) => detail.score === null);
  if (failed.length) {
    const names = failed.map(({ type }) => evaluatorMeta(type)?.label ?? type).join(", ");
    return { score, passed: null, error: `Could not score: ${names}.`, details };
  }
  // The tolerance forgives floating point: three thirds must reach a threshold of 1.
  return { score, passed: score !== null && score >= passThreshold - 1e-9, error: null, details };
}

