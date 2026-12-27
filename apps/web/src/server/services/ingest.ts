import "server-only";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { ApiKeyContext } from "../auth/context";
import { db, type Executor } from "../db/client";
import { apiKeys, organizations, projects, type Json, type JsonObject } from "../db/schema";
import {
  eventSchema,
  MAX_EVENTS,
  mergeSpan,
  mergeTrace,
  prepareSpan,
  prepareTrace,
  spanBodySchema,
  traceBodySchema,
  type PreparedSpan,
  type PreparedTrace,
  type SpanPayload,
  type SpanState,
  type TraceState,
} from "../domain/telemetry";
import { hashToken } from "../lib/crypto";
import { env } from "../lib/env";
import { AppError } from "../lib/errors";
import { issues as zodIssues } from "../lib/http";
import { rateLimit } from "../lib/rate-limit";
import { applyCosts, saveTraces, toTraceState, type TraceRow } from "./rollup";
import { date, dateOrNull, texts, uuids } from "./sql";

// --- API keys ------------------------------------------------------------------

const badKey = () => new AppError("unauthenticated", "The API key is missing or not valid.");

/** One answer for every reason, so a caller cannot learn that a key once existed. */
export async function authenticateApiKey(header: string | null): Promise<ApiKeyContext> {
  const token = /^Bearer +(llmm_[A-Za-z0-9_-]{16,200})$/i.exec(header?.trim() ?? "")?.[1];
  if (!token) throw badKey();
  const [row] = await db()
    .select({
      apiKeyId: apiKeys.id,
      orgId: projects.orgId,
      projectId: apiKeys.projectId,
      environmentId: apiKeys.environmentId,
      isDemo: organizations.isDemo,
      capturePayloads: projects.capturePayloads,
      redactionEnabled: projects.redactionEnabled,
      stale: sql<boolean>`${apiKeys.lastUsedAt} is null or ${apiKeys.lastUsedAt} < now() - interval '1 minute'`,
    })
    .from(apiKeys)
    .innerJoin(projects, eq(projects.id, apiKeys.projectId))
    .innerJoin(organizations, eq(organizations.id, projects.orgId))
    .where(
      and(
        eq(apiKeys.keyHash, hashToken(token)),
        isNull(apiKeys.revokedAt),
        or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`)),
        isNull(projects.archivedAt),
      ),
    );
  if (!row) throw badKey();
  const { stale, ...context } = row;
  if (stale) await db().update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, context.apiKeyId));
  return context;
}

/**
 * Key check plus limits, for route handlers. Failed attempts have their own counter
 * that is only read after a failure, so nobody can use it to lock out a valid key.
 */
export async function authenticateRequest(request: Request): Promise<ApiKeyContext> {
  let context: ApiKeyContext;
  try {
    context = await authenticateApiKey(request.headers.get("authorization"));
  } catch (error) {
    if (error instanceof AppError && error.code === "unauthenticated") {
      const ip = env().TRUST_PROXY ? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 64) : null;
      await rateLimit(`api:bad-key:${ip || "all"}`, ip ? 60 : 600, 60);
    }
    throw error;
  }
  await rateLimit(`api:key:${context.apiKeyId}`, env().INGEST_RATE_LIMIT_PER_MINUTE, 60);
  return context;
}

/** The request limit says nothing about size, so events have a limit of their own. */
export async function countEvents(ctx: ApiKeyContext, count: number): Promise<void> {
  if (count) await rateLimit(`api:events:${ctx.apiKeyId}`, env().INGEST_EVENTS_PER_MINUTE, 60, count);
}

// --- Ingestion -------------------------------------------------------------------

export type RejectedEvent = { index: number; id: string | null; issues: { path: string; message: string }[] };
export type IngestResult = { accepted: number; duplicates: number; rejected: RejectedEvent[] };

type Valid = { index: number; eventId: string } & (
  | { type: "trace"; traceId: string; body: PreparedTrace }
  | { type: "span"; traceId: string; body: PreparedSpan }
);

/** Another batch changed the ground between a check and a write. The whole batch runs again. */
class Retry extends Error {}

export async function ingest(ctx: ApiKeyContext, events: readonly unknown[]): Promise<IngestResult> {
  if (events.length < 1 || events.length > MAX_EVENTS) {
    throw new AppError("invalid_request", `Send 1 to ${MAX_EVENTS} events in one request.`);
  }
  const receivedAt = new Date();
  const rejected = new Map<number, RejectedEvent>();
  const reject = (index: number, id: string | null, path: string, message: string) =>
    rejected.set(index, { index, id, issues: [{ path, message }] });

  // Validation and masking are the slow part, so they happen before any lock is taken.
  let valid = validate(ctx, events, rejected);
  valid = await rejectForeignPrompts(ctx, valid, reject);
  if (!valid.length) return { accepted: 0, duplicates: 0, rejected: [...rejected.values()] };

  for (let attempt = 1; ; attempt++) {
    const refused: [number, string, string, string][] = [];
    try {
      const counts = await db().transaction((tx) => write(tx, ctx, valid, receivedAt, (...args) => refused.push(args)));
      for (const args of refused) reject(...args);
      return { ...counts, rejected: [...rejected.values()].sort((a, b) => a.index - b.index) };
    } catch (error) {
      if (!isRetryable(error)) throw error;
      if (attempt >= 5) throw new AppError("unavailable", "The server is busy. Send the batch again.", { headers: { "retry-after": "1" } });
      await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt * (0.5 + Math.random())));
    }
  }
}

/** Serialization failure or deadlock: PostgreSQL rolled the batch back, so running it again is safe. */
function isRetryable(error: unknown): boolean {
  if (error instanceof Retry) return true;
  const code = (error as { cause?: { code?: string }; code?: string }).cause?.code ?? (error as { code?: string }).code;
  return code === "40001" || code === "40P01";
}

function validate(ctx: ApiKeyContext, events: readonly unknown[], rejected: Map<number, RejectedEvent>): Valid[] {
  const valid: Valid[] = [];
  events.forEach((raw, index) => {
    const event = eventSchema.safeParse(raw);
    if (!event.success) {
      const id = (raw as { id?: unknown } | null)?.id;
      const known = typeof id === "string" && /^[\w.:-]{1,128}$/.test(id) ? id : null;
      rejected.set(index, { index, id: known, issues: zodIssues(event.error) });
      return;
    }
    const { id: eventId, type } = event.data;
    if (type === "trace") {
      const body = traceBodySchema.safeParse(event.data.body);
      if (body.success) valid.push({ index, eventId, type, traceId: body.data.id, body: prepareTrace(body.data, ctx) });
      else rejected.set(index, { index, id: eventId, issues: zodIssues(body.error) });
    } else {
      const body = spanBodySchema.safeParse(event.data.body);
      if (body.success) valid.push({ index, eventId, type, traceId: body.data.traceId, body: prepareSpan(body.data, ctx) });
      else rejected.set(index, { index, id: eventId, issues: zodIssues(body.error) });
    }
  });
  return valid;
}

async function rejectForeignPrompts(
  ctx: ApiKeyContext,
  valid: Valid[],
  reject: (index: number, id: string, path: string, message: string) => void,
): Promise<Valid[]> {
  const wanted = new Set(valid.flatMap((event) => (event.type === "span" && event.body.promptVersionId) || []));
  if (!wanted.size) return valid;
  const { rows } = await db().execute<{ id: string }>(sql`
    select v.id from prompt_versions v join prompts p on p.id = v.prompt_id
    where p.project_id = ${ctx.projectId} and v.id = any(${uuids([...wanted])})`);
  const known = new Set(rows.map((row) => row.id));
  return valid.filter((event) => {
    if (event.type === "trace" || !event.body.promptVersionId || known.has(event.body.promptVersionId.toLowerCase())) return true;
    reject(event.index, event.eventId, "promptVersionId", "No prompt version with this id exists in the project.");
    return false;
  });
}

/**
 * One batch, one transaction. Locks are always taken in the same order (event ids,
 * then traces, each sorted), and a span is only written while its trace is locked. So
 * batches cannot deadlock, and the read-merge-write below never loses an update.
 */
async function write(
  tx: Executor,
  ctx: ApiKeyContext,
  valid: Valid[],
  receivedAt: Date,
  refuse: (index: number, id: string, path: string, message: string) => void,
): Promise<{ accepted: number; duplicates: number }> {
  const events = await refuseConflicts(tx, ctx, valid, refuse);
  if (!events.length) return { accepted: 0, duplicates: 0 };

  // The id is claimed in the same transaction as the data: a failed batch frees it again.
  const claimed = await tx.execute<{ event_id: string }>(sql`
    insert into ingest_events (project_id, event_id)
    select ${ctx.projectId}::uuid, id from unnest(${texts(events.map((event) => event.eventId))}) as id
    group by id order by id
    on conflict do nothing returning event_id`);
  const unclaimed = new Set(claimed.rows.map((row) => row.event_id));
  // `delete` is true once per id, which also drops an id repeated inside the batch.
  const fresh = events.filter((event) => unclaimed.delete(event.eventId));
  if (!fresh.length) return { accepted: 0, duplicates: events.length };

  const traces = await lockTraces(tx, ctx, [...new Set(fresh.map((event) => event.traceId))], receivedAt);
  const { spans, payloads, unpriced } = await mergeSpans(tx, ctx, fresh, receivedAt);
  if (unpriced.length) await applyCosts(tx, ctx.orgId, unpriced);
  await saveSpans(tx, ctx, spans);
  await savePayloads(tx, ctx.projectId, payloads);

  // A trace created here starts with its first span, not at the time of receipt.
  for (const span of spans) {
    const entry = traces.get(span.traceId)!;
    if (entry.isNew && span.startedAt < (entry.firstSpan ?? new Date(8.64e15))) entry.firstSpan = span.startedAt;
  }
  for (const entry of traces.values()) if (entry.firstSpan) entry.state.startedAt = entry.firstSpan;
  for (const event of fresh) {
    if (event.type !== "trace") continue;
    const entry = traces.get(event.traceId)!;
    entry.state = mergeTrace(entry.state, event.body, entry.isNew, receivedAt);
    entry.isNew = false;
  }
  await saveTraces(tx, ctx.projectId, [...traces.values()].map((entry) => entry.state));
  return { accepted: fresh.length, duplicates: events.length - fresh.length };
}

/** A key writes to its own environment only, and a span stays in the trace it was first sent with. */
async function refuseConflicts(
  tx: Executor,
  ctx: ApiKeyContext,
  valid: Valid[],
  refuse: (index: number, id: string, path: string, message: string) => void,
): Promise<Valid[]> {
  const spanIds = valid.flatMap((event) => (event.type === "span" ? event.body.id : []));
  const foreign = await tx.execute<{ id: string }>(sql`
    select id from traces
    where project_id = ${ctx.projectId} and id = any(${texts([...new Set(valid.map((event) => event.traceId))])})
      and environment_id <> ${ctx.environmentId}`);
  const known = await tx.execute<{ id: string; trace_id: string }>(sql`
    select id, trace_id from spans where project_id = ${ctx.projectId} and id = any(${texts(spanIds)})`);
  const foreignTraces = new Set(foreign.rows.map((row) => row.id));
  const traceOf = new Map(known.rows.map((row) => [row.id, row.trace_id]));

  return valid.filter((event) => {
    if (foreignTraces.has(event.traceId)) {
      const path = event.type === "trace" ? "id" : "traceId";
      refuse(event.index, event.eventId, path, "This trace belongs to another environment of the project.");
      return false;
    }
    if (event.type === "span") {
      const traceId = traceOf.get(event.body.id) ?? event.traceId;
      traceOf.set(event.body.id, traceId);
      if (traceId !== event.traceId) {
        refuse(event.index, event.eventId, "traceId", "A span with this id already belongs to another trace.");
        return false;
      }
    }
    return true;
  });
}

type LockedTrace = { state: TraceState; isNew: boolean; firstSpan?: Date };

/** Creates missing traces as placeholders and locks every one of them until the commit. */
async function lockTraces(tx: Executor, ctx: ApiKeyContext, ids: string[], receivedAt: Date) {
  const { rows } = await tx.execute<TraceRow & { is_new: boolean }>(sql`
    insert into traces as t (project_id, id, environment_id, name, started_at)
    select ${ctx.projectId}::uuid, id, ${ctx.environmentId}::uuid, id, ${receivedAt.toISOString()}::timestamptz
    from unnest(${texts(ids)}) as id order by id
    on conflict (project_id, id) do update set updated_at = now() where t.environment_id = excluded.environment_id
    returning t.id, t.name, t.status, t.user_id, t.session_id, t.tags, t.metadata, t.started_at, t.ended_at, t.xmax = 0 as is_new`);
  if (rows.length !== ids.length) throw new Retry();
  return new Map(
    rows.map((row): [string, LockedTrace] => [row.id, { state: toTraceState(row), isNew: row.is_new }]),
  );
}

type SpanRow = {
  id: string;
  trace_id: string;
  parent_span_id: string | null;
  kind: SpanState["kind"];
  name: string;
  status: SpanState["status"];
  provider: string | null;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  latency_ms: number | null;
  ttft_ms: number | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | null;
  cost_source: SpanState["costSource"];
  price_id: string | null;
  error_type: string | null;
  error_message: string | null;
  metadata: JsonObject;
  prompt_version_id: string | null;
};

const toSpan = (row: SpanRow): SpanState => ({
  id: row.id,
  traceId: row.trace_id,
  parentSpanId: row.parent_span_id,
  kind: row.kind,
  name: row.name,
  status: row.status,
  provider: row.provider,
  model: row.model,
  startedAt: date(row.started_at),
  endedAt: dateOrNull(row.ended_at),
  latencyMs: row.latency_ms,
  ttftMs: row.ttft_ms,
  inputTokens: row.input_tokens,
  cachedInputTokens: row.cached_input_tokens,
  outputTokens: row.output_tokens,
  costUsd: row.cost_usd,
  costSource: row.cost_source,
  priceId: row.price_id,
  errorType: row.error_type,
  errorMessage: row.error_message,
  metadata: row.metadata,
  promptVersionId: row.prompt_version_id,
});

/** Everything a calculated cost depends on. While it is unchanged, the span keeps the price it was given. */
const costBasis = (span: SpanState) =>
  JSON.stringify([span.kind, span.provider, span.model, span.startedAt, span.inputTokens, span.cachedInputTokens, span.outputTokens]);

async function mergeSpans(tx: Executor, ctx: ApiKeyContext, fresh: Valid[], receivedAt: Date) {
  const ids = [...new Set(fresh.flatMap((event) => (event.type === "span" ? event.body.id : [])))];
  const spans = new Map<string, SpanState>();
  const payloads = new Map<string, SpanPayload>();
  if (!ids.length) return { spans: [], payloads, unpriced: [] };

  const { rows } = await tx.execute<SpanRow>(sql`
    select id, trace_id, parent_span_id, kind, name, status, provider, model, started_at, ended_at, latency_ms, ttft_ms,
      input_tokens, cached_input_tokens, output_tokens, cost_usd, cost_source, price_id, error_type, error_message,
      metadata, prompt_version_id
    from spans where project_id = ${ctx.projectId} and id = any(${texts(ids)})`);
  const before = new Map<string, string>();
  for (const row of rows) {
    const span = toSpan(row);
    spans.set(span.id, span);
    before.set(span.id, costBasis(span));
  }
  for (const event of fresh) {
    if (event.type !== "span") continue;
    const { id, payload } = event.body;
    const stored = spans.get(id);
    if (stored && stored.traceId !== event.traceId) throw new Retry();
    spans.set(id, mergeSpan(stored, event.body, receivedAt));
    if ("input" in payload || "output" in payload) {
      const earlier = payloads.get(id);
      payloads.set(id, { ...earlier, ...payload, redactions: (earlier?.redactions ?? 0) + payload.redactions });
    }
  }
  const unpriced = [...spans.values()].filter((span) => span.costSource !== "provided" && before.get(span.id) !== costBasis(span));
  return { spans: [...spans.values()], payloads, unpriced };
}

async function saveSpans(tx: Executor, ctx: ApiKeyContext, spans: SpanState[]): Promise<void> {
  if (!spans.length) return;
  const { rowCount } = await tx.execute(sql`
    insert into spans as s (project_id, environment_id, id, trace_id, parent_span_id, kind, name, status, provider, model,
      started_at, ended_at, latency_ms, ttft_ms, input_tokens, cached_input_tokens, output_tokens, cost_usd, cost_source,
      price_id, error_type, error_message, metadata, prompt_version_id)
    select ${ctx.projectId}::uuid, ${ctx.environmentId}::uuid, "id", "traceId", "parentSpanId", "kind", "name", "status",
      "provider", "model", "startedAt", "endedAt", "latencyMs", "ttftMs", "inputTokens", "cachedInputTokens", "outputTokens",
      "costUsd", "costSource", "priceId", "errorType", "errorMessage", "metadata", "promptVersionId"
    from json_to_recordset(${JSON.stringify(spans)}::json) as r(
      "id" text, "traceId" text, "parentSpanId" text, "kind" span_kind, "name" text, "status" run_status, "provider" text,
      "model" text, "startedAt" timestamptz, "endedAt" timestamptz, "latencyMs" int, "ttftMs" int, "inputTokens" int,
      "cachedInputTokens" int, "outputTokens" int, "costUsd" numeric, "costSource" cost_source, "priceId" uuid,
      "errorType" text, "errorMessage" text, "metadata" jsonb, "promptVersionId" uuid)
    order by "id"
    on conflict (project_id, id) do update set
      parent_span_id = excluded.parent_span_id, kind = excluded.kind, name = excluded.name, status = excluded.status,
      provider = excluded.provider, model = excluded.model, started_at = excluded.started_at, ended_at = excluded.ended_at,
      latency_ms = excluded.latency_ms, ttft_ms = excluded.ttft_ms, input_tokens = excluded.input_tokens,
      cached_input_tokens = excluded.cached_input_tokens, output_tokens = excluded.output_tokens, cost_usd = excluded.cost_usd,
      cost_source = excluded.cost_source, price_id = excluded.price_id, error_type = excluded.error_type,
      error_message = excluded.error_message, metadata = excluded.metadata, prompt_version_id = excluded.prompt_version_id,
      updated_at = now()
    where s.trace_id = excluded.trace_id`);
  // Another batch created one of these ids under a different trace a moment ago.
  if (rowCount !== spans.length) throw new Retry();
}

async function savePayloads(tx: Executor, projectId: string, payloads: Map<string, SpanPayload>): Promise<void> {
  if (!payloads.size) return;
  // A JSON null is a real answer, but json_to_recordset turns it into SQL NULL, which here means "not sent".
  const rows = [...payloads].map(([id, payload]) => ({
    id,
    input: payload.input as Json,
    output: payload.output as Json,
    hasInput: "input" in payload,
    hasOutput: "output" in payload,
    redactions: payload.redactions,
  }));
  await tx.execute(sql`
    insert into span_payloads as p (project_id, span_id, input, output, input_bytes, output_bytes, redactions)
    select ${projectId}::uuid, "id",
      case when "hasInput" then coalesce("input", 'null'::jsonb) end,
      case when "hasOutput" then coalesce("output", 'null'::jsonb) end,
      case when "hasInput" then coalesce(octet_length("input"::text), 4) else 0 end,
      case when "hasOutput" then coalesce(octet_length("output"::text), 4) else 0 end,
      "redactions"
    from json_to_recordset(${JSON.stringify(rows)}::json)
      as r("id" text, "input" jsonb, "output" jsonb, "hasInput" boolean, "hasOutput" boolean, "redactions" int)
    order by "id"
    on conflict (project_id, span_id) do update set
      input = coalesce(excluded.input, p.input),
      output = coalesce(excluded.output, p.output),
      input_bytes = case when excluded.input is null then p.input_bytes else excluded.input_bytes end,
      output_bytes = case when excluded.output is null then p.output_bytes else excluded.output_bytes end,
      redactions = excluded.redactions
        + case when excluded.input is null or excluded.output is null then p.redactions else 0 end`);
}

/** The body of POST /ingest. Single events are checked later, so one bad event cannot fail the batch. */
export const ingestRequestSchema = z.strictObject({ events: z.array(z.unknown()).min(1).max(MAX_EVENTS) });
