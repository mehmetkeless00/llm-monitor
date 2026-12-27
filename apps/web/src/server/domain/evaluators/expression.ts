/**
 * A small formula language for custom scores. It has its own tokenizer, parser
 * and interpreter and never touches eval or Function. There are no loops,
 * assignments or property access, and size, depth and total work are bounded.
 */
export type Value = number | string | boolean | null;
export type Variables = { output: string; expected: string | null; input: string };

export class ExpressionError extends Error {
  constructor(
    message: string,
    /** 1-based. */
    readonly position: number,
  ) {
    super(`${message} (position ${position})`);
  }
}

const MAX_LENGTH = 1_000;
const MAX_NODES = 200;
const MAX_DEPTH = 32;
/** Characters read by all function calls of one evaluation. */
const MAX_WORK = 1_000_000;

type Token = { kind: "number" | "string" | "name" | "operator" | "end"; text: string; at: number };

export type Node = { at: number } & (
  | { type: "literal"; value: Value }
  | { type: "variable"; name: keyof Variables }
  | { type: "unary"; operator: "-" | "not"; operand: Node }
  | { type: "binary"; operator: string; left: Node; right: Node }
  | { type: "call"; name: string; args: Node[] }
);

const VARIABLES = new Set<string>(["output", "expected", "input"]);
/** Name to the smallest and largest number of arguments. */
const FUNCTIONS = new Map<string, readonly [number, number]>([
  ["length", [1, 1]],
  ["words", [1, 1]],
  ["contains", [2, 2]],
  ["starts_with", [2, 2]],
  ["ends_with", [2, 2]],
  ["similarity", [2, 2]],
  ["lower", [1, 1]],
  ["trim", [1, 1]],
  ["number", [1, 1]],
  ["min", [1, 20]],
  ["max", [1, 20]],
  ["abs", [1, 1]],
  ["round", [1, 1]],
  ["if", [3, 3]],
]);

const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
const isLetter = (c: string | undefined) => c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_");

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const start = i;
    const at = start + 1;
    const c = source[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
    } else if (isDigit(c) || (c === "." && isDigit(source[i + 1]))) {
      while (isDigit(source[i])) i++;
      if (source[i] === ".") {
        i++;
        while (isDigit(source[i])) i++;
      }
      if (isLetter(source[i]) || source[i] === ".") throw new ExpressionError("This number is not valid", at);
      tokens.push({ kind: "number", text: source.slice(start, i), at });
    } else if (isLetter(c)) {
      while (isLetter(source[i]) || isDigit(source[i])) i++;
      tokens.push({ kind: "name", text: source.slice(start, i), at });
    } else if (c === '"' || c === "'") {
      let text = "";
      i++;
      while (i < source.length && source[i] !== c) {
        if (source[i] === "\\") {
          i++;
          const escaped = source[i];
          if (escaped === "n") text += "\n";
          else if (escaped === "t") text += "\t";
          else if (escaped === "\\" || escaped === '"' || escaped === "'") text += escaped;
          else throw new ExpressionError("Unknown escape in the text", i + 1);
        } else {
          text += source[i];
        }
        i++;
      }
      if (i >= source.length) throw new ExpressionError("This text has no closing quote", at);
      i++;
      tokens.push({ kind: "string", text, at });
    } else {
      const two = source.slice(i, i + 2);
      const operator = ["==", "!=", "<=", ">="].includes(two) ? two : c;
      if (operator === "=") throw new ExpressionError('Use "==" to compare', at);
      if (!["==", "!=", "<=", ">=", "<", ">", "+", "-", "*", "/", "(", ")", ","].includes(operator)) {
        throw new ExpressionError(`Unexpected character "${String.fromCodePoint(source.codePointAt(i)!)}"`, at);
      }
      i += operator.length;
      tokens.push({ kind: "operator", text: operator, at });
    }
  }
  tokens.push({ kind: "end", text: "", at: source.length + 1 });
  return tokens;
}

const COMPARISONS = new Set(["==", "!=", "<", "<=", ">", ">="]);

