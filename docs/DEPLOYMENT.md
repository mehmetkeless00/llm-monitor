# Deployment

> The image, the compose stack and the HTTPS setup were built and run on 2026-12-27 on an ARM machine with `DOMAIN=localhost`; see the [test report](TEST_REPORT.md#docker-and-https). The CI workflow builds and starts the image on x86 as well.

## Checklist

1. PostgreSQL 15 or later with the `pg_trgm` extension available, and backups.
2. `AUTH_SECRET` from a secret store: `openssl rand -hex 32`. Changing it later signs everyone out **and invalidates every API key**.
3. `APP_URL` set to the public `https://` address. This turns on `Secure` cookies and HSTS.
4. A TLS proxy in front, for example [the one below](#docker-compose-with-https). It must pass the public `Host`, set `X-Forwarded-For`, and limit body size and time. Then set `TRUST_PROXY=true`, and `TRUST_PROXY_HOPS` to the number of proxies in a row.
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

## Docker Compose with HTTPS

`docker-compose.https.yml` adds [Caddy](https://caddyserver.com) in front, configured in `deploy/Caddyfile`. It gets and renews the certificate itself. The DNS name must point to the machine, and ports 80 and 443 must be open.

```bash
echo "DOMAIN=monitor.example.com" >> .env   # next to the secrets from above
docker compose -f docker-compose.yml -f docker-compose.https.yml up --build -d
```

- `APP_URL` is made from `DOMAIN`, and `TRUST_PROXY` is on. The port of the app itself is no longer published.
- To try it on one machine, use `DOMAIN=localhost HTTP_PORT=8088 HTTPS_PORT=8443` and open https://localhost:8443. The browser warns, because Caddy signs that certificate itself.
- There is no limit of requests per address at the proxy; Caddy needs a plugin for that. The app has its own limits for sign-in and API keys.

With nginx instead, these lines matter:

```nginx
client_max_body_size 256k;
client_body_timeout 60s;
location /api/ {
    client_max_body_size 10m;
    # and the same proxy_ lines as below
}
location / {
    proxy_pass http://127.0.0.1:3100;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
}
```

The nginx lines were not tested. Any other proxy needs a time limit for clients that stop reading a response, because the app has none of its own.

## Backup and restore

```bash
docker compose exec -T db pg_dump -U llm_monitor -Fc llm_monitor > backup.dump

# Restore replaces everything. Stop the app first.
docker compose stop app worker
docker compose exec -T db psql -U llm_monitor -d postgres -c "drop database llm_monitor" -c "create database llm_monitor"
docker compose exec -T db pg_restore -U llm_monitor -d llm_monitor --exit-on-error < backup.dump
docker compose up -d
```

With HTTPS, add the two `-f` options from above to the last command. Keep `AUTH_SECRET` with the backup, or no API key in it will work. Schedule the first command, encrypt the file, and try the restore once.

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
| Proxy body limit | For `/api/`, at least 9 MB for imports and at least `INGEST_MAX_BODY_BYTES` (4 MB by default). 256 KB is enough elsewhere. Set a request timeout there too. |
| `INGEST_MAX_BODY_BYTES` | A body may hold at most 400,000 values, whatever this limit is. Raise `APP_MEMORY` with it. |
| `APP_MEMORY` | Memory limit of the app container, 1 GB by default. The app budgets for request bodies fit this size, so do not go below it. |

## Data growth

Payloads take most of the space. Set a retention period per project, or switch payload storage off. Deleted rows are reclaimed by autovacuum.

## Upgrades

Migrations only move forward. Back up, run `migrate`, then replace the app and the worker. Prices from a new catalogue are added on migration and never change costs already stored.

## Monitoring

`GET /api/v1/health` answers `200` when the database does. Logs are JSON lines with a request id and never contain prompts, answers or keys. Watch for the message `unhandled error` and for jobs that log `job failed`.
