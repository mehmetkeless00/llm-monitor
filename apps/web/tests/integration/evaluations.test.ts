import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as getDatasetRoute } from "@/app/api/v1/datasets/[id]/route";
import { POST as submitRoute } from "@/app/api/v1/evaluations/route";
import type { AuthContext } from "@/server/auth/context";
import { closeDb, db } from "@/server/db/client";
import { datasetItems, apiKeys, evalResults, evalRuns, modelPrices, organizations, spanPayloads, spans, traces } from "@/server/db/schema";
import { hashToken } from "@/server/lib/crypto";
import {
  addItem, addItemFromSpan, createDataset, deleteDataset, deleteItem, getDataset, getDatasetForKey, importItems, listDatasets, updateDataset, updateItem, exportDataset, getItem, itemIds as listItemIds } from "@/server/services/datasets";
import { compareRuns, createRun, deleteRun, getRun, listRuns, processNextRun, submitEvaluation, MAX_SHOWN_CHARS } from "@/server/services/evaluations";
import { createPrompt } from "@/server/services/prompts";
import { addUser, createTenant } from "./helpers";
import { TEST_DATABASE_URL } from "./env";

/** Stands in for Ollama. No model is loaded and nothing leaves this process. */
type Chat = { model: string; messages: { role: string; content: string }[] };
let calls: Chat[] = [];
let respond: (chat: Chat) => Promise<{ status?: number; text?: string }>;
let busy = 0;
let mostBusy = 0;
const fake = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const chat = JSON.parse(body) as Chat;
  calls.push(chat);
  mostBusy = Math.max(mostBusy, ++busy);
  const { status = 200, text = "" } = await respond(chat);
  busy--;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(status === 200 ? { model: chat.model, message: { content: text }, prompt_eval_count: 1000, eval_count: 500 } : { error: "nope" }));
});
await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
// env() reads this on first use, which happens after this line.
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let a: Tenant;
let b: Tenant;
let viewer: AuthContext;
beforeAll(async () => {
  [a, b] = await Promise.all([createTenant(), createTenant()]);
  viewer = await addUser(a.org.id, a.org.name, "viewer");
});
beforeEach(() => {
  calls = [];
  busy = mostBusy = 0;
  respond = async () => ({ text: "Paris" });
});
afterAll(async () => {
  fake.closeAllConnections();
  fake.close();
  await closeDb();
});

const exact = [{ type: "exact_match" }];
const dataset = async (items: object[], tenant = a) => {
  const row = await createDataset(tenant.ctx, tenant.project.id, { name: `Set ${randomUUID()}` });
  if (items.length) await importItems(tenant.ctx, row.id, JSON.stringify(items));
  return row;
};
const itemIds = async (id: string) => (await getDataset(a.ctx, id, { limit: 200 })).items.map((item) => item.id);
const prompt = async (content: string) =>
  (await createPrompt(a.ctx, a.project.id, { name: `P ${randomUUID()}`, messages: [{ role: "user", content }] })).version;
const providerRun = async (datasetId: string, promptVersionId: string, extra: object = {}) =>
  createRun(a.ctx, { datasetId, target: { source: "provider", provider: "ollama", model: "tiny", promptVersionId }, evaluators: exact, ...extra });
const drain = async () => { while (await processNextRun()); };

