# SDK guide

Two SDKs with the same model and the same guarantees. The full method and option tables are next to the code: [TypeScript](../packages/sdk-ts/README.md), [Python](../packages/sdk-python/README.md).

## Model

- A **trace** is one operation a user would recognise: a question answered, a document summarised.
- A **span** is one step in it. Spans nest. A model call is a span of kind `llm` or `embedding`; only those count in the dashboard.
- **Events** carry them to the server. Each has an id that stays the same on a retry, so nothing is counted twice.

## Set up

| Variable | Meaning |
| --- | --- |
| `LLM_MONITOR_API_KEY` | Key from **API keys**. Without it the SDK does nothing, which suits tests. |
| `LLM_MONITOR_BASE_URL` | Address of your instance. Default `http://localhost:3100`. |

Create one client per process and reuse it.

## Record a call that already happened

```ts
monitor.recordGeneration({ name: "classify", provider: "anthropic", model, input, output, latencyMs, inputTokens, outputTokens });
```

```python
monitor.record_generation(name="classify", provider="anthropic", model=model, input=input, output=output,
                          latency_ms=latency, input_tokens=n_in, output_tokens=n_out)
```

## Get tokens right

`inputTokens` is the full input, including the cached part; `cachedInputTokens` says how much of it was cached.

| Provider | `inputTokens` | `cachedInputTokens` |
| --- | --- | --- |
| OpenAI | the reported input or prompt tokens | the reported cached tokens |
| Anthropic | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` | `cache_read_input_tokens` |
| Ollama | `prompt_eval_count` | leave out |

Use the provider names of the price list (`openai`, `anthropic`, `google`) and the model id exactly as the provider spells it. Anything else is stored too, but stays unpriced until you add a price under **Settings**.

## What can go wrong, and what then

| Situation | Result |
| --- | --- |
| Server down or slow | Your code is not delayed. Events wait in memory and are retried with backoff. |
| Down for longer than the retries, or queue full | Events are dropped and counted in `stats`; one warning is written. |
| Key wrong or revoked | One warning, no retry. |
| Process ends | A short final send is attempted. Call `shutdown()` to be sure, or `flush()` at the end of a serverless function. |

## Privacy

Three independent layers: `captureContent: false` (or `capture_content=False`) in the SDK, a `redact` hook in the SDK, and masking on the server. The hook runs in your process, so it is the right place for rules that only you know. Details and limits are in [SECURITY.md](SECURITY.md).

## Without an SDK

Send JSON to [`POST /api/v1/ingest`](API.md), or point an OpenTelemetry exporter with the `http/json` protocol at `/api/v1/otlp/v1/traces`.

## Examples

| File | Shows | Model |
| --- | --- | --- |
| `examples/basic` | One trace, one call | Simulated |
| `examples/rag` | Nested retrieval pipeline | Simulated |
| `examples/ollama` | A real call to a local model | Real, needs Ollama |
