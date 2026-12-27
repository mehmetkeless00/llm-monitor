import { execFile } from "node:child_process";
import { inspect, promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LLMMonitor, renderPrompt, type LLMMonitorOptions } from "../src/index.js";
import { toJson } from "../src/json.js";
import { parseRetryAfter } from "../src/transport.js";
import { fakeServer } from "./server.js";

const KEY = "llmm_test_key_that_must_never_be_logged";
const open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const item of open.splice(0).reverse()) await item.close();
});

async function setup(options: LLMMonitorOptions = {}, reply?: Parameters<typeof fakeServer>[0]) {
  const server = await fakeServer(reply);
  const warnings: string[] = [];
  const monitor = new LLMMonitor({
    apiKey: KEY, baseUrl: `${server.url}/`, flushIntervalMs: 60_000, flushOnExit: false, onWarning: (message) => warnings.push(message), ...options,
  });
  open.push(server, { close: () => monitor.shutdown(0) });
  return { server, monitor, warnings };
}

describe("recording", () => {
  it("sends nested spans in the documented format", async () => {
    const { server, monitor } = await setup();
    const trace = monitor.startTrace({ name: "answer", userId: "u", sessionId: "s", tags: ["a", "b"], metadata: { plan: "pro" } });
    const outer = trace.startSpan({ name: "rag", kind: "chain" });
    const inner = outer.startSpan({ name: "search", kind: "retrieval", input: "q" });
    inner.setMetadata({ top: 3 });
    inner.end({ output: ["d1"], metadata: { hits: 1 } });
    outer.recordGeneration({
      name: "generate", provider: "openai", model: "m", input: [{ role: "user", content: "q" }], output: "a", latencyMs: 1200, ttftMs: 200,
      inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, costUsd: 0.01, promptVersionId: "0b0f7c0e-3b0a-4a53-9d5c-1d8a2f6f3f10",
    });
    outer.end();
    trace.setMetadata({ done: true });
    trace.end();
    expect(await monitor.flush()).toBe(true);

    const { events, headers, url } = server.requests[0]!;
    expect(url).toBe("/api/v1/ingest");
    expect(headers).toMatchObject({ authorization: `Bearer ${KEY}`, "content-type": "application/json" });
    // Start and end met in the queue, so each run is one event.
    expect(events).toHaveLength(4);
    const rows = server.merged();
    expect(rows["trace:answer"]).toEqual({
      id: trace.id, name: "answer", status: "ok", userId: "u", sessionId: "s", tags: ["a", "b"], metadata: { plan: "pro", done: true },
      startedAt: expect.stringMatching(/Z$/), endedAt: expect.stringMatching(/Z$/),
    });
    expect(rows["span:rag"]).toEqual({ id: outer.id, traceId: trace.id, name: "rag", kind: "chain", status: "ok", startedAt: expect.any(String), endedAt: expect.any(String) });
    expect(rows["span:search"]).toMatchObject({ parentSpanId: outer.id, input: "q", output: ["d1"], metadata: { top: 3, hits: 1 } });
    const call = rows["span:generate"]!;
    expect(call).toMatchObject({ parentSpanId: outer.id, kind: "llm", inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, costUsd: 0.01, ttftMs: 200 });
    expect(Date.parse(call.endedAt) - Date.parse(call.startedAt)).toBe(1200);
    expect(monitor.stats).toEqual({ queued: 0, sent: 4, dropped: 0, rejected: 0 });
  });

  it("updates a span that was already sent, with a new event id", async () => {
    const { server, monitor } = await setup();
    const trace = monitor.startTrace({ name: "t" });
    const span = trace.startSpan({ name: "s", model: "asked", input: "in" });
    await monitor.flush();
    span.recordUsage({ inputTokens: 3 });
    span.end({ model: "answered", output: "out" });
    span.end({ output: "ignored" });
    await monitor.flush();
    const [first, second] = [server.requests[0]!.events[1]!, server.requests[1]!.events[0]!];
    expect(first.body).toMatchObject({ id: span.id, status: "running", input: "in" });
    expect(second.id).not.toBe(first.id);
    expect(second.body).toMatchObject({ id: span.id, traceId: trace.id, name: "s", model: "answered", inputTokens: 3, output: "out", status: "ok" });
    expect(second.body).not.toHaveProperty("input");
  });

  it("records one call as its own trace", async () => {
    const { server, monitor } = await setup();
    monitor.recordGeneration({ model: "m", latencyMs: 500, error: new RangeError("too long") });
    await monitor.flush();
    const { "trace:m": trace, "span:m": span } = server.merged();
    expect(span).toMatchObject({ kind: "llm", status: "error", traceId: trace!.id, error: { type: "RangeError", message: "too long" } });
    expect(trace).toMatchObject({ status: "error", startedAt: span!.startedAt, endedAt: span!.endedAt });
  });

  it("ends and rethrows when the callback fails", async () => {
    const { server, monitor } = await setup();
    const failure = new TypeError("boom");
    const run = monitor.withTrace({ name: "t" }, (trace) => trace.withSpan({ name: "s" }, () => { throw failure; }));
    await expect(run).rejects.toBe(failure);
    expect(await monitor.withTrace({ name: "fine" }, async (trace) => trace.withSpan({ name: "inner" }, () => 42))).toBe(42);
    await monitor.flush();
    const rows = server.merged();
    expect(rows["span:s"]).toMatchObject({ status: "error", error: { type: "TypeError", message: "boom" }, endedAt: expect.any(String) });
    expect(rows["trace:t"]).toMatchObject({ status: "error", metadata: { error: { type: "TypeError", message: "boom" } } });
    expect(rows["trace:fine"]).toMatchObject({ status: "ok" });
  });

  it("sends what is left when the process ends by itself, and does not hold it up", async () => {
    const run = async (url: string) => {
      const script = `import { LLMMonitor } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
        new LLMMonitor({ apiKey: "k", baseUrl: ${JSON.stringify(url)}, flushIntervalMs: 60000 }).startTrace({ name: "last words" }).end();`;
      const started = performance.now();
      // Node cannot map the .js specifiers of the sources to .ts by itself, so a small hook does.
      const hook = `data:text/javascript,import{registerHooks}from"node:module";registerHooks({resolve:(s,c,n)=>n(s.startsWith("./")?s.replace(/js$/,"ts"):s,c)})`;
      await promisify(execFile)(process.execPath, ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", "--import", hook, "--input-type=module", "-e", script], { timeout: 15_000 });
      return performance.now() - started;
    };
    const { server } = await setup();
    await run(server.url);
    expect(server.merged()).toHaveProperty(["trace:last words"]);
    const { server: hanging } = await setup({}, () => "hang");
    expect(await run(hanging.url)).toBeLessThan(5_000);
  }, 20_000);

  it("leaves out what the server would refuse", async () => {
    const { server, monitor, warnings } = await setup();
    const trace = monitor.startTrace({ id: "not ok!", name: "x".repeat(600), tags: Array(30).fill("t"), startedAt: "nonsense" });
    const span = trace.startSpan({ name: "s", kind: "wrong" as never, promptVersionId: "7", startedAt: new Date("2026-01-02T00:00:00Z") });
    span.recordUsage({ cachedInputTokens: 9, outputTokens: 1.5, costUsd: Number.NaN, ttftMs: -1 });
    span.end({ inputTokens: 5, endedAt: new Date("2026-01-01T00:00:00Z") });
    await monitor.flush();
    expect(trace.id).toMatch(/^[\w-]{36}$/);
    const { [`trace:${"x".repeat(500)}`]: sent, "span:s": row } = server.merged();
    expect(sent!.tags).toHaveLength(20);
    expect(row).toEqual({ id: span.id, traceId: trace.id, name: "s", status: "ok", inputTokens: 5, cachedInputTokens: 9, startedAt: "2026-01-02T00:00:00.000Z", endedAt: "2026-01-02T00:00:00.000Z" });
    expect(warnings.some((text) => text.includes("id was replaced"))).toBe(true);
  });
});

describe("privacy", () => {
  it("can leave content out", async () => {
    const { server, monitor } = await setup({ captureContent: false });
    monitor.recordGeneration({ model: "m", input: "secret in", output: "secret out", inputTokens: 1 });
    await monitor.flush();
    expect(JSON.stringify(server.requests[0]!.events)).not.toContain("secret");
    expect(server.merged()["span:m"]).toMatchObject({ inputTokens: 1 });
  });

  it("runs the redact hook on a copy, and sends a placeholder when it fails", async () => {
    const input = { text: "card 4242" };
    const redact = vi.fn((value: unknown, field: string) => {
      if (field === "output") throw new Error("bug");
      if (field === "metadata") return Promise.resolve(value);
      if (typeof value === "string") return value.replace("4242", "****");
      (value as { text: string }).text = "masked";
      return value;
    });
    const { server, monitor, warnings } = await setup({ redact });
    const span = monitor.startTrace({ name: "t" }).startSpan({ name: "s", input });
    span.recordError(new Error("failed for 4242"));
    span.end({ output: "secret", metadata: { card: "4242" } });
    await monitor.flush();
    expect(input.text).toBe("card 4242");
    expect(server.merged()["span:s"]).toMatchObject({
      input: { text: "masked" }, output: "[REDACTION FAILED]", metadata: { redacted: "[REDACTION FAILED]" }, error: { message: "failed for ****" },
    });
    expect(warnings).toHaveLength(1);
  });

  it("never shows the key", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { monitor } = await setup({ onWarning: undefined, maxRetries: 0 }, () => ({ status: 401, body: { error: { message: KEY } } }));
    monitor.startTrace();
    await monitor.flush();
    const bad = new LLMMonitor({ apiKey: `${KEY}\n${KEY}`, baseUrl: "http://127.0.0.1:1" });
    expect(bad.enabled).toBe(false);
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
    expect(inspect(monitor, { depth: 10, showHidden: true }) + JSON.stringify(monitor) + inspect(monitor.startTrace(), { depth: 10 })).not.toContain(KEY);
    log.mockRestore();
  });
});

