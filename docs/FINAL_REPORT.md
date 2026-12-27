# Final report

LLM Monitor 0.1.0, 2026-12-27.

## Verdict: CONDITIONAL GO

**Ready now** for one team on its own machine or a private server, started with `pnpm`. All test suites pass, real telemetry of both SDKs reaches the database, and the dashboard shows exactly what was sent.

**Before a public deployment**, these conditions apply:

1. Run the CI workflow once. The Docker image and the compose stack have never been built or started.
2. Turn on "Private vulnerability reporting" on GitHub when the repository becomes public. [SECURITY.md](SECURITY.md) sends reporters there.
3. Try it behind a real HTTPS proxy.
4. Have someone outside the project test its security. There was a code review with attack scripts, not a penetration test.

## Done

- **Pages:** landing, login, setup, overview, traces, trace details, cost analytics, model comparison, evaluations (list, new, result, comparison), datasets, prompts, alerts, projects, API keys, settings, documentation. Light and dark, from 360 px width, with a command palette.
- **Telemetry:** batches of events that can be repeated safely, nested spans, OpenTelemetry over HTTP/JSON, masking of known secrets before storage, a switch to store no text, retention.
- **Figures:** all computed from stored rows. A model without a price is shown as unpriced, never as zero.
- **Evaluations:** exact match, contains, regex, JSON schema, length, custom formula, and an optional model as judge.
- **Prompts:** drafts, published versions, comparison, usage per version with its traces.
- **Alerts:** error rate, P95 latency, cost and tokens, checked every minute, with history.
- **Access:** workspaces, four roles, hashed keys with expiry, rotation and revocation, audit log.
- **SDKs** for TypeScript and Python without dependencies, and a synthetic demo that needs no API key.

## Not done

- Alerts by email or webhook. Alerts appear in the app only.
- OTLP in Protobuf.
- Publication of the SDKs on npm and PyPI.
- Sign-in with a second factor or an identity provider, password reset by email.
- API keys with narrower rights, for example "send only".

## Known problems

- Unsaved edits of a prompt are lost without a warning when another version is opened.
- Missing records show the "Not found" page with HTTP status 200, because the page has already started to load. The API answers 404.
- The trace list goes forward and back to the first page, but has no "previous" link. The back button of the browser works.
- Steps that start in the same millisecond have no defined order in the trace view.
- An invalid regular expression shows the message of the library as it is.
- The "Not run" list in the [test report](TEST_REPORT.md#not-run) names everything that was never tried.

## Decisions

| Decision | Reason |
| --- | --- |
| One Next.js app, one worker, one PostgreSQL | Few parts to run; the measured speed is enough for the intended size |
| Own sign-in with scrypt and hashed sessions | Works without an outside service |
| Prices in a versioned table | Prices change, and stored costs must not |
| Prompt text in a table of its own | Analytics never read it, and storing it can be switched off |
| RE2 for regular expressions of users | A normal engine can be frozen by one pattern |
| "Not found" for records of others | "Forbidden" would confirm that they exist |

More in [ARCHITECTURE.md](ARCHITECTURE.md) and [MASTER_PLAN.md](MASTER_PLAN.md#4-technology-decisions).

## Who did what

Never more than two specialist agents worked at the same time, each on its own files.

| Role | Work |
| --- | --- |
| Architect | Plan, schema, authentication, design system, end-to-end tests, integration, reports |
| Backend | Ingestion, traces, analytics, prices, alerts, projects, keys, members, worker |
| AI | Evaluators, providers, prompts, datasets, evaluation runs, price catalogue, both SDKs |
| Frontend | All pages and their server actions |
| Security | Review and attack scripts, security documents |
| Auditor | Final independent review |

## Security findings

The review found 2 high, 5 medium and 14 low problems. The two high ones let a single request freeze the app. High and medium findings are fixed and covered by regression tests. What was accepted is listed in [SECURITY.md](SECURITY.md#other-known-limitations). The final audit found no missing access check, no leak between workspaces and no exposed secret.


## Test results

194 unit, 150 integration, 73 SDK and 21 end-to-end tests pass, and the production build succeeds. Details, speed and what was not run: [TEST_REPORT.md](TEST_REPORT.md).

## Start

```bash
cd llm-monitor
pnpm db:up
pnpm dev          # http://localhost:3100
pnpm worker       # in a second terminal
```

For a fresh clone, follow the [README](../README.md#try-the-demo).

## Missing for production

Besides the conditions above: backups and a tested restore, monitoring of the worker, a load test with the expected traffic, and a decision on how long traces are kept.
