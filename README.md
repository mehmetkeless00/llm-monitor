# LLM Monitor

Open-source observability and evaluation for applications built on language models. Record every model call, see where time and money go, and measure whether answers are good. It runs on your own machine with PostgreSQL and nothing else.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img src="docs/images/overview.png" alt="Overview page: requests, error rate, latency percentiles, cost and tokens of the last seven days, with charts and a breakdown by model">
</picture>

> Early release (0.1). See [docs/FINAL_REPORT.md](docs/FINAL_REPORT.md) for what has been verified and what has not.

## What it does

- **Traces.** Nested spans for agents, RAG pipelines and tools, with inputs, outputs, tokens, cost, time to first token and errors.
- **Dashboard.** Volume, error rate, P50/P95/P99 latency, tokens and cost, computed from stored rows, filtered by date, project, model and environment.
- **Cost analytics.** By day, month, provider, model and project; budgets with a projection; the most expensive calls. Prices live in a versioned table. A model without a known price is reported as unpriced, never as an invented amount.
- **Model comparison.** Cost, latency, tokens, throughput, error rate and evaluation score side by side.
- **Evaluations.** Datasets and runs with exact match, contains, regex, JSON schema, length and custom formulas. An LLM as a judge is optional.
- **Prompts.** Versions, drafts, publishing, comparison, and the traces each version produced.
- **Alerts.** Error rate, P95 latency, cost and tokens, checked every minute by a worker, with history. Alerts are shown in the app; nothing is sent to email or webhooks.
- **Projects and keys.** Environments, hashed API keys with rotation and expiry, four roles, an audit log, retention, redaction, and a switch to never store prompt text.
- **SDKs** for [TypeScript](packages/sdk-ts) and [Python](packages/sdk-python) without runtime dependencies, plus OpenTelemetry traces over HTTP/JSON.

## Screenshots

All of them show the synthetic demo workspace. No figure comes from real use.

**A trace of several agents**, with the timing of each step and the input and output of the selected one:

![Trace page: a tree of nested spans with a timeline, and the details of one model call](docs/images/trace.png)

**Cost analytics**, by day, provider, model and project:

![Cost analytics page: estimated cost per day, tokens by type, and cost by provider, model and project](docs/images/analytics.png)

**An evaluation run** that checks recorded answers against a JSON schema:

![Evaluation page: 60 percent passed, three passed items, two failed and one that could not be scored](docs/images/evaluation.png)

## Try the demo

You need Node.js 22.12+, pnpm and PostgreSQL 15+ binaries (or Docker, below). No API key is needed.

```bash
pnpm install
cp .env.example .env
# in .env: put a value in AUTH_SECRET (openssl rand -hex 32) and set DEMO_MODE=true
chmod 600 .env

pnpm db:up        # a private PostgreSQL in .local/pg, on 127.0.0.1:5545
pnpm db:migrate
pnpm db:seed      # synthetic demo workspace
pnpm dev          # http://localhost:3100
pnpm worker       # in a second terminal: alerts, retention, queued evaluations
```

Open http://localhost:3100/login and choose **Explore the demo**. Everything in that workspace is synthetic and labelled as such.

To use it with your own data, open http://localhost:3100/setup, create a workspace, then create a key under **API keys**.

### With Docker

```bash
# Once, in a fresh clone. Later runs need the same values, so keep the file.
(umask 077; for name in AUTH_SECRET POSTGRES_PASSWORD SETUP_TOKEN; do echo "$name=$(openssl rand -hex 32)"; done > .env)

docker compose up --build
grep SETUP_TOKEN .env   # asked for at http://localhost:3100/setup
```

For a server that others can reach, use the [HTTPS setup](docs/DEPLOYMENT.md#docker-compose-with-https).

## Send your first trace

```bash
pnpm --filter @llm-monitor/sdk build
LLM_MONITOR_API_KEY=llmm_... node packages/sdk-ts/examples/rag.mjs
```

```ts
import { LLMMonitor } from "@llm-monitor/sdk";

const monitor = new LLMMonitor({ apiKey: process.env.LLM_MONITOR_API_KEY });

await monitor.withTrace({ name: "answer-question" }, (trace) =>
  trace.withSpan({ name: "generate", kind: "llm", provider: "openai", model, input: messages }, async (span) => {
    const reply = await callTheModel(messages);
    span.end({ output: reply.text, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens });
  }),
);
await monitor.shutdown();
```

```python
from llm_monitor import LLMMonitor

monitor = LLMMonitor()  # reads LLM_MONITOR_API_KEY
with monitor.start_trace("answer-question"):
    with monitor.start_span("generate", kind="llm", provider="openai", model=model, input=messages) as span:
        reply = call_the_model(messages)
        span.end(output=reply.text, input_tokens=reply.input_tokens, output_tokens=reply.output_tokens)
monitor.shutdown()
```

The packages are not on npm or PyPI yet; use them from this repository.

## How it is built

One Next.js application serves the interface and the HTTP API. A small worker runs scheduled jobs. PostgreSQL holds everything.

```
SDKs, OTLP ──► /api/v1 ──► services ──► PostgreSQL ◄── worker
Browser ──► server components and actions ──┘
```

[Architecture](docs/ARCHITECTURE.md) · [HTTP API](docs/API.md) · [SDK guide](docs/SDK_GUIDE.md) · [Deployment](docs/DEPLOYMENT.md) · [Security](docs/SECURITY.md) · [Threat model](docs/THREAT_MODEL.md) · [Test report](docs/TEST_REPORT.md)

## Development

```bash
pnpm lint && pnpm typecheck
pnpm test:unit
pnpm test:integration   # erases the database llm_monitor_test
pnpm test:sdk && pnpm test:python
pnpm test:e2e           # builds the app and erases llm_monitor_e2e
```

The integration and E2E tests need `pnpm db:up`. The first E2E run also needs a browser: `pnpm --filter web exec playwright install chromium`.

To run the production build without Docker:

```bash
pnpm build && pnpm db:migrate && pnpm start
```

## Before you store real prompts

Prompts and answers often contain personal data and secrets. The server masks known formats before storing anything, but no such filter finds everything. Read [docs/SECURITY.md](docs/SECURITY.md), and consider switching off payload storage for sensitive projects.

## License

[MIT](LICENSE)
