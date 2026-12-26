# HTTP API

Base path `/api/v1`. Every endpoint except `/health` needs a project API key:

```
Authorization: Bearer llmm_...
```

A key belongs to one project and one environment. Everything sent with it is stored there, and it can read nothing else.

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

Accepts 1 to 500 events. The default body limit is 4 MB.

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

**Tokens and cost.** `inputTokens` includes `cachedInputTokens`. If `costUsd` is sent it is stored as is. Otherwise the server calculates cost from its price table; with no matching price the cost stays empty.

**Response** is `200` when the batch was readable, even if some events were not valid:

```json
{ "accepted": 1, "duplicates": 0, "rejected": [{ "index": 1, "id": "evt-2", "issues": [{ "path": "startedAt", "message": "…" }] }] }
```

Do not resend rejected events unchanged.

## GET /health

No key. `200 {"status":"ok"}` when the database answers, otherwise `503`.
