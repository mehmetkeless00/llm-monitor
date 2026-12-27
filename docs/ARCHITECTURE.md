# Architecture

## Shape

A modular monolith with one stateful dependency.

| Process | What it does |
| --- | --- |
| App (`apps/web`, Next.js) | Interface, server actions, `/api/v1` |
| Worker (`apps/web/src/worker`) | Alerts every minute, retention every hour, queued evaluation runs every few seconds, price catalogue daily |
| PostgreSQL 15+ | All data, the evaluation queue, rate-limit counters and job locks |

The app keeps no state in memory between requests, so several instances can run side by side. Several workers can too: each job and each evaluation run is guarded by a PostgreSQL advisory lock.

## Layers

```
app/            pages and route handlers: parse, authenticate, call a service, render
server/actions  server actions: the same for changes made in the browser
server/large-forms.ts  the same for forms above 128 KB, called through /api/app
server/services rules and SQL; every function checks access itself
server/domain   pure functions: cost, redaction, evaluators, span tree, OTLP mapping
server/providers adapters that call a model; used only when configured
server/db       schema, client; migrations in apps/web/drizzle
components/     presentation; data arrives as props (enforced by an ESLint rule)
```

## Tenancy

`organization → project → environment`. Traces, spans and payloads have `project_id` as the first column of their primary key, because clients choose trace ids and two tenants may choose the same one.

There are two kinds of caller:

- `AuthContext`: a person in one organization. Role and membership are read on every request, so removing someone takes effect at once.
- `ApiKeyContext`: a program, bound to one project and one environment.

A service that receives an id proves that it belongs to the caller before using it. A record of another tenant is reported as missing. Isolation is enforced in the application, not with PostgreSQL row-level security; the integration tests call each service across tenants.

## Ingestion

1. The API key is looked up by its HMAC. The limit for that key is counted.
2. The body is read up to a byte limit, then each event is validated by itself. One bad event does not fail the batch.
3. Inputs, outputs, metadata, errors and names are masked. If the project stores no payloads, inputs and outputs are dropped here. Masking runs before anything is stored; it works with patterns and cannot find everything ([SECURITY.md](SECURITY.md#redaction)).
4. One transaction: claim the event ids, lock the traces in a fixed order, merge spans, calculate cost, save, recompute the trace totals.

Because the event id is claimed in the same transaction as the data, a failed batch can be sent again and a repeated one changes nothing. Merging makes the order of events irrelevant.

## Metrics

Definitions are in [MASTER_PLAN.md](MASTER_PLAN.md#5-core-definitions). Every number is computed by SQL over `spans` when a page is opened. A partial index on `(project_id, started_at, provider, model)` covers model calls only, and payloads live in their own table so that analytics never read prompt text. Measurements are in [TEST_REPORT.md](TEST_REPORT.md).

## Cost

`model_prices` holds dated prices per million tokens. Rows are never edited; a change is a new row with a later `effective_from`. An organization's own price wins over the catalogue, an exact name over a prefix, and the latest price that was valid when the call started is used. Arithmetic is exact decimal. The catalogue (`apps/web/config/pricing.json`) names a source for each price and covers standard-tier text prices only: long-context, batch, regional and cache-write rates are not modelled.

## Evaluations

Runs over recorded or submitted answers with deterministic evaluators are scored in the request. Runs that call a model go to a queue in PostgreSQL. A worker holds a session lock on the run it works on; if the worker dies the lock goes with its connection, and another worker continues after the last finished item, at most five times. An item without an answer, or one an evaluator could not judge, is *errored* and counts in neither the pass rate nor the average.

User-supplied regular expressions and the patterns inside JSON schemas run on RE2. Custom formulas have their own parser and interpreter with bounded size, depth and work.

## Decisions

| Decision | Alternatives | Why |
| --- | --- | --- |
| PostgreSQL for analytics | ClickHouse, rollup tables | One database to run. Raw rows give exact percentiles. Rollups are the next step when a project outgrows it. |
| PostgreSQL for queue and limits | Redis | Volume is low and the data must be transactional anyway |
| Own sessions | Auth.js, hosted identity | No outside service, few lines. Single sign-on would be a reason to revisit. |
| Partial success for a batch | Reject everything | One bad event must not cost the other 499 |
| Percentiles computed exactly | Sketches | Correct and fast enough at this scale |
| Server actions in the interface, REST for programs | REST for both | Types end to end, and Next.js checks the origin of each action |
| OTLP as JSON only | Protobuf | No extra dependency; collectors can send JSON |

## Limits known today

- Trace totals are recomputed over all spans of a trace on each batch, so traces with many thousands of spans get slower to write.
- Alerts are shown in the app only.
- One organization per account. An email that belongs to one workspace cannot be added to another.
- The advisory session locks need a direct connection or a pooler in session mode.
