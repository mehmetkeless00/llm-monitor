import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as ingestRoute } from "@/app/api/v1/ingest/route";
import { GET as promptRoute } from "@/app/api/v1/prompts/[slug]/route";
import { closeDb, db } from "@/server/db/client";
import { apiKeys, spanPayloads, spans, traces } from "@/server/db/schema";
import { hashToken } from "@/server/lib/crypto";
import { createPrompt, publishVersion } from "@/server/services/prompts";
import { LLMMonitor } from "../../../../packages/sdk-ts/src/index";
import { createTenant } from "./helpers";

/** The SDKs' own tests use a stand-in. Here both talk to the real routes and the real database. */
const server = createServer(async (incoming, outgoing) => {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const url = new URL(incoming.url!, "http://localhost");
  const request = new Request(url, {
    method: incoming.method,
    headers: Object.entries(incoming.headers).map(([name, value]) => [name, String(value)] as [string, string]),
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
  const slug = /^\/api\/v1\/prompts\/(.+)$/.exec(url.pathname)?.[1];
  const response = slug ? await promptRoute(request, { params: Promise.resolve({ slug }) }) : await ingestRoute(request, {});
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(await response.text());
});

let tenant: Awaited<ReturnType<typeof createTenant>>;
let versionId: string;
let url: string;
const token = `llmm_${randomUUID()}`;
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tenant = await createTenant();
  await db().insert(apiKeys).values({ projectId: tenant.project.id, environmentId: tenant.environment.id, name: "k", prefix: "llmm_", keyHash: hashToken(token) });
  const { version } = await createPrompt(tenant.ctx, tenant.project.id, { name: "Greeting", messages: [{ role: "user", content: "Hi {{name}}" }] });
  versionId = (await publishVersion(tenant.ctx, version.id)).id;
});
afterAll(async () => {
  server.close();
  server.closeAllConnections();
  await closeDb();
});

async function check(name: string) {
  const [trace] = await db().select().from(traces).where(and(eq(traces.projectId, tenant.project.id), eq(traces.name, name)));
  expect(trace).toMatchObject({ status: "ok", userId: "u", sessionId: "s", tags: ["a"], metadata: { plan: "pro", done: true } });
  const rows = await db().select().from(spans).where(and(eq(spans.projectId, tenant.project.id), eq(spans.traceId, trace!.id)));
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  expect(Object.keys(byName).sort()).toEqual(["fails", "generate", "rag", "search"]);
  expect(byName.rag).toMatchObject({ kind: "chain", status: "ok", parentSpanId: null });
  expect(byName.search).toMatchObject({ kind: "retrieval", status: "ok", parentSpanId: byName.rag!.id, metadata: { hits: 1 } });
  expect(byName.generate).toMatchObject({
    kind: "llm", status: "ok", parentSpanId: byName.rag!.id, provider: "openai", model: "m", latencyMs: 1200, ttftMs: 200,
    inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, costSource: "provided", promptVersionId: versionId,
  });
  expect(Number(byName.generate!.costUsd)).toBe(0.01);
  expect(byName.fails).toMatchObject({ kind: "tool", status: "error", errorMessage: "boom" });
  const [payload] = await db().select().from(spanPayloads).where(and(eq(spanPayloads.projectId, tenant.project.id), eq(spanPayloads.spanId, byName.generate!.id)));
  expect(payload).toMatchObject({ input: [{ role: "user", content: "Hi Ada" }], output: "Hello" });
}

describe("SDKs against the real server", () => {
  it("TypeScript", async () => {
    const warnings: string[] = [];
    const monitor = new LLMMonitor({ apiKey: token, baseUrl: url, flushOnExit: false, onWarning: (message) => warnings.push(message) });
    const prompt = await monitor.getPrompt("greeting");
    expect(prompt).toMatchObject({ versionId, variables: ["name"] });
    const trace = monitor.startTrace({ name: "ts", userId: "u", sessionId: "s", tags: ["a"], metadata: { plan: "pro" } });
    const rag = trace.startSpan({ name: "rag", kind: "chain" });
    // Once with the start and the end in one event, and once in two requests.
    const search = rag.startSpan({ name: "search", kind: "retrieval", input: "q" });
    await monitor.flush();
    search.end({ output: ["d"], metadata: { hits: 1 } });
    rag.recordGeneration({
      name: "generate", provider: "openai", model: "m", input: [{ role: "user", content: "Hi Ada" }], output: "Hello", latencyMs: 1200, ttftMs: 200,
      inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, costUsd: 0.01, promptVersionId: prompt!.versionId,
    });
    await rag.withSpan({ name: "fails", kind: "tool" }, () => { throw new Error("boom"); }).catch(() => {});
    rag.end();
    trace.end({ metadata: { done: true } });
    expect(await monitor.shutdown()).toBe(true);
    expect(warnings).toEqual([]);
    expect(monitor.stats).toMatchObject({ rejected: 0, dropped: 0 });
    await check("ts");
  });

  it("Python", async () => {
    const script = `
import sys
from llm_monitor import LLMMonitor
monitor = LLMMonitor(on_warning=lambda message: sys.exit(message), flush_on_exit=False)
prompt = monitor.get_prompt("greeting")
messages = prompt.render(name="Ada")
with monitor.start_trace("py", user_id="u", session_id="s", tags=["a"], metadata={"plan": "pro"}) as trace:
    with monitor.start_span("rag", kind="chain"):
        with monitor.start_span("search", kind="retrieval", input="q") as search:
            monitor.flush()
            search.end(output=["d"], metadata={"hits": 1})
        monitor.record_generation("generate", provider="openai", model="m", input=messages, output="Hello", latency_ms=1200, ttft_ms=200,
            input_tokens=10, cached_input_tokens=4, output_tokens=5, cost_usd=0.01, prompt_version_id=prompt.version_id)
        try:
            with monitor.start_span("fails", kind="tool"):
                raise ValueError("boom")
        except ValueError:
            pass
    trace.set_metadata(done=True)
assert monitor.shutdown(), monitor.stats
assert monitor.stats.rejected == monitor.stats.dropped == 0, monitor.stats
`;
    // Asynchronous, because this process also has to answer the script's requests.
    await new Promise<void>((done, fail) => {
      const env = { ...process.env, PYTHONPATH: resolve(import.meta.dirname, "../../../../packages/sdk-python/src"), PYTHONDONTWRITEBYTECODE: "1", LLM_MONITOR_API_KEY: token, LLM_MONITOR_BASE_URL: url };
      execFile("python3", ["-c", script], { env, timeout: 15_000 }, (error, _, stderr) => (error ? fail(new Error(stderr || error.message)) : done()));
    });
    await check("py");
  });
});
