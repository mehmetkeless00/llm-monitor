# Deployment

> The Docker image, the compose file and the CI workflow were written on a machine without a running Docker daemon. `docker compose config` accepts the file; the image build itself has not been run. Check it before you rely on it.

## Checklist

1. PostgreSQL 15 or later with the `pg_trgm` extension available, and backups.
2. `AUTH_SECRET` from a secret store: `openssl rand -hex 32`. Changing it later signs everyone out **and invalidates every API key**.
3. `APP_URL` set to the public `https://` address. This turns on `Secure` cookies and HSTS.
4. A TLS proxy in front. Set `TRUST_PROXY=true` only if the proxy overwrites `X-Forwarded-For`; otherwise clients could choose their own address and avoid limits per IP.
5. `DEMO_MODE=false`, and do not seed the demo workspace. In demo mode every visitor can sign in to it.
6. `SETUP_TOKEN` (at least 16 characters) set for the first start. In production `/setup` stays closed without it.
7. Exactly one migration run per release, before the new version starts.
8. At least one worker. Without it alerts are not checked, old data is not deleted and model-based evaluations stay queued.

## Docker Compose

```bash
# Once. POSTGRES_PASSWORD goes into a URL, so use letters and digits only.
(umask 077; for name in AUTH_SECRET POSTGRES_PASSWORD SETUP_TOKEN; do echo "$name=$(openssl rand -hex 32)"; done > .env)
echo "APP_URL=https://monitor.example.com" >> .env

docker compose up --build -d
```

Compose reads `.env` from the root on every start. The app is published on `127.0.0.1:3100` for the proxy to reach. Back the file up: losing `AUTH_SECRET` invalidates all keys, and the database keeps the first `POSTGRES_PASSWORD`.

## Without Docker

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm --filter web build:scripts

cd apps/web
node dist/migrate.mjs
cp -r .next/static .next/standalone/apps/web/.next/static
node .next/standalone/apps/web/server.js   # PORT and HOSTNAME are read from the environment
node dist/worker.mjs                       # separate process
```

All commands read the variables described in `.env.example` from the environment. For a trial on one machine, `pnpm start` does the copy, reads the root `.env` and listens on 127.0.0.1:3100.

## Sizing

| Setting | Note |
| --- | --- |
| `DATABASE_POOL_MAX` | Connections per process. The worker opens a few more for its locks. Keep the sum below `max_connections`. |
| PgBouncer | Use session mode for the worker: its locks belong to a session. |
| Proxy body limit | At least `INGEST_MAX_BODY_BYTES` (4 MB by default). Set a request timeout there too. |

## Data growth

Payloads take most of the space. Set a retention period per project, or switch payload storage off. Deleted rows are reclaimed by autovacuum.

## Upgrades

Migrations only move forward. Back up, run `migrate`, then replace the app and the worker. Prices from a new catalogue are added on migration and never change costs already stored.

## Monitoring

`GET /api/v1/health` answers `200` when the database does. Logs are JSON lines with a request id and never contain prompts, answers or keys. Watch for the message `unhandled error` and for jobs that log `job failed`.
