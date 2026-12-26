import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as health } from "@/app/api/v1/health/route";
import { POST as ingestRoute } from "@/app/api/v1/ingest/route";
import { POST as otlpRoute } from "@/app/api/v1/otlp/v1/traces/route";
import { closeDb, db } from "@/server/db/client";
import { apiKeys, environments, ingestEvents, modelPrices, projects, promptVersions, prompts, spanPayloads, spans, traces } from "@/server/db/schema";
import { hashToken, randomToken } from "@/server/lib/crypto";
import { authenticateApiKey, ingest } from "@/server/services/ingest";
import { createTenant } from "./helpers";

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let t: Tenant;
beforeAll(async () => {
  // A provider of its own, so other test files and the real catalogue cannot interfere.
  await db().insert(modelPrices).values([
    { provider: "acme", model: "m1", inputPerMtok: "0.15", cachedInputPerMtok: "0.075", outputPerMtok: "0.6", effectiveFrom: new Date("2026-01-01"), source: "test" },
    { provider: "acme", model: "m1", inputPerMtok: "0.3", outputPerMtok: "1.2", effectiveFrom: new Date("2026-06-01"), source: "test" },
    { provider: "acme", model: "free", inputPerMtok: "0", outputPerMtok: "0", effectiveFrom: new Date("2026-01-01"), source: "test" },
  ]).onConflictDoNothing();
});
beforeEach(async () => {
  t = await createTenant();
});
afterAll(closeDb);

const trace = (id: string, body: object = {}, eventId: string = randomUUID()) => ({ id: eventId, type: "trace", body: { id, ...body } });
const span = (id: string, traceId: string, body: object = {}, eventId: string = randomUUID()) => ({ id: eventId, type: "span", body: { id, traceId, ...body } });
const call = {
  kind: "llm", provider: "Acme", model: "m1", inputTokens: 812, outputTokens: 164,
  startedAt: "2026-02-01T10:00:00.000Z", endedAt: "2026-02-01T10:00:01.200Z",
};
const getTrace = async (id: string, tenant = t) =>
  (await db().select().from(traces).where(and(eq(traces.projectId, tenant.project.id), eq(traces.id, id))))[0]!;
const getSpan = async (id: string) => (await db().select().from(spans).where(and(eq(spans.projectId, t.project.id), eq(spans.id, id))))[0]!;
const getPayload = async (id: string) =>
  (await db().select().from(spanPayloads).where(and(eq(spanPayloads.projectId, t.project.id), eq(spanPayloads.spanId, id))))[0];

