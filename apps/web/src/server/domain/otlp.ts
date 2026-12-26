import { createHash } from "node:crypto";
import type { Json, JsonObject } from "../db/schema";
import type { SpanKind } from "./telemetry";

/**
 * Maps an OTLP/JSON trace export to ingest events, reading the OpenTelemetry GenAI
 * conventions (`gen_ai.*`), including the older names still sent by many libraries.
 */
export type OtlpResult = {
  events: { id: string; type: "trace" | "span"; body: JsonObject }[];
  spanCount: number;
  /** Spans that could not be read at all. */
  rejected: number;
  problem: string | null;
};

type Bag = Record<string, unknown>;
const bag = (value: unknown): Bag => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Bag) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value !== "" ? value.slice(0, max) : undefined;

/** OTLP writes 64-bit integers as strings; receivers must accept both forms. */
function int(value: unknown): number | undefined {
  const number = typeof value === "string" && value !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number >= 0 && number <= 2_147_483_647
    ? Math.round(number)
    : undefined;
}

function anyValue(value: unknown, depth = 0): Json {
  const source = bag(value);
  if (depth > 32) return "[TRUNCATED:depth]";
  if (typeof source.stringValue === "string") return source.stringValue;
  if (typeof source.boolValue === "boolean") return source.boolValue;
  if (source.intValue !== undefined) {
    const number = Number(source.intValue);
    return Number.isSafeInteger(number) ? number : String(source.intValue);
  }
  if (source.doubleValue !== undefined) {
    const number = Number(source.doubleValue);
    return Number.isFinite(number) ? number : String(source.doubleValue);
  }
  if (source.arrayValue !== undefined) return list(bag(source.arrayValue).values).map((item) => anyValue(item, depth + 1));
  if (source.kvlistValue !== undefined) return Object.fromEntries(attributes(bag(source.kvlistValue).values, depth + 1));
  if (typeof source.bytesValue === "string") return "[bytes]";
  return null;
}

function attributes(value: unknown, depth = 0): Map<string, Json> {
  const result = new Map<string, Json>();
  for (const item of list(value)) {
    const { key, value: content } = bag(item);
    if (typeof key === "string" && key) result.set(key, anyValue(content, depth));
  }
  return result;
}

function isoTime(nanos: unknown): string | undefined {
  if (typeof nanos !== "string" && typeof nanos !== "number") return undefined;
  if (!/^\d{1,20}$/.test(String(nanos))) return undefined;
  // Through a string: a number this large, converted directly, shows its rounding error.
  const ms = Number(BigInt(String(nanos)) / 1_000_000n);
  return ms > 0 && ms < 253_402_300_800_000 ? new Date(ms).toISOString() : undefined;
}

const KINDS: Record<string, SpanKind> = {
  chat: "llm",
  text_completion: "llm",
  generate_content: "llm",
  embeddings: "embedding",
  retrieval: "retrieval",
  execute_tool: "tool",
  create_agent: "agent",
  invoke_agent: "agent",
  invoke_workflow: "chain",
};

/** Convention names that differ from the names used in the price catalogue. */
const PROVIDERS: Record<string, string> = {
  "gcp.gemini": "google",
  "gcp.gen_ai": "google",
  "gcp.vertex_ai": "google",
  gemini: "google",
  mistral_ai: "mistral",
  x_ai: "xai",
};

const CONTENT_KEYS = new Set([
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.system_instructions",
  "gen_ai.prompt",
  "gen_ai.completion",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "gen_ai.retrieval.query.text",
  "gen_ai.retrieval.documents",
]);
const INDEXED = /^gen_ai\.(prompt|completion)\.(\d{1,4})\.([\w.]{1,100})$/;

/** Span attributes can only hold text in some SDKs, so structured content often arrives as a JSON string. */
function parsed(value: Json | undefined): Json | undefined {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value) as Json;
  } catch {
    return value;
  }
}

/** `gen_ai.prompt.0.role`, `gen_ai.prompt.0.content`: one attribute per field. */
function indexed(attrs: Map<string, Json>, kind: "prompt" | "completion"): Json | undefined {
  const messages = new Map<number, JsonObject>();
  for (const [key, value] of attrs) {
    const match = INDEXED.exec(key);
    if (match?.[1] !== kind) continue;
    const index = Number(match[2]);
    messages.set(index, Object.fromEntries([...Object.entries(messages.get(index) ?? {}), [match[3]!, value]]));
  }
  if (!messages.size) return undefined;
  return [...messages].sort(([a], [b]) => a - b).map(([, message]) => message);
}

function content(attrs: Map<string, Json>): { input?: Json; output?: Json } {
  const get = (key: string) => parsed(attrs.get(key));
  let input =
    get("gen_ai.input.messages") ??
    get("gen_ai.prompt") ??
    indexed(attrs, "prompt") ??
    get("gen_ai.tool.call.arguments") ??
    get("gen_ai.retrieval.query.text");
  const system = get("gen_ai.system_instructions");
  if (system !== undefined) {
    const first = { role: "system", ...(Array.isArray(system) ? { parts: system } : { content: system }) };
    input = Array.isArray(input) ? [first, ...input] : input === undefined ? [first] : [first, { role: "user", content: input }];
  }
  const output =
    get("gen_ai.output.messages") ??
    get("gen_ai.completion") ??
    indexed(attrs, "completion") ??
    get("gen_ai.tool.call.result") ??
    get("gen_ai.retrieval.documents");
  return { input, output };
}

/** The same export sent twice gives the same ids; a changed span gives a new one. */
const eventId = (scope: string, body: JsonObject) =>
  `otlp:${scope}:${createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 32)}`;

