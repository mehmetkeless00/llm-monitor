import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
// Imported, not read from disk, so it is found in development, tests, the worker and a standalone build.
import bundledCatalog from "../../../config/pricing.json";
import { authorize, readableProjectIds, type AuthContext } from "../auth/context";
import { db } from "../db/client";
import { modelPrices, type JsonObject } from "../db/schema";
import { fromUnits, toUnits } from "../domain/cost";
import type { SpanState } from "../domain/telemetry";
import { AppError } from "../lib/errors";
import { logger } from "../lib/logger";
import { recordAudit } from "./audit";
import { applyCosts, saveTraces, toTraceState, type TraceRow } from "./rollup";
import { date, texts, uuids } from "./sql";

const amount = z.number().min(0).max(1_000_000);
const catalogSchema = z.strictObject({
  version: z.string().min(1).max(50),
  currency: z.literal("USD"),
  unit: z.literal("per_million_tokens"),
  prices: z.array(
    z.strictObject({
      provider: z.string().trim().min(1).max(100).toLowerCase(),
      model: z.string().trim().min(1).max(200),
      match: z.enum(["exact", "prefix"]),
      input: amount,
      cachedInput: amount.nullable(),
      output: amount,
      effectiveFrom: z.iso.date(),
      source: z.url(),
    }),
  ),
});
export type PriceCatalog = z.input<typeof catalogSchema>;

/**
 * Adds catalogue prices that are not stored yet. A stored row is never changed: when
 * its numbers differ from the file, that is counted and logged, and the fix is a new
 * entry with a later date.
 */
export async function syncCatalog(
  catalog: unknown = bundledCatalog,
): Promise<{ version: string; added: number; unchanged: number; conflicting: number }> {
  const { version, prices } = catalogSchema.parse(catalog);
  if (!prices.length) return { version, added: 0, unchanged: 0, conflicting: 0 };
  const rows = JSON.stringify(prices);
  const columns = sql`json_to_recordset(${rows}::json) as r(provider text, model text, match price_match, input numeric,
    "cachedInput" numeric, output numeric, "effectiveFrom" text, source text)`;
  const effective = sql`(r."effectiveFrom" || 'T00:00:00Z')::timestamptz`;

  const inserted = await db().execute(sql`
    insert into model_prices (provider, model, match, input_per_mtok, cached_input_per_mtok, output_per_mtok, effective_from, source, catalog_version)
    select r.provider, r.model, r.match, r.input, r."cachedInput", r.output, ${effective}, r.source, ${version}
    from ${columns} on conflict do nothing`);
  const { rows: different } = await db().execute<{ provider: string; model: string }>(sql`
    select r.provider, r.model from ${columns}
    join model_prices p on p.org_id is null and p.provider = r.provider and p.model = r.model and p.match = r.match
      and p.effective_from = ${effective}
    where (p.input_per_mtok, p.output_per_mtok) <> (r.input, r.output) or p.cached_input_per_mtok is distinct from r."cachedInput"`);
  if (different.length) {
    logger.warn({ models: different.map((row) => `${row.provider}/${row.model}`).slice(0, 20) }, "catalogue differs from stored prices");
  }
  const added = inserted.rowCount ?? 0;
  return { version, added, unchanged: prices.length - added - different.length, conflicting: different.length };
}

export type PriceEntry = {
  id: string;
  /** `organization` prices win over `catalog` prices. */
  origin: "catalog" | "organization";
  provider: string;
  model: string;
  match: "exact" | "prefix";
  /** USD per million tokens. */
  inputPerMtok: number;
  cachedInputPerMtok: number | null;
  outputPerMtok: number;
  effectiveFrom: Date;
  source: string;
  catalogVersion: string | null;
};

const toEntry = (row: typeof modelPrices.$inferSelect): PriceEntry => ({
  id: row.id,
  origin: row.orgId ? "organization" : "catalog",
  provider: row.provider,
  model: row.model,
  match: row.match,
  inputPerMtok: Number(row.inputPerMtok),
  cachedInputPerMtok: row.cachedInputPerMtok === null ? null : Number(row.cachedInputPerMtok),
  outputPerMtok: Number(row.outputPerMtok),
  effectiveFrom: row.effectiveFrom,
  source: row.source,
  catalogVersion: row.catalogVersion,
});

export async function listPrices(ctx: AuthContext): Promise<PriceEntry[]> {
  authorize(ctx, "read");
  const rows = await db()
    .select()
    .from(modelPrices)
    .where(sql`${modelPrices.orgId} is null or ${modelPrices.orgId} = ${ctx.orgId}`)
    .orderBy(modelPrices.provider, modelPrices.model, sql`${modelPrices.effectiveFrom} desc`);
  return rows.map(toEntry);
}