export function parseExpression(source: string): Node {
  if (source.length > MAX_LENGTH) throw new ExpressionError(`The expression is longer than ${MAX_LENGTH} characters`, MAX_LENGTH + 1);
  const tokens = tokenize(source);
  let index = 0;
  let nodes = 0;
  let depth = 0;
  const peek = () => tokens[index]!;
  const isOperator = (text: string) => peek().kind === "operator" && peek().text === text;
  const isWord = (text: string) => peek().kind === "name" && peek().text === text;
  const describe = (token: Token) => (token.kind === "end" ? "the end of the expression" : `"${token.text}"`);
  const expect = (text: string) => {
    if (!isOperator(text)) throw new ExpressionError(`Expected "${text}" but found ${describe(peek())}`, peek().at);
    index++;
  };
  const node = (value: Node): Node => {
    if (++nodes > MAX_NODES) throw new ExpressionError("The expression has too many parts", value.at);
    return value;
  };
  /** Every recursive rule goes through here, so nesting cannot exhaust the stack. */
  const nested = <T>(parse: () => T): T => {
    if (++depth > MAX_DEPTH) throw new ExpressionError("The expression is nested too deeply", peek().at);
    const result = parse();
    depth--;
    return result;
  };

  const binary = (next: () => Node, matches: () => boolean): Node => {
    let left = next();
    while (matches()) {
      const token = tokens[index++]!;
      left = node({ type: "binary", operator: token.text, left, right: next(), at: token.at });
    }
    return left;
  };
  const or = (): Node => binary(and, () => isWord("or"));
  const and = (): Node => binary(not, () => isWord("and"));
  const not = (): Node => {
    if (!isWord("not")) return comparison();
    const { at } = tokens[index++]!;
    return node({ type: "unary", operator: "not", operand: nested(not), at });
  };
  const comparison = (): Node => {
    const left = sum();
    if (peek().kind !== "operator" || !COMPARISONS.has(peek().text)) return left;
    const token = tokens[index++]!;
    const result = node({ type: "binary", operator: token.text, left, right: sum(), at: token.at });
    if (peek().kind === "operator" && COMPARISONS.has(peek().text)) {
      throw new ExpressionError('Comparisons cannot be chained; join them with "and"', peek().at);
    }
    return result;
  };
  const sum = (): Node => binary(product, () => isOperator("+") || isOperator("-"));
  const product = (): Node => binary(unary, () => isOperator("*") || isOperator("/"));
  const unary = (): Node => {
    if (!isOperator("-")) return primary();
    const { at } = tokens[index++]!;
    return node({ type: "unary", operator: "-", operand: nested(unary), at });
  };
  const primary = (): Node => {
    const token = peek();
    index++;
    if (token.kind === "number") return node({ type: "literal", value: Number(token.text), at: token.at });
    if (token.kind === "string") return node({ type: "literal", value: token.text, at: token.at });
    if (token.kind === "operator" && token.text === "(") {
      const inner = nested(or);
      expect(")");
      return inner;
    }
    if (token.kind !== "name" || ["and", "or", "not"].includes(token.text)) {
      throw new ExpressionError(`Unexpected ${describe(token)}`, token.at);
    }
    if (token.text === "true" || token.text === "false") return node({ type: "literal", value: token.text === "true", at: token.at });
    if (!isOperator("(")) {
      if (VARIABLES.has(token.text)) return node({ type: "variable", name: token.text as keyof Variables, at: token.at });
      const hint = FUNCTIONS.has(token.text) ? `"${token.text}" is a function and needs "("` : `Unknown name "${token.text}"`;
      throw new ExpressionError(hint, token.at);
    }
    const arity = FUNCTIONS.get(token.text);
    if (!arity) throw new ExpressionError(`Unknown function "${token.text}"`, token.at);
    index++;
    const args: Node[] = [];
    if (!isOperator(")")) {
      do args.push(nested(or));
      while (isOperator(",") && ++index);
    }
    expect(")");
    if (args.length < arity[0] || args.length > arity[1]) {
      const wanted = arity[0] === arity[1] ? `${arity[0]}` : `${arity[0]} to ${arity[1]}`;
      throw new ExpressionError(`"${token.text}" takes ${wanted} value${wanted === "1" ? "" : "s"}, not ${args.length}`, token.at);
    }
    return node({ type: "call", name: token.text, args, at: token.at });
  };

  if (peek().kind === "end") throw new ExpressionError("The expression is empty", 1);
  const tree = or();
  if (peek().kind !== "end") throw new ExpressionError(`Unexpected ${describe(peek())}`, peek().at);
  return tree;
}

