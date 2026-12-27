import "server-only";
import { and, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { requireProject, type ApiKeyContext, type AuthContext } from "../auth/context";
import { db, type Executor } from "../db/client";
import { datasetItems, datasets, spanPayloads, spans, type Json, type JsonObject } from "../db/schema";
import { cleanJson, cleanString, TOO_DEEP } from "../domain/payload";
import { countValues } from "../lib/body-budget";
import { AppError, notFound } from "../lib/errors";
import { parseCost, readerOf, reserveRead } from "../lib/read-budget";
import { recordAudit } from "./audit";
import { isUniqueViolation, ownedDataset } from "./owned";
import { date, dateOrNull, isUuid, num } from "./sql";

export type Dataset = typeof datasets.$inferSelect;
export type DatasetItem = typeof datasetItems.$inferSelect;

/** Also the most items one evaluation run can have. */
export const MAX_DATASET_ITEMS = 1_000;
/** All texts of a dataset together. A run holds them in memory. */
export const MAX_DATASET_BYTES = 10_000_000;
/** Characters of JSON text accepted by `importItems`. */
export const MAX_IMPORT_CHARS = 4_000_000;
/** Objects, list entries and fields. Many tiny ones need far more memory than their text. */
const MAX_IMPORT_VALUES = 200_000;
/** Characters of one input, expected answer or recorded answer. */
export const MAX_VALUE_CHARS = 100_000;

// Not z.json(): that recurses without a limit, and cleanJson stops at a fixed depth.
const jsonValue = (max: number) =>
  z.unknown().transform((value, ctx): Json => {
    const clean = cleanJson(value, max + 1);
    const text = JSON.stringify(clean);
    const problem = text.length > max ? `Use at most ${max} characters.` : text.includes(TOO_DEEP) ? "The value is nested too deeply." : null;
    if (!problem) return clean;
    ctx.addIssue({ code: "custom", message: problem });
    return z.NEVER;
  });

export const datasetSchema = z.object({
  name: z.string().trim().min(1, "Enter a name.").max(100).transform(cleanString),
  description: z.string().trim().max(2_000).transform(cleanString).default(""),
});
export const datasetItemSchema = z.strictObject({
  /** An object fills the prompt variables by name; anything else becomes `{{ input }}`. */
  input: jsonValue(MAX_VALUE_CHARS).refine((value) => value !== null && value !== "", "Enter an input."),
  expected: jsonValue(MAX_VALUE_CHARS).nullish().transform((value) => value ?? null),
  /** NULL or empty: no answer was recorded. */
  recordedOutput: z
    .string()
    .max(MAX_VALUE_CHARS, `Use at most ${MAX_VALUE_CHARS} characters.`)
    .transform(cleanString)
    .nullish()
    .transform((value) => value || null),
  metadata: z
    .record(z.string(), jsonValue(10_000))
    .refine((value) => JSON.stringify(value).length <= 10_000, "The metadata is longer than 10000 characters.")
    .default({}),
});
export type DatasetItemInput = z.input<typeof datasetItemSchema>;

// --- Reading ---------------------------------------------------------------------

export type DatasetSummary = {
  id: string;
  projectId: string;
  name: string;
  description: string;
  itemCount: number;
  runCount: number;
  lastRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export async function listDatasets(ctx: AuthContext, projectId: string): Promise<DatasetSummary[]> {
  await requireProject(ctx, projectId, "read");
  const { rows } = await db().execute<SummaryRow>(sql`
    select d.id, d.project_id, d.name, d.description, d.created_at, d.updated_at,
      (select count(*) from dataset_items i where i.dataset_id = d.id) as item_count,
      (select count(*) from eval_runs r where r.dataset_id = d.id) as run_count,
      (select max(r.created_at) from eval_runs r where r.dataset_id = d.id) as last_run_at
    from datasets d where d.project_id = ${projectId} order by d.updated_at desc, d.id limit 500`);
  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    itemCount: num(row.item_count),
    runCount: num(row.run_count),
    lastRunAt: dateOrNull(row.last_run_at),
    createdAt: date(row.created_at),
    updatedAt: date(row.updated_at),
  }));
}

