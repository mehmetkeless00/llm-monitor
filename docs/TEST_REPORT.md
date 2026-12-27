# Test report

Version 0.1.0, 2026-12-27. Everything under "Results" was run on one machine, and the tests also on [Linux](#linux) (Apple silicon, 8 GB RAM, macOS, Node.js 22, PostgreSQL 16). What was not run is listed at the end.

## Results

| Check | Command | Result |
| --- | --- | --- |
| Lint | `pnpm lint` | No findings |
| Types | `pnpm typecheck` | No errors |
| Unit | `pnpm test:unit` | 196 passed |
| Integration, against real PostgreSQL | `pnpm test:integration` | 190 passed |
| TypeScript SDK | `pnpm test:sdk` | 39 passed |
| Python SDK | `pnpm test:python` | 34 passed |
| Production build | `pnpm build` | Succeeds, 11 s |
| End to end, against the production build | `pnpm test:e2e` | 24 passed, with two workers |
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
- **Large input.** A 3.7 MB file on a single line is imported without freezing the page, one item is edited, and the export holds the same data. Large form bodies of strangers are refused on pages, unknown addresses and file paths.
- **Paging.** The trace list goes forward and back over the same pages. Missing records answer 404. Unsaved prompt text is not lost without a question.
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

Whole pages of the production build with the demo data (about 4,700 traces) answered in 7 to 31 ms on the same machine.

## Docker and HTTPS

Run on 2026-12-27 in a virtual machine with 3 GB of memory (Colima, ARM), with `DOMAIN=localhost` and a certificate signed by Caddy itself:

- **Image.** Builds in 75 seconds once the packages are downloaded; 414 MB. It runs as a normal user, cannot change its own files, and contains no `.env` and no test session.
- **Stack.** Database, migration, app and worker start from an empty volume with `docker-compose.yml` alone, and with `docker-compose.https.yml` in front.
- **HTTPS, with a real browser.** Setup, sign-in, sign-out, creating a project and a key, and telemetry work through the proxy. The session cookie is `__Host-`, `Secure`, `HttpOnly` and `SameSite=Lax`. HTTP is redirected. HSTS is sent once, for pages and the API. The app's own port is closed.
- **Attacks through the proxy.** A forged `X-Forwarded-For` was replaced. A Server Action from a foreign origin changed nothing. 200 KB to `/login` and 6 MB to the API were refused with 413. During 30 simultaneous hostile evaluation requests with a real key and dataset, the slowest health check took 888 ms.
- **Attacks on memory**, in the container with its limit of 1 GB. Strangers sent 12 form bodies of 8.6 MB at once, in three forms and to eight addresses, directly and through the proxy; the same attack stopped the app before the fix. A signed-in member sent 160 imports and 452 runs full of tiny values or with 4 MB of text, and an API key sent 101 OpenTelemetry batches with JSON hidden in text. All were refused or worked off in turn. Then the stored data itself was the attack: a dataset of 9.6 MB and 300 spans with 96 KB of metadata each, all tiny values, and up to 40 requests at once that made the server load them. All were answered. The app was not restarted, the highest memory seen was 311 MB, and the slowest health check took 2.6 s.
- **Clients that stop reading.** One member held 12 exports of 9.2 MB open, then 60 pages of a trace with 1,000 long error messages. Another reader still got 9.2 MB in about 0.4 s, the highest memory seen was 369 MB, and 3 of the 60 pages answered "busy". Caddy ends such connections after its write timeout: a stalled one was closed when checked after 126 seconds.
- **Load.** 30 seconds with 8 writers and 4 readers, rate limits raised: 51,350 events accepted, about 1,700 per second, every one found in the database, no error. Pages: median 130 to 204 ms, 95th percentile 258 to 484 ms. This is one laptop, not a capacity statement.
- **Backup.** The dump and restore commands of [DEPLOYMENT.md](DEPLOYMENT.md#backup-and-restore) gave the same row counts, and the app started on the restored data.

A fresh clone in an empty folder was also installed, built, linted and unit tested, with the package store of the same machine.

## Linux

The steps of the CI workflow were run in a Debian container (ARM, Node.js 22, PostgreSQL 16): lint, types, unit, integration, TypeScript SDK and all 24 end-to-end tests pass, the last with the Chromium of Debian. This found two tests that depended on the machine: one compared a rounded percentile exactly, one server listened on IPv6 only. Both are corrected; the app was not affected. Under heavy load from other work, 6 integration tests failed, 4 of them by running out of time or waiting too long; run alone they passed twice.

The CI workflow then ran on GitHub, on x86. Its first run found a test that looked for a tab before the page had loaded, and that the newest Ubuntu image has no Python 3.9. Since then all jobs pass: lint, types, 196 unit, 190 integration and 24 end-to-end tests, both SDKs with Python 3.9 and 3.13, and building and starting the Docker image.

## Reviews

| Review | By | Outcome |
| --- | --- | --- |
| Security | An agent that wrote none of the code | 2 high, 5 medium and 14 low findings. High and medium fixed with regression tests; the rest fixed or listed in [SECURITY.md](SECURITY.md#other-known-limitations) |
| Second security audit | A third agent that wrote none of the code | 1 high, 1 medium and 6 low findings at first, then 17 more while it attacked the fixes. All high and medium ones are fixed and have regression tests. Last verdict, for the HTTPS setup without demo mode: ready, also with members who are not trusted. What is left is low and listed in [SECURITY.md](SECURITY.md#other-known-limitations) |
| Final audit | Another agent that wrote none of the code | 23 findings, none about access or leaks. Fixed, except those under "Known problems" in [FINAL_REPORT.md](FINAL_REPORT.md) |

The final audit found two defects that the tests had missed, because both appear only in a fresh clone: `pnpm dev` did not read `.env`, and the Docker build did not build the SDK first. The first fix was confirmed by starting the app without any variable in the shell. The second one was confirmed later by building the image.

## Not run

- **A public certificate.** Caddy signed its own for `localhost`; getting one from a public authority needs a real domain. The nginx example was not run.
- **OpenAI, Anthropic and Gemini.** The adapters are tested against a local fake server, never against the real services.
- **An installation on another machine**, on Linux outside Docker, or on Windows.
- **Browsers other than Chromium.**
- **Page `global-error`**, which appears only when the root layout itself fails.
