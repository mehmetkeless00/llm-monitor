import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeDb, db } from "@/server/db/client";
import { projects } from "@/server/db/schema";
import { acknowledgeAlert, createAlertRule, deleteAlertRule, evaluateRules, listAlertEvents, listAlertRules, updateAlertRule } from "@/server/services/alerts";
import { ingest } from "@/server/services/ingest";
import { addUser, createTenant, expectAll } from "./helpers";

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let t: Tenant;
beforeEach(async () => {
  t = await createTenant();
});
afterAll(closeDb);

const T0 = Date.parse("2026-05-01T12:00:00Z");
const minute = (n: number) => new Date(T0 + n * 60_000);
const send = (minutes: number, ...bodies: object[]) =>
  ingest(t.key, bodies.map((body) => ({
    id: randomUUID(), type: "span",
    body: { id: randomUUID(), traceId: "t", kind: "llm", model: "m", startedAt: minute(minutes).toISOString(), endedAt: new Date(minute(minutes).getTime() + 100).toISOString(), ...body },
  })));
const check = (minutes: number) => evaluateRules({ now: minute(minutes), orgId: t.org.id });
const rule = (over: object = {}) => createAlertRule(t.ctx, t.project.id, { name: "errors", metric: "error_rate", threshold: 0.5, windowMinutes: 10, minSamples: 2, ...over });
const events = () => listAlertEvents(t.ctx);

describe("evaluateRules", () => {
  it("fires once, follows the value and resolves", async () => {
    const { id } = await rule();
    await send(0, { status: "error" }, { status: "ok" });
    expect(await check(1)).toEqual({ checked: 1, fired: 0, resolved: 0, failed: 0 }); // 0.5 is not above 0.5
    await send(1, { status: "error" }, { status: "running", endedAt: undefined });
    expect(await check(2)).toMatchObject({ fired: 1 });
    expect(await events()).toMatchObject([{ ruleId: id, status: "firing", metric: "error_rate", threshold: 0.5, value: 0.666667, sampleCount: 3, triggeredAt: minute(2) }]);
    await send(2, { status: "error" });
    expect(await check(3)).toMatchObject({ fired: 0, resolved: 0 });
    expect(await events()).toMatchObject([{ value: 0.75, sampleCount: 4, triggeredAt: minute(2) }]);
    expect((await listAlertRules(t.ctx))[0]).toMatchObject({ firing: true, lastValue: 0.75, lastCheckedAt: minute(3) });
    await send(3, ...Array(4).fill({ status: "ok" }));
    expect(await check(4)).toMatchObject({ resolved: 1 });
    expect(await events()).toMatchObject([{ status: "resolved", resolvedAt: minute(4) }]);
    await send(5, ...Array(9).fill({ status: "error" }));
    await check(5);
    expect((await events()).map((e) => e.status)).toEqual(["firing", "resolved"]);
  });

  it("needs enough samples, and does not stay open without traffic", async () => {
    await rule({ minSamples: 3 });
    await send(0, { status: "error" }, { status: "error" });
    expect(await check(1)).toMatchObject({ fired: 0 });
    await send(1, { status: "error" });
    expect(await check(2)).toMatchObject({ fired: 1 });
    expect(await check(60)).toMatchObject({ resolved: 1 });
    expect((await listAlertRules(t.ctx))[0]).toMatchObject({ firing: false, lastValue: null });
  });

  it("measures latency, cost and tokens, within model and environment", async () => {
    await Promise.all([
      rule({ metric: "latency_p95", threshold: 99 }), rule({ metric: "cost", threshold: 1.5, minSamples: 1 }), rule({ metric: "tokens", threshold: 29 }),
      rule({ metric: "tokens", threshold: 0, model: "elsewhere" }), rule({ metric: "tokens", threshold: 0, minSamples: 1, environmentId: t.environment.id }),
      rule({ metric: "tokens", threshold: 30 }),
    ]);
    await send(0, { costUsd: 1, inputTokens: 10, outputTokens: 5 }, { costUsd: 0.6, inputTokens: 10, outputTokens: 5 }, { kind: "tool", costUsd: 50, inputTokens: 999 });
    expect(await check(1)).toEqual({ checked: 6, fired: 4, resolved: 0, failed: 0 });
    expect((await events()).map((e) => [e.metric, e.value]).sort()).toEqual([["cost", 1.6], ["latency_p95", 100], ["tokens", 30], ["tokens", 30]]);
  });

  it("opens one alert when several workers check at once", async () => {
    await rule();
    await send(0, { status: "error" }, { status: "error" });
    const runs = await Promise.all(Array.from({ length: 5 }, () => check(1)));
    expect(runs.reduce((sum, run) => sum + run.fired, 0)).toBe(1);
    expect(runs.every((run) => run.failed === 0)).toBe(true);
    expect(await events()).toHaveLength(1);
  });

  it("closes the alert when the rule or project is no longer checked", async () => {
    const { id } = await rule();
    await send(0, { status: "error" }, { status: "error" });
    await check(1);
    expect((await updateAlertRule(t.ctx, id, { name: "renamed" })).firing).toBe(true);
    expect((await updateAlertRule(t.ctx, id, { threshold: 0.9 })).firing).toBe(false);
    await check(2);
    expect((await updateAlertRule(t.ctx, id, { enabled: false })).firing).toBe(false);
    expect(await check(3)).toMatchObject({ checked: 0 });
    await updateAlertRule(t.ctx, id, { enabled: true });
    await check(4);
    await db().update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, t.project.id));
    expect(await check(5)).toEqual({ checked: 0, fired: 0, resolved: 1, failed: 0 });
  });
});

