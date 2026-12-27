import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { readableProjectIds, type AuthContext } from "../auth/context";
import { cleanString } from "../domain/payload";
import { db } from "../db/client";
import { calculateCost, selectPrice } from "../domain/cost";
import type { RunStatus } from "../domain/telemetry";
import { loadPrices } from "./rollup";
import { date, num, numOrNull, uuids } from "./sql";

// Every number here counts model calls (kind `llm` or `embedding`) and is read through
// spans_model_calls_idx. The `kind in (…)` text must stay literal: a parameter would
// keep PostgreSQL from using that partial index.

const DAY = 86_400_000;
export const MAX_RANGE_DAYS = 400;
const optionalText = z.string().trim().max(200).optional().transform((value) => (value ? cleanString(value) : undefined));

export const analyticsFilterSchema = z
  .object({
    projectId: optionalText,
    model: optionalText,
    provider: optionalText,
    /** Environment name, so one choice works across projects. */
    environment: optionalText,
    from: z.coerce.date(),
    /** Exclusive. */
    to: z.coerce.date(),
  })
  .refine((filter) => filter.from < filter.to, { path: ["to"], message: "The end must be after the start." })
  .refine((filter) => filter.to.getTime() - filter.from.getTime() <= MAX_RANGE_DAYS * DAY, {
    path: ["from"],
    message: `Choose a range of at most ${MAX_RANGE_DAYS} days.`,
  });
export type AnalyticsFilter = z.input<typeof analyticsFilterSchema>;

type Scope = { ids: string[]; from: Date; to: Date; extra: SQL };

async function resolve(ctx: AuthContext, filter: AnalyticsFilter): Promise<Scope> {
  const f = analyticsFilterSchema.parse(filter);
  const ids = await readableProjectIds(ctx, f.projectId);
  const extra = [sql``];
  if (f.model) extra.push(sql`and s.model = ${f.model}`);
  if (f.provider) extra.push(sql`and lower(s.provider) = lower(${f.provider})`);
  if (f.environment) {
    extra.push(sql`and s.environment_id in (select id from environments where project_id = any(${uuids(ids)}) and name = ${f.environment})`);
  }
  return { ids, from: f.from, to: f.to, extra: sql.join(extra, sql` `) };
}

const time = (value: Date) => sql`${value.toISOString()}::timestamptz`;
const calls = (scope: Scope, from = scope.from): SQL => sql`s.project_id = any(${uuids(scope.ids)}) and s.kind in ('llm', 'embedding')
  and s.started_at >= ${time(from)} and s.started_at < ${time(scope.to)} ${scope.extra}`;

export type Metrics = {
  calls: number;
  ok: number;
  failed: number;
  running: number;
  /** failed / (ok + failed), 0 to 1. NULL when nothing has finished. */
  errorRate: number | null;
  /** Latency covers finished calls, ok or failed. NULL when there are none. */
  latencyAvgMs: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  latencyP99Ms: number | null;
  ttftP50Ms: number | null;
  /** Includes cached input tokens. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Sum of known costs. NULL when there are calls but none has a known cost. */
  costUsd: number | null;
  /** Calls with tokens but no matching price. `costUsd` leaves them out. */
  unpricedCount: number;
};

type MetricsRow = {
  calls: number;
  ok: number;
  failed: number;
  latency_avg: number | null;
  latency_p50: number | null;
  latency_p95: number | null;
  latency_p99: number | null;
  ttft_p50: number | null;
  input_tokens: string;
  cached_input_tokens: string;
  output_tokens: string;
  cost_usd: string | null;
  unpriced: number;
};

const metricColumns = sql`count(*)::int as calls,
  count(*) filter (where s.status = 'ok')::int as ok,
  count(*) filter (where s.status = 'error')::int as failed,
  avg(s.latency_ms) filter (where s.status <> 'running')::float8 as latency_avg,
  percentile_cont(0.5) within group (order by s.latency_ms) filter (where s.status <> 'running') as latency_p50,
  percentile_cont(0.95) within group (order by s.latency_ms) filter (where s.status <> 'running') as latency_p95,
  percentile_cont(0.99) within group (order by s.latency_ms) filter (where s.status <> 'running') as latency_p99,
  percentile_cont(0.5) within group (order by s.ttft_ms) as ttft_p50,
  coalesce(sum(s.input_tokens), 0) as input_tokens,
  coalesce(sum(s.cached_input_tokens), 0) as cached_input_tokens,
  coalesce(sum(s.output_tokens), 0) as output_tokens,
  sum(s.cost_usd) as cost_usd,
  count(*) filter (where s.cost_source = 'unpriced')::int as unpriced`;

