import "server-only";
import { sql, type SQL } from "drizzle-orm";
import type { Executor } from "../db/client";
import { calculateCost, selectPrice, type Price } from "../domain/cost";
import { deriveTrace, isPlaceholder, latency, MAX_MERGED_METADATA_BYTES, type SpanState, type TraceState } from "../domain/telemetry";
import { date, dateOrNull, num, texts } from "./sql";

// Shared by ingestion and repricing: span costs and trace totals are written one way only.

type PriceRow = {
  id: string;
  org_id: string | null;
  provider: string;
  model: string;
  match: Price["match"];
  input_per_mtok: string;
  cached_input_per_mtok: string | null;
  output_per_mtok: string;
  effective_from: string;
};

/** Catalogue prices and the organization's own. `providers` must be lower-case. */
export async function loadPrices(tx: Executor, orgId: string, providers?: string[]): Promise<Price[]> {
  const { rows } = await tx.execute<PriceRow>(sql`
    select id, org_id, provider, model, match, input_per_mtok, cached_input_per_mtok, output_per_mtok, effective_from
    from model_prices
    where (org_id is null or org_id = ${orgId}) ${providers ? sql`and lower(provider) = any(${texts(providers)})` : sql``}`);
  return rows.map((row) => ({
    id: row.id,
    orgId: row.org_id,
    provider: row.provider,
    model: row.model,
    match: row.match,
    inputPerMtok: row.input_per_mtok,
    cachedInputPerMtok: row.cached_input_per_mtok,
    outputPerMtok: row.output_per_mtok,
    effectiveFrom: date(row.effective_from),
  }));
}

/** Prices model calls in place, from the price valid when each one started. */
export async function applyCosts(tx: Executor, orgId: string, spans: SpanState[]): Promise<void> {
  const billable = (span: SpanState) =>
    (span.kind === "llm" || span.kind === "embedding") && (span.inputTokens !== null || span.outputTokens !== null);
  const providers = [...new Set(spans.filter(billable).flatMap((span) => span.provider?.trim().toLowerCase() || []))];
  const prices: Price[] = providers.length ? await loadPrices(tx, orgId, providers) : [];
  for (const span of spans) {
    const price = billable(span) ? selectPrice(prices, { provider: span.provider, model: span.model, at: span.startedAt }) : null;
    span.costUsd = price && calculateCost(span, price);
    span.priceId = price?.id ?? null;
    span.costSource = price ? "calculated" : billable(span) ? "unpriced" : null;
  }
}

export type TraceRow = {
  id: string;
  name: string;
  status: TraceState["status"];
  user_id: string | null;
  session_id: string | null;
  tags: string[];
  started_at: string;
  ended_at: string | null;
};

export const toTraceState = (row: TraceRow): TraceState => ({
  id: row.id,
  name: row.name,
  status: row.status,
  userId: row.user_id,
  sessionId: row.session_id,
  tags: row.tags,
  metadata: {},
  startedAt: date(row.started_at),
  endedAt: dateOrNull(row.ended_at),
});

/** New fields win. A change that would make the metadata too large is left out as a whole. */
export const mergedMetadata = (stored: SQL, added: SQL) => sql`case
  when ${added} = '{}'::jsonb then ${stored}
  when octet_length((${stored} || ${added})::text) > ${MAX_MERGED_METADATA_BYTES}::int then ${stored}
  else ${stored} || ${added} end`;

type TotalsRow = {
  trace_id: string;
  span_count: number;
  model_call_count: number;
  error_count: number;
  unpriced_count: number;
  input_tokens: string;
  output_tokens: string;
  cost_usd: string | null;
  first_start: string;
  last_end: string | null;
  running: number;
  roots: number;
  failed_roots: number;
};

/**
 * Writes the traces with totals counted again from their spans. Tokens and cost cover
 * model calls only, so an agent span that repeats its children's usage is not counted
 * twice. The caller must hold the trace locks.
 */
export async function saveTraces(tx: Executor, projectId: string, traces: TraceState[]): Promise<void> {
  const { rows } = await tx.execute<TotalsRow>(sql`
    select trace_id, count(*)::int as span_count,
      count(*) filter (where kind in ('llm', 'embedding'))::int as model_call_count,
      count(*) filter (where status = 'error')::int as error_count,
      count(*) filter (where kind in ('llm', 'embedding') and cost_source = 'unpriced')::int as unpriced_count,
      coalesce(sum(input_tokens) filter (where kind in ('llm', 'embedding')), 0) as input_tokens,
      coalesce(sum(output_tokens) filter (where kind in ('llm', 'embedding')), 0) as output_tokens,
      sum(cost_usd) filter (where kind in ('llm', 'embedding')) as cost_usd,
      min(started_at) as first_start, max(ended_at) as last_end,
      count(*) filter (where status = 'running')::int as running,
      count(*) filter (where parent_span_id is null)::int as roots,
      count(*) filter (where parent_span_id is null and status = 'error')::int as failed_roots
    from spans where project_id = ${projectId} and trace_id = any(${texts(traces.map((trace) => trace.id))})
    group by trace_id`);
  const totals = new Map(rows.map((row) => [row.trace_id, row]));

  const values = traces.map((trace) => {
    const row = totals.get(trace.id);
    const derived =
      row && isPlaceholder(trace)
        ? deriveTrace(trace, {
            firstStart: date(row.first_start),
            lastEnd: dateOrNull(row.last_end),
            running: row.running,
            failed: row.error_count,
            roots: row.roots,
            failedRoots: row.failed_roots,
          })
        : { latencyMs: latency(trace.startedAt, trace.endedAt) };
    return {
      ...trace,
      ...derived,
      spanCount: num(row?.span_count),
      modelCallCount: num(row?.model_call_count),
      errorCount: num(row?.error_count),
      unpricedCount: num(row?.unpriced_count),
      inputTokens: num(row?.input_tokens),
      outputTokens: num(row?.output_tokens),
      costUsd: row?.cost_usd ?? null,
    };
  });
  await tx.execute(sql`
    update traces t set name = r."name", status = r."status", user_id = r."userId", session_id = r."sessionId",
      tags = array(select json_array_elements_text(r."tags")), metadata = ${mergedMetadata(sql`t.metadata`, sql`r."metadata"`)}, started_at = r."startedAt",
      ended_at = r."endedAt", latency_ms = r."latencyMs", span_count = r."spanCount", model_call_count = r."modelCallCount",
      error_count = r."errorCount", unpriced_count = r."unpricedCount", input_tokens = r."inputTokens",
      output_tokens = r."outputTokens", cost_usd = r."costUsd", updated_at = now()
    from json_to_recordset(${JSON.stringify(values)}::json) as r(
      "id" text, "name" text, "status" run_status, "userId" text, "sessionId" text, "tags" json, "metadata" jsonb,
      "startedAt" timestamptz, "endedAt" timestamptz, "latencyMs" int, "spanCount" int, "modelCallCount" int,
      "errorCount" int, "unpricedCount" int, "inputTokens" bigint, "outputTokens" bigint, "costUsd" numeric)
    where t.project_id = ${projectId} and t.id = r."id"`);
}
