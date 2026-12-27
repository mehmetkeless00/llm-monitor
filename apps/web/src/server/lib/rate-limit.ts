import "server-only";
import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { AppError } from "./errors";

export type RateLimit = { limit: number; remaining: number; resetSeconds: number };

/** Forgets a counter, for limits that should count failures only. */
export async function clearRateLimit(key: string): Promise<void> {
  await db().execute(sql`delete from rate_limits where key = ${key}`);
}

/** Fixed window, counted in PostgreSQL so several app instances share one limit. */
export async function rateLimit(key: string, limit: number, windowSeconds: number, cost = 1): Promise<RateLimit> {
  const window = sql`make_interval(secs => ${windowSeconds})`;
  const { rows } = await db().execute<{ count: number; reset: number }>(sql`
    insert into rate_limits as r (key, window_start, count) values (${key}, now(), ${cost})
    on conflict (key) do update set
      count = case when r.window_start <= now() - ${window} then ${cost} else r.count + ${cost} end,
      window_start = case when r.window_start <= now() - ${window} then now() else r.window_start end
    returning count, ceil(extract(epoch from window_start + ${window} - now()))::int as reset`);
  const { count, reset } = rows[0]!;
  const resetSeconds = Math.max(1, reset);
  if (count > limit) {
    throw new AppError("rate_limited", `Too many requests. Try again in ${resetSeconds} seconds.`, {
      headers: { "retry-after": String(resetSeconds) },
    });
  }
  return { limit, remaining: limit - count, resetSeconds };
}
