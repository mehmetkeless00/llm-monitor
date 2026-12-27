import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, db } from "@/server/db/client";
import { environments, projects, prompts, promptVersions } from "@/server/db/schema";
import { buildSpanTree } from "@/server/domain/span-tree";
import { ingest } from "@/server/services/ingest";
import { promptVersionLabel } from "@/server/services/prompts";
import { getSpanPayload, getTrace, listTraces, traceFilterOptions, type TraceFilter } from "@/server/services/traces";
import { createTenant } from "./helpers";

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let t: Tenant;
let other: Tenant;
let second: string;
const at = (second: number) => new Date(Date.UTC(2026, 2, 1, 0, 0, second)).toISOString();
const event = (type: "trace" | "span", body: object) => ({ id: randomUUID(), type, body });

beforeAll(async () => {
  [t, other] = await Promise.all([createTenant(), createTenant()]);
  const [project] = await db().insert(projects).values({ orgId: t.org.id, name: "Second", slug: "second" }).returning();
  const [environment] = await db().insert(environments).values({ projectId: project!.id, name: "staging" }).returning();
  second = project!.id;
  await ingest(t.key, Array.from({ length: 12 }, (_, i) => [
    event("trace", {
      id: `t-${String(i).padStart(2, "0")}`, name: i === 3 ? "100%_done" : `Checkout ${i}`, startedAt: at(Math.floor(i / 3)), endedAt: at(20 + i),
      status: i % 4 === 0 ? "error" : "ok", tags: i % 2 ? ["odd"] : ["even"], userId: `u${i % 3}`, sessionId: `s${i % 2}`,
    }),
    event("span", {
      id: `s-${i}`, traceId: `t-${String(i).padStart(2, "0")}`, kind: i === 5 ? "embedding" : "llm", provider: i < 6 ? "OpenAI" : "anthropic",
      model: i < 6 ? "gpt" : "claude", startedAt: at(1), endedAt: at(2), inputTokens: i, outputTokens: 0, costUsd: i === 7 ? undefined : i / 100,
    }),
  ]).flat());
  await ingest({ ...t.key, projectId: second, environmentId: environment!.id }, [
    event("trace", { id: "t-01", name: "Same id elsewhere", startedAt: at(0), endedAt: at(1) }),
  ]);
  await ingest(other.key, [event("trace", { id: "t-01", name: "Private" }), event("span", { id: "p", traceId: "t-01", input: "private", model: "hidden", kind: "llm" })]);
});
afterAll(closeDb);

const ids = async (filter: TraceFilter) => (await listTraces(t.ctx, filter)).traces.map((trace) => trace.id);

