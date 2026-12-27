# LLM Monitor

Open-source LLM observability and evaluation. Modular monolith: Next.js 16 app (`apps/web`), a worker in the same package, PostgreSQL, and two SDKs (`packages/`). Read `docs/MASTER_PLAN.md` for definitions (model call, error rate, cost) before touching metrics.

## Commands (from the root)

- `pnpm db:up` starts a private PostgreSQL on 127.0.0.1:5545; `pnpm db:migrate`; `pnpm db:seed`
- `pnpm dev` (port 3100), `pnpm worker`
- `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`, `pnpm test:integration`, `pnpm test:sdk`, `pnpm test:python`, `pnpm test:e2e`
- Run independent checks at the same time in one command (`a & b & wait`), but never two `next build`/`next dev` processes: development happens on 8 GB of RAM.

## Rules

- **Layers**: `app/` parses and renders. `server/services/` holds SQL and rules. `server/domain/` is pure. Components get data as props and never import from `server/` (types are fine).
- **Tenancy**: a service takes `AuthContext` or `ApiKeyContext` as its first argument and calls `requireProject` / `readableProjectIds` / `authorize` itself. Never trust an id from the client. Another tenant's record is "not found", never "forbidden". Every new service gets a cross-tenant test.
- **Schema**: edit `src/server/db/schema.ts`, then `pnpm db:generate --name <what>`. Never edit an applied migration.
- **Errors**: throw `AppError` for expected failures; its message is shown to users. API routes are wrapped in `route()`.
- **Never log or put in an error**: prompts, responses, metadata, keys, tokens.
- **Memory**: received JSON goes through `readJson` with the lease of `route()`; stored JSON is selected as text and shortened in PostgreSQL, or parsed after `reserveRead`. A small request can name large records. New paths get a case in `security-stored.test.ts`.
- **Honest data**: no invented numbers. Unknown price means `NULL` cost plus an unpriced count. Demo data lives in the organization with `is_demo` and is labelled.
- **User-supplied regex** runs through `re2js`, never `RegExp`.
- **No paid calls**: provider adapters run only when configured, and tests use a local fake server.
- **Dependencies**: `minimumReleaseAge` is enforced. Pick an older version instead of adding an exclusion.
- Tests hit real PostgreSQL. Do not mock the database. Do not weaken a test to make it pass.
- Code comments say why, in one or two lines. No filler.

## Working on this machine

Ports 3000, 5544, 8000 and 8081 belong to other projects. Do not stop or reuse them.
