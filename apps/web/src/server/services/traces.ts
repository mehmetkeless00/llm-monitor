import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { readableProjectIds, requireProject, type AuthContext } from "../auth/context";
import { db } from "../db/client";
import { runStatus, spanKind, type Json, type JsonObject } from "../db/schema";
import type { CostSource, RunStatus, SpanKind } from "../domain/telemetry";
import { cleanString } from "../domain/payload";
import { AppError, notFound } from "../lib/errors";
import { MAX_READS_PER_OWNER, parseCost, readerOf, reserveRead, ROW_COST } from "../lib/read-budget";
import { date, dateOrNull, likePattern, num, numOrNull, uuids } from "./sql";

const optionalText = z.string().trim().max(200).optional().transform((value) => (value ? cleanString(value) : undefined));

/** Also fits URL search parameters: numbers and dates are read from strings, empty text means no filter. */
export const traceFilterSchema = z.object({
  projectId: optionalText,
  /** Environment name, so one choice works across projects. */
  environment: optionalText,
  status: z.enum(runStatus.enumValues).optional(),
  /** `model`, `provider` and `kind` match traces with one span that has all of them. */
  model: optionalText,
  provider: optionalText,
  kind: z.enum(spanKind.enumValues).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  minLatencyMs: z.coerce.number().min(0).max(2_147_483_647).optional(),
  minCostUsd: z.coerce.number().min(0).max(1_000_000).optional(),
  tag: optionalText,
  userId: optionalText,
  sessionId: optionalText,
  /** Traces with a span that was sent with this prompt version. */
  promptVersionId: z.uuid().optional(),
  /** Part of the trace name or id. */
  search: optionalText,
  sort: z.enum(["time", "latency", "cost", "tokens"]).default("time"),
  order: z.enum(["asc", "desc"]).default("desc"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(1000).optional().transform((value) => value || undefined),
});
export type TraceFilter = z.input<typeof traceFilterSchema>;

export type TraceSummary = {
  projectId: string;
  projectName: string;
  id: string;
  name: string;
  status: RunStatus;
  environment: string;
  userId: string | null;
  sessionId: string | null;
  tags: string[];
  startedAt: Date;
  endedAt: Date | null;
  latencyMs: number | null;
  spanCount: number;
  modelCallCount: number;
  errorCount: number;
  /** Model calls with tokens but no matching price: `costUsd` leaves them out. */
  unpricedCount: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
};
export type TraceListItem = TraceSummary & { models: string[] };

type TraceRow = {
  project_id: string;
  project_name: string;
  id: string;
  name: string;
  status: RunStatus;
  environment: string;
  user_id: string | null;
  session_id: string | null;
  tags: string[];
  started_at: string;
  ended_at: string | null;
  latency_ms: number | null;
  span_count: number;
  model_call_count: number;
  error_count: number;
  unpriced_count: number;
  input_tokens: string;
  output_tokens: string;
  cost_usd: string | null;
};

const toSummary = (row: TraceRow): TraceSummary => ({
  projectId: row.project_id,
  projectName: row.project_name,
  id: row.id,
  name: row.name,
  status: row.status,
  environment: row.environment,
  userId: row.user_id,
  sessionId: row.session_id,
  tags: row.tags,
  startedAt: date(row.started_at),
  endedAt: dateOrNull(row.ended_at),
  latencyMs: row.latency_ms,
  spanCount: row.span_count,
  modelCallCount: row.model_call_count,
  errorCount: row.error_count,
  unpricedCount: row.unpriced_count,
  inputTokens: num(row.input_tokens),
  outputTokens: num(row.output_tokens),
  costUsd: numOrNull(row.cost_usd),
});

const traceColumns = sql`t.project_id, t.id, t.name, t.status, t.user_id, t.session_id, t.tags, t.started_at, t.ended_at,
  t.latency_ms, t.span_count, t.model_call_count, t.error_count, t.unpriced_count, t.input_tokens, t.output_tokens, t.cost_usd`;

const cursorSchema = z.union([
  z.strictObject({ at: z.string().regex(/^[\d :.+-]{10,40}$/).refine((value) => !Number.isNaN(Date.parse(value))), id: z.string().regex(/^[\w.:-]{1,128}$/), project: z.guid(), back: z.literal(true).optional() }),
  z.strictObject({ offset: z.number().int().min(0).max(100_000) }),
]);
type Cursor = z.infer<typeof cursorSchema>;

const encodeCursor = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString("base64url");
function decodeCursor(value: string): Cursor {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString()));
  } catch {
    throw new AppError("invalid_request", "This page link is not valid. Start again from the first page.");
  }
}

const SORT_COLUMNS = { latency: sql`t.latency_ms`, cost: sql`t.cost_usd`, tokens: sql`(t.input_tokens + t.output_tokens)` };