/** Returns the result as a score: true is 1, false is 0, numbers are clamped to 0..1. */
export function evaluateExpression(tree: Node, variables: Variables): number {
  let work = 0;

  const text = (node: Node): string => {
    const value = run(node);
    if (typeof value !== "string") throw new ExpressionError(value === null ? "This case has no expected answer" : "Expected a text here", node.at);
    work += value.length;
    if (work > MAX_WORK) throw new ExpressionError("The expression does too much work on this answer", node.at);
    return value;
  };
  const number = (node: Node): number => {
    const value = run(node);
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value !== "number") throw new ExpressionError("Expected a number here", node.at);
    return value;
  };
  const truth = (node: Node): boolean => {
    const value = run(node);
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    throw new ExpressionError("Expected true or false here", node.at);
  };
  const finite = (value: number, node: Node): number => {
    if (!Number.isFinite(value)) throw new ExpressionError("The result is not a finite number", node.at);
    return value;
  };

  const call = (node: Node & { type: "call" }): Value => {
    const [a, b, c] = node.args as [Node, Node, Node];
    switch (node.name) {
      case "length":
        return characters(text(a));
      case "words":
        return words(text(a));
      case "contains":
        return text(a).includes(text(b));
      case "starts_with":
        return text(a).startsWith(text(b));
      case "ends_with":
        return text(a).endsWith(text(b));
      case "similarity":
        return similarity(text(a), text(b));
      case "lower":
        return text(a).toLowerCase();
      case "trim":
        return text(a).trim();
      case "number": {
        const value = run(a);
        if (typeof value === "number" || typeof value === "boolean") return Number(value);
        const parsed = text(a).trim();
        const result = parsed === "" ? NaN : Number(parsed);
        if (!Number.isFinite(result)) throw new ExpressionError("This text is not a number", node.at);
        return result;
      }
      case "min":
        return Math.min(...node.args.map(number));
      case "max":
        return Math.max(...node.args.map(number));
      case "abs":
        return Math.abs(number(a));
      case "round":
        return Math.round(number(a));
      default:
        return truth(a) ? run(b) : run(c);
    }
  };

  const run = (node: Node): Value => {
    switch (node.type) {
      case "literal":
        return node.value;
      case "variable":
        return variables[node.name];
      case "unary":
        return node.operator === "not" ? !truth(node.operand) : -number(node.operand);
      case "call":
        return call(node);
      case "binary": {
        const { operator, left, right } = node;
        if (operator === "and") return truth(left) && truth(right);
        if (operator === "or") return truth(left) || truth(right);
        if (operator === "==" || operator === "!=") {
          const a = run(left);
          const b = run(right);
          if (a === null || b === null) throw new ExpressionError("This case has no expected answer", node.at);
          return (a === b) === (operator === "==");
        }
        const a = number(left);
        const b = number(right);
        switch (operator) {
          case "<":
            return a < b;
          case "<=":
            return a <= b;
          case ">":
            return a > b;
          case ">=":
            return a >= b;
          case "+":
            return finite(a + b, node);
          case "-":
            return finite(a - b, node);
          case "*":
            return finite(a * b, node);
          default:
            if (b === 0) throw new ExpressionError("Division by zero", node.at);
            return finite(a / b, node);
        }
      }
    }
  };

  const result = run(tree);
  if (typeof result === "boolean") return result ? 1 : 0;
  if (typeof result !== "number") throw new ExpressionError("The result must be a number or true/false, not a text", tree.at);
  return Math.min(1, Math.max(0, finite(result, tree)));
}

/** Code points, so one emoji is one character. */
export const characters = (value: string): number => Array.from(value).length;

export const words = (value: string): number => value.split(/\s+/).filter(Boolean).length;

/**
 * Sørensen–Dice coefficient over pairs of neighbouring characters, ignoring
 * case. Linear in the length of the texts, unlike edit distance.
 */
export function similarity(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) {
    const pair = x.slice(i, i + 2);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const pair = y.slice(i, i + 2);
    const left = pairs.get(pair) ?? 0;
    if (left > 0) {
      pairs.set(pair, left - 1);
      shared++;
    }
  }
  return (2 * shared) / (x.length + y.length - 2);
}