describe("ingest", () => {
  it("stores a trace with spans, exact cost and totals", async () => {
    const result = await ingest(t.key, [
      trace("t1", { name: "answer", userId: "u1", tags: ["a", "b"], startedAt: "2026-02-01T09:59:59Z", endedAt: "2026-02-01T10:00:02Z" }),
      span("agent", "t1", { kind: "agent", inputTokens: 812, outputTokens: 164, startedAt: call.startedAt, endedAt: call.endedAt }),
      span("s1", "t1", { ...call, parentSpanId: "agent", input: [{ role: "user", content: "hi" }], output: null }),
      span("s2", "t1", { ...call, startedAt: "2026-07-01T00:00:00Z", endedAt: "2026-07-01T00:00:01Z", cachedInputTokens: 100 }),
    ]);
    expect(result).toEqual({ accepted: 4, duplicates: 0, rejected: [] });
    // 812 * 0.15 + 164 * 0.6 = 220.2 per million; from June the price is double.
    expect(await getSpan("s1")).toMatchObject({ costUsd: "0.0002202000", costSource: "calculated", latencyMs: 1200, status: "ok" });
    expect((await getSpan("s2")).costUsd).toBe("0.0004404000");
    expect(await getTrace("t1")).toMatchObject({
      name: "answer", userId: "u1", tags: ["a", "b"], status: "ok", latencyMs: 3000, spanCount: 3, modelCallCount: 2,
      inputTokens: 1624, outputTokens: 328, costUsd: "0.0006606000", errorCount: 0, unpricedCount: 0, environmentId: t.environment.id,
    });
    const { rows } = await db().execute(sql`select input->0->>'content' as input, output::text as output from span_payloads where project_id = ${t.project.id} and span_id = 's1'`);
    expect(rows).toEqual([{ input: "hi", output: "null" }]);
  });

  it("applies the same batch once, in sequence and at the same time", async () => {
    const batch = [trace("t1", { name: "n" }), span("s1", "t1", call), span("s2", "t1", call)];
    expect(await ingest(t.key, batch)).toMatchObject({ accepted: 3, duplicates: 0 });
    const before = await getTrace("t1");
    expect(await ingest(t.key, batch)).toMatchObject({ accepted: 0, duplicates: 3 });
    expect(await getTrace("t1")).toEqual(before);

    const other = [trace("t2"), span("s3", "t2", call), span("s4", "t2", call)];
    const results = await Promise.all(Array.from({ length: 5 }, () => ingest(t.key, other)));
    expect(results.reduce((sum, r) => sum + r.accepted, 0)).toBe(3);
    expect(results.reduce((sum, r) => sum + r.duplicates, 0)).toBe(12);
    expect(await getTrace("t2")).toMatchObject({ spanCount: 2, inputTokens: 1624, costUsd: "0.0004404000" });
  });

  it("counts an event id repeated inside one batch as a duplicate, and merges a repeated span", async () => {
    const result = await ingest(t.key, [
      span("s1", "t1", { ...call, outputTokens: 1 }, "same"),
      span("s1", "t1", { ...call, outputTokens: 999 }, "same"),
      span("s1", "t1", { outputTokens: 164 }),
    ]);
    expect(result).toEqual({ accepted: 2, duplicates: 1, rejected: [] });
    expect(await getTrace("t1")).toMatchObject({ spanCount: 1, outputTokens: 164, costUsd: "0.0002202000" });
  });

  it("gets totals right when many batches write to the same traces at once", async () => {
    const batches = Array.from({ length: 12 }, (_, b) => {
      const events = ["x", "y", "z"].flatMap((id) => [trace(id, { metadata: { [`b${b}`]: b } }), span(`${id}-${b}`, id, call)]);
      return b % 2 ? events.reverse() : events;
    });
    const results = await Promise.all(batches.map((batch) => ingest(t.key, batch)));
    expect(results.every((r) => r.accepted === 6)).toBe(true);
    for (const id of ["x", "y", "z"]) {
      const row = await getTrace(id);
      expect(row).toMatchObject({ spanCount: 12, modelCallCount: 12, inputTokens: 812 * 12, costUsd: "0.0026424000" });
      expect(Object.keys(row.metadata)).toHaveLength(12);
    }
  });

  it("can be retried after a failed write", async () => {
    const batch = [span("s1", "t1", call)];
    const broken = { ...t.key, environmentId: randomUUID() };
    await expect(ingest(broken, batch)).rejects.toThrow();
    expect(await db().select().from(ingestEvents).where(eq(ingestEvents.projectId, t.project.id))).toHaveLength(0);
    expect(await ingest(t.key, batch)).toMatchObject({ accepted: 1, duplicates: 0 });
  });

  it("accepts events in any order, one request each", async () => {
    await ingest(t.key, [span("s1", "t1", { endedAt: call.endedAt, outputTokens: 164, output: "done" })]);
    expect(await getTrace("t1")).toMatchObject({ name: "t1", status: "ok" });
    await ingest(t.key, [span("s1", "t1", { status: "running", startedAt: call.startedAt, kind: "llm", input: "q" })]);
    expect(await getSpan("s1")).toMatchObject({ status: "ok", latencyMs: 1200, costUsd: null, costSource: "unpriced" });
    await ingest(t.key, [span("s1", "t1", { provider: "acme", model: "m1", inputTokens: 812 })]);
    expect(await getSpan("s1")).toMatchObject({ costUsd: "0.0002202000", costSource: "calculated" });
    expect(await getPayload("s1")).toMatchObject({ input: "q", output: "done" });
    await ingest(t.key, [trace("t1", { name: "late", startedAt: call.startedAt })]);
    expect(await getTrace("t1")).toMatchObject({ name: "late", status: "running", latencyMs: null, unpricedCount: 0 });
    await ingest(t.key, [trace("t1", { endedAt: "2026-02-01T10:00:05Z" })]);
    expect(await getTrace("t1")).toMatchObject({ name: "late", status: "ok", latencyMs: 5000 });
  });

  it("derives a trace from its spans when no trace event arrives", async () => {
    await ingest(t.key, [span("child", "t1", { ...call, parentSpanId: "root", status: "error" })]);
    expect(await getTrace("t1")).toMatchObject({ status: "error", errorCount: 1, startedAt: new Date(call.startedAt), latencyMs: 1200 });
    await ingest(t.key, [span("root", "t1", { startedAt: "2026-02-01T09:59:59Z" })]);
    expect(await getTrace("t1")).toMatchObject({ status: "running", latencyMs: null });
    await ingest(t.key, [span("root", "t1", { endedAt: "2026-02-01T10:00:03Z" })]);
    expect(await getTrace("t1")).toMatchObject({ status: "ok", errorCount: 1, latencyMs: 4000, endedAt: null });
  });

  it("keeps the start that an unnamed trace event sent", async () => {
    await ingest(t.key, [trace("t1", { startedAt: "2026-02-01T09:00:00Z" }), span("s1", "t1", call)]);
    await ingest(t.key, [span("s2", "t1", call)]);
    expect(await getTrace("t1")).toMatchObject({ startedAt: new Date("2026-02-01T09:00:00Z"), status: "ok" });
    const ahead = new Date(Date.now() + 1_800_000);
    await ingest(t.key, [span("s3", "fast-clock", { startedAt: ahead.toISOString(), endedAt: new Date(ahead.getTime() + 50).toISOString() })]);
    expect(await getTrace("fast-clock")).toMatchObject({ startedAt: ahead, latencyMs: 50 });
  });

  it("keeps an explicit ok although a span failed", async () => {
    await ingest(t.key, [trace("t1", { status: "ok" }), span("s1", "t1", { ...call, error: { type: "E", message: "m" } })]);
    await ingest(t.key, [span("s2", "t1", { ...call, status: "error" })]);
    expect(await getTrace("t1")).toMatchObject({ status: "ok", errorCount: 2 });
    expect(await getSpan("s1")).toMatchObject({ status: "error", errorType: "E", errorMessage: "m" });
  });

  it("never invents or overwrites a cost", async () => {
    await ingest(t.key, [
      span("unknown", "t1", { ...call, model: "mystery" }),
      span("free", "t1", { ...call, model: "free" }),
      span("given", "t1", { ...call, costUsd: 0.5 }),
      span("silent", "t1", { ...call, inputTokens: undefined, outputTokens: undefined }),
    ]);
    expect(await getSpan("unknown")).toMatchObject({ costUsd: null, costSource: "unpriced" });
    expect(await getSpan("free")).toMatchObject({ costUsd: "0.0000000000", costSource: "calculated" });
    expect(await getSpan("silent")).toMatchObject({ costUsd: null, costSource: null });
    await ingest(t.key, [span("given", "t1", { outputTokens: 9999 })]);
    expect(await getSpan("given")).toMatchObject({ costUsd: "0.5000000000", costSource: "provided", outputTokens: 9999 });
    expect(await getTrace("t1")).toMatchObject({ costUsd: "0.5000000000", unpricedCount: 1 });
  });

  it("rejects bad events one by one, with paths but without their content", async () => {
    const result = await ingest(t.key, [
      span("s1", "t1", call),
      span("bad id", "t1", {}, "e1"),
      span("s2", "t1", { startedAt: "yesterday", surprise: "hunter2" }, "e2"),
      { id: "e3", type: "metric", body: {} },
      null,
      span("s3", "t1", { promptVersionId: randomUUID() }, "e5"),
    ]);
    expect(result.accepted).toBe(1);
    expect(result.rejected.map((r) => [r.index, r.id, r.issues[0]!.path])).toEqual([
      [1, "e1", "id"], [2, "e2", "startedAt"], [3, "e3", "type"], [4, null, ""], [5, "e5", "promptVersionId"],
    ]);
    expect(JSON.stringify(result)).not.toContain("hunter2");
    await expect(ingest(t.key, [])).rejects.toMatchObject({ code: "invalid_request" });
    await expect(ingest(t.key, Array(501).fill(trace("t")))).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("accepts a prompt version of the project and refuses another project's", async () => {
    const other = await createTenant();
    const version = async (projectId: string) => {
      const [prompt] = await db().insert(prompts).values({ projectId, name: "p", slug: "p" }).returning();
      return (await db().insert(promptVersions).values({ promptId: prompt!.id, version: 1, messages: [] }).returning())[0]!.id;
    };
    const [mine, theirs] = await Promise.all([version(t.project.id), version(other.project.id)]);
    const result = await ingest(t.key, [
      span("s1", "t1", { ...call, promptVersionId: mine.toUpperCase() }),
      span("s2", "t1", { ...call, promptVersionId: theirs }),
    ]);
    expect(result).toMatchObject({ accepted: 1, rejected: [{ index: 1 }] });
    expect((await getSpan("s1")).promptVersionId).toBe(mine);
  });

  it("keeps projects apart when they use the same ids", async () => {
    const other = await createTenant();
    await ingest(t.key, [trace("same", { name: "mine" }, "e"), span("s", "same", call, "f")]);
    expect(await ingest(other.key, [trace("same", { name: "theirs" }, "e"), span("s", "same", {}, "f")])).toMatchObject({ accepted: 2 });
    expect(await getTrace("same")).toMatchObject({ name: "mine", inputTokens: 812 });
    expect(await getTrace("same", other)).toMatchObject({ name: "theirs", inputTokens: 0 });
  });

  it("refuses another environment's trace and a span that changes trace", async () => {
    const [staging] = await db().insert(environments).values({ projectId: t.project.id, name: "staging" }).returning();
    await ingest(t.key, [span("s1", "t1", call)]);
    const wrongEnvironment = await ingest({ ...t.key, environmentId: staging!.id }, [trace("t1", { name: "x" }), span("n", "t1"), trace("t9")]);
    expect(wrongEnvironment).toMatchObject({ accepted: 1, rejected: [{ issues: [{ path: "id" }] }, { issues: [{ path: "traceId" }] }] });
    const moved = await ingest(t.key, [span("s1", "t2", call), span("new", "t3"), span("new", "t4")]);
    expect(moved).toMatchObject({ accepted: 1, rejected: [{ index: 0 }, { index: 2 }] });
    expect((await getSpan("s1")).traceId).toBe("t1");
    expect(await getTrace("t2")).toBeUndefined();
  });

  it("settles two environments racing for one trace id", async () => {
    const [staging] = await db().insert(environments).values({ projectId: t.project.id, name: "staging" }).returning();
    const keys = [t.key, { ...t.key, environmentId: staging!.id }];
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => ingest(keys[i % 2]!, [span(`s${i}`, "race", call)])));
    const accepted = results.filter((r) => r.accepted === 1).length;
    expect(accepted).toBe(4);
    expect((await getTrace("race")).spanCount).toBe(4);
  });
});