/**
 * One page of traces. By time, pages continue from the last row (keyset), so new
 * traces do not shift them. A cursor with `back` reads towards the start, in reverse.
 * Other sorts use an offset; the cursor hides the difference.
 */
export async function listTraces(ctx: AuthContext, filter: TraceFilter = {}): Promise<{ traces: TraceListItem[]; nextCursor: string | null; previousCursor: string | null }> {
  const f = traceFilterSchema.parse(filter);
  const projectIds = await readableProjectIds(ctx, f.projectId);
  const cursor = f.cursor ? decodeCursor(f.cursor) : null;
  if (cursor && "offset" in cursor === (f.sort === "time")) {
    throw new AppError("invalid_request", "This page link belongs to another sort order. Start again from the first page.");
  }

  const back = cursor !== null && "at" in cursor && cursor.back === true;

  const where: SQL[] = [];
  if (f.environment) where.push(sql`t.environment_id in (select id from environments where project_id = any(${uuids(projectIds)}) and name = ${f.environment})`);
  if (f.status) where.push(sql`t.status = ${f.status}`);
  if (f.from) where.push(sql`t.started_at >= ${f.from.toISOString()}::timestamptz`);
  if (f.to) where.push(sql`t.started_at < ${f.to.toISOString()}::timestamptz`);
  if (f.minLatencyMs !== undefined) where.push(sql`t.latency_ms >= ${f.minLatencyMs}::numeric`);
  if (f.minCostUsd !== undefined) where.push(sql`t.cost_usd >= ${f.minCostUsd}::numeric`);
  if (f.tag) where.push(sql`t.tags @> array[${f.tag}]::text[]`);
  if (f.userId) where.push(sql`t.user_id = ${f.userId}`);
  if (f.sessionId) where.push(sql`t.session_id = ${f.sessionId}`);
  // The expression of traces_search_idx.
  if (f.search) where.push(sql`(t.name || ' ' || t.id) ilike ${likePattern(f.search)}`);
  if (f.model || f.provider || f.kind) {
    where.push(sql`exists (select 1 from spans s where s.project_id = t.project_id and s.trace_id = t.id
      ${f.model ? sql`and s.model = ${f.model}` : sql``}
      ${f.provider ? sql`and lower(s.provider) = lower(${f.provider})` : sql``}
      ${f.kind ? sql`and s.kind = ${f.kind}` : sql``})`);
  }
  if (f.promptVersionId) where.push(sql`exists (select 1 from spans s where s.project_id = t.project_id and s.trace_id = t.id and s.prompt_version_id = ${f.promptVersionId}::uuid)`);
  const conditions = where.length ? sql`and ${sql.join(where, sql` and `)}` : sql``;

  let page: SQL;
  if (f.sort === "time") {
    const [direction, compare] = (f.order === "desc") !== back ? [sql`desc nulls last`, sql`<`] : [sql`asc nulls first`, sql`>`];
    const after =
      cursor && "at" in cursor
        ? sql`and (t.started_at, t.id, t.project_id) ${compare} (${cursor.at}::timestamptz, ${cursor.id}, ${cursor.project}::uuid)`
        : sql``;
    // Each project reads its own piece of traces_project_started_idx and stops at the limit.
    page = sql`select t.* from unnest(${uuids(projectIds)}) as p(id)
      cross join lateral (
        select ${traceColumns}, t.environment_id from traces t where t.project_id = p.id ${conditions} ${after}
        order by t.started_at ${direction}, t.id ${direction} limit ${f.limit + 1}) t
      order by t.started_at ${direction}, t.id ${direction}, t.project_id ${direction} limit ${f.limit + 1}`;
  } else {
    const direction = f.order === "desc" ? sql`desc nulls last` : sql`asc nulls last`;
    page = sql`select ${traceColumns}, t.environment_id from traces t where t.project_id = any(${uuids(projectIds)}) ${conditions}
      order by ${SORT_COLUMNS[f.sort]} ${direction}, t.started_at desc, t.id, t.project_id
      limit ${f.limit + 1} offset ${cursor && "offset" in cursor ? cursor.offset : 0}`;
  }
  const { rows } = await db().execute<TraceRow & { models: string[] }>(sql`
    with page as (select *, row_number() over () as position from (${page}) x)
    select ${traceColumns}, p.name as project_name, e.name as environment,
      array(select distinct s.model from spans s where s.project_id = t.project_id and s.trace_id = t.id
        and s.kind in ('llm', 'embedding') and s.model is not null order by s.model limit 5) as models
    from page t join projects p on p.id = t.project_id join environments e on e.id = t.environment_id
    order by t.position`);

  const shown = rows.slice(0, f.limit);
  if (back) shown.reverse();
  const more = rows.length > f.limit;
  const [first, last] = [shown[0], shown.at(-1)];
  let nextCursor: string | null = null;
  let previousCursor: string | null = null;
  if (f.sort === "time") {
    const at = (row: TraceRow) => ({ at: row.started_at, id: row.id, project: row.project_id });
    // Going back, the page we came from is always there.
    if (last && (back || more)) nextCursor = encodeCursor(at(last));
    if (first && (back ? more : cursor)) previousCursor = encodeCursor({ ...at(first), back: true });
  } else {
    const offset = cursor && "offset" in cursor ? cursor.offset : 0;
    if (more && offset + f.limit <= 10_000) nextCursor = encodeCursor({ offset: offset + f.limit });
    if (offset > 0) previousCursor = encodeCursor({ offset: Math.max(0, offset - f.limit) });
  }
  return { traces: shown.map((row) => ({ ...toSummary(row), models: row.models })), nextCursor, previousCursor };
}