describe("values that JSON cannot hold", () => {
  it("copies anything without throwing", () => {
    const cycle: Record<string, unknown> = { n: 1 };
    cycle.self = cycle;
    const shared = { a: 1 };
    const hostile = { get bad() { throw new Error("no"); }, ok: 1 };
    const broken = new Proxy({}, { ownKeys() { throw new Error("no"); } });
    expect(toJson({ cycle, twice: [shared, shared], big: 10n, f: function named() {}, s: Symbol("x"), nan: NaN, u: undefined, hostile, broken }, 1e5)).toEqual({
      cycle: { n: 1, self: "[circular]" }, twice: [{ a: 1 }, { a: 1 }], big: "10", f: "[function named]", s: "Symbol(x)", nan: "NaN",
      hostile: { bad: "[unreadable]", ok: 1 }, broken: "[unreadable]",
    });
    expect(toJson([new Date(0), new Date(NaN), new Map([["k", 1]]), new Set([1]), new Uint8Array(3), new Error("e")], 1e5)).toEqual([
      "1970-01-01T00:00:00.000Z", null, { k: 1 }, [1], "[binary: 3 bytes]", { name: "Error", message: "e" },
    ]);
    let deep: unknown = 1;
    for (let i = 0; i < 50_000; i++) deep = [deep];
    expect(JSON.stringify(toJson(deep, 1e5))).toContain("TRUNCATED:depth");
  });

  it("stops at its size limit", () => {
    expect(JSON.stringify(toJson(Array.from({ length: 1e6 }, (_, i) => `item ${i}`), 10_000)).length).toBeLessThan(20_000);
    expect(toJson("word ".repeat(10_000), 100)).toMatch(/^word [\w ]+…\[TRUNCATED: 50000 characters originally\]$/);
  });
});