describe("privacy", () => {
  it("masks secrets everywhere before storing, and counts them", async () => {
    const secret = "jane@example.com";
    await ingest(t.key, [
      trace("t1", { name: `for ${secret}`, userId: secret, tags: [secret], metadata: { contact: secret, apiKey: "zzz" } }),
      span("s1", "t1", { name: secret, metadata: { contact: secret }, error: { message: `no ${secret}` }, input: { a: secret, b: [secret] }, output: secret }),
    ]);
    const { rows } = await db().execute<{ dump: string }>(sql`
      select (select json_agg(x)::text from traces x where project_id = ${t.project.id})
        || (select json_agg(x)::text from spans x where project_id = ${t.project.id})
        || (select json_agg(x)::text from span_payloads x where project_id = ${t.project.id}) as dump`);
    expect(rows[0]!.dump).toContain("[REDACTED:email]");
    expect(rows[0]!.dump).not.toContain("jane");
    expect(rows[0]!.dump).not.toContain("zzz");
    expect((await getPayload("s1"))!.redactions).toBe(3);
  });

  it("stores no input or output when capture is off", async () => {
    await ingest({ ...t.key, capturePayloads: false }, [span("s1", "t1", { ...call, input: "in", output: "out" })]);
    expect(await getPayload("s1")).toBeUndefined();
    expect((await getSpan("s1")).inputTokens).toBe(812);
  });

  it("stores hostile text and shortens large payloads", async () => {
    const big = "word ".repeat(100_000);
    const result = await ingest(t.key, [
      span("s1", "t1", { name: "a\u0000b\ud800", input: { "k\u0000": "\u0000\udfff" }, output: big, metadata: JSON.parse('{"__proto__":{"x":1}}') }),
      span("s2", "t1", { input: "'); drop table spans; --", error: { message: big } }),
    ]);
    expect(result.accepted).toBe(2);
    expect((await getSpan("s1")).name).toBe("a\ufffdb\ufffd");
    const payload = (await getPayload("s1"))!;
    expect(payload.input).toEqual({ "k\ufffd": "\ufffd\ufffd" });
    expect(String(payload.output).slice(-60)).toContain("[TRUNCATED: 500000 characters originally]");
    expect(Buffer.byteLength(JSON.stringify(payload.output))).toBeLessThan(300_000);
    expect((await getSpan("s2")).errorMessage!.length).toBeLessThan(8_100);
  });
});