export type PromptVersionLabel = { id: string; promptId: string; promptName: string; version: number };

export type SpanDetail = {
  id: string;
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
  costUsd: number | null;
  costSource: CostSource | null;
  errorType: string | null;
  errorMessage: string | null;
  metadata: JsonObject;
  promptVersion: PromptVersionLabel | null;
  /**
   * `stored`: `input` and `output` are filled as far as they were sent.
   * `none`: nothing was sent, or the project does not keep payloads.
   * `omitted`: left out because the trace is large; load it with `getSpanPayload`.
   */
  payload: "stored" | "none" | "omitted";
  input: Json;
  output: Json;
  redactions: number;
};

export type TraceDetail = {
  trace: TraceSummary & { metadata: JsonObject; createdAt: Date; updatedAt: Date };
  /** Ordered by start. Pass to `buildSpanTree` from `server/domain/span-tree`. */
  spans: SpanDetail[];
  /** The trace has more spans than are returned. `trace.spanCount` is the full number. */
  spansTruncated: boolean;
};

const MAX_SPANS = 1_000;
/** Inputs and outputs sent with the trace. The page asks for the rest when a span is opened. */
const MAX_PAYLOAD_TOTAL = 256 * 1024;
const MAX_METADATA_TOTAL = 2 * 1024 * 1024;
/** After this many bytes of error messages in one trace, the others are shortened. */
const MAX_ERROR_TOTAL = 512 * 1024;
const SHORT_ERROR = 200;
const LEFT_OUT = '{"_truncated": "Left out: this trace is too large."}';

type SpanRow = {
  id: string;
  parent_span_id: string | null;
  kind: SpanKind;
  name: string;
  status: RunStatus;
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
  cost_source: CostSource | null;
  error_type: string | null;
  error_message: string | null;
  /** JSON text, like `input` and `output`. */
  metadata: string;
  prompt_version_id: string | null;
  prompt_id: string | null;
  prompt_name: string | null;
  prompt_version: number | null;
  payload: SpanDetail["payload"];
  input: string | null;
  output: string | null;
  redactions: number;
};

export async function getTrace(ctx: AuthContext, projectId: string, traceId: string): Promise<TraceDetail> {
  const project = await requireProject(ctx, projectId, "read");
  const [found, spans] = await Promise.all([
    db().execute<TraceRow & { metadata: string; created_at: string; updated_at: string }>(sql`
      select ${traceColumns}, t.metadata::text, t.created_at, t.updated_at, ${project.name}::text as project_name, e.name as environment
      from traces t join environments e on e.id = t.environment_id
      where t.project_id = ${project.id} and t.id = ${traceId}`),
    // Sizes are read without the content, so a large trace never loads more than the total allowed.
    db().execute<SpanRow>(sql`
      with sized as (
        select s.*, y.span_id is not null as has_payload, coalesce(y.redactions, 0) as redactions,
          sum(coalesce(y.input_bytes, 0)::bigint + coalesce(y.output_bytes, 0)) over (order by s.started_at, s.id) <= ${MAX_PAYLOAD_TOTAL} as fits,
          sum(octet_length(s.metadata::text)) over (order by s.started_at, s.id) <= ${MAX_METADATA_TOTAL} as metadata_fits,
          sum(coalesce(octet_length(s.error_message), 0)) over (order by s.started_at, s.id) <= ${MAX_ERROR_TOTAL} as error_fits
        from spans s left join span_payloads y on y.project_id = s.project_id and y.span_id = s.id
        where s.project_id = ${project.id} and s.trace_id = ${traceId}
        order by s.started_at, s.id limit ${MAX_SPANS + 1})
      select s.id, s.parent_span_id, s.kind, s.name, s.status, s.provider, s.model, s.started_at, s.ended_at, s.latency_ms,
        s.ttft_ms, s.input_tokens, s.cached_input_tokens, s.output_tokens, s.cost_usd, s.cost_source, s.error_type,
        case when s.error_fits or length(s.error_message) <= ${SHORT_ERROR}::int then s.error_message
          else left(s.error_message, ${SHORT_ERROR}::int) || ' … (shortened: this trace is too large)' end as error_message,
        case when s.metadata_fits then s.metadata::text else ${LEFT_OUT} end as metadata, v.id as prompt_version_id, p.id as prompt_id, p.name as prompt_name,
        v.version as prompt_version, y.input::text, y.output::text, s.redactions,
        case when not s.has_payload then 'none' when s.fits then 'stored' else 'omitted' end as payload
      from sized s
      left join span_payloads y on s.fits and y.project_id = s.project_id and y.span_id = s.id
      left join prompt_versions v on v.id = s.prompt_version_id
      left join prompts p on p.id = v.prompt_id
      order by s.started_at, s.ended_at nulls last, s.id`),
  ]);
  const row = found.rows[0];
  if (!row) throw notFound("Trace");
  await reserveRead(readerOf(ctx), limitCost(row.metadata, spans.rows));
  return {
    trace: { ...toSummary(row), metadata: JSON.parse(row.metadata), createdAt: date(row.created_at), updatedAt: date(row.updated_at) },
    spans: spans.rows.slice(0, MAX_SPANS).map(toSpan),
    spansTruncated: spans.rows.length > MAX_SPANS,
  };
}

