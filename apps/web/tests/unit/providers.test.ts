import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { availableProviders, ProviderError, type LlmProvider } from "@/server/providers";
import { createAnthropic } from "@/server/providers/anthropic";
import { createGemini } from "@/server/providers/gemini";
import { createOllama } from "@/server/providers/ollama";
import { createOpenAi } from "@/server/providers/openai";

const KEY = "sk-secret-key-value";
const PROMPT = "a very private question";
const messages = [
  { role: "system" as const, content: "Be brief." },
  { role: "user" as const, content: PROMPT },
  { role: "assistant" as const, content: "ok" },
  { role: "user" as const, content: "go on" },
];

type Seen = { path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> };
let server: Server;
let baseUrl: string;
let seen: Seen[] = [];
let reply: (request: Seen, response: ServerResponse) => void;
const json = (body: unknown, status = 200) => (_: Seen, response: ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

beforeAll(async () => {
  server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const entry = { path: request.url!, headers: request.headers, body: JSON.parse(text) };
    seen.push(entry);
    reply(entry, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => void (seen = []));

const ollamaReply = { model: "llama3.2:3b", message: { role: "assistant", content: "Hi" }, done: true, done_reason: "stop", prompt_eval_count: 12, eval_count: 3 };

describe("adapters", () => {
  it("speaks Ollama's chat API", async () => {
    reply = json(ollamaReply);
    const result = await createOllama({ baseUrl: `${baseUrl}/` }).complete({ model: "llama3.2:3b", messages, temperature: 0, maxTokens: 50 });
    expect(result).toMatchObject({ text: "Hi", inputTokens: 12, outputTokens: 3, model: "llama3.2:3b" });
    expect(seen[0]).toMatchObject({ path: "/api/chat", body: { model: "llama3.2:3b", stream: false, messages, options: { temperature: 0, num_predict: 50 } } });
  });

  it("speaks Chat Completions to a compatible service, without claiming to be OpenAI", async () => {
    reply = json({ model: "local", choices: [{ finish_reason: "stop", message: { content: "Hi" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
    const provider = createOpenAi({ apiKey: KEY, baseUrl: `${baseUrl}/v1` });
    expect(provider.id).toBe("openai_compatible");
    expect(createOpenAi({ apiKey: KEY }).id).toBe("openai");
    expect(await provider.complete({ model: "local", messages })).toMatchObject({ text: "Hi", inputTokens: 5, outputTokens: 2 });
    expect(seen[0]!.path).toBe("/v1/chat/completions");
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.body).toEqual({ model: "local", messages, max_tokens: 4096 });
  });

  it("speaks Anthropic's Messages API", async () => {
    reply = json({
      model: "claude-opus-5-6",
      content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Hi" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 1, output_tokens: 2 },
    });
    const result = await createAnthropic({ apiKey: KEY, baseUrl }).complete({ model: "claude-opus-5-6", messages, temperature: 0.3, maxTokens: 100 });
    expect(result).toMatchObject({ text: "Hi", inputTokens: 15, outputTokens: 2 });
    expect(seen[0]!.headers).toMatchObject({ "x-api-key": KEY, "anthropic-version": "2026-10-21" });
    expect(seen[0]!.path).toBe("/v1/messages");
    expect(seen[0]!.body).toEqual({ model: "claude-opus-5-6", max_tokens: 100, system: "Be brief.", messages: messages.slice(1) });
  });

  it("speaks Gemini's generateContent", async () => {
    reply = json({
      modelVersion: "gemini-helium",
      candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "plan", thought: true }, { text: "Hi" }] } }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, thoughtsTokenCount: 5 },
    });
    const result = await createGemini({ apiKey: KEY, baseUrl }).complete({ model: "models/gemini-helium", messages, temperature: 0.1 });
    expect(result).toMatchObject({ text: "Hi", inputTokens: 7, outputTokens: 7 });
    expect(seen[0]!.path).toBe("/v1beta/models/gemini-helium:generateContent");
    expect(seen[0]!.path).not.toContain(KEY);
    expect(seen[0]!.headers["x-goog-api-key"]).toBe(KEY);
    expect(seen[0]!.body).toMatchObject({
      systemInstruction: { parts: [{ text: "Be brief." }] },
      contents: [{ role: "user" }, { role: "model" }, { role: "user", parts: [{ text: "go on" }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 4096 },
    });
  });

  it("reports refusals and empty answers as failures", async () => {
    const usage = { input_tokens: 1, output_tokens: 0 };
    const anthropic = createAnthropic({ apiKey: KEY, baseUrl });
    reply = json({ model: "m", content: [], stop_reason: "refusal", usage });
    await expect(anthropic.complete({ model: "m", messages })).rejects.toMatchObject({ kind: "refused" });
    reply = json({ model: "m", content: [], stop_reason: "max_tokens", usage });
    await expect(anthropic.complete({ model: "m", messages })).rejects.toMatchObject({ kind: "invalid_response", message: expect.stringContaining("output tokens") });
    reply = json({ promptFeedback: { blockReason: "SAFETY" } });
    await expect(createGemini({ apiKey: KEY, baseUrl }).complete({ model: "m", messages })).rejects.toMatchObject({ kind: "refused" });
  });
});

describe("failures", () => {
  const all = (timeoutMs?: number): LlmProvider[] => [
    createOllama({ baseUrl, timeoutMs }),
    createOpenAi({ apiKey: KEY, baseUrl, timeoutMs }),
    createAnthropic({ apiKey: KEY, baseUrl, timeoutMs }),
    createGemini({ apiKey: KEY, baseUrl, timeoutMs }),
  ];
  const failure = (provider: LlmProvider, signal?: AbortSignal) =>
    provider.complete({ model: "m", messages, signal }).then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as ProviderError);

  it("never repeats the key or the prompt that a provider quotes back", async () => {
    const quoted = `Incorrect API key provided: ${KEY}. Input: ${PROMPT}`;
    for (const [body, status, kind] of [
      [{ error: { message: quoted, type: quoted, code: "invalid_api_key" } }, 401, "auth"],
      [{ error: quoted }, 404, "not_found"],
      [{ error: { message: quoted, code: quoted } }, 429, "rate_limited"],
      [quoted, 500, "unavailable"],
      [{ unexpected: quoted }, 200, "invalid_response"],
    ] as const) {
      reply = json(body, status);
      for (const provider of all()) {
        const error = await failure(provider);
        expect(error).toBeInstanceOf(ProviderError);
        expect(error.kind).toBe(kind);
        const everything = `${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`;
        expect(everything).not.toContain(KEY);
        expect(everything).not.toContain(PROMPT);
      }
    }
  });

  it("times out, can be cancelled, and does not follow redirects", async () => {
    reply = () => {};
    for (const provider of all(80)) expect((await failure(provider)).kind).toBe("timeout");
    expect((await failure(all()[0]!, AbortSignal.timeout(50))).kind).toBe("cancelled");
    reply = (_, response) => response.writeHead(307, { location: `${baseUrl}/elsewhere` }).end();
    seen = [];
    for (const provider of all()) expect((await failure(provider)).kind).toBe("unavailable");
    expect(seen).toHaveLength(4);
    expect(await failure(createOllama({ baseUrl: "http://127.0.0.1:1" }))).toMatchObject({ kind: "unavailable" });
  });
});

describe("availableProviders", () => {
  const none = { OLLAMA_BASE_URL: undefined, OPENAI_API_KEY: undefined, OPENAI_BASE_URL: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined };
  const every = { ...none, OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: KEY, GEMINI_API_KEY: KEY };
  const ids = (isDemo: boolean, config: typeof none) => availableProviders({ isDemo }, config).map(({ id }) => id);

  it("lists only what is configured", () => {
    expect(ids(false, none)).toEqual([]);
    expect(ids(false, { ...every, OLLAMA_BASE_URL: baseUrl } as never)).toEqual(["ollama", "openai", "anthropic", "google"]);
  });
  it("offers a demo workspace nothing that costs money", async () => {
    expect(ids(true, every as never)).toEqual([]);
    const [ollama, ...rest] = availableProviders({ isDemo: true }, { ...every, OLLAMA_BASE_URL: baseUrl });
    expect(rest).toEqual([]);
    reply = ({ path, body }, response) =>
      json(path === "/api/show" ? (body.model === "disguised" ? { remote_host: "https://ollama.com:443" } : { details: {} }) : ollamaReply)(seen[0]!, response);
    for (const model of ["gpt-oss:120b-cloud", "gemma4:cloud", "disguised"]) {
      await expect(ollama!.complete({ model, messages })).rejects.toMatchObject({ kind: "bad_request" });
    }
    expect(seen.some(({ path }) => path === "/api/chat")).toBe(false);
    await expect(ollama!.complete({ model: "llama3.2:3b", messages })).resolves.toMatchObject({ text: "Hi" });
  });
});