describe("batches", () => {
  it("splits by count and sends full batches without a flush", async () => {
    const { server, monitor } = await setup({ maxBatchSize: 10 });
    for (let i = 0; i < 25; i++) monitor.startTrace({ name: `t${i}` });
    await expect.poll(() => server.requests.length).toBe(3);
    expect(server.requests.map(({ events }) => events.length)).toEqual([10, 10, 5]);
    expect(new Set(server.requests.flatMap(({ events }) => events.map(({ id }) => id))).size).toBe(25);
  });

  it("splits by bytes", async () => {
    const { server, monitor } = await setup({ maxBatchBytes: 50_000 });
    const trace = monitor.startTrace({ name: "t" });
    for (let i = 0; i < 10; i++) trace.startSpan({ name: `s${i}`, input: "ü".repeat(10_000) }).end();
    await monitor.flush();
    expect(server.requests.length).toBeGreaterThan(4);
    for (const { bytes } of server.requests) expect(bytes).toBeLessThanOrEqual(50_000);
    expect(monitor.stats).toMatchObject({ sent: 11, dropped: 0 });
  });

  it("sends after the interval", async () => {
    const { server, monitor } = await setup({ flushIntervalMs: 30 });
    monitor.startTrace();
    await expect.poll(() => server.requests.length).toBe(1);
  });

  it("halves a batch the server finds too large", async () => {
    const { server, monitor } = await setup({}, (_, events) => (events.length > 2 ? { status: 413 } : undefined));
    for (let i = 0; i < 7; i++) monitor.startTrace();
    expect(await monitor.flush()).toBe(true);
    expect(monitor.stats).toMatchObject({ sent: 7, dropped: 0 });
    expect(server.requests.filter(({ events }) => events.length <= 2).flatMap(({ events }) => events)).toHaveLength(7);
  });
});