function toMetrics(row: MetricsRow | undefined): Metrics {
  const finished = (row?.ok ?? 0) + (row?.failed ?? 0);
  return {
    calls: row?.calls ?? 0,
    ok: row?.ok ?? 0,
    failed: row?.failed ?? 0,
    running: (row?.calls ?? 0) - finished,
    errorRate: finished ? row!.failed / finished : null,
    latencyAvgMs: row?.latency_avg ?? null,
    latencyP50Ms: row?.latency_p50 ?? null,
    latencyP95Ms: row?.latency_p95 ?? null,
    latencyP99Ms: row?.latency_p99 ?? null,
    ttftP50Ms: row?.ttft_p50 ?? null,
    inputTokens: num(row?.input_tokens),
    cachedInputTokens: num(row?.cached_input_tokens),
    outputTokens: num(row?.output_tokens),
    costUsd: row?.calls ? numOrNull(row.cost_usd) : 0,
    unpricedCount: row?.unpriced ?? 0,
  };
}

export type OverviewPeriod = Metrics & { from: Date; to: Date; activeModels: number };

/** The period and the equally long one right before it. */
export async function overview(ctx: AuthContext, filter: AnalyticsFilter): Promise<{ current: OverviewPeriod; previous: OverviewPeriod }> {
  const scope = await resolve(ctx, filter);
  const before = new Date(2 * scope.from.getTime() - scope.to.getTime());
  const { rows } = await db().execute<MetricsRow & { is_current: boolean; active_models: number }>(sql`
    select s.started_at >= ${time(scope.from)} as is_current, ${metricColumns},
      count(distinct (lower(s.provider), s.model)) filter (where s.model is not null)::int as active_models
    from spans s where ${calls(scope, before)} group by 1`);
  const period = (isCurrent: boolean, from: Date, to: Date): OverviewPeriod => {
    const row = rows.find((candidate) => candidate.is_current === isCurrent);
    return { ...toMetrics(row), from, to, activeModels: row?.active_models ?? 0 };
  };
  return { current: period(true, scope.from, scope.to), previous: period(false, before, scope.from) };
}

export type TimePoint = {
  /** Start of the UTC hour or day. */
  time: Date;
  calls: number;
  ok: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  /** 0 without calls, NULL when no call in the bucket has a known cost. */
  costUsd: number | null;
  unpricedCount: number;
  latencyAvgMs: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
};

const HOURLY_UP_TO = 3 * DAY;

/** One point per UTC hour (up to three days) or day. Buckets without calls are present with zeros. */
export async function timeseries(ctx: AuthContext, filter: AnalyticsFilter): Promise<{ granularity: "hour" | "day"; points: TimePoint[] }> {
  const scope = await resolve(ctx, filter);
  const granularity = scope.to.getTime() - scope.from.getTime() <= HOURLY_UP_TO ? "hour" : "day";
  return { granularity, points: await series(scope, granularity) };
}

async function series(scope: Scope, unit: "hour" | "day" | "month"): Promise<TimePoint[]> {
  const { rows } = await db().execute<MetricsRow & { bucket: string }>(sql`
    with grouped as (
      select date_trunc(${unit}::text, s.started_at, 'UTC') as bucket, ${metricColumns}
      from spans s where ${calls(scope)} group by 1)
    select b.bucket at time zone 'UTC' as bucket, g.calls, g.ok, g.failed, g.latency_avg, g.latency_p50, g.latency_p95,
      g.input_tokens, g.output_tokens, g.cost_usd, g.unpriced
    from generate_series(
      date_trunc(${unit}::text, ${time(scope.from)} at time zone 'UTC'),
      ${new Date(scope.to.getTime() - 1).toISOString()}::timestamptz at time zone 'UTC',
      ${`1 ${unit}`}::interval) as b(bucket)
    left join grouped g on g.bucket = b.bucket at time zone 'UTC'
    order by b.bucket`);
  return rows.map((row) => {
    const metrics = toMetrics(row);
    return {
      time: date(row.bucket),
      calls: metrics.calls,
      ok: metrics.ok,
      failed: metrics.failed,
      inputTokens: metrics.inputTokens,
      outputTokens: metrics.outputTokens,
      costUsd: metrics.costUsd,
      unpricedCount: metrics.unpricedCount,
      latencyAvgMs: metrics.latencyAvgMs,
      latencyP50Ms: metrics.latencyP50Ms,
      latencyP95Ms: metrics.latencyP95Ms,
    };
  });
}

