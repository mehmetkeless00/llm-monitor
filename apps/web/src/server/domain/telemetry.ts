import { z } from "zod";
import type { costSource, Json, JsonObject, runStatus, spanKind } from "../db/schema";
import { cleanJson, cleanString, cutString, truncateJson } from "./payload";
import { holdsCredential, redact, redactString } from "./redaction";

export type RunStatus = (typeof runStatus.enumValues)[number];
export type SpanKind = (typeof spanKind.enumValues)[number];
export type CostSource = (typeof costSource.enumValues)[number];

export const MAX_EVENTS = 500;
/** An input or an output over this many bytes of JSON is shortened with a visible marker. */
export const MAX_PAYLOAD_BYTES = 256 * 1024;
export const MAX_METADATA_BYTES = 32 * 1024;
/** What repeated updates may add up to. Later keys are dropped past this. */
export const MAX_MERGED_METADATA_BYTES = 128 * 1024;
const MAX_ERROR_CHARS = 8_000;
/** What is masked before an error message is cut to its final length. */
const MAX_RAW_ERROR_CHARS = 64_000;
const MAX_INT = 2_147_483_647;
const HOUR = 3_600_000;

// --- What clients may send (docs/API.md) -----------------------------------

const idSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,128}$/, "Use 1 to 128 letters, digits, or _ - . :")
  .refine((id) => !holdsCredential(id), "This looks like a credential. Do not use one as an id.");
const text = (max: number) => z.string().max(max).transform(cleanString);
const time = z.iso
  .datetime({ offset: true, message: "Use an ISO 8601 time with a zone, such as 2026-01-01T10:00:00.000Z." })
  .transform((value) => new Date(value))
  .refine((date) => date.getTime() >= 0, "Use a time after 1970.");
const count = z.number().int().min(0).max(MAX_INT);
const metadata = z.record(z.string(), z.unknown());
const status = z.enum(["running", "ok", "error"]);

const period = (body: { startedAt?: Date; endedAt?: Date }, ctx: z.RefinementCtx) => {
  // Runs even when a field was refused, and a refused time is still a string.
  if (ctx.issues.length) return;
  if (body.startedAt && body.startedAt.getTime() > Date.now() + HOUR) {
    ctx.addIssue({ code: "custom", path: ["startedAt"], message: "The start is more than one hour in the future." });
  }
  if (body.startedAt && body.endedAt && body.endedAt < body.startedAt) {
    ctx.addIssue({ code: "custom", path: ["endedAt"], message: "The end is before the start." });
  }
};

export const traceBodySchema = z
  .strictObject({
    id: idSchema,
    name: text(500).optional(),
    status: status.optional(),
    userId: text(200).optional(),
    sessionId: text(200).optional(),
    tags: z.array(text(100).pipe(z.string().min(1))).max(20).optional(),
    metadata: metadata.optional(),
    startedAt: time.optional(),
    endedAt: time.optional(),
  })
  .superRefine(period);

