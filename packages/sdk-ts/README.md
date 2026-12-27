# @llm-monitor/sdk

Sends traces of LLM applications to LLM Monitor. No runtime dependencies. Node 18 or later, ES modules.

The package is not published to npm. Build it in this repository with `pnpm --filter @llm-monitor/sdk build`.

```ts
import { LLMMonitor } from "@llm-monitor/sdk";

const monitor = new LLMMonitor({ apiKey: "llmm_...", baseUrl: "http://localhost:3100" });

await monitor.withTrace({ name: "answer-question", userId: "user-1" }, (trace) =>
  trace.withSpan({ name: "generate", kind: "llm", provider: "openai", model, input: messages }, async (span) => {
    const reply = await callTheModel(messages);
    span.end({ output: reply.text, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens });
    return reply.text;
  }),
);

await monitor.shutdown(); // Before the process ends.
```

`withTrace` and `withSpan` end the run, record an error if the callback throws, and throw it again unchanged. They always return a promise.

## Without callbacks

```ts
const trace = monitor.startTrace({ name: "answer-question", sessionId, tags: ["beta"], metadata: { plan: "pro" } });
const search = trace.startSpan({ name: "search", kind: "retrieval", input: question });
search.startSpan({ name: "embed", kind: "embedding" }).end(); // Nested
search.end({ output: documents });
trace.recordGeneration({ provider, model, input, output, latencyMs, inputTokens, outputTokens }); // A call that is already over
trace.end();
```

| Method | On |
| --- | --- |
| `startTrace`, `withTrace`, `recordGeneration`, `getPrompt`, `flush`, `shutdown`, `enabled`, `stats` | client |
| `startSpan`, `withSpan`, `recordGeneration`, `setMetadata`, `recordError`, `end` | trace, span |
| `recordUsage` | span |

- Span kinds: `llm`, `embedding`, `retrieval`, `tool`, `agent`, `chain`, `other`.
- `inputTokens` **includes** cached tokens. Anthropic reports them separately: add them up first.
- Leave `costUsd` out unless you know the real cost. The server works it out from its price table, or leaves it empty.
- Ids you pass may use letters, digits and `_ - . :`, at most 128. Others are replaced.
- A trace has no error field, so `trace.recordError` keeps the error in its metadata under `error`.

## Prompts

```ts
const prompt = await monitor.getPrompt("support-answer"); // Published version, cached for a minute
if (prompt) {
  const messages = renderPrompt(prompt, { question });
  trace.recordGeneration({ provider: "openai", model, input: messages, output, inputTokens, outputTokens, promptVersionId: prompt.versionId });
}
```

`getPrompt` is the one method besides `flush` and `shutdown` that waits for the server. When the server cannot be reached it returns the last known version, or `null`, so keep a default in your code.

## What it does to your application

- **Nothing without a key.** Without `apiKey` or `LLM_MONITOR_API_KEY` every method works and nothing is sent.
- **It does not throw or wait.** Events are copied and queued in memory, and sent in the background. Copying a large input costs some time in the call; each input or output is cut at 200,000 characters.
- **Retries** with backoff for network errors, 429 (after `Retry-After`) and 5xx. Event ids stay the same, so nothing is counted twice. Other statuses are not retried.
- **Events can be lost.** When the queue is full the oldest are dropped, and after `maxRetries` a batch is given up. `monitor.stats` counts both, and `onWarning` is told once.
- **Exit.** The timer does not keep the process alive. When the event loop runs empty the client sends the rest for up to two seconds. A request that is already on its way can hold the process for up to `requestTimeoutMs`. `process.exit()` and a crash skip that, so call `shutdown()`. In serverless functions call `await monitor.flush()` before returning.

## Privacy

`captureContent: false` never sends `input` and `output`. To mask instead:

```ts
new LLMMonitor({
  redact: (value, field) => (typeof value === "string" ? value.replaceAll(/\d{16}/g, "[card]") : value), // field: input, output, metadata, error
});
```

The hook gets a copy and must be synchronous. If it fails, a placeholder is sent, never the original. Names, tags, user ids and session ids do not pass through it. The server also redacts known secret formats, unless the project turns that off.

## Options

| Option | Default | |
| --- | --- | --- |
| `apiKey` | `LLM_MONITOR_API_KEY` | |
| `baseUrl` | `LLM_MONITOR_BASE_URL`, then `http://localhost:3100` | |
| `enabled` | `true` | |
| `captureContent` | `true` | |
| `redact` | | |
| `flushIntervalMs` | 2000 | Longest wait before sending |
| `maxBatchSize` | 100 | Events in a request, at most 500 |
| `maxBatchBytes` | 3,000,000 | The server accepts 4 MB |
| `maxQueueSize` | 10,000 | Events in memory |
| `maxQueueBytes` | 32,000,000 | |
| `requestTimeoutMs` | 10,000 | |
| `maxRetries` | 8 | About a minute and a half |
| `flushOnExit` | `true` | |
| `onWarning` | `console.warn` | Each kind of problem once, never with the key |

Examples are in [`examples/`](examples): `basic.mjs` and `rag.mjs` simulate the model, `ollama.mjs` calls a real local one.