export type ModelMetrics = Metrics & { provider: string | null; model: string | null };
export type ProviderMetrics = Metrics & { provider: string | null };
export type ProjectMetrics = Metrics & { projectId: string; projectName: string };

const MAX_GROUPS = 200;
const byCost = sql`order by cost_usd desc nulls last, calls desc limit ${MAX_GROUPS}`;

/** Most expensive first; so are `byProvider` and `byProject`. */
export async function byModel(ctx: AuthContext, filter: AnalyticsFilter): Promise<ModelMetrics[]> {
  const scope = await resolve(ctx, filter);
  const { rows } = await db().execute<MetricsRow & { provider: string | null; model: string | null }>(sql`
    select lower(s.provider) as provider, s.model, ${metricColumns} from spans s where ${calls(scope)} group by 1, 2 ${byCost}`);
  return rows.map((row) => ({ provider: row.provider, model: row.model, ...toMetrics(row) }));
}

export async function byProvider(ctx: AuthContext, filter: AnalyticsFilter): Promise<ProviderMetrics[]> {
  const scope = await resolve(ctx, filter);
  const { rows } = await db().execute<MetricsRow & { provider: string | null }>(sql`
    select lower(s.provider) as provider, ${metricColumns} from spans s where ${calls(scope)} group by 1 ${byCost}`);
  return rows.map((row) => ({ provider: row.provider, ...toMetrics(row) }));
}

export async function byProject(ctx: AuthContext, filter: AnalyticsFilter): Promise<ProjectMetrics[]> {
  const scope = await resolve(ctx, filter);
  const { rows } = await db().execute<MetricsRow & { project_id: string; project_name: string }>(sql`
    select s.project_id, p.name as project_name, ${metricColumns}
    from spans s join projects p on p.id = s.project_id where ${calls(scope)} group by 1, 2 ${byCost}`);
  return rows.map((row) => ({ projectId: row.project_id, projectName: row.project_name, ...toMetrics(row) }));
}

export type ModelComparison = ModelMetrics & {
  /** Average over the calls whose cost is known. */
  costPerCallUsd: number | null;
  /** Output tokens per second of latency, over successful calls. */
  outputTokensPerSecond: number | null;
  /** From evaluation runs completed in the same period, weighted by items. 0 to 1. */
  evalScore: number | null;
  evalRuns: number;
  evalItems: number;
};

export async function modelComparison(ctx: AuthContext, filter: AnalyticsFilter): Promise<ModelComparison[]> {
  const scope = await resolve(ctx, filter);
  type Row = MetricsRow & { provider: string | null; model: string | null; cost_per_call: string | null; tokens_per_second: number | null };
  const timed = sql`filter (where s.status = 'ok' and s.kind = 'llm' and s.latency_ms > 0 and s.output_tokens is not null)`;
  const [usage, evals] = await Promise.all([
    db().execute<Row>(sql`
      select lower(s.provider) as provider, s.model, ${metricColumns}, avg(s.cost_usd) as cost_per_call,
        sum(s.output_tokens) ${timed} * 1000.0::float8 / sum(s.latency_ms) ${timed} as tokens_per_second
      from spans s where ${calls(scope)} group by 1, 2 ${byCost}`),
    // Runs are not tied to an environment, so that filter does not narrow the scores.
    db().execute<{ provider: string | null; model: string; score: number; runs: number; items: number }>(sql`
      select lower(provider) as provider, model, count(*)::int as runs, sum(total_items - errored_items)::int as items,
        (sum(avg_score::float8 * (total_items - errored_items)) / sum(total_items - errored_items))::float8 as score
      from eval_runs
      where project_id = any(${uuids(scope.ids)}) and status = 'completed' and model is not null and avg_score is not null
        and total_items > errored_items and completed_at >= ${time(scope.from)} and completed_at < ${time(scope.to)}
      group by 1, 2`),
  ]);
  const key = (row: { provider: string | null; model: string | null }) => JSON.stringify([row.provider, row.model]);
  const scores = new Map(evals.rows.map((row) => [key(row), row]));
  return usage.rows.map((row) => {
    const score = scores.get(key(row));
    return {
      provider: row.provider,
      model: row.model,
      ...toMetrics(row),
      costPerCallUsd: numOrNull(row.cost_per_call),
      outputTokensPerSecond: numOrNull(row.tokens_per_second),
      evalScore: score?.score ?? null,
      evalRuns: score?.runs ?? 0,
      evalItems: score?.items ?? 0,
    };
  });
}

