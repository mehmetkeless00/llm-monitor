/** Each test here keeps a finding of the security review of 2026-12-27 from coming back. */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, db } from "@/server/db/client";
import { projects, spans } from "@/server/db/schema";
import { ingest } from "@/server/services/ingest";
import { getPromptBySlug } from "@/server/services/prompts";
import { getTrace, listTraces } from "@/server/services/traces";
import { createTenant } from "./helpers";
import { attribute, otlp, otlpSpan } from "./otlp-request";

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let t: Tenant;
beforeAll(async () => {
  t = await createTenant();
});
afterAll(closeDb);

const span = (id: string, traceId: string, body: object = {}) => ({ id: randomUUID(), type: "span", body: { id, traceId, ...body } });

describe("content stays out", () => {
  it("M4: OTLP attributes with prompts are not stored when capture is off", async () => {
    const off = await createTenant();
    await db().update(projects).set({ capturePayloads: false }).where(eq(projects.id, off.project.id));
    const names = ["input.value", "ai.prompt.messages", "traceloop.entity.input", "llm.input_messages.0.message.content", "some.new.library.prompt", "gen_ai.prompt.0.content"];
    const attributes = [...names.map((name) => attribute(name, "MARKER")), attribute("gen_ai.request.model", "m"), attribute("gen_ai.system", "openai")];
    expect((await otlp({ resourceSpans: [{ scopeSpans: [{ spans: [otlpSpan(attributes)] }] }] }, off)).status).toBe(200);
    const { rows } = await db().execute(sql`select s::text as span, p::text as payload from spans s left join span_payloads p using (project_id) where s.project_id = ${off.project.id}`);
    expect(JSON.stringify(rows)).not.toContain("MARKER");
    expect(JSON.stringify(rows)).toContain("gen_ai.request.model");
  });

  it("M4: with capture on, other libraries' prompts become input and output", async () => {
    const on = await createTenant();
    const attributes = [
      attribute("llm.input_messages.0.message.role", "user"), attribute("llm.input_messages.0.message.content", "Hi"), attribute("output.value", "Hello"),
    ];
    await otlp({ resourceSpans: [{ scopeSpans: [{ spans: [otlpSpan(attributes)] }] }] }, on);
    const [stored] = (await getTrace(on.ctx, on.project.id, "0af7651916cd43dd8448eb211c80319c")).spans;
    expect(stored).toMatchObject({ input: [{ role: "user", content: "Hi" }], output: "Hello", metadata: {} });
  });

  it("M6: a large trace loads a bounded amount", async () => {
    const big = "a ".repeat(120_000);
    await ingest(t.key, Array.from({ length: 16 }, (_, i) => span(`m6-${i}`, "m6", { input: big, output: big })));
    const { spans: list } = await getTrace(t.ctx, t.project.id, "m6");
    expect(list.some((s) => s.payload === "omitted")).toBe(true);
    expect(JSON.stringify(list).length).toBeLessThan(5 * 1024 * 1024);
  });

  it("L1: keys in ids are refused, in model and provider masked", async () => {
    const key = "sk-ant-test-1234567890abcdef";
    const result = await ingest(t.key, [span(key, "l1"), span("l1", "l1", { model: key, provider: key })]);
    expect(result).toMatchObject({ accepted: 1, rejected: [{ index: 0 }] });
    expect(JSON.stringify(result)).not.toContain(key);
    const [row] = await db().select().from(spans).where(eq(spans.id, "l1"));
    expect(`${row!.model}${row!.provider}`).not.toContain("sk-ant");
  });

  it("L3: a key at the cut of a long text is masked first", async () => {
    const key = `AIza${"Sy1".repeat(12)}`;
    const own = await createTenant();
    await otlp({ resourceSpans: [{ scopeSpans: [{ spans: [{ ...otlpSpan([]), name: `${"n".repeat(470)} ${key}` }] }] }] }, own);
    const [row] = await db().select().from(spans).where(eq(spans.projectId, own.project.id));
    expect(row!.name).not.toContain("AIza");
    await ingest(own.key, [span("l3", "l3", { error: { message: `${"e".repeat(7_980)} ${key}` } })]);
    const [failed] = await db().select().from(spans).where(eq(spans.id, "l3"));
    expect(failed!.errorMessage).not.toContain("AIza");
  });

  it("L6: malformed text is a client error, not a crash", async () => {
    await expect(getPromptBySlug(t.key, "a\u0000b")).rejects.toMatchObject({ code: "not_found" });
    await expect(listTraces(t.ctx, { search: "a\u0000b" })).resolves.toMatchObject({ traces: [] });
    const cursor = Buffer.from(JSON.stringify({ at: "2026-99-99 00:00:00", id: "x", project: t.project.id })).toString("base64url");
    await expect(listTraces(t.ctx, { cursor })).rejects.toMatchObject({ code: "invalid_request" });
  });
});