type SummaryRow = {
  id: string;
  project_id: string;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
  item_count: string;
  run_count: string;
  last_run_at: string | null;
};

/**
 * pg has already decoded jsonb, and Drizzle parses a top-level string once more: the text "1" would
 * become the number 1. An sql expression skips Drizzle's second pass.
 */
const plain = <T>(column: AnyPgColumn) => sql<T>`${column}`;
const itemColumns = { ...getTableColumns(datasetItems), input: plain<Json>(datasetItems.input), expected: plain<Json | null>(datasetItems.expected) };

export type Page = { limit?: number; offset?: number };
export const pageOf = ({ limit = 50, offset = 0 }: Page, max = 200) => ({
  limit: Math.min(Math.max(Math.trunc(limit) || 50, 1), max),
  offset: Math.min(Math.max(Math.trunc(offset) || 0, 0), 1_000_000),
});

/** An item in a list: the start of each value as text. `getItem` has the whole one. */
export type ItemPreview = { id: string; position: number; input: string; expected: string | null; recordedOutput: string | null; sourceTraceId: string | null; sourceSpanId: string | null };
const PREVIEW_CHARS = 700;

/** A stored value as text, cut by PostgreSQL. Text stays as it is, anything else is printed. JSON null counts as no value. */
export const valueText = (value: SQL, max: number, print = sql`${value}::text`) =>
  sql<string | null>`left(case jsonb_typeof(${value}) when 'null' then null when 'string' then ${value} #>> '{}' else ${print} end, ${max}::int)`;

export async function getDataset(ctx: AuthContext, datasetId: string, page: Page = {}): Promise<{ dataset: Dataset; items: ItemPreview[]; total: number }> {
  const dataset = await ownedDataset(ctx, datasetId, "read");
  const { limit, offset } = pageOf(page);
  const [items, total] = await Promise.all([
    db()
      .select({
        id: datasetItems.id,
        position: datasetItems.position,
        input: sql<string>`coalesce(${valueText(sql`${datasetItems.input}`, PREVIEW_CHARS)}, 'null')`,
        expected: valueText(sql`${datasetItems.expected}`, PREVIEW_CHARS),
        recordedOutput: sql<string | null>`left(${datasetItems.recordedOutput}, ${PREVIEW_CHARS}::int)`,
        sourceTraceId: datasetItems.sourceTraceId,
        sourceSpanId: datasetItems.sourceSpanId,
      })
      .from(datasetItems)
      .where(eq(datasetItems.datasetId, dataset.id))
      .orderBy(datasetItems.position, datasetItems.id)
      .limit(limit)
      .offset(offset),
    countItems(dataset.id),
  ]);
  return { dataset, items, total };
}

const countItems = (datasetId: string) => db().$count(datasetItems, eq(datasetItems.datasetId, datasetId));

/** In dataset order. */
export async function itemIds(ctx: AuthContext, datasetId: string): Promise<string[]> {
  const { id } = await ownedDataset(ctx, datasetId, "read");
  const rows = await db().select({ id: datasetItems.id }).from(datasetItems).where(eq(datasetItems.datasetId, id)).orderBy(datasetItems.position, datasetItems.id);
  return rows.map((row) => row.id);
}

export type ItemValues = { input: Json; expected: Json | null; recordedOutput: string | null; metadata: JsonObject };