export type CostPoint = Pick<TimePoint, "time" | "calls" | "costUsd" | "unpricedCount" | "inputTokens" | "outputTokens">;

/** Per UTC day and per UTC month. The first and last month hold only the part inside the range. */
export async function costBreakdown(ctx: AuthContext, filter: AnalyticsFilter): Promise<{ daily: CostPoint[]; monthly: CostPoint[] }> {
  const scope = await resolve(ctx, filter);
  const [daily, monthly] = await Promise.all([series(scope, "day"), series(scope, "month")]);
  const pick = ({ time, calls, costUsd, unpricedCount, inputTokens, outputTokens }: TimePoint): CostPoint => ({
    time, calls, costUsd, unpricedCount, inputTokens, outputTokens,
  });
  return { daily: daily.map(pick), monthly: monthly.map(pick) };
}

export type TopCall = {
  projectId: string;
  projectName: string;
  traceId: string;
  spanId: string;
  name: string;
  status: RunStatus;
  provider: string | null;
  model: string | null;
  startedAt: Date;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
};

/** The most expensive single calls. Calls without a known cost cannot be ranked and are left out. */
export async function topCalls(ctx: AuthContext, filter: AnalyticsFilter, limit = 10): Promise<TopCall[]> {
  const scope = await resolve(ctx, filter);
  type Row = {
    project_id: string; project_name: string; trace_id: string; id: string; name: string; status: RunStatus;
    provider: string | null; model: string | null; started_at: string; latency_ms: number | null;
    input_tokens: number | null; output_tokens: number | null; cost_usd: string;
  };
  const { rows } = await db().execute<Row>(sql`
    select s.project_id, p.name as project_name, s.trace_id, s.id, s.name, s.status, lower(s.provider) as provider, s.model,
      s.started_at, s.latency_ms, s.input_tokens, s.output_tokens, s.cost_usd
    from spans s join projects p on p.id = s.project_id
    where ${calls(scope)} and s.cost_usd > 0
    order by s.cost_usd desc, s.started_at desc limit ${Math.min(Math.max(Math.trunc(limit), 1), 100)}`);
  return rows.map((row) => ({
    projectId: row.project_id,
    projectName: row.project_name,
    traceId: row.trace_id,
    spanId: row.id,
    name: row.name,
    status: row.status,
    provider: row.provider,
    model: row.model,
    startedAt: date(row.started_at),
    latencyMs: row.latency_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: num(row.cost_usd),
  }));
}

export type BudgetStatus = {
  projectId: string;
  projectName: string;
  budgetUsd: number | null;
  /** Known cost since the start of the UTC month. */
  spentUsd: number;
  /** Calls missing from `spentUsd` because no price matched. */
  unpricedCount: number;
  /** NULL during the first day of a month: too little data to project from. */
  projectedUsd: number | null;
  /** `none`: no budget set. `at_risk`: the projection is above the budget. */
  state: "none" | "ok" | "at_risk" | "over";
};
export type BudgetReport = { monthStart: Date; monthEnd: Date; method: string; projects: BudgetStatus[] };

