# HTTP API

Base path `/api/v1`. Every endpoint except `/health` needs a project API key:

```
Authorization: Bearer llmm_...
```

A key belongs to one project and one environment. Everything sent with it is stored there. It can also read the prompts, drafts included, and the datasets of its project. There are no narrower keys, so keep them on servers.

## Errors

```json
{ "error": { "code": "invalid_request", "message": "The request is not valid.", "details": [], "requestId": "…" } }
```

| Status | `code` | Retry? |
| --- | --- | --- |
| 400 | `invalid_request` | No |
| 401 | `unauthenticated` (missing, unknown, revoked or expired key) | No |
| 403 | `forbidden` | No |
| 404 | `not_found` | No |
| 409 | `conflict` | No |
| 413 | `payload_too_large` | No, send smaller batches |
| 415 | `unsupported_media_type` | No |
| 429 | `rate_limited` | Yes, after `Retry-After` seconds |
| 500, 503 | `internal`, `unavailable` | Yes, with backoff |

Every response carries `X-Request-Id`.

## POST /ingest

Accepts 1 to 500 events. The default body limit is 4 MB, and a body may hold at most 400,000 values. By default a key may send 600 requests and 60,000 events per minute.

```json
{
  "events": [
    { "id": "evt-1", "type": "trace", "body": { "id": "trace-1", "name": "answer-question", "startedAt": "2026-01-01T10:00:00.000Z" } },
    { "id": "evt-2", "type": "span", "body": {
        "id": "span-1", "traceId": "trace-1", "kind": "llm", "name": "generate",
        "status": "ok", "provider": "openai", "model": "some-model",
        "startedAt": "2026-01-01T10:00:00.100Z", "endedAt": "2026-01-01T10:00:01.300Z",
        "ttftMs": 240, "inputTokens": 812, "outputTokens": 164,
        "input": [{ "role": "user", "content": "…" }], "output": "…" } }
  ]
}
```

**Event**

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string, 1-128 | Idempotency key. An id already applied in the project is ignored for seven days. |
| `type` | `trace` or `span` | |
| `body` | object | See below. Unknown fields are rejected. |

Ids (`id`, `traceId`, `parentSpanId`) use letters, digits and `_ - . :` and are 1-128 characters long.

**Trace body**: `id` (required), `name`, `status` (`running`, `ok`, `error`), `userId`, `sessionId`, `tags` (up to 20), `metadata`, `startedAt`, `endedAt`.

**Span body**: `id` and `traceId` (required), `parentSpanId`, `kind` (`llm`, `embedding`, `retrieval`, `tool`, `agent`, `chain`, `other`), `name`, `status`, `provider`, `model`, `startedAt`, `endedAt`, `ttftMs`, `inputTokens`, `cachedInputTokens`, `outputTokens`, `costUsd`, `error` (`{ "type", "message" }`), `metadata`, `input`, `output`, `promptVersionId`.

**Updates.** Sending the same trace or span id again merges: a field that is present replaces the stored value, an absent field leaves it alone, `metadata` is merged key by key. A `running` status never replaces `ok` or `error`, so events may arrive in any order. A span whose trace has not arrived creates a placeholder trace.

**Defaults on first sight**: `kind` `other`, `name` the id, `startedAt` the time of receipt. If `endedAt` is present and `status` is not, the status becomes `error` when `error` is present and `ok` otherwise.

**Time.** ISO 8601 with a zone. Stored in UTC. A start time more than one hour in the future, or an end before the start, rejects the event.

**Tokens and cost.** `inputTokens` includes `cachedInputTokens`. If `costUsd` is sent (0 to 10,000) it is stored as is. Otherwise the server calculates cost from its price table; with no matching price the cost stays empty.

**Response** is `200` when the batch was readable, even if some events were not valid:

```json
{ "accepted": 1, "duplicates": 0, "rejected": [{ "index": 1, "id": "evt-2", "issues": [{ "path": "startedAt", "message": "…" }] }] }
```

Do not resend rejected events unchanged.

**Rules worth knowing**

- `null` is rejected everywhere except in `input` and `output`. Leave a field out instead.
- An event for a trace that belongs to another environment is rejected, and so is a span id that already belongs to another trace.
- Inputs and outputs are cut at 256 KB each, metadata at 32 KB per event and error messages at 8,000 characters. Cut values carry a visible marker.
- Secrets and personal data are masked before storage. See [SECURITY.md](SECURITY.md) for what that does and does not catch.

## POST /otlp/v1/traces

OpenTelemetry traces over HTTP in the JSON encoding (`OTEL_EXPORTER_OTLP_PROTOCOL=http/json`), with or without gzip. Protobuf is answered with `415`, and more than 5,000 spans in one request with `413`. Spans that follow the `gen_ai.*` semantic conventions become model calls with tokens and cost; other spans keep their place in the trace. The answer uses the OTLP `partialSuccess` form.

```
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://your-host/api/v1/otlp/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Bearer%20llmm_...
```

## GET /prompts/{slug}

Returns the published version, or any version with `?version=3`.

```json
{ "id": "…", "slug": "grounded-answer", "name": "Grounded answer", "version": 2, "versionId": "…", "status": "published",
  "messages": [{ "role": "system", "content": "Answer {{question}}" }], "variables": ["question"] }
```

Send `versionId` back as `promptVersionId` on a span to connect the call to the prompt.

## GET /datasets/{id}

`?limit=` (default 100, at most 200) and `?offset=`. Returns `{ id, name, description, total, limit, offset, items: [{ id, input, expected, metadata }] }`.

## POST /evaluations

Scores answers you produced yourself. No model is called: evaluators that need one are refused, so a key cannot spend money. At most 30 requests per minute per key, and 15 seconds of scoring per minute for the workspace; after that the answer is 429. An evaluator that takes too long on an answer gives no score for it, and the item counts as errored.

```json
{ "datasetId": "…", "name": "Release 1.4", "provider": "openai", "model": "some-model", "passThreshold": 0.7,
  "evaluators": [{ "type": "contains", "weight": 1, "params": { "ignoreCase": true } }],
  "outputs": [{ "itemId": "…", "output": "…" }] }
```

Returns `201` with the run summary and `results` per item. An item without an answer counts as errored, not as failed.

## GET /health

No key. `200 {"status":"ok"}` when the database answers, otherwise `503`.
