import "server-only";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { env } from "../lib/env";
import { logger } from "../lib/logger";
import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema>;
/** What a service function accepts, so it can run inside a caller's transaction. */
export type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

// Next.js reloads modules in development; keep one pool across reloads.
const holder = globalThis as unknown as { __llmMonitorPool?: Pool };

export function pool(): Pool {
  if (!holder.__llmMonitorPool) {
    const created = new Pool({
      connectionString: env().DATABASE_URL,
      max: env().DATABASE_POOL_MAX,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      statement_timeout: 20_000,
      // Above the limit of the server: ends the wait when the connection died without a word.
      query_timeout: 25_000,
      options: "-c timezone=UTC",
    });
    created.on("error", (error) => logger.error({ message: error.message }, "idle database client failed"));
    holder.__llmMonitorPool = created;
  }
  return holder.__llmMonitorPool;
}

let instance: Database | undefined;
export function db(): Database {
  return (instance ??= drizzle(pool(), { schema }));
}

export async function closeDb(): Promise<void> {
  const open = holder.__llmMonitorPool;
  holder.__llmMonitorPool = undefined;
  instance = undefined;
  await open?.end();
}
