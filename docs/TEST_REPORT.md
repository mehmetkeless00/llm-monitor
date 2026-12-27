# Test report

Version 0.1.0, 2026-12-27. Everything under "Results" was run on one machine (Apple silicon, 8 GB RAM, macOS, Node.js 22, PostgreSQL 16). What was not run is listed at the end.

## Results

| Check | Command | Result |
| --- | --- | --- |
| Lint | `pnpm lint` | No findings |
| Types | `pnpm typecheck` | No errors |
| Unit | `pnpm test:unit` | 194 passed |
| Integration, against real PostgreSQL | `pnpm test:integration` | 150 passed |
| TypeScript SDK | `pnpm test:sdk` | 39 passed |
| Python SDK | `pnpm test:python` | 34 passed |
| Production build | `pnpm build` | Succeeds, 11 s |
| End to end, against the production build | `pnpm test:e2e` | 21 passed, in three runs in a row, one of them with two workers |
| Dependencies that ship | `pnpm audit --prod` | No known vulnerabilities |
| All dependencies | `pnpm audit` | 1 moderate: an old esbuild inside `drizzle-kit`, a development tool. Its flaw concerns a server mode that is not used |

The database is never mocked. SDK tests run against a fake server for failures (timeouts, 429, 5xx) and against the real API routes for the contract.

## What the end-to-end tests cover

They start the built app with an erased database, the demo data and one worker.

- **Start.** Setup refuses a wrong token, creates the owner, and closes afterwards. The demo opens without an account.
- **Telemetry.** A project and a key are created in the interface. Both SDKs send telemetry with that key. The test then compares the figures of the dashboard with what was sent: 4 calls, 1 failed, $0.012, one unpriced model. It checks the nesting of the spans, and that an API key and an email address in an input were masked.
- **Alerts.** A rule fires for the recorded errors and is acknowledged.
- **Evaluations.** A broken import is refused, a valid one is scored: 3 of 4 passed.
- **Prompts.** Draft, publish, new version, comparison; an application gets the published version only.
- **Access.** No page without a session. Signing out ends the session on the server. Records of another workspace are "not found". A viewer cannot change anything and sees no keys. A revoked key gets 401 at once.
- **Every page**, in light and dark: no axe violation of WCAG 2.0 to 2.2 A and AA, no script error, no refused script or style. No page scrolls sideways at 360 px.

axe finds only part of all accessibility problems. No test with a screen reader was made.

## Real model calls

With `llama3.2:3b` on a local Ollama, at no cost:

- `packages/sdk-ts/examples/ollama.mjs` recorded a real answer with 34 input and 37 output tokens. Its cost is stored as unknown, because there is no price for the model.
- An evaluation was queued in the interface and run by the worker: 3 prompts sent, 3 answers scored, 3 correct.

## Speed

Measured inside the services, on a synthetic volume of 100,000 traces and 200,000 spans:

| Operation | Time |
| --- | --- |
| Overview figures | 142 ms |
| Other analytics queries | 8 to 35 ms |
| Trace lists, with filters and sorting | 3 to 73 ms |
| Ingestion of 500 events | 40 to 60 ms |

Whole pages of the production build with the demo data (about 4,700 traces) answered in 7 to 31 ms on the same machine. No load test with many simultaneous users was made.

## Reviews

| Review | By | Outcome |
| --- | --- | --- |
| Security | An agent that wrote none of the code | 2 high, 5 medium and 14 low findings. High and medium fixed with regression tests; the rest fixed or listed in [SECURITY.md](SECURITY.md#other-known-limitations) |
| Final audit | Another agent that wrote none of the code | 23 findings, none about access or leaks. Fixed, except those under "Known problems" in [FINAL_REPORT.md](FINAL_REPORT.md) |

The final audit found two defects that the tests had missed, because both appear only in a fresh clone: `pnpm dev` did not read `.env`, and the Docker build did not build the SDK first. The first fix was confirmed by starting the app without any variable in the shell. The second one was not run.

## Not run

- **Docker image, compose stack and the CI workflow.** No Docker daemon was available. `docker compose config` accepts the file. The build step was corrected by reading only.
- **OpenAI, Anthropic and Gemini.** The adapters are tested against a local fake server, never against the real services.
- **An installation from a fresh clone** on another machine, Linux or Windows.
- **Browsers other than Chromium.**
- **HTTPS behind a proxy.** With an `https://` address in `APP_URL` the app was seen to send HSTS. Sign-in with `Secure` cookies was not tried.
- **Page `global-error`**, which appears only when the root layout itself fails.