/** One whole item, for the editor. */
export async function getItem(ctx: AuthContext, datasetId: string, itemId: string): Promise<ItemValues> {
  const { id } = await ownedDataset(ctx, datasetId, "read");
  if (!isUuid(itemId)) throw notFound("Item");
  const [row] = await db()
    .select({
      input: sql<string>`${datasetItems.input}::text`,
      expected: sql<string | null>`${datasetItems.expected}::text`,
      recordedOutput: datasetItems.recordedOutput,
      metadata: sql<string>`${datasetItems.metadata}::text`,
    })
    .from(datasetItems)
    .where(and(eq(datasetItems.id, itemId), eq(datasetItems.datasetId, id)));
  if (!row) throw notFound("Item");
  await reserveRead(readerOf(ctx), parseCost([row.input, row.expected, row.metadata]));
  return { input: JSON.parse(row.input), expected: row.expected === null ? null : JSON.parse(row.expected), recordedOutput: row.recordedOutput, metadata: JSON.parse(row.metadata) };
}

/** For the SDKs: a dataset of the key's own project. `items` is the text of a JSON array. */
export async function getDatasetForKey(ctx: ApiKeyContext, datasetId: string, page: Page = {}): Promise<{ dataset: Dataset; items: string; total: number }> {
  if (!isUuid(datasetId)) throw notFound("Dataset");
  const [dataset] = await db()
    .select()
    .from(datasets)
    .where(and(eq(datasets.id, datasetId), eq(datasets.projectId, ctx.projectId)));
  if (!dataset) throw notFound("Dataset");
  const fields = sql`'id', id, 'input', input, 'expected', expected, 'metadata', metadata`;
  return { dataset, total: await countItems(dataset.id), items: await itemsAsJson(readerOf(ctx), dataset.id, fields, pageOf(page)) };
}

/** The text of a file that `importItems` reads again. */
export async function exportDataset(ctx: AuthContext, datasetId: string): Promise<{ name: string; json: string }> {
  const { id, name, description } = await ownedDataset(ctx, datasetId, "read");
  const fields = sql`'input', input, 'expected', expected, 'recordedOutput', recorded_output, 'metadata', metadata`;
  const items = await itemsAsJson(readerOf(ctx), id, fields, { limit: MAX_DATASET_ITEMS, offset: 0 });
  return { name, json: `{\n"name": ${JSON.stringify(name)},\n"description": ${JSON.stringify(description)},\n"items": ${items}\n}\n` };
}

/** PostgreSQL writes the JSON, so it never becomes objects here. */
async function itemsAsJson(reader: string, datasetId: string, fields: SQL, { limit, offset }: Required<Page>): Promise<string> {
  const page = sql`(select * from dataset_items where dataset_id = ${datasetId} order by position, id limit ${limit} offset ${offset}) i`;
  const size = await db().execute<{ bytes: string }>(sql`select coalesce(sum(${itemBytes}), 0) as bytes from ${page}`);
  await reserveRead(reader, num(size.rows[0]!.bytes) * 3);
  const { rows } = await db().execute<{ items: string | null }>(sql`
    select string_agg(json_build_object(${fields})::text, E',\\n' order by position, id) as items from ${page}`);
  return `[${rows[0]!.items ?? ""}]`;
}

const itemBytes = sql`octet_length(input::text) + coalesce(octet_length(expected::text), 0) + coalesce(octet_length(recorded_output), 0) + octet_length(metadata::text)`;

// --- Writing ---------------------------------------------------------------------

const nameTaken = () => new AppError("conflict", "A dataset with this name exists in the project.");

export async function createDataset(ctx: AuthContext, projectId: string, input: z.input<typeof datasetSchema>): Promise<Dataset> {
  await requireProject(ctx, projectId, "write");
  const data = datasetSchema.parse(input);
  const [row] = await db().insert(datasets).values({ ...data, projectId, createdBy: ctx.userId }).onConflictDoNothing().returning();
  if (!row) throw nameTaken();
  return row;
}

export async function updateDataset(ctx: AuthContext, datasetId: string, input: z.input<typeof datasetSchema>): Promise<Dataset> {
  const { id } = await ownedDataset(ctx, datasetId, "write");
  const data = datasetSchema.parse(input);
  try {
    const [row] = await db().update(datasets).set({ ...data, updatedAt: new Date() }).where(eq(datasets.id, id)).returning();
    if (!row) throw notFound("Dataset");
    return row;
  } catch (error) {
    throw isUniqueViolation(error) ? nameTaken() : error;
  }
}

