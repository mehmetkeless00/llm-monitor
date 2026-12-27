# LLM Monitor: Master Plan

Status of each milestone lives in [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md). This file holds the plan and the reasons behind it.

## 1. Goal

An open-source, self-hostable platform where teams that build LLM applications record their model calls, see latency, errors and cost, and measure answer quality. It must accept real telemetry and compute every number from stored rows. Demo data is synthetic and always labelled.

## 2. Constraints found during inspection (2026-12-27)

| Constraint | Consequence |
| --- | --- |
| 8 GB RAM, swap already in use | At most two specialist agents at once; one Next.js server at a time; small test worker pools |
| About 5 GB free disk | No Docker VM or image builds on this machine; reuse package versions already in the pnpm store |
| Docker CLI present, daemon stopped | Local development uses a project-private PostgreSQL 16 cluster in `.local/pg`; Docker files are provided but must be verified elsewhere |
| Ports 3000, 5544, 8000, 8081 in use by other projects | This project uses 3100 (app), 3101 (E2E) and 5545 (PostgreSQL) |
| No paid API usage allowed | Deterministic evaluators are the core; LLM-as-a-judge is an opt-in adapter |

## 3. Architecture in brief

A modular monolith: one Next.js application that serves the UI, the dashboard mutations and the public `/api/v1` HTTP API, plus one small worker process for scheduled jobs. PostgreSQL is the only stateful dependency.

```
SDK (TS / Python) / OTLP JSON ──► /api/v1/* ──► services ──► PostgreSQL
Browser ──► Server Components / Server Actions ──► services ──┘   ▲
Worker (alerts, retention, queued evaluations) ───────────────────┘
```

Layers inside `apps/web/src`:

| Layer | Path | Rule |
| --- | --- | --- |
| Transport | `app/` | Parse, authenticate, call a service, render. No SQL. |
| Services | `server/services/` | Business rules and SQL. Every function takes an `AuthContext` or an `ApiKeyContext` and checks access itself. |
| Pure domain | `server/domain/` | Cost, redaction, evaluators, percentiles. No I/O, unit tested. |
| Data | `server/db/` | Drizzle schema, client, migrations. |

## 4. Technology decisions

| Decision | Reason |
| --- | --- |
| Next.js 16 App Router, React 19 | One deployable for UI and API; server components read services directly |
| TypeScript 5.9, not 7 | `typescript-eslint` supports `<6.1` today |
| Drizzle, not Prisma | Analytics needs hand-written SQL (percentiles, `FILTER`, upserts); no engine binary |
| PostgreSQL only, no Redis or ClickHouse | Rate limits, queue and analytics fit in PostgreSQL at MVP scale; fewer parts to run |
| Own session auth (scrypt, hashed session tokens) | Works offline with no external identity provider; small surface, fully tested |
| RE2 for user-supplied regex | User patterns run on the server; a backtracking engine would allow denial of service |
| Payloads in a separate table | Analytics never touch prompt text; capture can be switched off per project |
| Prices in a versioned table, seeded from a JSON catalogue | Prices change; an unknown model gets no cost rather than an invented one |

## 5. Core definitions

- **Tenant**: an organization. Projects belong to one organization; environments and API keys belong to one project.
- **Trace**: one end-to-end operation. **Span**: one step inside it, optionally nested through `parentSpanId`.
- **Model call**: a span with kind `llm` or `embedding`. All request, latency, token and cost metrics count model calls.
- **Error rate**: failed / (succeeded + failed). Running calls are excluded.
- **Cost**: calculated when a span is ingested, from the price valid at the span's start time. If no price matches, cost is `NULL` and the span is counted as unpriced.
- **Days** are UTC days.

## 6. Agents and file ownership

At most two specialists run at the same time. Only the orchestrator commits, edits shared files, and resolves cross-boundary changes.

| Agent | Owns |
| --- | --- |
| Architect / orchestrator | root config, `server/db`, `server/auth`, `server/lib`, `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/DEVELOPMENT_STATUS.md`, integration |
| Backend & database | `server/services/{ingest,traces,analytics,projects,api-keys,pricing,alerts,retention,members}`, `app/api/v1/{ingest,otlp,health}`, `worker/` |
| AI & LLM | `server/domain/evaluators`, `server/providers`, `server/services/{evaluations,datasets,prompts}`, `app/api/v1/{prompts,datasets,evaluations}`, `config/pricing.json`, `packages/*` |
| Frontend & UX | `app/(marketing)`, `app/(auth)`, `app/(app)`, `components/`, `app/globals.css` |
| Security | read-only review, `docs/SECURITY.md`, `docs/THREAT_MODEL.md` |
| QA & DevOps | `e2e/`, `.github/`, `Dockerfile`, `docker-compose.yml`, `docs/{TEST_REPORT,DEPLOYMENT}.md` |

## 7. Milestones

| # | Milestone | Done when |
| --- | --- | --- |
| 1 | Inspection and planning | This file exists |
| 2 | Repository | Install, lint, typecheck and tests run from the root |
| 3 | Database and authentication | Migrations apply to an empty database; login, sessions and roles tested |
| 4 | Ingestion | Batch, idempotency, limits and rejection tested against PostgreSQL |
| 5 | Trace explorer | Search, filter, sort, pagination and nested spans work |
| 6 | Overview dashboard | Every metric comes from SQL over stored spans |
| 7 | Cost analytics | Breakdown, budget, top calls, unpriced reporting |
| 8 | SDKs | Both SDKs send real telemetry to a running server in a test |
| 9 | Evaluations | All deterministic evaluators, datasets, runs and comparison |
| 10 | Prompts | Versions, draft/published, diff, trace link |
| 11 | Alerts | Rules evaluated by the worker; history and resolution |
| 12 | Security hardening | Independent review; confirmed findings fixed |
| 13 | UI/UX | Dark/light, responsive, keyboard, empty/loading/error states |
| 14-15 | Integration and E2E testing | Suites run and pass |
| 16 | Performance review | Measured query times on a seeded volume |
| 17 | Documentation | All files listed in the brief |
| 18 | Final audit | `docs/FINAL_REPORT.md` with GO / CONDITIONAL GO / NO-GO |

A milestone closes only after its tests pass and a reviewer other than the author has looked at it.

## 8. Risks

| Risk | Mitigation |
| --- | --- |
| Prompts contain secrets | Server-side redaction before storage, optional capture off, retention, documented limits |
| Tenant leak through a missing filter | Access check in every service, composite keys that include `project_id`, dedicated isolation tests |
| Analytics slow on large tables | Partial covering indexes, bounded date ranges, measured in milestone 16; rollup tables are the next step |
| Docker and CI cannot be run here | Reported as unverified, never as passing. Docker was run later, see [TEST_REPORT.md](TEST_REPORT.md#docker-and-https) |
