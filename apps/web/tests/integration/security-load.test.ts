/** Each test here keeps a finding of the security review of 2026-12-27 from coming back. */
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login } from "@/server/auth/accounts";
import { closeDb } from "@/server/db/client";
import { createDataset, importItems } from "@/server/services/datasets";
import { createRun } from "@/server/services/evaluations";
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
