/** Tiny requests that make the server load large records: findings N14 and N15 of the second audit. */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { closeDb, db } from "@/server/db/client";
import { parseCost, reserveRead } from "@/server/lib/read-budget";
import { createDataset, exportDataset, getDataset, getDatasetForKey, getItem } from "@/server/services/datasets";
import { createRun, getRun } from "@/server/services/evaluations";
import { ingest } from "@/server/services/ingest";
import { getSpanPayload, getTrace } from "@/server/services/traces";
import { createTenant } from "./helpers";

let t: Awaited<ReturnType<typeof createTenant>>;
let datasetId: string;
/** SQL for a list of empty objects: 4 bytes each as text, about 100 as objects. */
const dense = (count: number) => sql`('[' || repeat('{},', ${count}::int) || '{}]')::jsonb`;

beforeAll(async () => {
  t = await createTenant();
  datasetId = (await createDataset(t.ctx, t.project.id, { name: "dense" })).id;
  await db().execute(sql`
    insert into dataset_items (dataset_id, position, input, recorded_output)
    select ${datasetId}::uuid, n, ${dense(24_000)}, 'a' from generate_series(1, 100) n`);
  await ingest(t.key, Array.from({ length: 300 }, (_, i) => event(`s${i}`, { input: "x" })));
  await db().execute(sql`update spans set metadata = jsonb_build_object('a', ${dense(30_000)}) where project_id = ${t.project.id}`);
  await db().execute(sql`update traces set metadata = jsonb_build_object('a', ${dense(30_000)}) where project_id = ${t.project.id}`);
  await db().execute(sql`update span_payloads set input = ${dense(60_000)}, input_bytes = 240000 where project_id = ${t.project.id}`);
}, 60_000);
afterAll(closeDb);

const event = (id: string, body: object = {}) => ({ id: randomUUID(), type: "span", body: { id, traceId: `t-${id}`, ...body } });
const times = <T>(count: number, work: () => Promise<T>) => Promise.all(Array.from({ length: count }, work));

/** The most memory in use while `work` ran, above what was in use before, in MB. */
async function peak(work: () => Promise<unknown>): Promise<number> {
  const used = () => process.memoryUsage().heapUsed / 1e6;
  const before = used();
  let most = before;
  const timer = setInterval(() => (most = Math.max(most, used())), 2);
  await work().finally(() => clearInterval(timer));
  return Math.max(most, used()) - before;
}

it("N14: an update of many large spans and traces does not load them", async () => {
  const update = () => ingest(t.key, Array.from({ length: 300 }, (_, i) => event(`s${i}`, { metadata: { b: 1 }, output: "y" })));
  expect(await peak(update)).toBeLessThan(150);
  const { rows } = await db().execute(sql`
    select count(*)::int as count from spans where project_id = ${t.project.id} and metadata->'b' = '1' and jsonb_array_length(metadata->'a') = 30001`);
  expect(rows[0]).toEqual({ count: 300 });
}, 60_000);

it("metadata that would become too large is left out, everything else is saved", async () => {
  const text = (n: number) => ({ [`k${n}`]: "x".repeat(30_000) });
  for (let n = 1; n <= 5; n++) {
    await ingest(t.key, [event("full", { name: `call ${n}`, metadata: text(n) }), { id: randomUUID(), type: "trace", body: { id: "t-full", name: `trace ${n}`, metadata: text(n) } }]);
  }
  const { trace, spans } = await getTrace(t.ctx, t.project.id, "t-full");
  for (const record of [trace, spans[0]!]) expect(Object.keys(record.metadata)).toEqual(["k1", "k2", "k3", "k4"]);
  expect([trace.name, spans[0]!.name]).toEqual(["trace 5", "call 5"]);
});

it("N15: many readers of a large dataset get it as text", async () => {
  expect(await peak(() => times(5, () => exportDataset(t.ctx, datasetId)))).toBeLessThan(250);
  expect(await peak(() => times(5, () => getDatasetForKey(t.key, datasetId, { limit: 100 })))).toBeLessThan(250);
  expect(await peak(() => times(20, () => getDataset(t.ctx, datasetId, { limit: 50 })))).toBeLessThan(100);
  const { items } = await getDataset(t.ctx, datasetId, { limit: 50 });
  expect(await peak(() => Promise.all(items.map(({ id }) => getItem(t.ctx, datasetId, id))))).toBeLessThan(300);
}, 60_000);

it("N15: a run is scored item by item and shown as text", async () => {
  let id = "";
  const run = async () => void ({ id } = await createRun(t.ctx, { datasetId, target: { source: "recorded" }, evaluators: [{ type: "length", params: { min: 1 } }] }));
  expect(await peak(run)).toBeLessThan(200);
  expect(await peak(() => times(20, () => getRun(t.ctx, id, { limit: 50 })))).toBeLessThan(200);
}, 60_000);

it("N15: traces and payloads that need objects take turns", async () => {
  expect(await peak(() => times(20, () => getTrace(t.ctx, t.project.id, "t-s1")))).toBeLessThan(300);
  expect(await peak(() => times(30, () => getSpanPayload(t.ctx, t.project.id, "s2")))).toBeLessThan(300);
}, 60_000);

it("the budget for reading waits, takes turns and is given back", async () => {
  expect(parseCost(["[{},{}]", null, "ab"])).toBe(7 * 3 + 2 * 3 + 4 * 120);
  // The tests before this one give their last share back a moment later.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const order: string[] = [];
  const read = (owner: string, name: string, cost: number) => reserveRead(owner, cost).then(() => order.push(name));
  await Promise.all([read("a", "a1", 70e6), read("a", "a2", 70e6), read("a", "a3", 70e6), read("b", "b1", 70e6), read("c", "small", 1_000)]);
  expect(order.filter((name) => name !== "small")).toEqual(["a1", "a2", "b1", "a3"]);
  expect(order.indexOf("small")).toBeLessThan(2);
  // One that is larger than everything goes alone.
  await read("a", "huge", 900e6);
  await read("a", "last", 70e6);
});

it("N16: a workspace whose clients never finish reading does not block another one", async () => {
  const web = globalThis as { llmMonitorAfter?: (work: () => void) => void };
  const open: (() => void)[] = [];
  const read = (owner: string, cost: number) => reserveRead(owner, cost).then(() => true, (error) => error.code);
  web.llmMonitorAfter = (work) => void open.push(work);
  try {
    expect([await read("slow", 30e6), await Promise.race([read("slow", 30e6), new Promise((resolve) => setTimeout(resolve, 50, "waits"))])]).toEqual([true, "waits"]);
    const other = await createTenant();
    const set = await createDataset(other.ctx, other.project.id, { name: "other" });
    await db().execute(sql`insert into dataset_items (dataset_id, position, input) select ${set.id}::uuid, n, ${dense(24_000)} from generate_series(1, 10) n`);
    const started = performance.now();
    expect(JSON.parse((await exportDataset(other.ctx, set.id)).json).items).toHaveLength(10);
    expect(performance.now() - started).toBeLessThan(2_000);
    // Two such workspaces use up everything. The next one is told so after a while.
    expect(await read("slow too", 38e6)).toBe(true);
    expect(await read("third", 30e6)).toBe("unavailable");
    // Closed: the one that waited goes on, and everything is free again.
    while (open.length) open.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    while (open.length) open.shift()!();
    expect(await read("third", 900e6)).toBe(true);
  } finally {
    delete web.llmMonitorAfter;
    while (open.length) open.shift()!();
  }
}, 40_000);
