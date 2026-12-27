# Final report

LLM Monitor 0.1.0, 2026-12-27.

## Verdict: CONDITIONAL GO

**Ready now** for one team on its own machine or a private server, started with `pnpm`. All test suites pass, real telemetry of both SDKs reaches the database, and the dashboard shows exactly what was sent.

**Before a public deployment**, these conditions apply:

1. Let the CI workflow run once. It has not run yet. The same checks pass locally, and the Docker image was built and run locally.
2. Start the [HTTPS setup](DEPLOYMENT.md#docker-compose-with-https) with the real domain. It was tested with `localhost`, so no public certificate was requested.
3. Have someone outside the project test its security. There were code audits with attack scripts, not a penetration test.
4. Turn on "Private vulnerability reporting" on GitHub when the repository becomes public. [SECURITY.md](SECURITY.md) sends reporters there.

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

- The browser's back button leaves unsaved prompt text without a question. Links, menus and closing the tab ask first.
- A list page with a filter for a project that does not exist shows "Not found" with HTTP status 200. Pages of single records answer 404.
- Steps that start and end in the same millisecond have no meaningful order in the trace view.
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
| Second security auditor | Independent audit before exposure, then a check of the fixes |

## Security findings

The review found 2 high, 5 medium and 14 low problems. The two high ones let a single request freeze the app. High and medium findings are fixed and covered by regression tests. What was accepted is listed in [SECURITY.md](SECURITY.md#other-known-limitations). The final audit found no missing access check, no leak between workspaces and no exposed secret.

A second audit, by an agent that wrote none of the code, ran before the app was to face the internet. It attacked every fix again until nothing serious was left:

- **Before its fixes**, one request could hold the app for seconds. A stranger could stop it with a dozen form requests of 8 MB, and an API key or a member could do so with small requests that became, or loaded, millions of tiny values.
- **Problems that the fixes themselves added.** A cache could be filled until the process ran out of memory, and a new form endpoint did not count all it held. Both were found by the same auditor and fixed.
- **It took several rounds**, because each fix closed one path and the next round found another of the same kind. Since then one rule covers all of them: received or stored JSON becomes objects only within a budget. See [SECURITY.md](SECURITY.md#reviews-of-2026-12-27).
- **What was never found:** a way into another workspace, a missing access check, or an exposed secret.

The attacks were repeated against the Docker image behind HTTPS. The app kept answering and was not restarted. Figures: [TEST_REPORT.md](TEST_REPORT.md#docker-and-https). What is left: [SECURITY.md](SECURITY.md#other-known-limitations).

## Test results

196 unit, 190 integration, 73 SDK and 24 end-to-end tests pass. The production build and the Docker image succeed, and the stack was tried behind HTTPS. Details, speed and what was not run: [TEST_REPORT.md](TEST_REPORT.md).

## Start

```bash
cd llm-monitor
pnpm db:up
pnpm dev          # http://localhost:3100
pnpm worker       # in a second terminal
```

For a fresh clone, follow the [README](../README.md#try-the-demo).

## Missing for production

Besides the conditions above: a schedule for the [backup](DEPLOYMENT.md#backup-and-restore), monitoring of the worker, limits per address at the proxy, and a decision on how long traces are kept.