/** Also deletes its items, its runs and their results. */
export async function deleteDataset(ctx: AuthContext, datasetId: string): Promise<void> {
  const dataset = await ownedDataset(ctx, datasetId, "write");
  await db().transaction(async (tx) => {
    await tx.delete(datasets).where(eq(datasets.id, dataset.id));
    await recordAudit(tx, ctx, "dataset.deleted", { type: "dataset", id: dataset.id }, { name: dataset.name });
  });
}

export async function addItem(ctx: AuthContext, datasetId: string, input: DatasetItemInput): Promise<DatasetItem> {
  const { id } = await ownedDataset(ctx, datasetId, "write");
  const [row] = await insertItems(id, [datasetItemSchema.parse(input)]);
  return row!;
}

/** Replaces the whole item. Results of earlier runs keep their scores. */
export async function updateItem(ctx: AuthContext, datasetId: string, itemId: string, input: DatasetItemInput): Promise<DatasetItem> {
  const { id } = await ownedDataset(ctx, datasetId, "write");
  const data = datasetItemSchema.parse(input);
  if (!isUuid(itemId)) throw notFound("Item");
  return db().transaction(async (tx) => {
    await touch(tx, id);
    const [row] = await tx
      .update(datasetItems)
      .set({ ...data, editedAt: sql`now()` })
      .where(and(eq(datasetItems.id, itemId), eq(datasetItems.datasetId, id)))
      .returning(itemColumns);
    if (!row) throw notFound("Item");
    await checkSize(tx, id);
    return row;
  });
}

/** Also deletes the item's results in earlier runs. The totals of those runs stay as they were. */
export async function deleteItem(ctx: AuthContext, datasetId: string, itemId: string): Promise<void> {
  const { id } = await ownedDataset(ctx, datasetId, "write");
  if (!isUuid(itemId)) throw notFound("Item");
  const rows = await db()
    .delete(datasetItems)
    .where(and(eq(datasetItems.id, itemId), eq(datasetItems.datasetId, id)))
    .returning({ id: datasetItems.id });
  if (!rows.length) throw notFound("Item");
  await touch(db(), id);
}

const importSchema = z
  .array(datasetItemSchema)
  .min(1, "The list is empty.")
  .max(MAX_DATASET_ITEMS, `Import at most ${MAX_DATASET_ITEMS} items at a time.`);

/**
 * Takes the text of a JSON array of items, or of an object with an `items` array.
 * One bad item stops the whole import, and the message says which one.
 */
export async function importItems(ctx: AuthContext, datasetId: string, json: string): Promise<{ added: number }> {
  const { id } = await ownedDataset(ctx, datasetId, "write");
  if (json.length > MAX_IMPORT_CHARS) throw new AppError("payload_too_large", `Import at most ${MAX_IMPORT_CHARS / 1_000_000} million characters at a time.`);
  if (countValues(Buffer.from(json), MAX_IMPORT_VALUES) > MAX_IMPORT_VALUES) throw new AppError("payload_too_large", `Import at most ${MAX_IMPORT_VALUES} values at a time.`);
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new AppError("invalid_request", "This is not valid JSON.");
  }
  const list = Array.isArray(value) ? value : (value as { items?: unknown } | null)?.items;
  if (!Array.isArray(list)) throw new AppError("invalid_request", 'Expected a JSON array of items, for example [{"input": "…", "expected": "…"}].');
  const parsed = importSchema.safeParse(list);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const [index, ...path] = issue.path;
    const where = index === undefined ? "" : `Item ${Number(index) + 1}${path.length ? `, ${path.join(".")}` : ""}: `;
    throw new AppError("invalid_request", `${where}${issue.message}`);
  }
  await insertItems(id, parsed.data);
  return { added: parsed.data.length };
}

