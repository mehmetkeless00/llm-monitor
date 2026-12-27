import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, db } from "@/server/db/client";
import { datasets, environments, evalRuns, modelPrices, projects } from "@/server/db/schema";
import {
  budgetStatus, byModel, byProject, byProvider, costBreakdown, modelComparison, optimizationHints, overview, timeseries, topCalls,
} from "@/server/services/analytics";
import { ingest } from "@/server/services/ingest";
import { createTenant } from "./helpers";

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let t: Tenant;
let other: Tenant;
const range = { from: "2026-03-10T00:00:00Z", to: "2026-03-12T00:00:00Z" };
const event = (body: object) => ({ id: randomUUID(), type: "span", body: { id: randomUUID(), traceId: "t", kind: "llm", ...body } });
const call = (start: string, ms: number, body: object = {}) =>
  event({ startedAt: start, endedAt: new Date(Date.parse(start) + ms).toISOString(), provider: "openai", model: "a", ...body });

beforeAll(async () => {
  [t, other] = await Promise.all([createTenant(), createTenant()]);
  const [staging] = await db().insert(environments).values({ projectId: t.project.id, name: "staging" }).returning();
  await ingest(t.key, [
    ...[100, 200, 300, 400].map((ms, i) => call("2026-03-10T01:30:00Z", ms, { inputTokens: 10, outputTokens: 100, costUsd: 0.1 * (i + 1), ttftMs: ms / 10 })),
    call("2026-03-11T05:00:00Z", 1000, { provider: "Anthropic", model: "b", status: "error", costUsd: 0.5, inputTokens: 5, outputTokens: 0 }),
    call("2026-03-11T05:10:00Z", 50, { model: "mystery", inputTokens: 7, outputTokens: 1, kind: "embedding" }),
    event({ startedAt: "2026-03-11T06:00:00Z", provider: "openai", model: "a" }),
    // None of these may count: another kind, the exclusive end, and the previous period.
    call("2026-03-10T01:00:00Z", 99_999, { kind: "agent", inputTokens: 1000, costUsd: 99 }),
    call("2026-03-12T00:00:00Z", 100, { costUsd: 99 }),
    call("2026-03-09T00:00:00Z", 100, { costUsd: 2 }),
  ]);
  await ingest({ ...t.key, environmentId: staging!.id }, [{ ...call("2026-03-10T10:00:00Z", 500, { costUsd: 1, inputTokens: 1 }) }].map((e) => ({ ...e, body: { ...e.body, traceId: "staging" } })));
  await ingest(other.key, [call("2026-03-10T01:00:00Z", 100, { costUsd: 1000 })]);
});
afterAll(closeDb);

describe("overview", () => {
  it("computes every number from stored calls", async () => {
    const { current, previous } = await overview(t.ctx, { ...range, environment: "production" });
    expect(current).toMatchObject({
      calls: 7, ok: 5, failed: 1, running: 1, activeModels: 3, inputTokens: 52, outputTokens: 401, unpricedCount: 1, costUsd: 1.5, ttftP50Ms: 25,
    });
    expect(current.errorRate).toBeCloseTo(1 / 6);
    // Sorted: 50 100 200 300 400 1000.
    expect(current.latencyP50Ms).toBe(250);
    // Interpolated, so the last digit depends on the processor.
    expect(current.latencyP95Ms).toBeCloseTo(850);
    expect(current.latencyP99Ms).toBeCloseTo(970);
    expect(current.latencyAvgMs).toBeCloseTo(2050 / 6);
    expect(previous).toMatchObject({ calls: 1, costUsd: 2, from: new Date("2026-03-08T00:00:00Z"), to: new Date(range.from) });
  });

  it("tells no data from no known cost", async () => {
    const empty = (await overview(t.ctx, { from: "2025-01-01", to: "2025-01-02" })).current;
    expect(empty).toMatchObject({ calls: 0, costUsd: 0, errorRate: null, latencyP95Ms: null });
    expect((await overview(t.ctx, { ...range, model: "mystery" })).current).toMatchObject({ calls: 1, costUsd: null, unpricedCount: 1 });
  });

  it("applies filters and bounds the range", async () => {
    expect((await overview(t.ctx, range)).current.calls).toBe(8);
    expect((await overview(t.ctx, { ...range, provider: "OPENAI", environment: "staging" })).current.calls).toBe(1);
    await expect(overview(t.ctx, { from: "2025-01-01", to: "2026-03-01" })).rejects.toThrow();
    await expect(overview(t.ctx, { from: range.to, to: range.from })).rejects.toThrow();
  });
});

describe("timeseries", () => {
  it("fills hourly gaps", async () => {
    const { granularity, points } = await timeseries(t.ctx, { ...range, environment: "production" });
    expect(granularity).toBe("hour");
    expect(points).toHaveLength(48);
    expect(points[1]).toMatchObject({ time: new Date("2026-03-10T01:00:00Z"), calls: 4, latencyP50Ms: 250 });
    expect(points[1]!.costUsd).toBeCloseTo(1);
    expect(points[2]).toEqual({
      time: new Date("2026-03-10T02:00:00Z"), calls: 0, ok: 0, failed: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, unpricedCount: 0,
      latencyAvgMs: null, latencyP50Ms: null, latencyP95Ms: null,
    });
  });
  it("uses UTC days for longer ranges and covers partial days", async () => {
    const { granularity, points } = await timeseries(t.ctx, { from: "2026-03-08T12:00:00Z", to: "2026-03-12T00:00:01Z" });
    expect(granularity).toBe("day");
    expect(points.map((p) => p.calls)).toEqual([0, 1, 5, 3, 1]);
  });
});

