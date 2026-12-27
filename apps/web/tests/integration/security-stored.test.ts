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
import { addUser, createTenant } from "./helpers";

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

const read = (owner: string, cost: number) => reserveRead(owner, cost).then(() => true, (error) => error.code);
const soon = (work: Promise<unknown>) => Promise.race([work.then(() => "done", (error) => error.code), new Promise((resolve) => setTimeout(resolve, 1_000, "waits"))]);

/** Runs `work` with responses that stay open until `close` is called: their clients do not read. */
async function withOpenResponses(work: (open: (() => void)[], close: () => Promise<void>) => Promise<void>): Promise<void> {
  const web = globalThis as { llmMonitorAfter?: (work: () => void) => void };
  const open: (() => void)[] = [];
  const close = async () => {
    // Twice, because closing one lets a waiting one start.
    for (let i = 0; i < 2; i++) {
      while (open.length) open.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  web.llmMonitorAfter = (release) => void open.push(release);
  try {
    await work(open, close);
  } finally {
    delete web.llmMonitorAfter;
    await close();
  }
}

it("N16: a reader whose clients never finish reading does not block another one", () =>
  withOpenResponses(async (_, close) => {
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
    await close();
    expect(await read("third", 900e6)).toBe(true);
  }), 40_000);

it("N16: members of one workspace do not block each other", () =>
  withOpenResponses(async () => {
    const colleague = await addUser(t.org.id, t.org.name, "viewer");
    await exportDataset(t.ctx, datasetId);
    expect(await soon(exportDataset(t.ctx, datasetId))).toBe("waits");
    expect(await soon(exportDataset(colleague, datasetId))).toBe("done");
  }), 40_000);

it("N16: the largest trace costs no more than one share", () =>
  withOpenResponses(async (_, close) => {
    const filler = Array.from({ length: 10_000 }, () => ({}));
    for (let batch = 0; batch < 3; batch++) {
      await ingest(t.key, Array.from({ length: 20 }, (_, i) => event(`big${batch}-${i}`, { traceId: "t-big", input: filler, metadata: { a: filler } })));
    }
    const { spans } = await getTrace(t.ctx, t.project.id, "t-big");
    expect(spans).toHaveLength(60);
    expect(spans[0]!.metadata.a).toHaveLength(10_000);
    expect(spans.filter(({ metadata }) => "_truncated" in metadata).length).toBeGreaterThan(30);
    expect(spans.at(-1)!.payload).toBe("omitted");
    // Two more readers with a full share each: possible only if the trace took at most 30 MB, and the third gets what is left.
    expect(await soon(read("second", 30e6))).toBe("done");
    expect(await soon(read("third", 19e6))).toBe("done");
    await close();
    expect((await getSpanPayload(t.ctx, t.project.id, "big2-19")).input).toHaveLength(10_000);
  }), 60_000);

it("N17: long error messages and the texts of a run are counted", () =>
  withOpenResponses(async (open, close) => {
    const message = "e".repeat(8_000);
    for (let batch = 0; batch < 2; batch++) {
      await ingest(t.key, Array.from({ length: 500 }, (_, i) => event(`e${batch}-${i}`, { traceId: "t-errors", status: "error", error: { message } })));
    }
    const { spans } = await getTrace(t.ctx, t.project.id, "t-errors");
    expect(open).toHaveLength(1);
    expect(spans).toHaveLength(1_000);
    expect(spans[0]!.errorMessage).toBe(message);
    expect(spans.at(-1)!.errorMessage).toMatch(/^e{200} … \(shortened: this trace is too large\)$/);
    expect(spans.reduce((sum, span) => sum + span.errorMessage!.length, 0)).toBeLessThan(800_000);
    await close();

    const set = await createDataset(t.ctx, t.project.id, { name: "long answers" });
    await db().execute(sql`
      insert into dataset_items (dataset_id, position, input, recorded_output)
      select ${set.id}::uuid, n, to_jsonb(repeat('i', 20000)), repeat('a', 20000) from generate_series(1, 50) n`);
    const { id } = await createRun(t.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators: [{ type: "length", params: { min: 1 } }] });
    await close();
    await getRun(t.ctx, id, { limit: 50 });
    expect(open).toHaveLength(1);
  }), 60_000);

it("someone who keeps asking for too much does not hold up smaller reads for good", () =>
  withOpenResponses(async () => {
    await Promise.all([read("b", 30e6), read("c", 25e6)]);
    // Always one that has not given up yet.
    const greedy = [0, 4_000, 8_000].map((delay) => new Promise((resolve) => setTimeout(resolve, delay)).then(() => read("a", 29e6)));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await read("d", 1e6)).toBe(true);
    expect(await Promise.all(greedy)).toEqual(["unavailable", "unavailable", "unavailable"]);
  }), 40_000);