describe("rules and events", () => {
  it("validates input", async () => {
    for (const over of [{ threshold: 1 }, { windowMinutes: 0 }, { windowMinutes: 50_000 }, { minSamples: 0 }, { name: " " }]) await expect(rule(over)).rejects.toThrow();
    const { id } = await rule({ metric: "cost", threshold: 5 });
    await expect(updateAlertRule(t.ctx, id, { metric: "error_rate" })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("keeps the first acknowledgement", async () => {
    await rule();
    await send(0, { status: "error" }, { status: "error" });
    await check(1);
    const [event] = await events();
    const second = await addUser(t.org.id, t.org.name, "member");
    const first = await acknowledgeAlert(t.ctx, event!.id);
    expect(first).toMatchObject({ acknowledgedBy: "Test user", status: "firing" });
    expect((await acknowledgeAlert(second, event!.id)).acknowledgedAt).toEqual(first.acknowledgedAt);
    expect(await listAlertEvents(t.ctx, { status: "resolved" })).toEqual([]);
  });

  it("checks tenant and role on every function", async () => {
    const other = await createTenant();
    const { id } = await rule();
    await send(0, { status: "error" }, { status: "error" });
    await check(1);
    const eventId = (await events())[0]!.id;
    const input = { name: "x", metric: "cost" as const, threshold: 1, windowMinutes: 5 };
    await expectAll({ code: "not_found" }, [
      listAlertRules(other.ctx, t.project.id), listAlertEvents(other.ctx, { projectId: t.project.id }), createAlertRule(other.ctx, t.project.id, input),
      createAlertRule(other.ctx, other.project.id, { ...input, environmentId: t.environment.id }), updateAlertRule(other.ctx, id, { name: "x" }),
      deleteAlertRule(other.ctx, id), acknowledgeAlert(other.ctx, eventId), updateAlertRule(t.ctx, id, { environmentId: other.environment.id }),
    ]);
    expect(await listAlertRules(other.ctx)).toEqual([]);
    expect(await listAlertEvents(other.ctx, { ruleId: id })).toEqual([]);
    const viewer = await addUser(t.org.id, t.org.name, "viewer");
    await expectAll({ code: "forbidden" }, [
      createAlertRule(viewer, t.project.id, input), updateAlertRule(viewer, id, { name: "x" }), deleteAlertRule(viewer, id), acknowledgeAlert(viewer, eventId),
    ]);
    await deleteAlertRule(t.ctx, id);
    expect(await events()).toEqual([]);
  });
});
