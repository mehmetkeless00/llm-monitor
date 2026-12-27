/**
 * What the UI needs to build a form for each evaluator. Plain data with no
 * imports, so a page can pass it to a client component. The server still
 * validates every value with the schemas in `index.ts`.
 */
export type EvaluatorType = "exact_match" | "contains" | "regex" | "json_schema" | "length" | "custom" | "llm_judge";

export type EvaluatorField = {
  name: string;
  label: string;
  /** `strings`: a list of text values. `json`: a JSON object. `provider`/`model`: pick from the configured providers. */
  kind: "boolean" | "number" | "text" | "textarea" | "strings" | "json" | "select" | "provider" | "model";
  required: boolean;
  help?: string;
  default?: string | number | boolean;
  min?: number;
  max?: number;
  /** Characters for text, entries for `strings`. */
  maxLength?: number;
  options?: { value: string; label: string }[];
};

export type EvaluatorMeta = {
  type: EvaluatorType;
  label: string;
  description: string;
  /** Calls a model: slower, may cost money, always queued. */
  usesModel: boolean;
  fields: EvaluatorField[];
};

export const LIMITS = {
  evaluators: 10,
  pattern: 500,
  schema: 20_000,
  schemaDepth: 32,
  expression: 1_000,
  rubric: 4_000,
  values: 50,
  valueLength: 1_000,
} as const;

const ignoreCase: EvaluatorField = { name: "ignoreCase", label: "Ignore case", kind: "boolean", required: false, default: false };

export const EVALUATORS: readonly EvaluatorMeta[] = [
  {
    type: "exact_match",
    label: "Exact match",
    description: "The answer equals the expected answer. If the expected answer is JSON, the two are compared as JSON.",
    usesModel: false,
    fields: [ignoreCase, { name: "trim", label: "Ignore spaces at both ends", kind: "boolean", required: false, default: true }],
  },
  {
    type: "contains",
    label: "Contains",
    description: "The answer contains the listed texts. With no list, the expected answer is used.",
    usesModel: false,
    fields: [
      { name: "values", label: "Texts to find", kind: "strings", required: false, maxLength: LIMITS.values, help: "Leave empty to look for the expected answer of each case." },
      {
        name: "mode",
        label: "Match",
        kind: "select",
        required: false,
        default: "all",
        options: [
          { value: "all", label: "All of them" },
          { value: "any", label: "Any of them" },
        ],
      },
      ignoreCase,
    ],
  },
  {
    type: "regex",
    label: "Regular expression",
    description: "The answer matches a pattern anywhere. Uses RE2 syntax: no lookaheads and no backreferences.",
    usesModel: false,
    fields: [
      { name: "pattern", label: "Pattern", kind: "text", required: true, maxLength: LIMITS.pattern },
      { name: "flags", label: "Flags", kind: "text", required: false, default: "", maxLength: 3, help: "i: ignore case, m: ^ and $ match at line breaks, s: the dot matches line breaks." },
    ],
  },
  {
    type: "json_schema",
    label: "JSON schema",
    description: "The answer is valid JSON and follows a JSON Schema (draft 7 or 2020-12). `format` is not checked.",
    usesModel: false,
    fields: [{ name: "schema", label: "Schema", kind: "json", required: true, maxLength: LIMITS.schema }],
  },
  {
    type: "length",
    label: "Length",
    description: "The answer is within a length range.",
    usesModel: false,
    fields: [
      {
        name: "unit",
        label: "Count",
        kind: "select",
        required: false,
        default: "characters",
        options: [
          { value: "characters", label: "Characters" },
          { value: "words", label: "Words" },
        ],
      },
      { name: "min", label: "At least", kind: "number", required: false, min: 0, max: 1_000_000 },
      { name: "max", label: "At most", kind: "number", required: false, min: 0, max: 1_000_000, help: "Set at least one of the two." },
    ],
  },
  {
    type: "custom",
    label: "Expression",
    description: "A formula that gives a score from 0 to 1. True counts as 1 and false as 0.",
    usesModel: false,
    fields: [
      {
        name: "expression",
        label: "Expression",
        kind: "textarea",
        required: true,
        maxLength: LIMITS.expression,
        help:
          "Values: output, expected, input. Operators: + - * /, == != < <= > >=, and, or, not. " +
          "Functions: length, words, contains, starts_with, ends_with, similarity, lower, trim, number, min, max, abs, round, if. " +
          "Example: if(contains(output, expected), 1, similarity(output, expected))",
      },
      { name: "passScore", label: "Passes from", kind: "number", required: false, default: 0.5, min: 0, max: 1 },
    ],
  },
  {
    type: "llm_judge",
    label: "LLM judge",
    description: "Another model scores the answer against your rubric. Its verdict can be wrong; check a sample yourself.",
    usesModel: true,
    fields: [
      { name: "rubric", label: "Rubric", kind: "textarea", required: true, maxLength: LIMITS.rubric },
      { name: "provider", label: "Provider", kind: "provider", required: true },
      { name: "model", label: "Model", kind: "model", required: true, maxLength: 200 },
      { name: "passScore", label: "Passes from", kind: "number", required: false, default: 0.7, min: 0, max: 1 },
    ],
  },
];