describe("HTTP", () => {
  const makeKey = async (over: Partial<typeof apiKeys.$inferInsert> = {}) => {
    const key = `llmm_${randomToken()}`;
    const [row] = await db().insert(apiKeys).values({
      projectId: t.project.id, environmentId: t.environment.id, name: "k", prefix: key.slice(0, 12), keyHash: hashToken(key), ...over,
    }).returning();
    return { key, id: row!.id };
  };
  const post = (handler: typeof ingestRoute, key: string | null, body: unknown, headers: Record<string, string> = {}) =>
    handler(
      new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
        body: typeof body === "string" || body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
      }),
      undefined,
    );

  it("accepts a batch and records when the key was used", async () => {
    const { key, id } = await makeKey();
    const response = await post(ingestRoute, key, { events: [span("s1", "t1", call)] });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(await response.json()).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    const [row] = await db().select().from(apiKeys).where(eq(apiKeys.id, id));
    expect(Date.now() - row!.lastUsedAt!.getTime()).toBeLessThan(10_000);
    await authenticateApiKey(`Bearer ${key}`);
    expect((await db().select().from(apiKeys).where(eq(apiKeys.id, id)))[0]!.lastUsedAt).toEqual(row!.lastUsedAt);
  });

  it("answers 401 the same way for every unusable key", async () => {
    const [revoked, expired, valid] = await Promise.all([
      makeKey({ revokedAt: new Date() }), makeKey({ expiresAt: new Date(Date.now() - 1000) }), makeKey(),
    ]);
    const bodies = new Set<string>();
    for (const key of [null, "nope", `llmm_${randomToken()}`, revoked.key, expired.key]) {
      const response = await post(ingestRoute, key, { events: [] });
      expect(response.status).toBe(401);
      bodies.add((await response.json()).error.message);
    }
    expect(bodies.size).toBe(1);
    await db().update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, t.project.id));
    expect((await post(ingestRoute, valid.key, { events: [] })).status).toBe(401);
  });

  it("rejects a bad envelope, media type and size", async () => {
    const { key } = await makeKey();
    for (const body of ["{", "[]", { events: [] }, { events: [1], extra: 1 }]) expect((await post(ingestRoute, key, body)).status).toBe(400);
    expect((await post(ingestRoute, key, {}, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(ingestRoute, key, { events: ["x".repeat(5 * 1024 * 1024)] })).status).toBe(413);
  });

  it("limits each key by itself, and failures cannot lock out a valid key", async () => {
    const [a, b] = await Promise.all([makeKey(), makeKey()]);
    await db().execute(sql`insert into rate_limits (key, window_start, count) values (${`api:key:${a.id}`}, now(), 600), ('api:bad-key:all', now(), 600)
      on conflict (key) do update set window_start = now(), count = 600`);
    const limited = await post(ingestRoute, a.key, { events: [trace("t")] });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await post(ingestRoute, "nope", {})).status).toBe(429);
    expect((await post(ingestRoute, b.key, { events: [trace("t")] })).status).toBe(200);
    await db().execute(sql`delete from rate_limits where key = 'api:bad-key:all'`);
  });

  const otlp = (spanCount: number, over: object = {}) => ({
    resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: spanCount }, (_, i) => ({
      traceId: "5b8efff798038103d269b633813fc60c", spanId: (i + 1).toString(16).padStart(16, "0"),
      parentSpanId: i ? "0000000000000001" : "", name: i ? `chat ${i}` : "root",
      startTimeUnixNano: "1769940000000000000", endTimeUnixNano: "1769940001000000000", status: {},
      attributes: [
        { key: "gen_ai.operation.name", value: { stringValue: i ? "chat" : "invoke_agent" } },
        { key: "gen_ai.provider.name", value: { stringValue: "acme" } },
        { key: "gen_ai.request.model", value: { stringValue: "m1" } },
        { key: "gen_ai.usage.input_tokens", value: { intValue: "1000" } },
        { key: "gen_ai.output.messages", value: { stringValue: '[{"role":"assistant","parts":[]}]' } },
      ],
      ...over,
    })) }] }],
  });

  it("takes an OTLP export larger than one batch, compressed, and ignores a resend", async () => {
    const { key } = await makeKey();
    const body = gzipSync(JSON.stringify(otlp(601)));
    for (let i = 0; i < 2; i++) {
      const response = await post(otlpRoute, key, body, { "content-encoding": "gzip" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
    }
    expect(await getTrace("5b8efff798038103d269b633813fc60c")).toMatchObject({
      name: "root", status: "ok", latencyMs: 1000, spanCount: 601, modelCallCount: 600, inputTokens: 600_000, costUsd: "0.0900000000",
    });
    expect((await getPayload("0000000000000002"))!.output).toEqual([{ role: "assistant", parts: [] }]);
  });

  it("reports OTLP problems in OTLP form", async () => {
    const { key } = await makeKey();
    const partial = await post(otlpRoute, key, otlp(2, { startTimeUnixNano: "1769940009000000000" }));
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({ partialSuccess: { rejectedSpans: "2", errorMessage: expect.stringContaining("end is before") } });
    const protobuf = await post(otlpRoute, key, "x", { "content-type": "application/x-protobuf" });
    expect(protobuf.status).toBe(415);
    expect((await protobuf.json()).error.message).toContain("http/json");
    expect((await post(otlpRoute, key, "not gzip", { "content-encoding": "gzip" })).status).toBe(400);
    expect((await post(otlpRoute, key, gzipSync("x".repeat(6 * 1024 * 1024)), { "content-encoding": "gzip" })).status).toBe(413);
    expect((await post(otlpRoute, null, otlp(1))).status).toBe(401);
  });

  it("reports health", async () => {
    const response = await health(new Request("http://localhost/api/v1/health"), undefined);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });
});