export const spanBodySchema = z
  .strictObject({
    id: idSchema,
    traceId: idSchema,
    parentSpanId: idSchema.optional(),
    kind: z.enum(["llm", "embedding", "retrieval", "tool", "agent", "chain", "other"]).optional(),
    name: text(500).optional(),
    status: status.optional(),
    provider: text(100).optional(),
    model: text(200).optional(),
    startedAt: time.optional(),
    endedAt: time.optional(),
    ttftMs: z.number().min(0).max(MAX_INT).transform(Math.round).optional(),
    inputTokens: count.optional(),
    cachedInputTokens: count.optional(),
    outputTokens: count.optional(),
    // Low enough that no trace total can overflow its column.
    costUsd: z.number().min(0).max(10_000).optional(),
    error: z.strictObject({ type: text(200).optional(), message: z.string().optional() }).optional(),
    metadata: metadata.optional(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    promptVersionId: z.guid("Use the id of a prompt version.").optional(),
  })
  .superRefine((body, ctx) => {
    period(body, ctx);
    if (!ctx.issues.length && body.inputTokens !== undefined && (body.cachedInputTokens ?? 0) > body.inputTokens) {
      ctx.addIssue({
        code: "custom",
        path: ["cachedInputTokens"],
        message: "This is more than inputTokens, which must include the cached tokens.",
      });
    }
  });

export const eventSchema = z.strictObject({
  id: idSchema,
  type: z.enum(["trace", "span"]),
  body: z.record(z.string(), z.unknown()),
});

export type TraceBody = z.infer<typeof traceBodySchema>;
export type SpanBody = z.infer<typeof spanBodySchema>;

// --- Preparing for storage ---------------------------------------------------

export type CapturePolicy = { capturePayloads: boolean; redactionEnabled: boolean };
/** `input` and `output` are absent when the client did not send them, or may not store them. */
export type SpanPayload = { input?: Json; output?: Json; redactions: number };

const maskText = (value: string | undefined, policy: CapturePolicy) =>
  value === undefined || !policy.redactionEnabled ? value : redactString(value).value;

/** Clean, then mask, then shorten: masking must see a secret whole. */
function prepare(value: unknown, maxBytes: number, policy: CapturePolicy): { value: Json; count: number } {
  // Room for the marker, so plain text is shortened once and not again below.
  const clean = cleanJson(value, maxBytes - 500);
  const masked = policy.redactionEnabled ? redact(clean) : { value: clean, count: 0 };
  return { value: truncateJson(masked.value, maxBytes), count: masked.count };
}

const prepareMetadata = (value: Record<string, unknown> | undefined, policy: CapturePolicy) =>
  value === undefined ? undefined : (prepare(value, MAX_METADATA_BYTES, policy).value as JsonObject);

export function prepareTrace(body: TraceBody, policy: CapturePolicy) {
  return {
    ...body,
    name: maskText(body.name, policy),
    userId: maskText(body.userId, policy),
    sessionId: maskText(body.sessionId, policy),
    tags: body.tags && [...new Set(body.tags.map((tag) => maskText(tag, policy)!))],
    metadata: prepareMetadata(body.metadata, policy),
  };
}
export type PreparedTrace = ReturnType<typeof prepareTrace>;

export function prepareSpan(body: SpanBody, policy: CapturePolicy) {
  const { input, output, ...rest } = body;
  const payload: SpanPayload = { redactions: 0 };
  if (policy.capturePayloads) {
    for (const [name, value] of [["input", input], ["output", output]] as const) {
      if (value === undefined) continue;
      const ready = prepare(value, MAX_PAYLOAD_BYTES, policy);
      payload[name] = ready.value;
      payload.redactions += ready.count;
    }
  }
  const message = body.error?.message;
  return {
    ...rest,
    name: maskText(body.name, policy),
    provider: maskText(body.provider, policy),
    model: maskText(body.model, policy),
    error: body.error && {
      type: maskText(body.error.type, policy),
      message:
        message === undefined
          ? undefined
          : cutString(maskText(cutString(cleanString(message), MAX_RAW_ERROR_CHARS), policy)!, MAX_ERROR_CHARS),
    },
    metadata: prepareMetadata(body.metadata, policy),
    payload,
  };
}
export type PreparedSpan = ReturnType<typeof prepareSpan>;

// --- Merging -------------------------------------------------------------------

/**
 * A finished status is explicit. An error without a status means the run failed.
 * `running` is the starting state, so it carries no news and is ignored.
 */
const reported = (sent: RunStatus | undefined, hasError = false): RunStatus | undefined =>
  sent === "running" ? undefined : (sent ?? (hasError ? "error" : undefined));

/** A clock can jump back between two updates. No latency is better than a negative one. */
export function latency(startedAt: Date, endedAt: Date | null): number | null {
  if (!endedAt || endedAt < startedAt) return null;
  return Math.min(endedAt.getTime() - startedAt.getTime(), MAX_INT);
}

/** First sight without a start: the time of receipt, unless the run had already ended by then. */
const firstStart = (body: { startedAt?: Date; endedAt?: Date }, receivedAt: Date) =>
  body.startedAt ?? (body.endedAt && body.endedAt < receivedAt ? body.endedAt : receivedAt);

/** Within one batch. The result is a change, which PostgreSQL merges into what is stored, see `mergedMetadata`. */
function mergeMetadata(stored: JsonObject, sent: JsonObject | undefined): JsonObject {
  if (!sent) return stored;
  // fromEntries, not a spread, keeps a "__proto__" key as plain data.
  const merged = Object.fromEntries([...Object.entries(stored), ...Object.entries(sent)]);
  return Buffer.byteLength(JSON.stringify(merged)) > MAX_MERGED_METADATA_BYTES ? stored : merged;
}

export type SpanState = {
  id: string;
  traceId: string;
  parentSpanId: string | null;
  kind: SpanKind;
  name: string;
  status: RunStatus;
  provider: string | null;
  model: string | null;
  startedAt: Date;
  endedAt: Date | null;
  latencyMs: number | null;
  ttftMs: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  costUsd: string | null;
  costSource: CostSource | null;
  priceId: string | null;
  errorType: string | null;
  errorMessage: string | null;
  /** Only what this batch adds. Stored metadata is never loaded: a small batch could name many large records. */
  metadata: JsonObject;
  promptVersionId: string | null;
};

/** Applies one update to a span. Pure, so any split of events into batches gives the same row. */
export function mergeSpan(stored: SpanState | undefined, sent: PreparedSpan, receivedAt: Date): SpanState {
  const base: SpanState = stored ?? {
    id: sent.id,
    traceId: sent.traceId,
    parentSpanId: null,
    kind: "other",
    name: sent.id,
    status: "running",
    provider: null,
    model: null,
    startedAt: firstStart(sent, receivedAt),
    endedAt: null,
    latencyMs: null,
    ttftMs: null,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    costUsd: null,
    costSource: null,
    priceId: null,
    errorType: null,
    errorMessage: null,
    metadata: {},
    promptVersionId: null,
  };
  const next: SpanState = {
    ...base,
    parentSpanId: sent.parentSpanId ?? base.parentSpanId,
    kind: sent.kind ?? base.kind,
    name: sent.name ?? base.name,
    provider: sent.provider ?? base.provider,
    model: sent.model ?? base.model,
    startedAt: sent.startedAt ?? base.startedAt,
    endedAt: sent.endedAt ?? base.endedAt,
    ttftMs: sent.ttftMs ?? base.ttftMs,
    inputTokens: sent.inputTokens ?? base.inputTokens,
    cachedInputTokens: sent.cachedInputTokens ?? base.cachedInputTokens,
    outputTokens: sent.outputTokens ?? base.outputTokens,
    errorType: sent.error ? (sent.error.type ?? null) : base.errorType,
    errorMessage: sent.error ? (sent.error.message ?? null) : base.errorMessage,
    metadata: mergeMetadata(base.metadata, sent.metadata),
    promptVersionId: sent.promptVersionId ?? base.promptVersionId,
  };
  next.status = reported(sent.status, Boolean(sent.error)) ?? base.status;
  if (next.status === "running" && next.endedAt) {
    next.status = next.errorType !== null || next.errorMessage !== null ? "error" : "ok";
  }
  next.latencyMs = latency(next.startedAt, next.endedAt);
  if (sent.costUsd !== undefined) {
    Object.assign(next, { costUsd: String(sent.costUsd), costSource: "provided", priceId: null });
  }
  return next;
}

export type TraceState = {
  id: string;
  name: string;
  status: RunStatus;
  userId: string | null;
  sessionId: string | null;
  tags: string[];
  /** Only what this batch adds. Stored metadata is never loaded: a small batch could name many large records. */
  metadata: JsonObject;
  startedAt: Date;
  endedAt: Date | null;
};

/**
 * True while no trace event has named or ended the trace, normally because only its
 * spans have arrived. Its status, start and latency then follow the spans.
 */
export const isPlaceholder = (trace: Pick<TraceState, "id" | "name" | "endedAt">) =>
  trace.endedAt === null && trace.name === trace.id;

export function mergeTrace(stored: TraceState, sent: PreparedTrace, isNew: boolean, receivedAt: Date): TraceState {
  const next: TraceState = {
    ...stored,
    name: sent.name ?? stored.name,
    userId: sent.userId ?? stored.userId,
    sessionId: sent.sessionId ?? stored.sessionId,
    tags: sent.tags ?? stored.tags,
    metadata: mergeMetadata(stored.metadata, sent.metadata),
    startedAt: sent.startedAt ?? (isNew ? firstStart(sent, receivedAt) : stored.startedAt),
    endedAt: sent.endedAt ?? stored.endedAt,
  };
  // A status that was derived from spans, on a trace that has not ended, gives way to `running`.
  const current = stored.endedAt === null ? "running" : stored.status;
  next.status = reported(sent.status) ?? current;
  if (next.status === "running" && next.endedAt) next.status = "ok";
  // A finished trace always has an end; that is also what tells it from a derived status.
  if (next.status !== "running" && !next.endedAt) {
    next.endedAt = receivedAt > next.startedAt ? receivedAt : next.startedAt;
  }
  return next;
}

/** Totals of a trace's spans, as read back from the database. */
export type SpanTotals = {
  firstStart: Date;
  lastEnd: Date | null;
  running: number;
  failed: number;
  roots: number;
  failedRoots: number;
};

/**
 * What a placeholder trace shows. Its root spans decide the status when there are any,
 * otherwise every span counts. An earlier start that a trace event sent is kept.
 */
export function deriveTrace(trace: Pick<TraceState, "startedAt">, totals: SpanTotals): { status: RunStatus; startedAt: Date; latencyMs: number | null } {
  const failed = totals.roots ? totals.failedRoots : totals.failed;
  const status: RunStatus = totals.running ? "running" : failed ? "error" : "ok";
  const startedAt = trace.startedAt < totals.firstStart ? trace.startedAt : totals.firstStart;
  return { status, startedAt, latencyMs: status === "running" ? null : latency(startedAt, totals.lastEnd) };
}
