import { Ajv, type ErrorObject, type Options, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020";
import { RE2JS } from "re2js";
import type { Json, JsonObject } from "../../db/schema";
import { LIMITS } from "./metadata";
import { isTimeout, withTimeLimit } from "./time-limit";
import { EvaluatorError, verdict, type Prepared } from "./types";

const TIME_LIMIT_MS = 500;

/** Ajv calls this for every `pattern`, so a schema cannot run a backtracking regex on the server. */
const re2 = Object.assign(
  (pattern: string) => {
    if (pattern.length > LIMITS.pattern) throw new EvaluatorError(`A pattern in the schema is longer than ${LIMITS.pattern} characters.`);
    const regex = RE2JS.compile(RE2JS.translateRegExp(pattern));
    // Ajv keys compiled patterns by toString(); without it every pattern would share the first one.
    return { test: (value: string) => regex.test(value), toString: () => pattern };
  },
  { code: "re2" },
);

const OPTIONS: Options = {
  code: { regExp: re2 },
  // Unknown keywords are errors: a typo such as "requried" would otherwise pass everything.
  strictSchema: true,
  strictTypes: false,
  strictTuples: false,
  validateFormats: false,
  // `required: ["toString"]` must not be met by Object.prototype.
  ownProperties: true,
  logger: false,
};

/** Size, depth and references. Runs before Ajv sees the schema. */
export function checkSchemaShape(schema: Json): string | null {
  const walk = (node: Json, depth: number): string | null => {
    if (node === null || typeof node !== "object") return null;
    if (depth > LIMITS.schemaDepth) return `The schema is nested more than ${LIMITS.schemaDepth} levels deep.`;
    for (const [key, value] of Object.entries(node)) {
      if ((key === "$ref" || key === "$dynamicRef") && typeof value === "string" && !value.startsWith("#")) {
        return "References must stay inside the schema and start with #.";
      }
      const problem = walk(value as Json, depth + 1);
      if (problem) return problem;
    }
    return null;
  };
  // Depth first: JSON.stringify would overflow the stack on extreme nesting.
  return walk(schema, 0) ?? (JSON.stringify(schema).length > LIMITS.schema ? `The schema is longer than ${LIMITS.schema} characters.` : null);
}

/** The last few schemas: a request checks its schemas first and uses them afterwards. */
const compiled = new Map<string, ValidateFunction>();
const MAX_COMPILED = 50;

/** A new Ajv per schema: it keeps every schema it compiles, so a shared one would grow for ever. */
function compile(schema: JsonObject): ValidateFunction {
  const key = JSON.stringify(schema);
  const known = compiled.get(key);
  if (known) return known;
  const dialect = typeof schema.$schema === "string" ? schema.$schema : "";
  const ajv = dialect.includes("2020-12") ? new Ajv2020(OPTIONS) : new Ajv(OPTIONS);
  try {
    const validate = withTimeLimit(TIME_LIMIT_MS, () => ajv.compile(schema));
    if (compiled.size >= MAX_COMPILED) compiled.delete(compiled.keys().next().value!);
    compiled.set(key, validate);
    return validate;
  } catch (error) {
    if (isTimeout(error)) throw new EvaluatorError("The schema is too complex.");
    throw new EvaluatorError(`The schema is not valid: ${error instanceof Error ? error.message.slice(0, 300) : "unknown problem"}`);
  }
}

export function checkSchema(schema: JsonObject): string | null {
  const problem = checkSchemaShape(schema);
  if (problem) return problem;
  try {
    compile(schema);
    return null;
  } catch (error) {
    return error instanceof EvaluatorError ? error.message : "The schema is not valid.";
  }
}

const describe = (error: ErrorObject | undefined) =>
  error ? `${error.instancePath || "The value"} ${error.message ?? "is not valid"}`.slice(0, 300) : "The value is not valid";

export function prepareJsonSchema({ schema }: { schema: JsonObject }): Prepared {
  const validate = compile(schema);
  return ({ output }) => {
    let value: unknown;
    try {
      value = JSON.parse(output);
    } catch {
      return verdict(false, "The answer is not valid JSON.");
    }
    let valid: unknown;
    try {
      valid = validate(value);
    } catch {
      throw new EvaluatorError("The answer could not be checked against the schema.");
    }
    return valid ? verdict(true, "The answer follows the schema.") : verdict(false, `${describe(validate.errors?.[0])}.`);
  };
}
