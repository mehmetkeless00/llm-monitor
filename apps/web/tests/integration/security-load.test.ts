/** Each test here keeps a finding of the security review of 2026-12-27 from coming back. */
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login } from "@/server/auth/accounts";
import { closeDb, db } from "@/server/db/client";
import { BodyLease, countSeparators, countValues } from "@/server/lib/body-budget";
import { readJson } from "@/server/lib/http";
import { createDataset, getDataset, importItems, updateItem } from "@/server/services/datasets";
import { createRun, submitEvaluation } from "@/server/services/evaluations";
import { ingest } from "@/server/services/ingest";
import { createTenant } from "./helpers";
import { attribute, otlp, otlpSpan } from "./otlp-request";

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let t: Tenant;
beforeAll(async () => {
  t = await createTenant();
});
afterAll(closeDb);

/** The longest time during `work` in which nothing else could run. */
async function longestBlock(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let longest = 0;
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(tick, 5);
  try {
    await work();
  } finally {
    tick();
    clearInterval(timer);
  }
  return longest;
}

const span = (id: string, traceId: string, body: object = {}) => ({ id: randomUUID(), type: "span", body: { id, traceId, ...body } });

describe("one request cannot stop the server", () => {
  it("H1: many keys that mask to the same text", async () => {
    const metadata = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`a${i}@x.co`, 1]));
    const blocked = await longestBlock(() => ingest(t.key, [span("h1", "h1", { metadata })]));
    expect(blocked).toBeLessThan(1_000);
  });

  it("H2: a huge resource attribute shared by many spans", async () => {
    const list = Array.from({ length: 2_000 }, (_, i) => otlpSpan([], (i + 1).toString(16).padStart(16, "0")));
    const body = { resourceSpans: [{ resource: { attributes: [attribute("service.name", "x".repeat(2_000_000))] }, scopeSpans: [{ spans: list }] }] };
    const blocked = await longestBlock(async () => expect((await otlp(body, t)).status).toBe(200));
    expect(blocked).toBeLessThan(1_500);
  });

  it("H2: too many spans", async () => {
    const list = Array.from({ length: 5_001 }, (_, i) => ({ spanId: String(i) }));
    expect((await otlp({ resourceSpans: [{ scopeSpans: [{ spans: list }] }] }, t)).status).toBe(413);
  });

  it("M1: expensive evaluators pause, and end when the budget is spent", async () => {
    const text = "ab".repeat(40_000);
    const set = await createDataset(t.ctx, t.project.id, { name: randomUUID() });
    await importItems(t.ctx, set.id, JSON.stringify(Array.from({ length: 15 }, () => ({ input: text, recordedOutput: `${text}c` }))));
    const expression = `(${Array.from({ length: 25 }, () => "similarity(input,output)").join("+")})/25`;
    const evaluators = [1, 2].map(() => ({ type: "custom", params: { expression } }));
    const blocked = await longestBlock(() => createRun(t.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators }).catch((e) => expect(e.code).toBe("invalid_request")));
    expect(blocked).toBeLessThan(1_500);
  });

  /** `count` schemas that each take long to compile and are never the same. */
  const heavySchemas = (count: number) =>
    Array.from({ length: count }, (_, n) => ({
      type: "json_schema",
      params: { schema: { type: "object", properties: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`p${n}_${i}`, { type: "string", pattern: `(a{1,90}|b${randomUUID().slice(0, 6)}){1,9}` }])) } },
    }));

  it("second audit: schemas are not compiled for a dataset that does not exist", async () => {
    const blocked = await longestBlock(() => expect(submitEvaluation(t.key, { datasetId: randomUUID(), evaluators: heavySchemas(10), outputs: [] })).rejects.toMatchObject({ code: "not_found" }));
    expect(blocked).toBeLessThan(200);
  });

  it("second audit: checking many schemas has one budget", async () => {
    const tenant = await createTenant();
    const set = await createDataset(tenant.ctx, tenant.project.id, { name: "s" });
    const blocked = await longestBlock(() => submitEvaluation(tenant.key, { datasetId: set.id, evaluators: heavySchemas(10), outputs: [] }).catch(() => {}));
    expect(blocked).toBeLessThan(1_200);
  });

  // No pattern to it, so RE2 cannot reuse what it learned about earlier parts.
  let seed = 7;
  const aOrB = Array.from({ length: 99_000 }, () => "ab"[(seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) > 1_073_741_823 ? 1 : 0]).join("");

  it.each([
    ["regex", { type: "regex", params: { pattern: "(?:[ab]*a[ab]{12}){1,60}[yz]" } }, null, aOrB],
    ["contains", { type: "contains", params: {} }, Array.from({ length: 11_000 }, (_, i) => `xx${i}`), "x".repeat(99_000)],
  ])("second audit: one slow %s evaluator on one item is stopped", async (_, evaluator, expected, recordedOutput) => {
    const tenant = await createTenant();
    const set = await createDataset(tenant.ctx, tenant.project.id, { name: "s" });
    await importItems(tenant.ctx, set.id, JSON.stringify([{ input: "q", expected, recordedOutput }]));
    let run: Awaited<ReturnType<typeof createRun>> | undefined;
    const blocked = await longestBlock(async () => {
      run = await createRun(tenant.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators: [evaluator, { type: "length", params: { min: 1 } }] });
    });
    expect(blocked).toBeLessThan(700);
    // The other evaluator still gives its score.
    expect(run).toMatchObject({ status: "completed", erroredItems: 1, avgScore: null });
    const [{ count }] = (await db().execute<{ count: number }>(sql`select count from rate_limits where key = ${`eval-time:${tenant.ctx.orgId}`}`)).rows as [{ count: number }];
    expect(count).toBeGreaterThan(100);
  });

  it("second audit: compiled schemas do not stay in memory", async () => {
    setFlagsFromString("--expose-gc");
    const heap = () => {
      (runInNewContext("gc") as () => void)();
      return process.memoryUsage().heapUsed / 1e6;
    };
    const tenant = await createTenant();
    const set = await createDataset(tenant.ctx, tenant.project.id, { name: "s" });
    await importItems(tenant.ctx, set.id, JSON.stringify([{ input: "q", recordedOutput: "a" }]));
    const before = heap();
    const answers = new Set<string>();
    for (let i = 0; i < 30; i++) {
      // About 25,000 instructions: heavy, but allowed.
      const [evaluator] = heavySchemas(1);
      const properties = Object.fromEntries(Object.entries(evaluator!.params.schema.properties).slice(0, 15));
      const evaluators = [{ type: "json_schema", params: { schema: { type: "object", properties } } }];
      answers.add(await createRun(tenant.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators }).then(({ status }) => status, ({ code }) => code));
    }
    expect(answers).toContain("completed");
    expect(heap() - before).toBeLessThan(100);
  });

  it("second audit: the size of all patterns together is limited", async () => {
    const set = await createDataset(t.ctx, t.project.id, { name: randomUUID() });
    const work = createRun(t.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators: heavySchemas(2) });
    await expect(work).rejects.toMatchObject({ issues: [expect.anything(), expect.anything()] });
  });

  it("second audit: too many answers are refused before they are read", async () => {
    const set = await createDataset(t.ctx, t.project.id, { name: randomUUID() });
    const outputs = Object.fromEntries(Array.from({ length: 1_001 }, (_, i) => [String(i), "a"]));
    await expect(createRun(t.ctx, { datasetId: set.id, target: { source: "submitted" }, evaluators: [{ type: "length", params: { min: 1 } }], outputs })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("second audit: a dataset cannot grow without a limit", async () => {
    const { id } = await createDataset(t.ctx, t.project.id, { name: randomUUID() });
    const big = "x".repeat(95_000);
    const part = (n: number) => JSON.stringify(Array.from({ length: n }, () => ({ input: big })));
    await importItems(t.ctx, id, part(40));
    await importItems(t.ctx, id, part(40));
    await expect(importItems(t.ctx, id, part(40))).rejects.toMatchObject({ code: "conflict" });
    // The refused import left nothing behind, and there is room for less.
    await importItems(t.ctx, id, part(25));
    const { items, total } = await getDataset(t.ctx, id, { limit: 1 });
    expect(total).toBe(105);
    await expect(updateItem(t.ctx, id, items[0]!.id, { input: big, expected: big })).rejects.toMatchObject({ code: "conflict" });
  });

  it("second audit: a small body cannot become a huge number of objects", async () => {
    const body = { resourceSpans: Array.from({ length: 450_000 }, () => ({})) };
    expect((await otlp(body, t)).status).toBe(413);
    const evaluators = Array.from({ length: 60_000 }, () => ({})) as never;
    const datasetId = randomUUID();
    await expect(submitEvaluation(t.key, { datasetId, evaluators, outputs: [] })).rejects.toMatchObject({ code: "payload_too_large" });
    const set = await createDataset(t.ctx, t.project.id, { name: randomUUID() });
    await expect(createRun(t.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators })).rejects.toMatchObject({ code: "payload_too_large" });
  });

  it("second audit: bodies share a budget, and waiting ones go on when others finish", async () => {
    const leases = Array.from({ length: 4 }, () => new BodyLease());
    const started: number[] = [];
    // Each is worth 40% of the budget, the last one more than all of it.
    const work = leases.map((lease, i) => lease.startWork(0, i === 3 ? 900_000 : 320_000).then(() => started.push(i)));
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual([0, 1]);
    leases[0]!.release();
    await work[2];
    expect(started).toEqual([0, 1, 2]);
    leases[1]!.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toHaveLength(3);
    leases[2]!.release();
    await work[3];
    leases[3]!.release();
    leases[3]!.release();

    const next = new BodyLease();
    const full = ["a", "b", "c", "d"].map((owner) => Object.assign(new BodyLease(), { owner }));
    for (const lease of full) lease.hold(31_750_000);
    expect(() => next.hold(2_000_000)).toThrow(expect.objectContaining({ code: "unavailable" }));
    for (const lease of full) lease.release();
    next.hold(2_000_000);
    next.release();
  });

  it("second audit: one workspace cannot use up the budget, and workspaces take turns", async () => {
    const lease = (owner: string) => Object.assign(new BodyLease(), { owner });
    const [first, second, other] = [lease("a"), lease("a"), lease("b")];
    first.hold(30_000_000);
    expect(() => second.hold(3_000_000)).toThrow(expect.objectContaining({ code: "unavailable" }));
    other.hold(30_000_000);
    first.release();
    second.hold(30_000_000);
    second.release();
    other.release();

    // Each needs the whole budget, so they go one by one.
    const line = [lease("a"), lease("a"), lease("a"), lease("b")];
    const order: number[] = [];
    await Promise.all(line.map((entry, i) => entry.startWork(0, 900_000).then(() => (order.push(i), entry.release()))));
    expect(order).toEqual([0, 1, 3, 2]);
  });

  it("last audit: evaluation runs that wait have a budget of their own", async () => {
    const lease = (owner: string) => Object.assign(new BodyLease(), { owner });
    const start = async (owner: string, values: number) => {
      const entry = lease(owner);
      await entry.startWork(0, values);
      entry.startRun();
      return entry;
    };
    // 100,000 values are worth 12 MB. A share is 20 MB, but a single run may be larger.
    const held = [await start("a", 300_000)];
    await expect(start("a", 10)).rejects.toMatchObject({ code: "unavailable" });
    for (const owner of ["b", "c", "d"]) held.push(await start(owner, 100_000));
    await expect(start("e", 100_000)).rejects.toMatchObject({ code: "unavailable" });
    // Other work does not wait for runs.
    const ingest = lease("a");
    await ingest.startWork(0, 700_000);
    ingest.release();
    for (const entry of held) entry.release();
    (await start("e", 600_000)).release();
  });

  it("last audit: JSON inside a field is charged with the body", async () => {
    const json = { "content-type": "application/json" };
    const read = (lease: BodyLease, text: string) => readJson(new Request("http://app.test", { method: "POST", headers: json, body: text }), lease, 9_000_000);
    const tiny = `[${"{},".repeat(500_000)}{}]`;
    // As it is, and with every separator written as an escape.
    for (const body of [JSON.stringify([tiny]), JSON.stringify([tiny.slice(0, 1_200_000)]).replaceAll("{", "\\u007b").replaceAll(",", "\\u002C")]) {
      const [first, second] = [new BodyLease(), new BodyLease()];
      await read(first, body);
      let started = false;
      const waiting = read(second, body).then(() => (started = true));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(started).toBe(false);
      first.release();
      await waiting;
      second.release();
    }
  });

  it("second audit: values are counted without being misled by strings", () => {
    const count = (text: string, max = 100) => countValues(Buffer.from(text), max);
    expect(count('{"a":"x,{[,\\\\\\",,","b":[1,2]}')).toBe(5);
    expect(count('"\\\\"')).toBe(1);
    expect(count(`[${"{},".repeat(1_000)}{}]`, 50)).toBe(51);
    const all = (text: string) => countSeparators(Buffer.from(text));
    expect(all('{"a":"x,{[","b":1}')).toBe(6);
    expect(all('"\\u007b\\u005B\\u002c \\u00fc \\u0031 u007b"')).toBe(4);
    expect(all('"\\u00')).toBe(1);
  });

  it("second audit: workspaces take turns", async () => {
    const [busy, other] = [await createTenant(), await createTenant()];
    const prepare = async (tenant: Tenant, item: object) => {
      const set = await createDataset(tenant.ctx, tenant.project.id, { name: randomUUID() });
      await importItems(tenant.ctx, set.id, JSON.stringify([item]));
      return set.id;
    };
    const slow = await prepare(busy, { input: "q", expected: Array.from({ length: 11_000 }, (_, i) => `xx${i}`), recordedOutput: "x".repeat(99_000) });
    const quick = await prepare(other, { input: "q", recordedOutput: "a" });
    const finished: string[] = [];
    const start = (tenant: Tenant, datasetId: string, evaluator: { type: string; params: object }, name: string) =>
      createRun(tenant.ctx, { datasetId, target: { source: "recorded" }, evaluators: [evaluator] } as Parameters<typeof createRun>[1]).then(() => finished.push(name));
    const flood = Array.from({ length: 8 }, () => start(busy, slow, { type: "contains", params: {} }, "slow"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await start(other, quick, { type: "length", params: { min: 1 } }, "quick");
    expect(finished.filter((name) => name === "slow").length).toBeLessThan(4);
    await Promise.all(flood);
  });

  it("second audit: a workspace that used up its scoring time has to wait, others do not", async () => {
    const [busy, other] = [await createTenant(), await createTenant()];
    const run = async (tenant: Tenant) => {
      const set = await createDataset(tenant.ctx, tenant.project.id, { name: randomUUID() });
      await importItems(tenant.ctx, set.id, JSON.stringify([{ input: "q", recordedOutput: "a" }]));
      return createRun(tenant.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators: [{ type: "length", params: { min: 1 } }] });
    };
    await db().execute(sql`insert into rate_limits (key, window_start, count) values (${`eval-time:${busy.ctx.orgId}`}, now(), 15001)`);
    await expect(run(busy)).rejects.toMatchObject({ code: "rate_limited" });
    expect((await run(other)).status).toBe("completed");
  });

  it("M2: a flood of sign-ins leaves the thread pool usable", async () => {
    const flood = Promise.allSettled(Array.from({ length: 60 }, () => login({ email: `${randomUUID()}@example.com`, password: "x".repeat(12) }, null)));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const started = performance.now();
    await stat("/");
    expect(performance.now() - started).toBeLessThan(500);
    const codes = (await flood).map((result) => (result as PromiseRejectedResult).reason.code);
    expect(codes).toContain("unavailable");
    expect(new Set(codes)).toEqual(new Set(["unavailable", "unauthenticated"]));
  });

  it("L4: hidden deep nesting is cut, not crashed on", async () => {
    const deep = "[".repeat(20_000) + "]".repeat(20_000);
    expect((await otlp({ resourceSpans: [{ scopeSpans: [{ spans: [otlpSpan([attribute("gen_ai.prompt", deep)])] }] }] }, t)).status).toBe(200);
  });

  it("L5: refuses a cost that could overflow a total", async () => {
    const result = await ingest(t.key, [span("l5", "l5", { costUsd: 1_000_000 })]);
    expect(result.rejected[0]!.issues[0]!.path).toBe("costUsd");
  });
});