describe("datasets", () => {
  it("imports all items or none", async () => {
    const set = await dataset([]);
    expect(await importItems(a.ctx, set.id, JSON.stringify({ items: [{ input: "a" }, { input: { q: 1 }, expected: ["x"], metadata: { k: "v" } }] }))).toEqual({ added: 2 });
    for (const [json, message] of [
      ["nope", "not valid JSON"],
      ["{}", "Expected a JSON array"],
      ["[]", "empty"],
      ['[{"input":"a"},{"expected":"b"}]', "Item 2, input: Enter an input."],
      ['[{"input":"a","typo":1}]', "Item 1"],
      [JSON.stringify([{ input: "x".repeat(100_001) }]), "Item 1, input: Use at most"],
      [`[{"input":${"[".repeat(5_000)}${"]".repeat(5_000)}}]`, "nested too deeply"],
      [JSON.stringify(Array(1001).fill({ input: "a" })), "at most 1000 items"],
    ] as const) await expect(importItems(a.ctx, set.id, json), message).rejects.toThrow(message);
    await expect(importItems(a.ctx, set.id, JSON.stringify(Array(999).fill({ input: "a" })))).rejects.toMatchObject({ code: "conflict" });
    const { items, total } = await getDataset(a.ctx, set.id);
    expect(total).toBe(2);
    expect(items).toMatchObject([{ position: 1, input: "a", expected: null }, { position: 2, input: '{"q": 1}', expected: '["x"]' }]);
    expect(await getItem(a.ctx, set.id, items[1]!.id)).toEqual({ input: { q: 1 }, expected: ["x"], recordedOutput: null, metadata: { k: "v" } });
    // What is exported can be imported again, unchanged.
    const file = await exportDataset(a.ctx, set.id);
    expect(JSON.parse(file.json)).toEqual({
      name: file.name, description: expect.any(String),
      items: [{ input: "a", expected: null, recordedOutput: null, metadata: {} }, { input: { q: 1 }, expected: ["x"], recordedOutput: null, metadata: { k: "v" } }],
    });
    const copy = await dataset([]);
    expect(await importItems(a.ctx, copy.id, file.json)).toEqual({ added: 2 });
    expect(JSON.parse((await exportDataset(a.ctx, (await dataset([])).id)).json).items).toEqual([]);
  });

  it("edits items, keeps positions apart under concurrency and stores awkward text", async () => {
    const set = await dataset([]);
    const added = await Promise.all(Array.from({ length: 10 }, (_, i) => addItem(a.ctx, set.id, { input: `${i}` })));
    expect(new Set(added.map((item) => item.position)).size).toBe(10);
    const changed = await updateItem(a.ctx, set.id, added[0]!.id, { input: "nul \u0000 half \ud800", expected: false, recordedOutput: "" });
    expect(changed).toMatchObject({ expected: false, recordedOutput: null, position: added[0]!.position });
    await deleteItem(a.ctx, set.id, added[1]!.id);
    const other = await dataset([{ input: "x" }]);
    await expect(deleteItem(a.ctx, other.id, added[2]!.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await listDatasets(a.ctx, a.project.id)).find(({ id }) => id === set.id)).toMatchObject({ itemCount: 9, runCount: 0, lastRunAt: null });
    await updateDataset(a.ctx, set.id, { name: "Renamed" });
    await expect(updateDataset(a.ctx, other.id, { name: "Renamed" })).rejects.toMatchObject({ code: "conflict" });
    await deleteDataset(a.ctx, set.id);
    await expect(getDataset(a.ctx, set.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps text that looks like JSON as text", async () => {
    const texts = ["1", "true", "null", '{"a": 1}', '"quoted"'];
    const set = await dataset(texts.map((text) => ({ input: text, expected: text, recordedOutput: text })));
    const { items } = await getDataset(a.ctx, set.id);
    expect(items.map(({ input, expected }) => [input, expected])).toEqual(texts.map((text) => [text, text]));
    for (const [i, { id }] of items.entries()) expect(await getItem(a.ctx, set.id, id)).toMatchObject({ input: texts[i], expected: texts[i], recordedOutput: texts[i] });
    expect((await updateItem(a.ctx, set.id, items[0]!.id, { input: "2", expected: "2", recordedOutput: "2" })).input).toBe("2");
    const run = await createRun(a.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators: exact });
    expect(run).toMatchObject({ passedItems: 5 });
    expect((await getRun(a.ctx, run.id)).results.map((r) => r.input)).toEqual(["2", ...texts.slice(1)]);
  });

  it("creates a case from a recorded span", async () => {
    const set = await dataset([]);
    const span = async (tenant: Tenant, id: string, payload: { input: string | null; output: object | string | null }) => {
      const base = { projectId: tenant.project.id, environmentId: tenant.environment.id, startedAt: new Date(), name: "n" };
      await db().insert(traces).values({ ...base, id: `t-${id}` });
      await db().insert(spans).values({ ...base, id, traceId: `t-${id}`, kind: "llm" });
      await db().insert(spanPayloads).values({ projectId: tenant.project.id, spanId: id, input: payload.input, output: payload.output as never });
    };
    await span(a, "s1", { input: "question", output: { answer: 1 } });
    await span(a, "s4", { input: "42", output: '{"kept":  "as is"}' });
    expect(await addItemFromSpan(a.ctx, a.project.id, "s4", { datasetId: set.id })).toMatchObject({ input: "42", recordedOutput: '{"kept":  "as is"}' });
    await span(a, "s2", { input: null, output: null });
    await span(b, "s3", { input: "secret", output: null });
    expect(await addItemFromSpan(a.ctx, a.project.id, "s1", { datasetId: set.id })).toMatchObject({ input: "question", recordedOutput: '{"answer":1}', sourceTraceId: "t-s1", sourceSpanId: "s1" });
    await expect(addItemFromSpan(a.ctx, a.project.id, "s2", { datasetId: set.id })).rejects.toMatchObject({ code: "conflict" });
    await expect(addItemFromSpan(a.ctx, a.project.id, "s3", { datasetId: set.id })).rejects.toMatchObject({ code: "not_found" });
    await expect(addItemFromSpan(a.ctx, b.project.id, "s3", { datasetId: set.id })).rejects.toMatchObject({ code: "not_found" });
    const foreign = await dataset([], b);
    await expect(addItemFromSpan(a.ctx, a.project.id, "s1", { datasetId: foreign.id })).rejects.toMatchObject({ code: "not_found" });
    // A new dataset is made only for a span that can be used.
    await expect(addItemFromSpan(a.ctx, a.project.id, "s2", { name: "From a span" })).rejects.toMatchObject({ code: "conflict" });
    const made = await addItemFromSpan(a.ctx, a.project.id, "s1", { name: "From a span" });
    expect((await getDataset(a.ctx, made.datasetId)).dataset.name).toBe("From a span");
  });
});

describe("scoring without a model", () => {
  it("scores recorded answers at once and keeps missing answers apart from wrong ones", async () => {
    const set = await dataset([
      { input: "1", expected: "a", recordedOutput: "a" },
      { input: "2", expected: "b", recordedOutput: "x" },
      { input: "3", expected: "c" },
      { input: "4", recordedOutput: "no expected answer" },
    ]);
    const run = await createRun(a.ctx, { datasetId: set.id, target: { source: "recorded", provider: "openai", model: "m1" }, evaluators: exact });
    expect(run).toMatchObject({
      status: "completed", provider: "openai", model: "m1", totalItems: 4, finishedItems: 4, passedItems: 1, failedItems: 1, erroredItems: 2,
      passRate: 0.5, avgScore: 0.5, costUsd: null, unpricedItems: 0,
    });
    const { results, total } = await getRun(a.ctx, run.id);
    expect(total).toBe(4);
    expect(results.map((r) => r.status)).toEqual(["passed", "failed", "errored", "errored"]);
    expect(results[2]).toMatchObject({ error: "This case has no recorded answer.", passed: null, score: null });
    expect(results[3]!.details).toMatchObject([{ score: null, reason: "This case has no expected answer." }]);
    expect((await getRun(a.ctx, run.id, { filter: "errored", limit: 1 }))).toMatchObject({ total: 2, results: [{ position: 3 }] });
    expect(calls).toHaveLength(0);
  });

  it("weights evaluators and applies the threshold", async () => {
    const set = await dataset([{ input: "1", expected: "abc", recordedOutput: "abcdef" }]);
    const evaluators = [{ type: "contains", weight: 3 }, { type: "length", params: { max: 3 } }];
    const run = (passThreshold: number) => createRun(a.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators, passThreshold });
    expect(await run(0.75)).toMatchObject({ avgScore: 0.75, passedItems: 1, passThreshold: 0.75 });
    expect(await run(0.8)).toMatchObject({ avgScore: 0.75, failedItems: 1 });
  });

  it("scores submitted answers and refuses strangers", async () => {
    const set = await dataset([{ input: "1", expected: "a" }, { input: "2", expected: "b" }]);
    const [first] = await itemIds(set.id);
    const run = await createRun(a.ctx, { datasetId: set.id, target: { source: "submitted" }, outputs: { [first!]: "a" }, evaluators: exact });
    expect(run).toMatchObject({ passedItems: 1, erroredItems: 1, passRate: 1 });
    const stranger = createRun(a.ctx, { datasetId: set.id, target: { source: "submitted" }, outputs: { [randomUUID()]: "a" }, evaluators: exact });
    await expect(stranger).rejects.toMatchObject({ code: "invalid_request" });
    await expect(createRun(a.ctx, { datasetId: (await dataset([])).id, target: { source: "recorded" }, evaluators: exact })).rejects.toMatchObject({ code: "conflict" });
    await expect(createRun(a.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators: [{ type: "regex", params: { pattern: "(" } }] })).rejects.toMatchObject({ name: "ZodError" });
  });

  it("says when an item was edited after it was scored", async () => {
    const set = await dataset([{ input: "q1", expected: "a", recordedOutput: "a" }, { input: "q2", expected: "b", recordedOutput: "b" }]);
    const create = () => createRun(a.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators: [{ type: "exact_match" }] });
    const before = await create();
    const [first] = (await getDataset(a.ctx, set.id)).items;
    await updateItem(a.ctx, set.id, first!.id, { input: "changed", expected: "z", recordedOutput: "a" });
    const after = await create();
    expect((await getRun(a.ctx, before.id)).results.map(({ edited }) => edited)).toEqual([true, false]);
    expect((await getRun(a.ctx, after.id)).results.map(({ edited }) => edited)).toEqual([false, false]);
    expect((await compareRuns(a.ctx, [before.id, after.id])).items.map(({ edited }) => edited)).toEqual([true, false]);
  });

  it("compares runs item by item", async () => {
    const set = await dataset(["a", "b", "c", "d"].map((expected) => ({ input: { q: expected }, expected })));
    const ids = await itemIds(set.id);
    const submit = (answers: string[]) =>
      createRun(a.ctx, {
        datasetId: set.id, target: { source: "submitted", model: answers.join("") }, evaluators: exact,
        outputs: Object.fromEntries(answers.map((answer, i) => [ids[i]!, answer])),
      });
    const base = await submit(["a", "x", "c", "d"]);
    const next = await submit(["a", "b", "x"]);
    const comparison = await compareRuns(a.ctx, [base.id, next.id]);
    expect(comparison.runs.map(({ id }) => id)).toEqual([base.id, next.id]);
    expect(comparison.sameEvaluators).toBe(true);
    expect(comparison.items.map(({ changes }) => changes[0])).toEqual(["same", "improvement", "regression", "not_comparable"]);
    expect(comparison.items[0]).toMatchObject({ inputPreview: '{"q": "a"}', cells: [{ score: 1, status: "passed" }, { score: 1, status: "passed" }] });
    expect(comparison.totals).toEqual([{ runId: next.id, regressions: 1, improvements: 1, same: 1, notComparable: 1 }]);
    const other = await dataset([{ input: "x", recordedOutput: "x" }]);
    const elsewhere = await createRun(a.ctx, { datasetId: other.id, target: { source: "recorded" }, evaluators: [{ type: "length", params: { min: 1 } }] });
    await expect(compareRuns(a.ctx, [base.id, elsewhere.id])).rejects.toMatchObject({ code: "invalid_request" });
    await expect(compareRuns(a.ctx, [base.id, base.id])).rejects.toMatchObject({ code: "invalid_request" });
  });
});