describe("delivery", () => {
  it.each([["500", { status: 500 }], ["503", { status: 503 }], ["a broken connection", "reset"]] as const)("retries after %s with the same ids", async (_, failure) => {
    const { server, monitor, warnings } = await setup({}, (call) => (call < 2 ? failure : undefined));
    monitor.startTrace({ name: "t" }).startSpan({ name: "s" }).end();
    expect(await monitor.flush(10_000)).toBe(true);
    expect(server.requests).toHaveLength(3);
    const bodies = server.requests.map(({ events }) => JSON.stringify(events));
    expect(new Set(bodies).size).toBe(1);
    expect(monitor.stats).toEqual({ queued: 0, sent: 2, dropped: 0, rejected: 0 });
    expect(warnings).toHaveLength(1);
  });

  it("waits as long as Retry-After says, also during a flush", async () => {
    const { server, monitor } = await setup({}, (call) => (call === 0 ? { status: 429, headers: { "retry-after": "1" } } : undefined));
    monitor.startTrace();
    expect(await monitor.flush(5_000)).toBe(true);
    expect(server.requests[1]!.at - server.requests[0]!.at).toBeGreaterThanOrEqual(990);
    expect(parseRetryAfter("99999")).toBe(300_000);
    expect(parseRetryAfter("soon")).toBeUndefined();
  });

  it.each([400, 401, 403, 404, 415, 302])("does not retry status %i", async (status) => {
    const { server, monitor, warnings } = await setup({}, () => ({ status, headers: { location: "/elsewhere" } }));
    monitor.startTrace();
    expect(await monitor.flush()).toBe(false);
    monitor.startTrace();
    await monitor.flush();
    expect(server.requests).toHaveLength(2);
    expect(monitor.stats).toMatchObject({ dropped: 2, queued: 0 });
    expect(warnings).toHaveLength(1);
  });

  it("gives up a request after its time limit and tries again", async () => {
    const { server, monitor } = await setup({ requestTimeoutMs: 100 }, (call) => (call === 0 ? "hang" : undefined));
    monitor.startTrace();
    expect(await monitor.flush()).toBe(true);
    expect(server.requests).toHaveLength(2);
  });

  it("stops retrying at the limit", async () => {
    const { server, monitor } = await setup({ maxRetries: 1 }, () => ({ status: 500 }));
    monitor.startTrace();
    expect(await monitor.flush()).toBe(false);
    expect(server.requests).toHaveLength(2);
    expect(monitor.stats).toMatchObject({ dropped: 1, queued: 0 });
  });

  it("reports events the server rejects", async () => {
    const { monitor, warnings } = await setup({}, () => ({ body: { accepted: 1, duplicates: 0, rejected: [{ index: 0, id: "x", issues: [{ path: "startedAt", message: "Bad." }] }] } }));
    monitor.startTrace();
    monitor.startTrace();
    await monitor.flush();
    expect(monitor.stats).toMatchObject({ sent: 1, rejected: 1 });
    expect(warnings).toEqual(["The server rejected an event. startedAt: Bad."]);
  });

  it("drops the oldest events when the queue is full, and warns once", async () => {
    const { server, monitor, warnings } = await setup({ maxQueueSize: 5 });
    for (let i = 0; i < 12; i++) monitor.startTrace({ name: `t${i}` });
    expect(monitor.stats).toMatchObject({ queued: 5, dropped: 7 });
    await monitor.flush();
    expect(server.requests[0]!.events.map(({ body }) => body.name)).toEqual(["t7", "t8", "t9", "t10", "t11"]);
    expect(warnings).toHaveLength(1);
  });

  it("limits the queue by bytes", async () => {
    const { monitor } = await setup({ maxQueueBytes: 100_000 });
    const trace = monitor.startTrace();
    for (let i = 0; i < 50; i++) trace.startSpan({ input: "x".repeat(10_000) });
    expect(monitor.stats.queued).toBeLessThan(12);
    expect(monitor.stats.dropped).toBeGreaterThan(38);
  });
});

