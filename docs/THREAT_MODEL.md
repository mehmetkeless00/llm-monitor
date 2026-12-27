# Threat model

Covers version 0.1.0 as of 2026-12-27: the web app with its HTTP API, the worker, PostgreSQL, and the TypeScript and Python SDKs. Advice for operators and the list of open problems are in [SECURITY.md](SECURITY.md).

## Assets

| Asset | Why it matters |
| --- | --- |
| Prompts, answers, metadata, error messages | Often contain personal data, business secrets and credentials |
| Published prompts | Applications load them at run time. Changing one changes how those applications behave |
| Datasets and evaluation results | Copies of real inputs; the basis of release decisions |
| Project API keys, session tokens, password hashes, `AUTH_SECRET` | Give access to all of the above |
| Provider keys in the server's environment | Can spend money |
| Metrics, cost and alerts | People act on them, so false data does harm |
| Availability | Applications keep running without the platform, but telemetry is lost |

## Actors

| Actor | Can do |
| --- | --- |
| Anonymous visitor | Reach the sign-in and setup pages, `/api/v1/health`, and the API without a valid key |
| Demo visitor | Anonymous, but with a member's rights in the demo organization when `DEMO_MODE` is on |
| API key holder | Send telemetry to one environment; read prompts and datasets and submit runs in one project |
| Viewer, member, admin, owner | Read; also change content; also manage projects, keys and prices; also manage people |
| Member of another organization | The above, but for another tenant |
| End user of a monitored application | Controls text that ends up in telemetry, without an account here |
| Model provider | Receives the content of model runs and returns text that is stored |
| Operator | Controls the server, the environment and the database. Trusted |

## Trust boundaries and data flow

```
 end user text                                         model provider (optional)
      |                                                        ^
      v                                                        | (5)
 application + SDK --(1)--> /api/v1 ----> services --(4)--> PostgreSQL
                                            ^                  ^
 browser ----------(2)--> pages, actions ---+                  |
                                                               |
 operator ---------(3)--> environment ----> app, worker -------+
```

1. **Application to API.** Bearer key. Everything in the body is untrusted, even from a valid key: it can hold text of end users.
2. **Browser to app.** Session cookie. Ids, filters and forms are untrusted.
3. **Operator to process.** Environment variables are trusted. Provider addresses come only from here.
4. **App and worker to database.** One database role with full rights. The database does not separate tenants, so an error in a service or an SQL injection would cross tenants.
5. **App and worker to provider.** Prompts and dataset content leave the installation. The reply is untrusted.

Ingestion: check the key, count the request, read the body up to its limit, validate, mask, store in one transaction. Masking happens in memory before the first write of telemetry. Reading: check the session, membership and role, resolve the project inside the organization, query, render as text.

## STRIDE

"Open" marks a problem that was confirmed and not fixed on the date above.

| Threat | Mitigation | Residual risk |
| --- | --- | --- |
| **Spoofing** | | |
| Guessing passwords | scrypt, 12 characters at least, 10 attempts per account in 15 minutes, equal time for unknown accounts | No second factor. A stranger can still use up the count for browsers that never signed in to the account |
| Stolen session cookie | `HttpOnly`, `Secure` and `__Host-` on HTTPS, HMAC in the database, 7 days, ended by password change and removal | Usable until it ends. No list of sessions |
| Old password after a reset | A reset deletes all sessions | None known: a sign-in checks the password again when it creates the session |
| Stolen API key | HMAC in the database, expiry, rotation, revocation | No restriction by address or by action. SDKs allow plain HTTP |
| Someone else completes the setup | A lock allows one setup. `SETUP_TOKEN` is needed in production | Open in development mode, which listens on 127.0.0.1 |
| **Tampering** | | |
| Cross-site requests | Origin check by Next.js, `SameSite=Lax` | Depends on the proxy passing the host correctly |
| SQL injection | Bound parameters, fixed sort lists | One database role for everything |
| False telemetry | A key writes only to its own environment; spans cannot move between traces | A key holder can invent or overwrite telemetry of that environment |
| Harmful change to a prompt | Needs the member role; published versions cannot be edited; publishing is audited | One member is enough; there is no second approval |
| Prompt injection into the judge | Content is JSON inside one field, the instruction names it as data, the reply must match an exact format | Cannot be excluded. Scores by a model are advice |
| **Repudiation** | | |
| Denying an action | Audit entries are written in the same transaction as the change | Failed sign-ins, edits of drafts and dataset items, and reads are not recorded. Whoever controls the database can change the log |
| **Information disclosure** | | |
| Reading another tenant | Organization check in every service, "not found" for foreign records | No second barrier in the database |
| Secrets in telemetry | Masking before storage, payload storage can be switched off, retention | Patterns miss much. Names, tags, native metadata and error messages are stored even with the switch off |
| Script in telemetry steals data | Rendered as text, nonce-based policy, `connect-src 'self'` | `style-src` allows inline styles |
| Logs and error messages | Request id only for callers; query parameters removed | Page errors logged by Next.js can hold filter values |
| Server used to reach internal addresses | No address comes from a user; redirects refused; remote schema references refused | The operator's own `OLLAMA_BASE_URL` and `OPENAI_BASE_URL` are used as given |
| Database or backup copied | Keys and tokens are HMACs, passwords are scrypt hashes | Prompts and answers are readable |
| **Denial of service** | | |
| Large or compressed bodies | Limit on unpacked bytes, 500 events per ingest batch, bounded depth and field sizes. Form bodies are checked before Next.js decodes them | The largest allowed body still costs some processing time |
| Many bodies at once | Budgets for memory, for what is received and for what is loaded, a share per workspace, workspaces take turns | The budgets are estimates. Several workspaces together can use them up; others then get 503 for a while |
| Expensive rules | RE2, a clock on every step, one budget per request, 15 seconds per workspace and minute, one request at a time | Up to a quarter of the time of the web process per workspace, in steps of up to half a second |
| Slow queries | 20 second limit per statement, range of at most 400 days, partial indexes | Signed-in users have no limit on reading |
| Sign-in floods | Limit per account, and per address behind a trusted proxy | A flood can make `/login` answer 503 for everyone |
| Filling the disk | Requests per minute per key, retention | No limit on volume, none at all for people and demo visitors |
| **Elevation of privilege** | | |
| Acting above one's role | Role checked in the service and read again on every request; member changes re-read it under a lock | None found |
| Taking over an account by adding its email | Addresses that belong to another workspace are refused | None found |
| Code execution through formulas or schemas | Own interpreter; Ajv with strict options | Ajv generates code from schemas, so this rests on Ajv. The time limit is not a sandbox |
| Spending money | API keys and demo visitors cannot use paid providers | Any member can, without a limit on runs |
| Compromised dependency | Lockfile, three-day minimum age, install scripts blocked, audit in CI | Container images are pinned by tag, not by digest |

## Assumptions

- The operator, the host and the database server are trusted, and PostgreSQL is not reachable from outside.
- A TLS proxy is in front of every installation that others can reach, and it sets `X-Forwarded-For` if `TRUST_PROXY` is on.
- `AUTH_SECRET` is random and secret.
- Owners of an organization are trusted within it. They can set the passwords of its members.
- Applications that hold a key are run by the organization that owns the project.
- One installation serves organizations that trust its operator. Setup creates a single organization; the demo is the second.

## Out of scope

- Attackers with access to the server, its environment, the database or its backups
- What model providers do with the content they receive
- The security of the monitored applications
- Flooding of the network, which belongs to the proxy or the hosting provider
- Side channels between processes on the same machine