describe("runs that call a model", () => {
  const capitals = [{ input: { country: "France" }, expected: "Paris" }, { input: { country: "Spain" }, expected: "Madrid" }, { input: "just text", expected: "x" }];

  it("is queued, renders the prompt, and reports missing variables", async () => {
    const set = await dataset(capitals);
    const version = await prompt("Capital of {{country}}?");
    const run = await providerRun(set.id, version.id);
    expect(run).toMatchObject({ status: "queued", totalItems: 3, finishedItems: 0, provider: "ollama", model: "tiny", prompt: { version: 1 } });
    expect(calls).toHaveLength(0);
    expect(await processNextRun()).toBe(true);
    expect(calls.map((chat) => chat.messages[0]!.content).sort()).toEqual(["Capital of France?", "Capital of Spain?"]);
    const done = await getRun(a.ctx, run.id);
    expect(done.run).toMatchObject({ status: "completed", passedItems: 1, failedItems: 1, erroredItems: 1, costUsd: null, unpricedItems: 2 });
    expect(done.results[2]!.error).toBe("The input of this case has no value for: country.");
    expect(done.results[0]!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(await processNextRun()).toBe(false);
  });

  it("uses {{input}} for plain text, two calls at a time, and the organization's price", async () => {
    await db().insert(modelPrices).values({ orgId: a.org.id, provider: "ollama", model: "priced", inputPerMtok: "1", outputPerMtok: "2", effectiveFrom: new Date(0), source: "test" });
    respond = async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return { text: "ok" }; };
    const set = await dataset(Array.from({ length: 8 }, (_, i) => ({ input: `q${i}`, expected: "ok" })));
    const version = await prompt("Q: {{input}}");
    const run = await createRun(a.ctx, { datasetId: set.id, target: { source: "provider", provider: "ollama", model: "priced", promptVersionId: version.id }, evaluators: exact });
    await drain();
    expect(calls.map((chat) => chat.messages[0]!.content)).toContain("Q: q7");
    expect(mostBusy).toBe(2);
    // 1000 input and 500 output tokens per call: 0.001 + 0.001 USD.
    expect((await getRun(a.ctx, run.id)).run).toMatchObject({ passedItems: 8, unpricedItems: 0, costUsd: expect.closeTo(0.016, 9) });
  });

  it("scores with a judge and never guesses an unreadable verdict", async () => {
    const set = await dataset([{ input: "1" }, { input: "2" }, { input: "3" }]);
    const ids = await itemIds(set.id);
    respond = async (chat) => {
      const { answer } = JSON.parse(chat.messages[1]!.content) as { answer: string };
      return answer === "good" ? { text: '{"score":0.9,"reason":"Fine."}' } : answer === "odd" ? { text: "Definitely 10/10!" } : { status: 500 };
    };
    const run = await createRun(a.ctx, {
      datasetId: set.id, target: { source: "submitted" }, passThreshold: 0.8,
      outputs: { [ids[0]!]: "good", [ids[1]!]: "odd", [ids[2]!]: "boom" },
      evaluators: [{ type: "llm_judge", params: { rubric: "Good?", provider: "ollama", model: "judge" } }],
    });
    expect(run.status).toBe("queued");
    expect((await getRun(a.ctx, run.id)).results.map((r) => r.status)).toEqual(["pending", "pending", "pending"]);
    await drain();
    const { run: done, results } = await getRun(a.ctx, run.id);
    expect(done).toMatchObject({ status: "completed", passedItems: 1, erroredItems: 2, avgScore: 0.9 });
    expect(results[1]).toMatchObject({ status: "errored", output: "odd", details: [{ score: null, reason: "The judge did not return a valid verdict." }] });
    expect(results[2]!.details[0]!.reason).toBe("Ollama answered with status 500.");
  });

  it("stops at once when every further call would fail too", async () => {
    respond = async () => ({ status: 404 });
    const set = await dataset(Array.from({ length: 30 }, () => ({ input: "q" })));
    const run = await providerRun(set.id, (await prompt("{{input}}")).id);
    await drain();
    expect(calls.length).toBeLessThanOrEqual(2);
    expect((await getRun(a.ctx, run.id)).run).toMatchObject({ status: "failed", error: "Ollama answered with status 404.", totalItems: 30, finishedItems: 0 });
  });

  it("resumes a run whose worker died, without repeating finished items", async () => {
    const set = await dataset([{ input: "1", expected: "Paris" }, { input: "2", expected: "Paris" }, { input: "3", expected: "Paris" }]);
    const ids = await itemIds(set.id);
    const run = await providerRun(set.id, (await prompt("{{input}}")).id);
    await db().update(evalRuns).set({ status: "running", startedAt: new Date() }).where(eq(evalRuns.id, run.id));
    await db().insert(evalResults).values({ runId: run.id, itemId: ids[0]!, output: "before the crash", score: 0, passed: false });

    // Alive: another connection holds the lock, so nobody else touches the run.
    const worker = new Client({ connectionString: TEST_DATABASE_URL });
    await worker.connect();
    await worker.query("select pg_advisory_lock(hashtextextended('eval-run:' || $1, 0))", [run.id]);
    expect(await processNextRun()).toBe(false);
    expect(calls).toHaveLength(0);

    // Dead: its connection is gone and with it the lock.
    await worker.end();
    await expect.poll(processNextRun).toBe(true);
    expect(calls).toHaveLength(2);
    const { run: done, results } = await getRun(a.ctx, run.id);
    expect(done).toMatchObject({ status: "completed", passedItems: 2, failedItems: 1 });
    expect(results[0]!.output).toBe("before the crash");
  });

  it("gives up on a run that keeps taking its worker down", async () => {
    const set = await dataset([{ input: "1", expected: "Paris" }]);
    const run = await providerRun(set.id, (await prompt("{{input}}")).id);
    await db().update(evalRuns).set({ status: "running", startedAt: new Date(), attempts: 5 }).where(eq(evalRuns.id, run.id));
    expect(await processNextRun()).toBe(true);
    expect(calls).toHaveLength(0);
    expect((await getRun(a.ctx, run.id)).run).toMatchObject({ status: "failed", error: "This run was interrupted 5 times and has been stopped." });
  });

  it("reads stored text back as text", async () => {
    const set = await dataset([{ input: "1", expected: '{"a":1}' }]);
    const [item] = await db().select().from(datasetItems).where(eq(datasetItems.datasetId, set.id));
    expect(item).toMatchObject({ input: "1", expected: '{"a":1}' });
  });

  it("gives each queued run to one worker", async () => {
    const set = await dataset([{ input: "1", expected: "Paris" }]);
    const version = await prompt("{{input}}");
    const runs = await Promise.all([1, 2, 3].map(() => providerRun(set.id, version.id)));
    await Promise.all([drain(), drain(), drain()]);
    expect(calls).toHaveLength(3);
    for (const { id } of runs) expect((await getRun(a.ctx, id)).run.status).toBe("completed");
  });

  it("survives deletion of the run while it works", async () => {
    const set = await dataset(Array.from({ length: 10 }, () => ({ input: "q" })));
    const run = await providerRun(set.id, (await prompt("{{input}}")).id);
    respond = async () => { await deleteRun(a.ctx, run.id).catch(() => {}); return { text: "x" }; };
    expect(await processNextRun()).toBe(true);
    expect(calls.length).toBeLessThanOrEqual(3);
    await expect(getRun(a.ctx, run.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("caps the size and checks the provider and the prompt's project", async () => {
    const big = await dataset(Array.from({ length: 201 }, () => ({ input: "q" })));
    const version = await prompt("{{input}}");
    await expect(providerRun(big.id, version.id)).rejects.toMatchObject({ code: "conflict" });
    const set = await dataset([{ input: "q" }]);
    const target = { source: "provider" as const, provider: "openai", model: "gpt", promptVersionId: version.id };
    await expect(createRun(a.ctx, { datasetId: set.id, target, evaluators: exact })).rejects.toMatchObject({ code: "invalid_request" });
    const foreign = await createPrompt(b.ctx, b.project.id, { name: "F", messages: [{ role: "user", content: "x" }] });
    await expect(providerRun(set.id, foreign.version.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses paid models in a demo organization", async () => {
    const demo = await createTenant();
    await db().update(organizations).set({ isDemo: true }).where(eq(organizations.id, demo.org.id));
    const ctx = { ...demo.ctx, isDemo: true };
    const set = await dataset([{ input: "q" }], { ...demo, ctx });
    const { version } = await createPrompt(ctx, demo.project.id, { name: "P", messages: [{ role: "user", content: "x" }] });
    const target = { source: "provider" as const, provider: "anthropic", model: "m", promptVersionId: version.id };
    await expect(createRun(ctx, { datasetId: set.id, target, evaluators: exact })).rejects.toThrow("only use a local Ollama");
    const run = await createRun(ctx, { datasetId: set.id, target: { ...target, provider: "ollama", model: "big:cloud" }, evaluators: exact });
    await drain();
    expect(calls).toHaveLength(0);
    expect((await getRun(ctx, run.id)).results[0]!.error).toContain("run on this machine");
  });

  it("shows the start of long values and scores all of them", async () => {
    const long = "x".repeat(MAX_SHOWN_CHARS + 1);
    const set = await dataset([{ input: { q: [1] }, expected: `${long}y`, recordedOutput: `${long}y` }, { input: long, expected: "z", recordedOutput: `${long}z` }]);
    const run = await createRun(a.ctx, { datasetId: set.id, target: { source: "recorded" }, evaluators: exact });
    expect(run).toMatchObject({ passedItems: 1, failedItems: 1, evaluators: [{ type: "exact_match", params: expect.anything() }] });
    const { results } = await getRun(a.ctx, run.id);
    expect(results[0]).toMatchObject({ input: '{\n    "q": [\n        1\n    ]\n}', shortened: true });
    for (const result of results) expect(result.output).toHaveLength(MAX_SHOWN_CHARS);
    // A list names the evaluators without their settings.
    expect((await listRuns(a.ctx, a.project.id, { datasetId: set.id })).runs[0]!.evaluators).toEqual([{ type: "exact_match", weight: 1 }]);
    expect((await getDataset(a.ctx, set.id)).items[1]!.input.length).toBeLessThan(1_000);
  });
});

describe("access", () => {
  it("hides another organization's data and stops viewers from writing", async () => {
    const set = await dataset([{ input: "1", expected: "a", recordedOutput: "a" }]);
    const [itemId] = await itemIds(set.id);
    const recorded = { datasetId: set.id, target: { source: "recorded" as const }, evaluators: exact };
    const [run, second] = [await createRun(a.ctx, recorded), await createRun(a.ctx, recorded)];
    const reads = (ctx: AuthContext): Record<string, () => Promise<unknown>> => ({
      listDatasets: () => listDatasets(ctx, a.project.id),
      getDataset: () => getDataset(ctx, set.id),
      getItem: () => getItem(ctx, set.id, itemId!),
      itemIds: () => listItemIds(ctx, set.id),
      exportDataset: () => exportDataset(ctx, set.id),
      listRuns: () => listRuns(ctx, a.project.id, { datasetId: set.id }),
      getRun: () => getRun(ctx, run.id),
      compareRuns: () => compareRuns(ctx, [run.id, second.id]),
    });
    const writes = (ctx: AuthContext): Record<string, () => Promise<unknown>> => ({
      createDataset: () => createDataset(ctx, a.project.id, { name: "x" }),
      updateDataset: () => updateDataset(ctx, set.id, { name: "x" }),
      addItem: () => addItem(ctx, set.id, { input: "x" }),
      updateItem: () => updateItem(ctx, set.id, itemId!, { input: "x" }),
      deleteItem: () => deleteItem(ctx, set.id, itemId!),
      importItems: () => importItems(ctx, set.id, '[{"input":"x"}]'),
      addItemFromSpan: () => addItemFromSpan(ctx, a.project.id, "s1", { datasetId: set.id }),
      createRun: () => createRun(ctx, recorded),
      deleteRun: () => deleteRun(ctx, run.id),
      deleteDataset: () => deleteDataset(ctx, set.id),
    });
    for (const [name, call] of Object.entries({ ...reads(b.ctx), ...writes(b.ctx) })) await expect(call(), name).rejects.toMatchObject({ code: "not_found" });
    for (const [name, call] of Object.entries(writes(viewer))) await expect(call(), name).rejects.toMatchObject({ code: "forbidden" });
    for (const [name, call] of Object.entries(reads(viewer))) await expect(call(), name).resolves.toBeTruthy();
    const theirs = await createDataset(b.ctx, b.project.id, { name: "theirs" });
    await expect(getItem(b.ctx, theirs.id, itemId!)).rejects.toMatchObject({ code: "not_found" });
    await expect(getDatasetForKey(b.key, set.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(submitEvaluation(b.key, { datasetId: set.id, outputs: [{ itemId, output: "a" }], evaluators: exact })).rejects.toMatchObject({ code: "not_found" });
    await expect(getRun(a.ctx, "nonsense")).rejects.toMatchObject({ code: "not_found" });
    expect(await listRuns(a.ctx, a.project.id, { datasetId: set.id })).toMatchObject({ total: 2, runs: [{ id: second.id }, { id: run.id }] });
  });

  it("scores over HTTP with an API key, without any model", async () => {
    const token = `llmm_${randomUUID()}`;
    await db().insert(apiKeys).values({ projectId: a.project.id, environmentId: a.environment.id, name: "k", prefix: "llmm_", keyHash: hashToken(token) });
    const set = await dataset([{ input: "1", expected: "a" }, { input: "2", expected: "b" }]);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const read = await getDatasetRoute(new Request(`http://localhost/api/v1/datasets/${set.id}?limit=1`, { headers }), { params: Promise.resolve({ id: set.id }) });
    expect(read.status).toBe(200);
    const body = (await read.json()) as { total: number; items: { id: string }[] };
    expect(body).toMatchObject({ total: 2, limit: 1, offset: 0, items: [{ input: "1", expected: "a" }] });

    const post = (json: object, extra: object = {}) =>
      submitRoute(new Request("http://localhost/api/v1/evaluations", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(json) }), {});
    const outputs = [{ itemId: body.items[0]!.id, output: "a, and my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }];
    const response = await post({ datasetId: set.id, outputs, evaluators: [{ type: "contains" }], model: "mine" });
    expect(response.status).toBe(201);
    const result = (await response.json()) as { id: string };
    expect(result).toMatchObject({ status: "completed", totalItems: 2, passedItems: 1, erroredItems: 1, passRate: 1, results: [{ status: "passed" }, { status: "errored" }] });
    const stored = await getRun(a.ctx, result.id);
    expect(stored.run).toMatchObject({ model: "mine", target: { source: "submitted" } });
    expect(stored.results[0]!.output).not.toContain("abcdefghijklmnop");

    const judge = [{ type: "llm_judge", params: { rubric: "r", provider: "ollama", model: "m" } }];
    expect((await post({ datasetId: set.id, outputs, evaluators: judge })).status).toBe(400);
    expect((await post({ datasetId: set.id, outputs: [...outputs, ...outputs], evaluators: exact })).status).toBe(400);
    expect((await post({ datasetId: set.id, outputs, evaluators: exact, unknown: 1 })).status).toBe(400);
    expect((await post({ datasetId: set.id, outputs, evaluators: exact }, { authorization: "Bearer nope" })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