export async function budgetStatus(ctx: AuthContext, projectId?: string, now = new Date()): Promise<BudgetReport> {
  const ids = await readableProjectIds(ctx, projectId);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const { rows } = await db().execute<{ id: string; name: string; budget: string | null; spent: string | null; unpriced: number }>(sql`
    select p.id, p.name, p.monthly_budget_usd as budget, u.spent, coalesce(u.unpriced, 0) as unpriced
    from projects p left join (
      select s.project_id, sum(s.cost_usd) as spent, count(*) filter (where s.cost_source = 'unpriced')::int as unpriced
      from spans s where ${calls({ ids, from: monthStart, to: now, extra: sql`` })} group by 1) u on u.project_id = p.id
    where p.id = any(${uuids(ids)}) order by u.spent desc nulls last, p.name`);
  const elapsed = now.getTime() - monthStart.getTime();
  return {
    monthStart,
    monthEnd,
    method: "Linear: spend so far, divided by the elapsed share of the UTC month.",
    projects: rows.map((row) => {
      const budgetUsd = numOrNull(row.budget);
      const spentUsd = num(row.spent);
      const projectedUsd = elapsed < DAY ? null : (spentUsd * (monthEnd.getTime() - monthStart.getTime())) / elapsed;
      let state: BudgetStatus["state"] = "ok";
      if (budgetUsd === null) state = "none";
      else if (spentUsd > budgetUsd) state = "over";
      else if (projectedUsd !== null && projectedUsd > budgetUsd) state = "at_risk";
      return { projectId: row.id, projectName: row.name, budgetUsd, spentUsd, unpricedCount: row.unpriced, projectedUsd, state };
    }),
  };
}

export type OptimizationHint = {
  /** Stable, usable as a React key. */
  id: string;
  kind: "cheaper_model" | "failed_spend" | "low_cache_use";
  projectId: string;
  projectName: string;
  provider: string | null;
  model: string | null;
  title: string;
  /** Measured numbers from the selected period. `percent` is 0 to 1. */
  evidence: { label: string; value: number; unit: "usd" | "calls" | "tokens" | "percent" }[];
  /** An estimate for the selected period, not a measurement. Show `basis` next to it. */
  estimate: { savingUsd: number; basis: string };
};

const MIN_CALLS = 20;
const MIN_SAVING_USD = 0.01;