/** Turns a recorded call into a test case: its input, and its output as the recorded answer. */
export async function addItemFromSpan(ctx: AuthContext, projectId: string, spanId: string, target: { datasetId: string } | { name: string }): Promise<DatasetItem> {
  await requireProject(ctx, projectId, "write");
  if ("datasetId" in target) {
    const dataset = await ownedDataset(ctx, target.datasetId, "write");
    if (dataset.projectId !== projectId) throw notFound("Dataset");
  }
  const [row] = await db()
    .select({ traceId: spans.traceId, input: sql<string | null>`${spanPayloads.input}::text`, output: sql<string | null>`${spanPayloads.output}::text` })
    .from(spans)
    .leftJoin(spanPayloads, and(eq(spanPayloads.projectId, spans.projectId), eq(spanPayloads.spanId, spans.id)))
    .where(and(eq(spans.projectId, projectId), eq(spans.id, spanId)));
  if (!row) throw notFound("Span");
  await reserveRead(readerOf(ctx), parseCost([row.input, row.output]));
  const [input, answer] = [row.input, row.output].map((text): Json => (text === null ? null : JSON.parse(text)));
  if (input === null || input === undefined || input === "") throw new AppError("conflict", "The input of this span was not stored, so it cannot become a test case.");
  const output = answer === null || answer === undefined ? null : typeof answer === "string" ? answer : JSON.stringify(answer);
  const item = datasetItemSchema.safeParse({ input, recordedOutput: output });
  if (!item.success) throw new AppError("invalid_request", `The input or output of this span is too long. ${item.error.issues[0]!.message}`);
  // Created only now, so that a span that cannot be used leaves no empty dataset behind.
  const datasetId = "datasetId" in target ? target.datasetId : (await createDataset(ctx, projectId, target)).id;
  const [added] = await insertItems(datasetId, [{ ...item.data, sourceTraceId: row.traceId, sourceSpanId: spanId }]);
  return added!;
}

type NewItem = z.output<typeof datasetItemSchema> & { sourceTraceId?: string; sourceSpanId?: string };

async function insertItems(datasetId: string, items: NewItem[]): Promise<DatasetItem[]> {
  return db().transaction(async (tx) => {
    // Locks the dataset, so two imports cannot take the same positions or pass the limit together.
    await touch(tx, datasetId);
    const { rows } = await tx.execute<{ count: string; last: number }>(
      sql`select count(*) as count, coalesce(max(position), 0) as last from dataset_items where dataset_id = ${datasetId}`,
    );
    const { count, last } = rows[0]!;
    if (num(count) + items.length > MAX_DATASET_ITEMS) {
      throw new AppError("conflict", `A dataset holds at most ${MAX_DATASET_ITEMS} items. This one has ${count}.`);
    }
    const added = await tx
      .insert(datasetItems)
      .values(items.map((item, i) => ({ ...item, metadata: item.metadata as JsonObject, datasetId, position: last + i + 1 })))
      .returning(itemColumns);
    await checkSize(tx, datasetId);
    return added;
  });
}

/** After a change, in its transaction: a dataset that became too large takes the change back. */
async function checkSize(tx: Executor, datasetId: string): Promise<void> {
  const { rows } = await tx.execute<{ bytes: string }>(sql`
    select coalesce(sum(${itemBytes}), 0) as bytes
    from dataset_items where dataset_id = ${datasetId}`);
  if (num(rows[0]!.bytes) > MAX_DATASET_BYTES) {
    throw new AppError("conflict", `A dataset holds at most ${MAX_DATASET_BYTES / 1_000_000} MB of text. Split it, or use shorter items.`);
  }
}

async function touch(tx: Executor, datasetId: string): Promise<void> {
  const [row] = await tx.update(datasets).set({ updatedAt: new Date() }).where(eq(datasets.id, datasetId)).returning({ id: datasets.id });
  if (!row) throw notFound("Dataset");
}