describe("the host application", () => {
  it("is not affected by a server that is down", async () => {
    const { server, monitor } = await setup();
    await server.close();
    const started = performance.now();
    for (let i = 0; i < 1_000; i++) monitor.startTrace({ name: "t" }).startSpan({ name: "s", input: "hello" }).end({ output: "x" });
    expect(performance.now() - started).toBeLessThan(1_000);
    const flushed = performance.now();
    expect(await monitor.flush(200)).toBe(false);
    expect(performance.now() - flushed).toBeLessThan(600);
    expect(await monitor.shutdown(100)).toBe(false);
    expect(monitor.stats).toMatchObject({ queued: 0, dropped: 2_000 });
  });

  it("gets its flush back at the deadline while a request hangs", async () => {
    const { monitor } = await setup({}, () => "hang");
    monitor.startTrace();
    const started = performance.now();
    expect(await monitor.flush(150)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("can flush while new events keep arriving", async () => {
    const { monitor } = await setup({ maxBatchSize: 5 });
    monitor.startTrace();
    const timer = setInterval(() => monitor.startTrace(), 1);
    expect(await monitor.flush(3_000)).toBe(true);
    clearInterval(timer);
  });

  it("can do anything after shutdown", async () => {
    const { server, monitor } = await setup();
    const trace = monitor.startTrace();
    expect(await monitor.shutdown()).toBe(true);
    trace.startSpan().end();
    trace.end();
    expect(await monitor.flush()).toBe(true);
    expect(await monitor.shutdown()).toBe(true);
    expect(server.requests).toHaveLength(1);
  });

  it("runs silently without a key", async () => {
    vi.stubEnv("LLM_MONITOR_API_KEY", "");
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const monitor = new LLMMonitor();
    expect(monitor.enabled).toBe(false);
    expect(await monitor.withTrace({ name: "t" }, (trace) => trace.withSpan({}, (span) => span.id.length))).toBe(36);
    monitor.recordGeneration({ model: "m" });
    expect(await monitor.getPrompt("x")).toBeNull();
    expect(await monitor.shutdown()).toBe(true);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("survives nonsense arguments", async () => {
    const { monitor } = await setup({ onWarning: () => { throw new Error("logger is broken"); } });
    const hostile = new Proxy({}, { get() { throw new Error("no"); }, ownKeys() { throw new Error("no"); } }) as never;
    for (const bad of [null, undefined, 5, "x", hostile] as never[]) {
      const trace = monitor.startTrace(bad);
      const span = trace.startSpan(bad);
      span.setMetadata(bad); span.recordUsage(bad); span.recordError(bad); trace.recordGeneration(bad); monitor.recordGeneration(bad, bad);
      span.end(bad); trace.setMetadata(bad); trace.recordError(bad); trace.end(bad);
    }
    expect(await monitor.flush()).toBe(true);
    expect(() => new LLMMonitor(null as never)).not.toThrow();
  });

  it("reads its settings from the environment", async () => {
    const { server } = await setup();
    vi.stubEnv("LLM_MONITOR_API_KEY", KEY);
    vi.stubEnv("LLM_MONITOR_BASE_URL", server.url);
    const monitor = new LLMMonitor({ flushOnExit: false });
    monitor.startTrace();
    expect(await monitor.shutdown()).toBe(true);
    expect(server.requests[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("prompts", () => {
  const prompt = { id: "p", slug: "a b", name: "n", version: 2, versionId: "v", status: "published", messages: [{ role: "user" as const, content: "Hi {{ name }}, {{other}} {{ n }}" }], variables: ["name"] };

  it("loads, caches and falls back to the last known version", async () => {
    let down = false;
    const { server, monitor, warnings } = await setup({}, () => (down ? { status: 503 } : { body: prompt }));
    expect(await monitor.getPrompt("a b", { cacheTtlMs: 0 })).toEqual(prompt);
    expect(server.requests[0]!.url).toBe("/api/v1/prompts/a%20b");
    down = true;
    expect(await monitor.getPrompt("a b")).toEqual(prompt);
    expect(await monitor.getPrompt("a b")).toEqual(prompt);
    expect(server.requests).toHaveLength(2);
    expect(await monitor.getPrompt("other", { version: 3 })).toBeNull();
    expect(server.requests[2]!.url).toBe("/api/v1/prompts/other?version=3");
    expect(warnings).toHaveLength(1);
  });

  it("fills in variables once", () => {
    expect(renderPrompt(prompt, { name: "{{ n }}", n: 5 })[0]!.content).toBe("Hi {{ n }}, {{other}} 5");
  });
});
