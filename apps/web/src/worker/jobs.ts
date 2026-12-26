import "server-only";
import { Pool } from "pg";
import { env } from "../server/lib/env";
import { safeError } from "../server/lib/http";
import { logger } from "../server/lib/logger";
import { evaluateRules } from "../server/services/alerts";
import { processNextRun } from "../server/services/evaluations";
import { syncCatalog } from "../server/services/pricing";
import { runRetention } from "../server/services/retention";

export type Job = {
  name: string;
  /** Pause between the end of one run and the start of the next. */
  everySeconds: number;
  /** `stopping` lets a job with a queue finish its current item and leave the rest. */
  run: (stopping: () => boolean) => Promise<object | void>;
};

export const jobs: Job[] = [
  // Does nothing when the prices are already there, so a new release brings its prices along.
  { name: "price-catalogue", everySeconds: 86_400, run: () => syncCatalog() },
  { name: "alerts", everySeconds: 60, run: () => evaluateRules() },
  { name: "retention", everySeconds: 3600, run: () => runRetention() },
  {
    name: "evaluations",
    everySeconds: 3,
    run: async (stopping) => {
      let processed = 0;
      while (!stopping() && (await processNextRun())) processed++;
      return processed ? { processed } : undefined;
    },
  },
];

/**
 * Locks live on their own connections. Taken from the shared pool, a job would hold one
 * client while it waits for another, and a small pool would stop for good.
 */
let lockPool: Pool | undefined;
function locks(): Pool {
  if (!lockPool) {
    lockPool = new Pool({ connectionString: env().DATABASE_URL, max: jobs.length, connectionTimeoutMillis: 5_000 });
    lockPool.on("error", (error) => logger.error({ message: error.message }, "idle lock connection failed"));
  }
  return lockPool;
}

export async function closeLocks(): Promise<void> {
  const open = lockPool;
  lockPool = undefined;
  await open?.end();
}

/**
 * Runs a job unless another worker is running it now. Never throws: a failing job is
 * logged and tried again at its next turn.
 */
export async function runJob(job: Job, stopping: () => boolean = () => false): Promise<"done" | "busy" | "failed"> {
  const started = performance.now();
  try {
    const client = await locks().connect();
    let broken: Error | undefined;
    const onError = (error: Error) => (broken = error);
    client.on("error", onError);
    try {
      const { rows } = await client.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtext($1)) as locked", [`llm-monitor:job:${job.name}`]);
      if (!rows[0]!.locked) return "busy";
      const result = await job.run(stopping);
      if (result) logger.info({ job: job.name, ms: Math.round(performance.now() - started), ...result }, "job finished");
      return "done";
    } finally {
      // If the lock cannot be given back, closing the connection does it.
      const unlocked = await client.query("select pg_advisory_unlock_all()").then(() => true, () => false);
      client.off("error", onError);
      client.release(broken ?? !unlocked);
    }
  } catch (error) {
    logger.error({ job: job.name, err: safeError(error) }, "job failed");
    return "failed";
  }
}
