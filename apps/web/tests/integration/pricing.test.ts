import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { closeDb, db } from "@/server/db/client";
import { auditLogs, modelPrices, spans, traces } from "@/server/db/schema";
import { ingest } from "@/server/services/ingest";
import { addOrgPrice, listPrices, repriceUnpriced, syncCatalog, type PriceCatalog } from "@/server/services/pricing";
import { addUser, createTenant } from "./helpers";

afterAll(closeDb);
const provider = `p-${randomUUID().slice(0, 8)}`;
const catalog = (over: Partial<PriceCatalog["prices"][number]> = {}): PriceCatalog => ({
  version: "test-1", currency: "USD", unit: "per_million_tokens",
  prices: [{ provider, model: "m", match: "prefix", input: 0.1, cachedInput: null, output: 0.4, effectiveFrom: "2026-01-01", source: "https://example.com/prices", ...over }],
});
const call = (id: string, traceId: string, body: object = {}) => ({
  id: randomUUID(), type: "span", body: { id, traceId, kind: "llm", provider, model: "own", startedAt: "2026-02-01T00:00:00Z", inputTokens: 1_000_000, outputTokens: 0, ...body },
});

describe("syncCatalog", () => {
  it("adds prices once and never changes a stored one", async () => {
    expect(await syncCatalog(catalog())).toEqual({ version: "test-1", added: 1, unchanged: 0, conflicting: 0 });
    expect(await syncCatalog(catalog())).toMatchObject({ added: 0, unchanged: 1 });
    expect(await syncCatalog(catalog({ input: 9 }))).toMatchObject({ added: 0, unchanged: 0, conflicting: 1 });
    expect(await syncCatalog(catalog({ input: 9, effectiveFrom: "2026-05-01" }))).toMatchObject({ added: 1 });
    const stored = await db().select().from(modelPrices).where(eq(modelPrices.provider, provider));
    expect(stored.map((row) => row.inputPerMtok).sort()).toEqual(["0.1000000000", "9.0000000000"]);
    expect(stored[0]!.effectiveFrom.toISOString()).toMatch(/T00:00:00.000Z$/);
  });
  it("refuses a malformed catalogue", async () => {
    await expect(syncCatalog(catalog({ input: -1 }))).rejects.toThrow();
    await expect(syncCatalog({ ...catalog(), currency: "EUR" })).rejects.toThrow();
  });
  it("loads the real file", async () => {
    const first = await syncCatalog();
    expect(first.added + first.unchanged).toBeGreaterThan(10);
    expect(first.conflicting).toBe(0);
    expect(await syncCatalog()).toMatchObject({ added: 0 });
  });
});

describe("organization prices", () => {
  it("adds dated prices, keeps them private and prices old calls on request", async () => {
    const [t, other] = await Promise.all([createTenant(), createTenant()]);
    await ingest(t.key, [...Array.from({ length: 3 }, (_, i) => call(`s${i}`, `t${i}`)), call("early", "t0", { startedAt: "2025-12-01T00:00:00Z" })]);
    await ingest(other.key, [call("s0", "t0")]);

    const price = await addOrgPrice(t.ctx, { provider: provider.toUpperCase(), model: "own", inputPerMtok: "0.123456789", outputPerMtok: 0, effectiveFrom: new Date("2026-01-01") });
    expect(price).toMatchObject({ origin: "organization", provider, cachedInputPerMtok: null, inputPerMtok: 0.123456789 });
    await expect(addOrgPrice(t.ctx, { provider, model: "own", inputPerMtok: 5, outputPerMtok: 5, effectiveFrom: new Date("2026-01-01") })).rejects.toMatchObject({ code: "conflict" });
    await expect(addOrgPrice(t.ctx, { provider, model: "own", inputPerMtok: -5, outputPerMtok: 5 })).rejects.toThrow();
    expect((await listPrices(t.ctx)).some((row) => row.id === price.id)).toBe(true);
    expect((await listPrices(other.ctx)).some((row) => row.id === price.id)).toBe(false);

    expect(await repriceUnpriced(t.ctx, t.project.id)).toEqual({ priced: 3, stillUnpriced: 1 });
    expect(await repriceUnpriced(t.ctx)).toEqual({ priced: 0, stillUnpriced: 1 });
    const [trace] = await db().select().from(traces).where(and(eq(traces.projectId, t.project.id), eq(traces.id, "t0")));
    expect(trace).toMatchObject({ costUsd: "0.1234567890", unpricedCount: 1, spanCount: 2 });
    const [span] = await db().select().from(spans).where(and(eq(spans.projectId, t.project.id), eq(spans.id, "s1")));
    expect(span).toMatchObject({ costUsd: "0.1234567890", costSource: "calculated", priceId: price.id });
    const [theirs] = await db().select().from(spans).where(eq(spans.projectId, other.project.id));
    expect(theirs).toMatchObject({ costUsd: null, costSource: "unpriced" });
  });

  it("checks role and tenant", async () => {
    const [t, other] = await Promise.all([createTenant(), createTenant()]);
    const member = await addUser(t.org.id, t.org.name, "member");
    const input = { provider, model: "x", inputPerMtok: 1, outputPerMtok: 1 };
    await expect(addOrgPrice(member, input)).rejects.toMatchObject({ code: "forbidden" });
    await expect(repriceUnpriced(member)).rejects.toMatchObject({ code: "forbidden" });
    await expect(repriceUnpriced(other.ctx, t.project.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(listPrices(member)).resolves.toBeTruthy();
    await addOrgPrice(t.ctx, input);
    expect(await db().select().from(auditLogs).where(eq(auditLogs.orgId, t.org.id))).toMatchObject([{ action: "price.added" }]);
  });
});
