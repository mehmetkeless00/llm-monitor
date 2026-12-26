import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { deleteExpiredSessions } from "../auth/sessions";
import { db } from "../db/client";

const BATCH = 1_000;
/** docs/API.md promises that an event id is remembered for this long. */
const EVENT_ID_DAYS = 7;

export type RetentionSummary = { traces: number; eventIds: number; rateLimits: number; sessions: number };

/** Small transactions, so ingestion never waits long for a lock held here. */
async function inBatches(statement: SQL): Promise<number> {
  let total = 0;
  for (;;) {
    const { rowCount } = await db().execute(statement);
    total += rowCount ?? 0;
    if ((rowCount ?? 0) < BATCH) return total;
  }
}

/**
 * Deletes what is past its time: traces (with their spans and payloads) older than the
 * project allows, event ids after seven days, old counters and expired sessions.
 */
export async function runRetention(options: { now?: Date } = {}): Promise<RetentionSummary> {
  const now = sql`${(options.now ?? new Date()).toISOString()}::timestamptz`;
  const { rows: limited } = await db().execute<{ id: string; days: number }>(sql`
    select id, retention_days as days from projects where retention_days is not null`);
  let traces = 0;
  for (const { id, days } of limited) {
    // A trace that is being written to right now is skipped and goes next time.
    traces += await inBatches(sql`
      delete from traces where project_id = ${id} and id in (
        select id from traces where project_id = ${id} and started_at < ${now} - make_interval(days => ${days})
        order by started_at limit ${BATCH} for update skip locked)`);
  }
  const eventIds = await inBatches(sql`
    delete from ingest_events where ctid = any(array(
      select ctid from ingest_events where received_at < ${now} - make_interval(days => ${EVENT_ID_DAYS})
      limit ${BATCH} for update skip locked))`);
  // The longest window in use is 15 minutes.
  const rateLimits = await inBatches(sql`
    delete from rate_limits where key in (
      select key from rate_limits where window_start < ${now} - interval '1 day' limit ${BATCH} for update skip locked)`);
  return { traces, eventIds, rateLimits, sessions: await deleteExpiredSessions() };
}
