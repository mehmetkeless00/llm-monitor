import { describe, expect, it } from "vitest";
import { cleanJson, truncateJson } from "@/server/domain/payload";
import { deriveTrace, mergeSpan, prepareSpan, prepareTrace, spanBodySchema, traceBodySchema, type SpanState } from "@/server/domain/telemetry";

const policy = { capturePayloads: true, redactionEnabled: true };
const now = new Date("2026-06-01T12:00:00Z");
const start = "2026-06-01T11:00:00.000Z";
const end = "2026-06-01T11:00:02.500Z";
const apply = (...bodies: object[]) =>
  bodies.reduce<SpanState | undefined>(
    (state, body) => mergeSpan(state, prepareSpan(spanBodySchema.parse({ id: "s", traceId: "t", ...body }), policy), now),
    undefined,
  )!;

describe("mergeSpan", () => {
  it("fills the documented defaults", () => {
    expect(apply({})).toMatchObject({ kind: "other", name: "s", status: "running", startedAt: now, latencyMs: null });
    expect(apply({ startedAt: start, endedAt: end })).toMatchObject({ status: "ok", latencyMs: 2500 });
    expect(apply({ startedAt: start, endedAt: end, error: { message: "x" } })).toMatchObject({ status: "error", errorMessage: "x" });
    expect(apply({ endedAt: end })).toMatchObject({ startedAt: new Date(end), latencyMs: 0 });
  });

  it("gives the same span in any order", () => {
    const parts = [
      { status: "running", startedAt: start, name: "call", kind: "llm" },
      { endedAt: end, outputTokens: 5 },
      { error: { type: "Timeout" }, metadata: { a: 1 } },
      { inputTokens: 7, metadata: { b: 2 } },
    ];
    const expected = apply(...parts);
    expect(expected).toMatchObject({ status: "error", latencyMs: 2500, inputTokens: 7, outputTokens: 5, metadata: { a: 1, b: 2 } });
    for (const order of [[3, 2, 1, 0], [1, 0, 3, 2], [2, 3, 0, 1]]) expect(apply(...order.map((i) => parts[i]!))).toEqual(expected);
  });

  it("never goes back to running", () => {
    expect(apply({ status: "ok" }, { status: "running" }).status).toBe("ok");
    expect(apply({ status: "error" }, { endedAt: end }).status).toBe("error");
  });

  it("caps an absurd latency and drops a negative one", () => {
    expect(apply({ startedAt: "1990-01-01T00:00:00Z", endedAt: end }).latencyMs).toBe(2_147_483_647);
    expect(apply({ endedAt: start }, { startedAt: end }).latencyMs).toBeNull();
  });

  it("does not let metadata grow without limit", () => {
    const big = (key: string) => ({ metadata: { [key]: "x".repeat(30_000) } });
    const merged = apply(big("a"), big("b"), big("c"), big("d"), big("e"), big("f"));
    expect(Object.keys(merged.metadata)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("validation", () => {
  const paths = (body: object) => spanBodySchema.safeParse({ id: "s", traceId: "t", ...body }).error?.issues.map((i) => i.path.join("."));
  it.each([
    [{ id: "has space" }, "id"],
    [{ inputTokens: -1 }, "inputTokens"],
    [{ inputTokens: 1.5 }, "inputTokens"],
    [{ inputTokens: 3e9 }, "inputTokens"],
    [{ inputTokens: 1, cachedInputTokens: 2 }, "cachedInputTokens"],
    [{ costUsd: -1 }, "costUsd"],
    [{ startedAt: "2026-06-01 10:00" }, "startedAt"],
    [{ startedAt: "2026-06-01T10:00:00" }, "startedAt"],
    [{ startedAt: new Date(Date.now() + 2 * 3_600_000).toISOString() }, "startedAt"],
    [{ startedAt: end, endedAt: start }, "endedAt"],
    [{ kind: "nope" }, "kind"],
    [{ promptVersionId: "1" }, "promptVersionId"],
  ])("rejects %j", (body, path) => expect(paths(body)).toEqual([path]));
  it("rejects unknown fields", () => expect(paths({ surprise: 1 })).toEqual([""]));
  it("accepts an offset, microseconds and a slightly fast clock", () => {
    expect(paths({ startedAt: "2026-06-01T13:00:00.123456+03:00" })).toBeUndefined();
    expect(paths({ startedAt: new Date(Date.now() + 60_000).toISOString() })).toBeUndefined();
  });
});

describe("preparing", () => {
  it("keeps payloads out when capture is off", () => {
    const body = spanBodySchema.parse({ id: "s", traceId: "t", input: "secret", output: "secret" });
    expect(prepareSpan(body, { ...policy, capturePayloads: false }).payload).toEqual({ redactions: 0 });
  });
  it("masks trace fields and removes repeated tags", () => {
    const body = traceBodySchema.parse({ id: "t", name: "for a@example.com", userId: "a@example.com", tags: ["x", "x"], metadata: { token: "t" } });
    expect(prepareTrace(body, policy)).toMatchObject({
      name: "for [REDACTED:email]",
      userId: "[REDACTED:email]",
      tags: ["x"],
      metadata: { token: "[REDACTED:secret]" },
    });
    expect(prepareTrace(body, { ...policy, redactionEnabled: false }).userId).toBe("a@example.com");
  });
  it("makes strings storable and limits depth", () => {
    expect(cleanJson({ "a\u0000": "x\u0000\ud800" }, 100)).toEqual({ "a\ufffd": "x\ufffd\ufffd" });
    let deep: unknown = 1;
    for (let i = 0; i < 50_000; i++) deep = { deep };
    expect(JSON.stringify(cleanJson(deep, 100))).toContain("[TRUNCATED:depth]");
  });
  it("shortens large values, keeps the structure and says so", () => {
    const messages = [{ role: "system", content: "short" }, { role: "user", content: "é\n".repeat(5_000) }, { role: "user", content: "late" }];
    const cut = truncateJson(messages, 4_000) as typeof messages;
    expect(Buffer.byteLength(JSON.stringify(cut))).toBeLessThanOrEqual(4_000);
    expect(cut[0]).toEqual(messages[0]);
    expect(cut[1]!.content).toMatch(/^é\n.*\[TRUNCATED: \d+ bytes originally\]$/s);
    expect(truncateJson(messages, 100_000)).toBe(messages);
  });
});

describe("deriveTrace", () => {
  const totals = { firstStart: new Date(start), lastEnd: new Date(end), running: 0, failed: 1, roots: 0, failedRoots: 0 };
  const trace = { startedAt: new Date(end) };
  it("follows the root when there is one, otherwise every span", () => {
    expect(deriveTrace(trace, totals)).toEqual({ status: "error", startedAt: new Date(start), latencyMs: 2500 });
    expect(deriveTrace(trace, { ...totals, roots: 1 }).status).toBe("ok");
    expect(deriveTrace(trace, { ...totals, running: 1 })).toMatchObject({ status: "running", latencyMs: null });
  });
  it("keeps an earlier start that was sent", () => {
    const early = new Date("2026-06-01T10:59:59.000Z");
    expect(deriveTrace({ startedAt: early }, totals)).toMatchObject({ startedAt: early, latencyMs: 3500 });
  });
});