/** A number or a decimal string, kept exact. */
const priceInput = z
  .union([z.number(), z.string().trim()])
  .transform((value, ctx) => {
    try {
      const units = toUnits(value);
      if (units <= 1_000_000n * 10n ** 10n) return fromUnits(units);
    } catch {}
    ctx.addIssue({ code: "custom", message: "Enter a price from 0 to 1000000 USD." });
    return z.NEVER;
  });

export const orgPriceSchema = z.object({
  provider: z.string().trim().toLowerCase().min(1, "Enter a provider.").max(100),
  model: z.string().trim().min(1, "Enter a model.").max(200),
  match: z.enum(["exact", "prefix"]).default("exact"),
  inputPerMtok: priceInput,
  cachedInputPerMtok: priceInput.nullish().transform((value) => value ?? null),
  outputPerMtok: priceInput,
  /** Calls that started before this keep their earlier price. */
  effectiveFrom: z.coerce.date().optional(),
  source: z.string().trim().max(500).optional(),
});
export type OrgPriceInput = z.input<typeof orgPriceSchema>;

/** Adds a dated price for the whole organization. Existing rows are history and stay as they are. */
export async function addOrgPrice(ctx: AuthContext, input: OrgPriceInput): Promise<PriceEntry> {
  authorize(ctx, "manage");
  const data = orgPriceSchema.parse(input);
  return db().transaction(async (tx) => {
    const [row] = await tx
      .insert(modelPrices)
      .values({ ...data, orgId: ctx.orgId, effectiveFrom: data.effectiveFrom ?? new Date(), source: data.source || "Set by the organization" })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new AppError("conflict", "A price for this model with the same start date exists. Choose another date.");
    const detail: JsonObject = { provider: row.provider, model: row.model, input: row.inputPerMtok, output: row.outputPerMtok };
    await recordAudit(tx, ctx, "price.added", { type: "price", id: row.id }, detail);
    return toEntry(row);
  });
}

const REPRICE_BATCH = 200;

/**
 * Prices stored spans that had no matching price when they arrived, using the price
 * valid when each call started. Walks the traces in key order, a batch per transaction,
 * so it never blocks ingestion for long and can be stopped and run again.
 */
export async function repriceUnpriced(ctx: AuthContext, projectId?: string): Promise<{ priced: number; stillUnpriced: number }> {
  authorize(ctx, "manage");
  const projectIds = await readableProjectIds(ctx, projectId);
  let priced = 0;
  let stillUnpriced = 0;
  for (const project of projectIds) {
    let after = "";
    for (;;) {
      const batch = await db().transaction(async (tx) => {
        // Same lock, same order as ingestion.
        const locked = await tx.execute<TraceRow>(sql`
          select id, name, status, user_id, session_id, tags, metadata, started_at, ended_at from traces
          where project_id = ${project} and id > ${after} and unpriced_count > 0
          order by id limit ${REPRICE_BATCH} for update`);
        if (!locked.rows.length) return null;
        const traceIds = locked.rows.map((row) => row.id);
        const { rows } = await tx.execute<UnpricedRow>(sql`
          select id, trace_id, kind, provider, model, started_at, input_tokens, cached_input_tokens, output_tokens from spans
          where project_id = ${project} and trace_id = any(${texts(traceIds)}) and cost_source = 'unpriced'`);
        const spans = rows.map(
          (row) =>
            ({
              id: row.id,
              traceId: row.trace_id,
              kind: row.kind,
              provider: row.provider,
              model: row.model,
              startedAt: date(row.started_at),
              inputTokens: row.input_tokens,
              cachedInputTokens: row.cached_input_tokens,
              outputTokens: row.output_tokens,
            }) as SpanState,
        );
        await applyCosts(tx, ctx.orgId, spans);
        const done = spans.filter((span) => span.costSource === "calculated");
        if (done.length) {
          await tx.execute(sql`
            update spans s set cost_usd = r.cost, cost_source = 'calculated', price_id = r.price, updated_at = now()
            from unnest(${texts(done.map((span) => span.id))}, ${sql.param(done.map((span) => span.costUsd))}::numeric[],
              ${uuids(done.map((span) => span.priceId!))}) as r(id, cost, price)
            where s.project_id = ${project} and s.id = r.id`);
          const changed = new Set(done.map((span) => span.traceId));
          await saveTraces(tx, project, locked.rows.filter((row) => changed.has(row.id)).map(toTraceState));
        }
        return { last: traceIds.at(-1)!, priced: done.length, left: spans.length - done.length };
      });
      if (!batch) break;
      after = batch.last;
      priced += batch.priced;
      stillUnpriced += batch.left;
    }
  }
  await recordAudit(db(), ctx, "price.repriced", { type: "project", id: projectId ?? "all" }, { priced, stillUnpriced });
  return { priced, stillUnpriced };
}

type UnpricedRow = {
  id: string;
  trace_id: string;
  kind: SpanState["kind"];
  provider: string | null;
  model: string | null;
  started_at: string;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
};
