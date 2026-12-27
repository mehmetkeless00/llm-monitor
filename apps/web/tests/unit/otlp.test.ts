import { describe, expect, it } from "vitest";
import { otlpToEvents } from "@/server/domain/otlp";
import { spanBodySchema, traceBodySchema } from "@/server/domain/telemetry";

const TRACE = "5B8EFFF798038103D269B633813FC60C";
const text = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const int = (key: string, intValue: string | number) => ({ key, value: { intValue } });
const request = (...spans: object[]) => ({
  resourceSpans: [
    { resource: { attributes: [text("service.name", "shop")] }, scopeSpans: [{ scope: { name: "my.lib" }, spans }] },
  ],
});
const base = {
  traceId: TRACE,
  spanId: "EEE19B7EC3C1B174",
  parentSpanId: "",
  name: "chat gpt",
  startTimeUnixNano: "1767261600000000000",
  endTimeUnixNano: 1767261601250000000,
  status: {},
};
const read = (span: object) => {
  const { events } = otlpToEvents(request({ ...base, ...span }));
  const find = (type: string) => events.find((event) => event.type === type)?.body as Record<string, unknown> | undefined;
  spanBodySchema.parse(find("span"));
  if (find("trace")) traceBodySchema.parse(find("trace"));
  return { span: find("span")!, trace: find("trace"), events };
};

describe("otlpToEvents", () => {
  it("maps a model call with the current attribute names", () => {
    const { span, trace } = read({
      attributes: [
        text("gen_ai.operation.name", "chat"),
        text("gen_ai.provider.name", "gcp.gemini"),
        text("gen_ai.request.model", "m"),
        text("gen_ai.response.model", "m-001"),
        int("gen_ai.usage.input_tokens", "100"),
        int("gen_ai.usage.output_tokens", 20),
        int("gen_ai.usage.cache_read.input_tokens", "40"),
        { key: "gen_ai.response.time_to_first_chunk", value: { doubleValue: 0.25 } },
        text("gen_ai.input.messages", '[{"role":"user","parts":[{"type":"text","content":"hi"}]}]'),
        text("gen_ai.system_instructions", '[{"type":"text","content":"be kind"}]'),
        text("gen_ai.output.messages", '[{"role":"assistant","parts":[]}]'),
        text("gen_ai.conversation.id", "conv"),
      ],
    });
    expect(span).toMatchObject({
      id: "eee19b7ec3c1b174",
      traceId: TRACE.toLowerCase(),
      kind: "llm",
      status: "ok",
      provider: "google",
      model: "m-001",
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: 20,
      ttftMs: 250,
      startedAt: "2026-01-01T10:00:00.000Z",
      endedAt: "2026-01-01T10:00:01.250Z",
      input: [{ role: "system", parts: [{ content: "be kind" }] }, { role: "user" }],
      output: [{ role: "assistant" }],
      metadata: { "resource.service.name": "shop", "otel.scope.name": "my.lib", "gen_ai.request.model": "m" },
    });
    expect(span.metadata).not.toHaveProperty("gen_ai.input.messages");
    expect(trace).toMatchObject({ name: "chat gpt", status: "ok", sessionId: "conv" });
  });

  it("maps the older names, indexed messages and a library that leaves cached tokens out", () => {
    const { span } = read({
      parentSpanId: "00000000000000ff",
      attributes: [
        text("gen_ai.system", "OpenAI"),
        text("gen_ai.request.model", "gpt"),
        int("gen_ai.usage.prompt_tokens", 10),
        int("gen_ai.usage.completion_tokens", 2),
        int("gen_ai.usage.cache_read.input_tokens", 90),
        text("gen_ai.prompt.1.content", "second"),
        text("gen_ai.prompt.0.role", "user"),
        text("gen_ai.prompt.0.content", "first"),
        text("gen_ai.completion", "done"),
      ],
    });
    expect(span).toMatchObject({
      kind: "llm",
      provider: "openai",
      inputTokens: 100,
      cachedInputTokens: 90,
      outputTokens: 2,
      parentSpanId: "00000000000000ff",
      input: [{ role: "user", content: "first" }, { content: "second" }],
      output: "done",
    });
  });

  it("reads failures and exception events", () => {
    const { span, trace } = read({
      status: { code: 2 },
      events: [{ name: "exception", attributes: [text("exception.type", "Timeout"), text("exception.message", "slow")] }],
    });
    expect(span).toMatchObject({ kind: "other", status: "error", error: { type: "Timeout", message: "slow" } });
    expect(trace).toMatchObject({ status: "error" });
  });

  it("gives a child span no say over the trace", () => {
    expect(read({ parentSpanId: "00000000000000ff" }).trace).toBeUndefined();
  });

  it("derives stable event ids that change with the content", () => {
    const ids = (span: object) => read(span).events.map((event) => event.id);
    expect(ids({})).toEqual(ids({}));
    expect(ids({})).not.toEqual(ids({ name: "other" }));
    expect(Math.max(...ids({}).map((id) => id.length))).toBeLessThanOrEqual(128);
  });

  it("counts unreadable spans and survives nonsense", () => {
    const result = otlpToEvents(request({ ...base, traceId: "xyz" }, { ...base, spanId: "0000000000000000" }, base));
    expect(result).toMatchObject({ spanCount: 3, rejected: 2, problem: expect.stringContaining("traceId") });
    for (const junk of [null, [], "x", { resourceSpans: 5 }, { resourceSpans: [null, { scopeSpans: [{ spans: [null, 4] }] }] }]) {
      expect(otlpToEvents(junk).events).toEqual([]);
    }
  });
});

it("parses JSON text only up to a total per request, and keeps the rest as text", () => {
  const text = `[${"{},".repeat(150_000)}{}]`;
  const spans = [1, 2, 3].map((n) => ({
    traceId: "0af7651916cd43dd8448eb211c80319c", spanId: `00000000000000a${n}`, name: "s", startTimeUnixNano: "1767225600000000000", endTimeUnixNano: "1767225601000000000",
    attributes: [{ key: "gen_ai.input.messages", value: { stringValue: n === 3 ? '[{"role":"user"}]' : text } }],
  }));
  const { events } = otlpToEvents({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
  const inputs = events.filter(({ type }) => type === "span").map(({ body }) => (body as { input: unknown }).input);
  expect(inputs.map((input) => typeof input)).toEqual(["object", "string", "object"]);
});