describe("listTraces", () => {
  it.each([
    ["time", "desc"], ["time", "asc"], ["latency", "desc"], ["cost", "desc"], ["cost", "asc"], ["tokens", "asc"],
  ] as const)("pages through everything once, sorted by %s %s", async (sort, order) => {
    const seen: string[] = [];
    const pages: string[][] = [];
    let cursor: string | undefined;
    let previous: string | null = null;
    do {
      const page = await listTraces(t.ctx, { sort, order, limit: 4, cursor });
      pages.push(page.traces.map((trace) => `${trace.projectId}/${trace.id}`));
      seen.push(...pages.at(-1)!);
      cursor = page.nextCursor ?? undefined;
      previous = page.previousCursor;
      expect(previous === null).toBe(pages.length === 1);
    } while (cursor);
    // The same pages again on the way back, each with a way forward.
    for (const expected of pages.slice(0, -1).reverse()) {
      const page = await listTraces(t.ctx, { sort, order, limit: 4, cursor: previous! });
      expect(page.traces.map((trace) => `${trace.projectId}/${trace.id}`)).toEqual(expected);
      expect(page.nextCursor).not.toBeNull();
      previous = page.previousCursor;
    }
    expect(previous).toBeNull();
    expect(seen).toHaveLength(13);
    expect(new Set(seen).size).toBe(13);
    const all = (await listTraces(t.ctx, { sort, order, limit: 100 })).traces;
    expect(all.map((trace) => `${trace.projectId}/${trace.id}`)).toEqual(seen);
    const value = { time: "startedAt", latency: "latencyMs", cost: "costUsd", tokens: "inputTokens" }[sort] as "latencyMs";
    const values = all.map((trace) => trace[value]).filter((v) => v !== null).map(Number);
    expect(values).toEqual([...values].sort((a, b) => (order === "asc" ? a - b : b - a)));
  });

  it("does not shift pages when a new trace arrives", async () => {
    const tenant = await createTenant();
    await ingest(tenant.key, [1, 2, 3].map((i) => event("trace", { id: `a${i}`, name: "n", startedAt: at(i) })));
    const first = await listTraces(tenant.ctx, { limit: 2 });
    await ingest(tenant.key, [event("trace", { id: "new", name: "n", startedAt: at(9) })]);
    const next = await listTraces(tenant.ctx, { limit: 2, cursor: first.nextCursor! });
    expect([...first.traces, ...next.traces].map((trace) => trace.id)).toEqual(["a3", "a2", "a1"]);
  });

  it("filters", async () => {
    const p = { projectId: t.project.id };
    expect(await ids({ ...p, status: "error" })).toEqual(["t-08", "t-04", "t-00"]);
    expect(await ids({ environment: "staging" })).toEqual(["t-01"]);
    expect(await ids({ ...p, environment: "staging" })).toEqual([]);
    expect(await ids({ ...p, model: "gpt", kind: "embedding" })).toEqual(["t-05"]);
    expect(await ids({ ...p, model: "claude", provider: "openai" })).toEqual([]);
    expect((await ids({ ...p, provider: "openai" })).length).toBe(6);
    expect(await ids({ ...p, from: new Date(at(3)), to: at(4) })).toEqual(["t-11", "t-10", "t-09"]);
    expect(await ids({ ...p, minCostUsd: "0.1" })).toEqual(["t-11", "t-10"]);
    expect(await ids({ ...p, minLatencyMs: 28_000 })).toEqual(["t-11"]);
    expect((await ids({ ...p, tag: "odd", userId: "u0", sessionId: "s1" }))).toEqual(["t-09", "t-03"]);
    expect(await ids({ ...p, search: "checkout 1" })).toEqual(["t-11", "t-10", "t-01"]);
    expect(await ids({ ...p, search: "T-07" })).toEqual(["t-07"]);
    // Wildcards are text here.
    expect(await ids({ ...p, search: "0%_d" })).toEqual(["t-03"]);
    expect(await ids({ ...p, search: "%" })).toEqual(["t-03"]);
    expect(await ids({ ...p, status: undefined, model: "", search: "  " })).toHaveLength(12);
  });

  it("returns numbers, dates and models", async () => {
    const [trace] = (await listTraces(t.ctx, { search: "t-07" })).traces;
    expect(trace).toMatchObject({
      projectName: "Project", environment: "production", startedAt: new Date(at(2)), latencyMs: 25_000, inputTokens: 7,
      costUsd: null, unpricedCount: 1, models: ["claude"], tags: ["odd"],
    });
  });

  it("refuses bad input", async () => {
    const { nextCursor } = await listTraces(t.ctx, { limit: 1 });
    for (const filter of [{ cursor: "garbage" }, { cursor: nextCursor!, sort: "cost" as const }]) {
      await expect(listTraces(t.ctx, filter)).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(listTraces(t.ctx, { limit: 1000 })).rejects.toThrow();
    await expect(listTraces(t.ctx, { status: "nope" as never })).rejects.toThrow();
  });
});

describe("getTrace", () => {
  it("returns nested spans with payloads and prompt labels", async () => {
    const [prompt] = await db().insert(prompts).values({ projectId: t.project.id, name: "Greeting", slug: "greeting" }).returning();
    const [version] = await db().insert(promptVersions).values({ promptId: prompt!.id, version: 3, messages: [] }).returning();
    await ingest(t.key, [
      event("trace", { id: "nested", name: "n", metadata: { a: 1 } }),
      event("span", { id: "root", traceId: "nested", kind: "agent", startedAt: at(1), endedAt: at(9) }),
      event("span", { id: "child", traceId: "nested", parentSpanId: "root", startedAt: at(2), input: { q: 1 }, output: null, promptVersionId: version!.id }),
      event("span", { id: "lost", traceId: "nested", parentSpanId: "missing", startedAt: at(3) }),
    ]);
    const detail = await getTrace(t.ctx, t.project.id, "nested");
    expect(detail.trace).toMatchObject({ name: "n", spanCount: 3, metadata: { a: 1 } });
    expect(detail.spansTruncated).toBe(false);
    expect(detail.spans[1]).toMatchObject({
      id: "child", payload: "stored", input: { q: 1 }, output: null, promptVersion: { promptId: prompt!.id, promptName: "Greeting", version: 3 },
    });
    expect(detail.spans[0]).toMatchObject({ payload: "none", promptVersion: null });
    const tree = buildSpanTree(detail.spans);
    expect(tree.map((node) => [node.span.id, node.orphan, node.children.map((child) => child.span.id)])).toEqual([["root", false, ["child"]], ["lost", true, []]]);
  });

  it("limits what one trace can load, and says so", async () => {
    const noise = () => Array.from({ length: 6_000 }, () => randomUUID()).join(" ");
    await ingest({ ...t.key, redactionEnabled: false }, Array.from({ length: 30 }, (_, i) => event("span", { id: `big-${i}`, traceId: "big", startedAt: at(i), input: noise() })));
    const { spans } = await getTrace(t.ctx, t.project.id, "big");
    expect(spans).toHaveLength(30);
    expect(spans[0]!.payload).toBe("stored");
    expect(spans[29]).toMatchObject({ payload: "omitted", input: null });
    expect((await getSpanPayload(t.ctx, t.project.id, "big-29")).input).toHaveLength(222_000 - 1);
    for (let i = 0; i < 1100; i += 500) {
      await ingest(t.key, Array.from({ length: Math.min(500, 1100 - i) }, (_, n) => event("span", { id: `many-${i + n}`, traceId: "many" })));
    }
    const many = await getTrace(t.ctx, t.project.id, "many");
    expect(many.spans).toHaveLength(1000);
    expect(many).toMatchObject({ spansTruncated: true, trace: { spanCount: 1100 } });
  });
});

describe("prompt versions", () => {
  it("finds the traces of one version, and names it only inside its workspace", async () => {
    const [prompt] = await db().insert(prompts).values({ projectId: t.project.id, name: "Answer", slug: "answer-filter" }).returning();
    const [version] = await db().insert(promptVersions).values({ promptId: prompt!.id, version: 1, messages: [] }).returning();
    const id = version!.id;
    await ingest(t.key, [event("trace", { id: "with-prompt", name: "n", startedAt: at(40) }), event("span", { id: "wp", traceId: "with-prompt", kind: "llm", promptVersionId: id })]);
    // A foreign key can name the id of this version, but gains nothing from it.
    const stranger = await createTenant();
    await ingest(stranger.key, [event("trace", { id: "foreign", name: "n" }), event("span", { id: "f", traceId: "foreign", kind: "llm", promptVersionId: id })]);
    expect(await ids({ promptVersionId: id })).toEqual(["with-prompt"]);
    expect(await promptVersionLabel(t.ctx, id)).toBe("Answer, version 1");
    expect(await promptVersionLabel(stranger.ctx, id)).toBeNull();
    expect(await promptVersionLabel(t.ctx, "nonsense")).toBeNull();
  });
});

describe("tenant isolation", () => {
  it("shows another organization nothing", async () => {
    await expect(listTraces(other.ctx, { projectId: t.project.id })).rejects.toMatchObject({ code: "not_found" });
    await expect(getTrace(other.ctx, t.project.id, "t-01")).rejects.toMatchObject({ code: "not_found" });
    await expect(getSpanPayload(other.ctx, t.project.id, "child")).rejects.toMatchObject({ code: "not_found" });
    await expect(traceFilterOptions(other.ctx, t.project.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await listTraces(other.ctx)).traces.map((trace) => trace.name)).toEqual(["Private"]);
    expect((await getTrace(other.ctx, other.project.id, "t-01")).spans[0]!.input).toBe("private");
    await expect(getTrace(t.ctx, t.project.id, "p")).rejects.toMatchObject({ code: "not_found" });
    // A page link is only a position. It gives no access.
    const { nextCursor } = await listTraces(t.ctx, { limit: 1 });
    expect((await listTraces(other.ctx, { cursor: nextCursor! })).traces.every((trace) => trace.projectId === other.project.id)).toBe(true);
    expect(await traceFilterOptions(other.ctx)).toMatchObject({ environments: ["production"], tags: [] });
  });

  it("lists filter choices", async () => {
    const tenant = await createTenant();
    const now = new Date().toISOString();
    await ingest(tenant.key, [
      event("trace", { id: "a", tags: ["x", "y"] }),
      event("span", { id: "1", traceId: "a", kind: "llm", provider: "OpenAI", model: "m2", startedAt: now }),
      event("span", { id: "2", traceId: "a", kind: "llm", provider: "openai", model: "m1", startedAt: now }),
      event("span", { id: "3", traceId: "a", kind: "tool", model: "not-a-call", startedAt: now }),
    ]);
    expect(await traceFilterOptions(tenant.ctx)).toEqual({ models: ["m1", "m2"], providers: ["openai"], environments: ["production"], tags: ["x", "y"] });
  });
});
