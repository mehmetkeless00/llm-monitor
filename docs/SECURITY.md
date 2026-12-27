# Security

For people who decide whether to run LLM Monitor, who operate it, or who want to report a problem. The analysis behind this page is in [THREAT_MODEL.md](THREAT_MODEL.md).

Last checked against the code: 2026-12-27, version 0.1.0. The review was done by reading the code and running attack scripts against a local database. It was not a penetration test of a deployed system.

## Reporting a vulnerability

Report it privately on GitHub: [open a private report](https://github.com/mehmetkeless00/llm-monitor/security/advisories/new).

> For the maintainer: this form works only while the repository is public and "Private vulnerability reporting" is on (Settings, Security). Turn it on when you make the repository public.

Do not open a public issue for a vulnerability. Include the version or commit, the steps to reproduce it, and what an attacker gains. Never include real prompts, API keys or personal data.

## Reviews of 2026-12-27

**First.** An independent review found two ways to freeze the app with one request, five medium problems and fourteen small ones. The high and medium ones are fixed, and `apps/web/tests/integration/security-*.test.ts` keeps them from coming back. What was left as it is appears under [known limitations](#other-known-limitations).

**Second.** Another audit, by an agent that wrote none of the code, found one high, one medium and six low problems. The high one: a slow evaluator, or many large schemas, could still hold the app for seconds with one request, although the first review was thought to have closed this. The same auditor then tried to break the fixes, in several rounds:

- A cache added with the fixes could be filled until the process ran out of memory.
- A few request bodies full of tiny values, each within its limit, did the same. So did a dozen large form bodies, on any page and **without an account**, because Next.js decodes them before the app is asked.
- The endpoint that replaced those forms, and evaluation runs waiting for their turn, held memory that was not counted.
- JSON inside a text field, as OpenTelemetry sends it, was not counted either. Five requests with one API key were enough.
- Requests of a few kilobytes made the server load large stored values: an update of many spans, an export, a page.
- Clients that stop reading an answer could keep the budget for reading to themselves. The first fix gave each workspace a share, which does not help the members of a single workspace. Now each person and each API key has one, no trace costs more than that, and the proxy ends a response after two minutes.

All of this is fixed and has regression tests. Container images are named by tag and not by digest, so that a rebuild gets security updates. No way into another workspace was found: 57 calls with real ids of another tenant all answered "not found".

## Protections that exist

Paths are inside `apps/web/src`.

| Area | What is done | Where |
| --- | --- | --- |
| Tenant isolation | Every service checks the organization of a record itself. A record of another tenant gives the same answer as a missing one. This is application code; PostgreSQL row-level security is not used | `server/auth/context.ts`, `server/services/owned.ts` |
| Roles | Viewer, member, admin, owner. Role and membership are read from the database on every request | `server/auth/permissions.ts`, `server/auth/sessions.ts` |
| Passwords | scrypt (N=2^15, r=8, p=3) with a random salt. 12 to 200 characters. An unknown address takes as long as a wrong password. At most two are checked at once; past a short queue the answer is 503 | `server/lib/crypto.ts`, `server/auth/accounts.ts` |
| Guessing | Ten failed attempts per account in 15 minutes. A browser that signed in before has its own count, so a stranger cannot lock the owner out of it | `server/auth/accounts.ts` |
| Sessions | 256-bit random token, stored only as an HMAC. `HttpOnly`, `SameSite=Lax`, and with an `https://` `APP_URL` also `Secure` with the `__Host-` prefix. Ends after 7 days | `server/auth/current.ts`, `server/auth/sessions.ts` |
| API keys | 256-bit random, stored only as an HMAC, shown once. Expiry, rotation and revocation. A key stops working at once when it is revoked or its project is archived | `server/services/api-keys.ts`, `server/services/ingest.ts` |
| Cross-site requests | Changes from the browser are Server Actions, or for large forms requests to `/api/app`. Next.js and the endpoint refuse them when `Origin` and host differ, and the cookie is `SameSite=Lax` | Next.js, `app/api/app/[name]/route.ts`, `server/auth/current.ts` |
| Script injection | Telemetry is rendered as text by React. The content security policy allows only scripts with a nonce that changes per request. Framing is refused | `proxy.ts`, `components/traces/payload.tsx` |
| SQL injection | Values are bound parameters. Sort columns and directions come from fixed lists | `server/services/traces.ts`, `server/services/analytics.ts` |
| Request size and volume | JSON bodies stop at `INGEST_MAX_BODY_BYTES`. For gzip the limit applies to the unpacked bytes. Each key has a limit for requests and one for events per minute. Changes made in the browser are limited per person | `server/lib/http.ts`, `app/api/v1/otlp/v1/traces/route.ts` |
| Memory | Pages take at most 16 KB from strangers and 128 KB from members, checked before anything is decoded. All bodies being read share 128 MB, and one workspace gets a quarter. What parsing them will cost is estimated from the number of separators, also inside text, and work above the budget waits, with workspaces taking turns. Evaluation runs have a budget of their own and are refused above it. A dataset holds at most 10 MB. Stored values come from PostgreSQL as text; the few places that need objects share a budget for reading, and one person or API key gets at most 30 of its 80 MB | `proxy.ts`, `server/lib/body-budget.ts`, `server/lib/read-budget.ts`, `server/services/datasets.ts` |
| User-written rules | Regular expressions run on RE2. JSON schemas have limits for size, depth and time and cannot load remote references. Formulas have their own interpreter, without `eval`. No step of checking or scoring holds the process longer than about half a second. A request ends after five seconds of scoring, one request scores at a time, workspaces take turns, and each gets 15 seconds per minute. Compiled patterns have a limit of size and are freed with the request | `server/domain/evaluators/` |
| Model providers | Addresses and keys come only from the server's environment, never from a user. Redirects are refused. API keys of a project cannot start model calls | `server/providers/`, `server/services/evaluations.ts` |
| Errors and logs | Callers get a request id, not internals. Failed queries are logged without their parameters in API routes, actions and the worker | `server/lib/http.ts`, `server/lib/action.ts` |

## What an API key can do

A key sends telemetry to one environment. In its whole project, whatever the environment, it can also read every prompt version by name, **including drafts**, read datasets by id, and submit evaluation runs. There are no narrower keys. Do not put a key in a browser or a mobile app.

## Redaction

Unless a project switches it off, the server masks values before it stores telemetry. It works with patterns. **It lowers the risk; it cannot find everything.** Treat the database as if it contained personal data and secrets.

**Where it looks:** inputs, outputs, metadata (names and values), trace and span names, user and session ids, tags, error types and messages, `provider` and `model`, and the answers and judge reasons stored with evaluation runs. Trace and span ids cannot be masked, so one that contains a credential is refused.

**What it finds in text**

- Keys that start with a known prefix: Anthropic and OpenAI style `sk-`, Google `AIza`, Groq, xAI, Perplexity, Hugging Face, Replicate, LLM Monitor, AWS access key ids, GitHub, GitLab, npm, Slack, Stripe, SendGrid, Google OAuth
- JSON web tokens, private key blocks, `user:password@` in addresses
- `Bearer` and `Basic` followed by a token of at least 12 characters that has a digit
- `password: …`, `api_key=…`, `secret=…`, `access_token=…` and similar English names, `şifre`, `sifre` and `parola`, Azure `AccountKey=`, and signature or token parameters in addresses
- Email addresses, card numbers with a valid check digit, IBANs with a valid check sum, and phone numbers in international form with `+`

**What it finds by field name:** everything under names such as `password`, `secret`, `authorization`, `cookie`, `api_key`, `private_key`, `credentials`, `ssn`, `token` and `access_token`.

**What it does not find.** Each of these was tried and stored unchanged:

- Names of people, IP addresses, national identity numbers in text
- Phone numbers in local form, email addresses with non-ASCII letters
- `my password is …` in a sentence, and labels in most other languages
- Secrets without a known prefix or label: AWS secret access keys, hexadecimal keys, `token=…`
- A secret that is Base64 or URL encoded, split over several fields, or broken by an invisible character
- Pairs such as `{"name": "Authorization", "value": "…"}`

**Where it does not look**

- Prompts, dataset items, run names and evaluator settings that people enter
- Text that an SDK had to shorten before sending can keep the first part of a secret at the cut

Changes to the setting apply to telemetry received afterwards. Stored data is not masked later. Both SDKs also accept a `redact` function that runs in your process before anything is sent.

## Not storing prompts and answers

Switch off payload storage in the project's settings, or set `captureContent: false` (`capture_content=False` in Python) in the SDK so the text never leaves your application. The second is stronger.

With the project setting off, the `input` and `output` fields are dropped. Still stored: answers submitted for an evaluation, names, ids, tags, metadata and error messages, any of which can contain text you put there. Over OTLP only a fixed list of technical attributes is kept, because any library may put a prompt under a name nobody expected.

## Retention

Each project can have a retention period in days. The worker deletes older traces with their spans and payloads once an hour. Without a period, or without a running worker, nothing is deleted.

Retention does not cover test cases copied from traces into datasets, evaluation results, prompts, the audit log, or your backups. Delete those yourself.

## Duties of the operator

1. **HTTPS.** Put a TLS proxy in front and set `APP_URL` to the `https://` address. Without it, cookies are not `Secure` and keys travel in clear text. The app then also sends HSTS with `includeSubDomains`, so every subdomain of that host must support HTTPS.
2. **Network.** `pnpm dev` and `pnpm start` listen on `127.0.0.1`. The standalone server listens on every interface unless `HOSTNAME` says otherwise. The compose file publishes the port on `127.0.0.1` only.
3. **Proxy.** Set `TRUST_PROXY=true` only behind a proxy that sets `X-Forwarded-For`. The app counts addresses from the end of that header, so what a client writes into it is ignored; with more than one proxy in a row, set `TRUST_PROXY_HOPS`; if that number is too low, all clients count as one address and share its sign-in limit. The [HTTPS setup](DEPLOYMENT.md#docker-compose-with-https) limits body size and time. Limits per address at the proxy are still yours to add.
4. **First start.** In production `/setup` is closed until `SETUP_TOKEN` is set. Use a long random value.
5. **Demo mode.** Leave `DEMO_MODE` at `false`. With it on, anyone who reaches the page signs in to one shared account that can write, delete, and use your Ollama server if one is configured. Changes are limited to 120 per minute, but storage is not. If you do run a public demo, reset it regularly with `pnpm db:seed --reset`.
6. **Secrets.** Keep `AUTH_SECRET` and provider keys in a secret store, and a `.env` file readable by its owner only (`chmod 600`). A new `AUTH_SECRET` signs everyone out and invalidates every API key; passwords keep working. Rotate API keys under **API keys**.
7. **Database.** Anyone with access to PostgreSQL can read all prompts: payloads are not encrypted by the application. Use a password, TLS if it is on another machine, and encrypted disks. The cluster of `pnpm db:up` accepts every local user without a password and is for development only.
8. **Backups.** They contain everything the database does. Encrypt them and give them an end date that matches your retention period.
9. **Model costs.** Every member can start runs that use the provider keys of the server, up to 200 items each and 60 runs per minute. Set a spending limit at the provider.
10. **Storage.** Each key is limited in requests and events per minute, not in bytes stored. Watch the disk.
11. **Updates.** Run `pnpm audit --prod` with each release. On 2026-12-27 it reported nothing; the full audit reported one moderate problem in an old esbuild under `drizzle-kit`, a development tool.

## Other known limitations

- There is no second factor, no single sign-on, no password reset by email, and no list of active sessions. Changing a password ends all sessions of that person.
- The audit log covers projects, environments, keys, members, prices, prompt publishing, alert rules, sign-ins, setup, runs that call a model, and deleted datasets and runs. It does **not** record failed sign-ins, edits to drafts and datasets, or who opened a trace.
- An LLM judge can be misled by the answer it grades. The answer is sent as data with a warning not to follow it, and only an exact score format is accepted, but this is no guarantee. Do not let a judge's score alone approve anything.
- The judge and prompt runs send dataset content to the chosen provider without masking it.
- The SDKs accept `http://` for any host. They warn when the host is not local.
- Scoring runs in the web process, on a clock that stops it. A separate process would be the stronger barrier. Heavy but allowed scoring still slows the app down.
- The memory budgets are estimates for the default limit of 1 GB per container. They count per process, and they rest on estimates, not on measured memory.
- A very large trace is not shown in full: metadata beyond the budget is left out, and error messages beyond 512 KB in total are shortened. Both are marked.
- The app itself has no time limit for clients that stop reading an answer. The supplied Caddy setup has one; without a proxy, such a client keeps its share. The setup does not offer HTTP/3, because that limit was not tested with it.
- Someone with two identities, for example an account and an API key, who keeps a large download open with each can make large reads of others wait or fail as "busy" until the proxy ends the downloads. Only admins and owners can create keys.
- Reading pages has no rate limit, and the text of a trace is loaded before room for it is reserved. Many requests of members at once slow the app down for everyone.
- Small batches that update many spans can cause seconds of work in PostgreSQL. The more workspaces flood the app, the longer the others wait for scoring.
- A workspace can hold only one waiting evaluation run with answers of about 4 MB at a time; others get 503 and must be sent again.
- When several updates of one record in the same batch exceed 128 KB of metadata together, the metadata of all of them is dropped.
- An owner who adds a member learns whether an address already belongs to another workspace.
- A key holder who sends the largest allowed batches all the time can keep the process busy: each one takes up to about 0.3 seconds, and only their number is limited.
- Without a trusted proxy the app cannot tell clients apart by address, so a flood of sign-in attempts makes `/login` answer "busy" to everyone. The rest of the app keeps working.