const compact = (entries: Record<string, Json | undefined>): JsonObject =>
  Object.fromEntries(Object.entries(entries).filter((entry): entry is [string, Json] => entry[1] !== undefined));

export function otlpToEvents(request: unknown): OtlpResult {
  const result: OtlpResult = { events: [], spanCount: 0, rejected: 0, problem: null };
  const traces = new Map<string, JsonObject>();

  for (const resourceSpans of list(bag(request).resourceSpans)) {
    const resource = attributes(bag(bag(resourceSpans).resource).attributes);
    for (const scopeSpans of list(bag(resourceSpans).scopeSpans)) {
      const scope = str(bag(bag(scopeSpans).scope).name, 200);
      for (const item of list(bag(scopeSpans).spans)) {
        result.spanCount++;
        const span = readSpan(bag(item), resource, scope);
        if (typeof span === "string") {
          result.rejected++;
          result.problem ??= span;
          continue;
        }
        result.events.push({ id: eventId(`${span.traceId}:${span.body.id}`, span.body), type: "span", body: span.body });
        if (Object.keys(span.trace).length) {
          traces.set(span.traceId, { ...traces.get(span.traceId), ...span.trace, id: span.traceId });
        }
      }
    }
  }
  for (const [id, body] of traces) result.events.push({ id: eventId(`${id}:trace`, body), type: "trace", body });
  return result;
}

function readSpan(span: Bag, resource: Map<string, Json>, scope: string | undefined) {
  const traceId = String(span.traceId ?? "").toLowerCase();
  const id = String(span.spanId ?? "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) return "traceId must be 32 hex digits.";
  if (!/^[0-9a-f]{16}$/.test(id) || /^0+$/.test(id)) return "spanId must be 16 hex digits.";
  const parentId = String(span.parentSpanId ?? "").toLowerCase();
  const parentSpanId = /^[0-9a-f]{16}$/.test(parentId) && !/^0+$/.test(parentId) ? parentId : undefined;

  const attrs = attributes(span.attributes);
  let exceptionType: string | undefined;
  let exceptionMessage: string | undefined;
  for (const event of list(span.events)) {
    // Message content may be recorded on span events instead of on the span.
    for (const [key, value] of attributes(bag(event).attributes)) {
      if (CONTENT_KEYS.has(key) && !attrs.has(key)) attrs.set(key, value);
      if (key === "exception.type") exceptionType = str(value, 200);
      if (key === "exception.message") exceptionMessage = str(value, 100_000);
    }
  }

  const operation = str(attrs.get("gen_ai.operation.name"), 100);
  const provider = str(attrs.get("gen_ai.provider.name") ?? attrs.get("gen_ai.system"), 100)?.toLowerCase();
  const model = str(attrs.get("gen_ai.response.model"), 200) ?? str(attrs.get("gen_ai.request.model"), 200);
  let inputTokens = int(attrs.get("gen_ai.usage.input_tokens") ?? attrs.get("gen_ai.usage.prompt_tokens"));
  const outputTokens = int(attrs.get("gen_ai.usage.output_tokens") ?? attrs.get("gen_ai.usage.completion_tokens"));
  const cachedInputTokens = int(attrs.get("gen_ai.usage.cache_read.input_tokens"));
  // The convention includes cached tokens in the input. More cached than input shows a library that does not.
  if (inputTokens !== undefined && (cachedInputTokens ?? 0) > inputTokens) inputTokens += cachedInputTokens!;
  const firstChunkSeconds = attrs.get("gen_ai.response.time_to_first_chunk");
  const kind =
    KINDS[operation ?? ""] ?? (model && (inputTokens !== undefined || outputTokens !== undefined) ? "llm" : "other");

  const name = str(span.name, 500);
  const startedAt = isoTime(span.startTimeUnixNano);
  const endedAt = isoTime(span.endTimeUnixNano);
  const otelStatus = bag(span.status);
  const failed = otelStatus.code === 2 || otelStatus.code === "STATUS_CODE_ERROR";
  const status = failed ? "error" : endedAt ? "ok" : undefined;
  const errorType = str(attrs.get("error.type"), 200) ?? exceptionType;
  const errorMessage = str(otelStatus.message, 100_000) ?? exceptionMessage;

  const metadata: [string, Json][] = [];
  for (const [key, value] of resource) {
    if (/^(service\.|deployment\.environment)/.test(key)) metadata.push([`resource.${key}`, value]);
  }
  if (scope) metadata.push(["otel.scope.name", scope]);
  for (const [key, value] of attrs) if (!CONTENT_KEYS.has(key) && !INDEXED.test(key)) metadata.push([key, value]);

  const body = compact({
    id,
    traceId,
    parentSpanId,
    kind,
    name,
    status,
    provider: provider && (PROVIDERS[provider] ?? provider),
    model,
    startedAt,
    endedAt,
    ttftMs: typeof firstChunkSeconds === "number" && firstChunkSeconds >= 0 ? int(firstChunkSeconds * 1000) : undefined,
    inputTokens,
    cachedInputTokens: inputTokens === undefined ? undefined : cachedInputTokens,
    outputTokens,
    error: failed ? compact({ type: errorType, message: errorMessage }) : undefined,
    metadata: metadata.length ? Object.fromEntries(metadata) : undefined,
    ...content(attrs),
  });
  // The root span speaks for the trace; conversation and user ids may sit on any span.
  const trace = compact({
    ...(parentSpanId ? {} : { name, status, startedAt, endedAt }),
    sessionId: str(attrs.get("gen_ai.conversation.id") ?? attrs.get("session.id"), 200),
    userId: str(attrs.get("user.id") ?? attrs.get("enduser.id"), 200),
  });
  return { traceId, body, trace };
}
