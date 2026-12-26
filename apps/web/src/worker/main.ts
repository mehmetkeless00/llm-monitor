import { closeDb } from "../server/db/client";
import { logger } from "../server/lib/logger";
import { closeLocks, jobs, runJob, type Job } from "./jobs";

const once = process.argv.includes("--once");
const stop = new AbortController();
const stopping = () => stop.signal.aborted;

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    // A second signal means the person does not want to wait.
    if (stopping()) process.exit(1);
    logger.info({ signal }, "worker stopping after the current jobs");
    stop.abort();
  });
}

const pause = (seconds: number) =>
  new Promise<void>((resolve) => {
    if (stopping()) return resolve();
    const done = () => {
      clearTimeout(timer);
      stop.signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, seconds * 1000);
    stop.signal.addEventListener("abort", done);
  });

async function loop(job: Job): Promise<void> {
  while (!stopping()) {
    await runJob(job, stopping);
    await pause(job.everySeconds);
  }
}

if (once) {
  const results = await Promise.all(jobs.map((job) => runJob(job, stopping)));
  if (results.includes("failed")) process.exitCode = 1;
} else {
  logger.info({ jobs: jobs.map((job) => job.name) }, "worker started");
  await Promise.all(jobs.map(loop));
}
await Promise.all([closeLocks(), closeDb()]);
if (!once) logger.info("worker stopped");