describe("breakdowns", () => {
  it("groups by model, provider and project", async () => {
    const models = await byModel(t.ctx, { ...range, environment: "production" });
    expect(models.map((m) => [m.provider, m.model, m.calls])).toEqual([["openai", "a", 5], ["anthropic", "b", 1], ["openai", "mystery", 1]]);
    expect((await byProvider(t.ctx, range)).map((p) => [p.provider, p.calls])).toEqual([["openai", 7], ["anthropic", 1]]);
    expect(await byProject(t.ctx, range)).toMatchObject([{ projectId: t.project.id, projectName: "Project", calls: 8 }]);
  });

  it("compares models with their evaluation scores", async () => {
    const [dataset] = await db().insert(datasets).values({ projectId: t.project.id, name: "d" }).returning();
    const run = { projectId: t.project.id, datasetId: dataset!.id, name: "r", target: { source: "recorded" as const }, evaluators: [], provider: "OpenAI", model: "a", status: "completed" as const, completedAt: new Date("2026-03-11T00:00:00Z") };
    await db().insert(evalRuns).values([
      { ...run, totalItems: 10, avgScore: 1 },
      { ...run, totalItems: 35, erroredItems: 5, avgScore: 0.5 },
      { ...run, totalItems: 100, avgScore: 0, status: "failed" },
    ]);
    const [a, b] = await modelComparison(t.ctx, { ...range, environment: "production" });
    expect(a).toMatchObject({ model: "a", evalRuns: 2, evalItems: 40, evalScore: 0.625, outputTokensPerSecond: 400 });
    expect(a!.costPerCallUsd).toBeCloseTo(0.25);
    expect(b).toMatchObject({ model: "b", evalScore: null, evalItems: 0, errorRate: 1, outputTokensPerSecond: null });
  });

  it("breaks cost down by day and month and ranks calls", async () => {
    const { daily, monthly } = await costBreakdown(t.ctx, { from: "2026-02-27", to: "2026-03-12" });
    expect(daily).toHaveLength(13);
    expect(monthly.map((m) => [m.time.toISOString().slice(0, 7), m.costUsd])).toEqual([["2026-02", 0], ["2026-03", 4.5]]);
    const top = await topCalls(t.ctx, range, 2);
    expect(top.map((c) => c.costUsd)).toEqual([1, 0.5]);
    expect(top[1]).toMatchObject({ traceId: "t", provider: "anthropic", status: "error", latencyMs: 1000 });
  });
});

describe("budgetStatus", () => {
  it("projects month-to-date spend", async () => {
    const tenant = await createTenant();
    await db().update(projects).set({ monthlyBudgetUsd: "20" }).where(eq(projects.id, tenant.project.id));
    await ingest(tenant.key, [call("2026-04-02T00:00:00Z", 1, { costUsd: 9 }), call("2026-03-31T23:59:59Z", 1, { costUsd: 500 })]);
    const report = await budgetStatus(tenant.ctx, tenant.project.id, new Date("2026-04-11T00:00:00Z"));
    expect(report).toMatchObject({ monthStart: new Date("2026-04-01T00:00:00Z"), projects: [{ spentUsd: 9, budgetUsd: 20, state: "at_risk" }] });
    expect(report.projects[0]!.projectedUsd).toBeCloseTo(27);
    expect((await budgetStatus(tenant.ctx, undefined, new Date("2026-04-01T05:00:00Z"))).projects[0]).toMatchObject({ projectedUsd: null, state: "ok" });
  });
});

describe("optimizationHints", () => {
  it("returns nothing without support in the data", async () => {
    expect(await optimizationHints(t.ctx, range)).toEqual([]);
  });

  it("explains each hint with numbers", async () => {
    const tenant = await createTenant();
    const price = { orgId: tenant.org.id, provider: "hint", effectiveFrom: new Date("2026-01-01"), source: "test" };
    await db().insert(modelPrices).values([
      { ...price, model: "large", inputPerMtok: "10", cachedInputPerMtok: "1", outputPerMtok: "10" },
      { ...price, model: "small", inputPerMtok: "1", outputPerMtok: "1" },
    ]);
    await ingest(tenant.key, [
      ...Array.from({ length: 20 }, (_, i) => call("2026-03-10T00:00:00Z", 10, { name: "answer", provider: "hint", model: "large", inputTokens: 5000, outputTokens: 0, status: i < 5 ? "error" : "ok" })),
      call("2026-03-10T00:00:00Z", 10, { provider: "hint", model: "small", inputTokens: 1 }),
    ]);
    const hints = await optimizationHints(tenant.ctx, range);
    expect(hints.map((h) => [h.kind, Number(h.estimate.savingUsd.toFixed(6))])).toEqual([["cheaper_model", 0.9], ["low_cache_use", 0.45], ["failed_spend", 0.25]]);
    expect(hints[0]!.evidence.map((e) => e.value)).toEqual([20, 1, 0.1]);
    expect(hints.every((h) => h.estimate.basis.length > 20)).toBe(true);
  });
});

it("keeps every function inside the organization", async () => {
  const theirs = { ...range, projectId: t.project.id };
  for (const read of [overview, timeseries, byModel, byProvider, byProject, modelComparison, costBreakdown, topCalls, optimizationHints]) {
    await expect(read(other.ctx, theirs), read.name).rejects.toMatchObject({ code: "not_found" });
  }
  await expect(budgetStatus(other.ctx, t.project.id)).rejects.toMatchObject({ code: "not_found" });
  expect((await overview(other.ctx, range)).current).toMatchObject({ calls: 1, costUsd: 1000 });
  expect((await overview(t.ctx, range)).current.costUsd).toBeCloseTo(2.5);
});