/** Rules over stored calls only. No rule matches, no hint. */
export async function optimizationHints(ctx: AuthContext, filter: AnalyticsFilter): Promise<OptimizationHint[]> {
  const scope = await resolve(ctx, filter);
  type Usage = {
    project_id: string; project_name: string; provider: string; model: string; kind: string; calls: number;
    input: string; cached: string; output: string; cost: string;
  };
  const [usage, failures, repeated, prices] = await Promise.all([
    db().execute<Usage>(sql`
      select s.project_id, p.name as project_name, lower(s.provider) as provider, s.model, s.kind, count(*)::int as calls,
        coalesce(sum(s.input_tokens), 0) as input, coalesce(sum(s.cached_input_tokens), 0) as cached,
        coalesce(sum(s.output_tokens), 0) as output, sum(s.cost_usd) as cost
      from spans s join projects p on p.id = s.project_id
      where ${calls(scope)} and s.cost_source = 'calculated' group by 1, 2, 3, 4, 5`),
    db().execute<{ project_id: string; project_name: string; finished: number; failed: number; failed_cost: string | null; cost: string | null }>(sql`
      select s.project_id, p.name as project_name, count(*)::int as finished,
        count(*) filter (where s.status = 'error')::int as failed,
        sum(s.cost_usd) filter (where s.status = 'error') as failed_cost, sum(s.cost_usd) as cost
      from spans s join projects p on p.id = s.project_id
      where ${calls(scope)} and s.status <> 'running' group by 1, 2`),
    // Large inputs sent again and again from one place: the same prompt version, or the same span name.
    db().execute<Usage & { label: string; prompt_version_id: string | null }>(sql`
      select s.project_id, p.name as project_name, lower(s.provider) as provider, s.model, s.kind, s.prompt_version_id,
        min(s.name) as label, count(*)::int as calls, sum(s.input_tokens) as input,
        coalesce(sum(s.cached_input_tokens), 0) as cached, coalesce(sum(s.output_tokens), 0) as output, sum(s.cost_usd) as cost
      from spans s join projects p on p.id = s.project_id
      where ${calls(scope)} and s.kind = 'llm' and s.cost_source = 'calculated' and s.input_tokens >= 1024
      group by 1, 2, 3, 4, 5, 6, case when s.prompt_version_id is null then s.name end
      having count(*) >= ${MIN_CALLS} and coalesce(sum(s.cached_input_tokens), 0) < 0.1 * sum(s.input_tokens)`),
    loadPrices(db(), ctx.orgId),
  ]);
  const at = new Date(Math.min(scope.to.getTime(), Date.now()));
  const hints: OptimizationHint[] = [];

  for (const row of usage.rows) {
    const cost = num(row.cost);
    if (row.calls < MIN_CALLS) continue;
    let best: { model: string; cost: number } | null = null;
    for (const other of usage.rows) {
      if (other.model === row.model || other.project_id !== row.project_id || other.provider !== row.provider || other.kind !== row.kind) continue;
      const price = selectPrice(prices, { provider: other.provider, model: other.model, at });
      const tokens = { inputTokens: num(row.input), cachedInputTokens: num(row.cached), outputTokens: num(row.output) };
      const otherCost = price && numOrNull(calculateCost(tokens, price));
      if (otherCost !== null && (!best || otherCost < best.cost)) best = { model: other.model, cost: otherCost };
    }
    if (!best || best.cost > cost * 0.8 || cost - best.cost < MIN_SAVING_USD) continue;
    hints.push({
      id: `cheaper_model:${row.project_id}:${row.provider}:${row.model}:${row.kind}`,
      kind: "cheaper_model",
      projectId: row.project_id,
      projectName: row.project_name,
      provider: row.provider,
      model: row.model,
      title: `Try ${best.model} for some calls that use ${row.model}`,
      evidence: [
        { label: `Calls to ${row.model}`, value: row.calls, unit: "calls" },
        { label: "Cost of these calls", value: cost, unit: "usd" },
        { label: `Same tokens at the ${best.model} price`, value: best.cost, unit: "usd" },
      ],
      estimate: {
        savingUsd: cost - best.cost,
        basis: "Upper bound: every call moves and uses the same number of tokens. Quality is not considered; compare both models with an evaluation first.",
      },
    });
  }

  for (const row of failures.rows) {
    const failedCost = num(row.failed_cost);
    const cost = num(row.cost);
    if (row.failed < 5 || failedCost < MIN_SAVING_USD || failedCost < 0.05 * cost) continue;
    hints.push({
      id: `failed_spend:${row.project_id}`,
      kind: "failed_spend",
      projectId: row.project_id,
      projectName: row.project_name,
      provider: null,
      model: null,
      title: "Failed calls take a noticeable share of the spend",
      evidence: [
        { label: "Failed calls", value: row.failed, unit: "calls" },
        { label: "Error rate", value: row.failed / row.finished, unit: "percent" },
        { label: "Cost of failed calls", value: failedCost, unit: "usd" },
        { label: "Share of spend", value: failedCost / cost, unit: "percent" },
      ],
      estimate: { savingUsd: failedCost, basis: "Upper bound: none of these calls fails and none is repeated." },
    });
  }

  for (const row of repeated.rows) {
    const price = selectPrice(prices, { provider: row.provider, model: row.model, at });
    if (!price || price.cachedInputPerMtok === null || Number(price.cachedInputPerMtok) >= Number(price.inputPerMtok)) continue;
    const input = num(row.input);
    const cached = num(row.cached);
    const cost = (cachedInputTokens: number) => num(calculateCost({ inputTokens: input, cachedInputTokens }, price));
    const saving = cost(cached) - cost(Math.floor(input / 2));
    if (saving < MIN_SAVING_USD) continue;
    hints.push({
      id: `low_cache_use:${row.project_id}:${row.provider}:${row.model}:${row.prompt_version_id ?? row.label}`,
      kind: "low_cache_use",
      projectId: row.project_id,
      projectName: row.project_name,
      provider: row.provider,
      model: row.model,
      title: `Large inputs of “${row.label}” are rarely read from the cache`,
      evidence: [
        { label: "Calls with 1,024 input tokens or more", value: row.calls, unit: "calls" },
        { label: "Average input", value: Math.round(input / row.calls), unit: "tokens" },
        { label: "Cached share of input", value: cached / input, unit: "percent" },
      ],
      estimate: {
        savingUsd: saving,
        basis: "Assumes half of the input is a repeated prefix that the provider can cache. Charges for writing to the cache are not included.",
      },
    });
  }
  return hints.sort((a, b) => b.estimate.savingUsd - a.estimate.savingUsd).slice(0, 20);
}