/**
 * Leaves out what would make this one trace cost more than the share of its reader, and
 * returns what the rest costs. Bytes alone do not tell: 2 MB of `{}` need 130 MB as objects.
 */
function limitCost(traceMetadata: string, spans: SpanRow[]): number {
  let cost = parseCost([traceMetadata]);
  for (const span of spans) cost += ROW_COST + (span.error_message?.length ?? 0) * 3;
  const add = (texts: (string | null)[]): boolean => {
    const more = parseCost(texts);
    if (cost + more > MAX_READS_PER_OWNER) return false;
    cost += more;
    return true;
  };
  for (const span of spans) {
    if (!add([span.metadata])) span.metadata = LEFT_OUT;
    if (span.payload === "stored" && !add([span.input, span.output])) Object.assign(span, { payload: "omitted", input: null, output: null });
  }
  return cost;
}

const parsed = (text: string | null): Json => (text === null ? null : JSON.parse(text));

const toSpan = (row: SpanRow): SpanDetail => ({
  id: row.id,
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
  costUsd: numOrNull(row.cost_usd),
  costSource: row.cost_source,
  errorType: row.error_type,
  errorMessage: row.error_message,
  metadata: JSON.parse(row.metadata),
  promptVersion: row.prompt_version_id
    ? { id: row.prompt_version_id, promptId: row.prompt_id!, promptName: row.prompt_name!, version: row.prompt_version! }
    : null,
  payload: row.payload,
  input: parsed(row.input),
  output: parsed(row.output),
  redactions: row.redactions,
});

/** For a span whose payload `getTrace` left out. */
export async function getSpanPayload(
  ctx: AuthContext,
  projectId: string,
  spanId: string,
): Promise<{ input: Json; output: Json; redactions: number }> {
  const project = await requireProject(ctx, projectId, "read");
  const { rows } = await db().execute<{ input: string | null; output: string | null; redactions: number }>(sql`
    select input::text, output::text, redactions from span_payloads where project_id = ${project.id} and span_id = ${spanId}`);
  const [row] = rows;
  if (!row) throw notFound("Payload");
  await reserveRead(readerOf(ctx), parseCost([row.input, row.output]));
  return { input: parsed(row.input), output: parsed(row.output), redactions: row.redactions };
}

export type TraceFilterOptions = { models: string[]; providers: string[]; environments: string[]; tags: string[] };

/** Choices for the filter menus: models and providers of the last 90 days, tags of the latest traces. */
export async function traceFilterOptions(ctx: AuthContext, projectId?: string): Promise<TraceFilterOptions> {
  const ids = uuids(await readableProjectIds(ctx, projectId));
  const { rows } = await db().execute<TraceFilterOptions>(sql`
    with used as (
      select distinct provider, model from spans
      where project_id = any(${ids}) and kind in ('llm', 'embedding') and started_at >= now() - interval '90 days')
    select
      array(select distinct model from used where model is not null order by model limit 200) as models,
      array(select distinct lower(provider) as provider from used where provider is not null order by provider limit 100) as providers,
      array(select distinct name from environments where project_id = any(${ids}) order by name limit 200) as environments,
      array(select distinct tag from unnest(${ids}) as p(id)
        cross join lateral (select tags from traces where project_id = p.id order by started_at desc nulls last limit 2000) t
        cross join unnest(t.tags) as tag order by tag limit 200) as tags`);
  return rows[0]!;
}
