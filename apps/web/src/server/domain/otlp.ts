import { createHash } from "node:crypto";
import type { Json, JsonObject } from "../db/schema";
import { cleanJson } from "./payload";
import { redactString } from "./redaction";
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
/** Masks a text before cutting it: half a key would no longer look like one. */
const str = (value: unknown, max: number): string | undefined =>
  typeof value !== "string" || value === "" ? undefined : value.length <= max ? value : redactString(value.slice(0, max + 4_000)).value.slice(0, max);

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
/** Where OpenInference, the Vercel AI SDK and OpenLLMetry put prompts and answers. First match wins. */
const OTHER_INPUT = ["ai.prompt.messages", "ai.prompt", "ai.toolCall.args", "traceloop.entity.input", "input.value"];
const OTHER_OUTPUT = ["ai.response.text", "ai.response.toolCalls", "ai.response.object", "ai.toolCall.result", "traceloop.entity.output", "output.value"];
for (const key of [...OTHER_INPUT, ...OTHER_OUTPUT]) CONTENT_KEYS.add(key);
const INDEXED = /^(?:gen_ai\.(prompt|completion)|llm\.(input|output)_messages)\.(\d{1,4})\.(?:message\.)?([\w.]{1,100})$/;

/**
 * The only attributes kept when a project stores no payloads. A list of what is
 * safe, because any library may put a prompt under a name nobody here has heard of.
 */
const SAFE_WITHOUT_CONTENT =
  /^(?:resource\.(?:service|deployment)\.[\w.]+|otel\.scope\.name|gen_ai\.(?:system|provider\.name|operation\.name|conversation\.id|output\.type|agent\.(?:id|name|version)|tool\.(?:name|type|call\.id)|request\.[\w.]+|response\.(?:id|model|finish_reasons|time_to_first_chunk)|usage\.[\w.]+)|error\.type|exception\.type|server\.(?:address|port)|http\.(?:request\.method|response\.status_code|method|status_code)|db\.system(?:\.name)?|rpc\.(?:system|service|method)|llm\.(?:model_name|provider|system|token_count\.[\w.]+)|openinference\.span\.kind|traceloop\.span\.kind)$/;

/** Values that may still be parsed from text in this request. What does not fit is stored as text. */
type Room = { values: number };
const MAX_PARSED_VALUES = 400_000;

/** Span attributes can only hold text in some SDKs, so structured content often arrives as a JSON string. */
function parsed(value: Json | undefined, room: Room): Json | undefined {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  let separators = 0;
  for (let i = 0; i < value.length; i++) if (",[{".includes(value[i]!) && ++separators > room.values) return value;
  room.values -= separators;
  try {
    // The text can hide any nesting, and every later step recurses.
    return cleanJson(JSON.parse(value), Infinity);
  } catch {
    return value;
  }
}

/** `gen_ai.prompt.0.role`, `gen_ai.prompt.0.content`: one attribute per field. */
function indexed(attrs: Map<string, Json>, kind: "prompt" | "completion"): Json | undefined {
  const messages = new Map<number, JsonObject>();
  for (const [key, value] of attrs) {
    const match = INDEXED.exec(key);
    const side = match?.[1] ?? (match?.[2] === "input" ? "prompt" : "completion");
    if (!match || side !== kind) continue;
    const index = Number(match[3]);
    const message = messages.get(index) ?? {};
    // Defined, not assigned: a field may be called "__proto__".
    Object.defineProperty(message, match[4]!, { value, enumerable: true, configurable: true, writable: true });
    messages.set(index, message);
  }
  if (!messages.size) return undefined;
  return [...messages].sort(([a], [b]) => a - b).map(([, message]) => message);
}

function content(attrs: Map<string, Json>, room: Room): { input?: Json; output?: Json } {
  const get = (key: string) => parsed(attrs.get(key), room);
  const first = (keys: string[]) => get(keys.find((key) => attrs.has(key)) ?? "");
  let input =
    get("gen_ai.input.messages") ??
    get("gen_ai.prompt") ??
    indexed(attrs, "prompt") ??
    get("gen_ai.tool.call.arguments") ??
    get("gen_ai.retrieval.query.text") ??
    first(OTHER_INPUT);
  const system = get("gen_ai.system_instructions");
  if (system !== undefined) {
    const opening = { role: "system", ...(Array.isArray(system) ? { parts: system } : { content: system }) };
    input = Array.isArray(input) ? [opening, ...input] : input === undefined ? [opening] : [opening, { role: "user", content: input }];
  }
  const output =
    get("gen_ai.output.messages") ??
    get("gen_ai.completion") ??
    indexed(attrs, "completion") ??
    get("gen_ai.tool.call.result") ??
    get("gen_ai.retrieval.documents") ??
    first(OTHER_OUTPUT);
  return { input, output };
}

/** The same export sent twice gives the same ids; a changed span gives a new one. */
const eventId = (scope: string, body: JsonObject) =>
  `otlp:${scope}:${createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 32)}`;

const compact = (entries: Record<string, Json | undefined>): JsonObject =>
  Object.fromEntries(Object.entries(entries).filter((entry): entry is [string, Json] => entry[1] !== undefined));

/** Exporters send 512 spans at a time by default. */
export const MAX_OTLP_SPANS = 5_000;
export class TooManySpans extends Error {}

/** Resource attributes are copied into every span, so they are cut once, before the copying. */
function resourceMetadata(value: unknown): [string, Json][] {
  const kept: [string, Json][] = [];
  for (const [key, item] of attributes(value)) {
    if (kept.length >= 8) break;
    if (key.length > 100 || !/^(?:service\.|deployment\.environment)/.test(key)) continue;
    kept.push([`resource.${key}`, typeof item === "string" ? (str(item, 200) ?? "") : item !== null && typeof item === "object" ? "[TRUNCATED]" : item]);
  }
  return kept;
}

export function otlpToEvents(request: unknown, { captureContent = true }: { captureContent?: boolean } = {}): OtlpResult {
  const result: OtlpResult = { events: [], spanCount: 0, rejected: 0, problem: null };
  const traces = new Map<string, JsonObject>();
  const room = { values: MAX_PARSED_VALUES };

  for (const resourceSpans of list(bag(request).resourceSpans)) {
    const resource = resourceMetadata(bag(bag(resourceSpans).resource).attributes);
    for (const scopeSpans of list(bag(resourceSpans).scopeSpans)) {
      const scope = str(bag(bag(scopeSpans).scope).name, 200);
      for (const item of list(bag(scopeSpans).spans)) {
        if (++result.spanCount > MAX_OTLP_SPANS) throw new TooManySpans();
        const span = readSpan(bag(item), resource, scope, captureContent, room);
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

function readSpan(span: Bag, resource: [string, Json][], scope: string | undefined, captureContent: boolean, room: Room) {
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

  const metadata = [...resource];
  if (scope) metadata.push(["otel.scope.name", scope]);
  for (const [key, value] of attrs) {
    if (captureContent ? !CONTENT_KEYS.has(key) && !INDEXED.test(key) : SAFE_WITHOUT_CONTENT.test(key)) metadata.push([key, value]);
  }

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
    ...(captureContent ? content(attrs, room) : {}),
  });
  // The root span speaks for the trace; conversation and user ids may sit on any span.
  const trace = compact({
    ...(parentSpanId ? {} : { name, status, startedAt, endedAt }),
    sessionId: str(attrs.get("gen_ai.conversation.id") ?? attrs.get("session.id"), 200),
    userId: str(attrs.get("user.id") ?? attrs.get("enduser.id"), 200),
  });
  return { traceId, body, trace };
}
