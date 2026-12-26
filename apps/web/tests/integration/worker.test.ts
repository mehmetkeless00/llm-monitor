import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createSession, readSession } from "@/server/auth/sessions";
import { closeDb, db } from "@/server/db/client";
import { ingestEvents, projects, rateLimits, sessions, spanPayloads, spans, traces } from "@/server/db/schema";
import { hashToken } from "@/server/lib/crypto";
import { ingest } from "@/server/services/ingest";
import { runRetention } from "@/server/services/retention";
import { closeLocks, runJob } from "@/worker/jobs";
import { createTenant } from "./helpers";

afterAll(async () => {
  await closeLocks();
  await closeDb();
});
const days = (n: number) => new Date(Date.now() - n * 86_400_000);

describe("runRetention", () => {
  it("deletes old traces with everything below them, only where a limit is set", async () => {
    const [limited, unlimited] = await Promise.all([createTenant(), createTenant()]);
    await db().update(projects).set({ retentionDays: 30 }).where(eq(projects.id, limited.project.id));
    for (const { key } of [limited, unlimited]) {
      await ingest(key, [31, 29].flatMap((age) => [
        { id: randomUUID(), type: "trace", body: { id: `d${age}`, startedAt: days(age).toISOString() } },
        { id: randomUUID(), type: "span", body: { id: `s${age}`, traceId: `d${age}`, input: "x" } },
      ]));
    }
    // More than one batch.
    await db().execute(sql`insert into traces (project_id, id, environment_id, name, started_at)
      select ${limited.project.id}, 'old-' || n, ${limited.environment.id}, 'n', now() - interval '40 days' from generate_series(1, 2300) n`);
    expect((await runRetention()).traces).toBe(2301);
    const left = async (project: string) => [
      (await db().select().from(traces).where(eq(traces.projectId, project))).map((row) => row.id).sort(),
      (await db().select().from(spans).where(eq(spans.projectId, project))).length,
      (await db().select().from(spanPayloads).where(eq(spanPayloads.projectId, project))).length,
    ];
    expect(await left(limited.project.id)).toEqual([["d29"], 1, 1]);
    expect(await left(unlimited.project.id)).toEqual([["d29", "d31"], 2, 2]);
  });

  it("forgets event ids after seven days, old counters and expired sessions", async () => {
    const t = await createTenant();
    const [oldKey, newKey] = [`test:${randomUUID()}`, `test:${randomUUID()}`];
    await db().insert(ingestEvents).values([{ projectId: t.project.id, eventId: "old", receivedAt: days(7.1) }, { projectId: t.project.id, eventId: "new", receivedAt: days(6.9) }]);
    await db().insert(rateLimits).values([{ key: oldKey, windowStart: days(2), count: 1 }, { key: newKey, windowStart: new Date(), count: 1 }]);
    const [expired, valid] = await Promise.all([createSession(t.ctx.userId, t.org.id), createSession(t.ctx.userId, t.org.id)]);
    await db().update(sessions).set({ expiresAt: days(1) }).where(eq(sessions.tokenHash, hashToken(expired.token)));
    const summary = await runRetention();
    expect(summary.eventIds).toBeGreaterThanOrEqual(1);
    expect((await db().select().from(ingestEvents).where(eq(ingestEvents.projectId, t.project.id))).map((row) => row.eventId)).toEqual(["new"]);
    expect((await db().select().from(rateLimits).where(inArray(rateLimits.key, [oldKey, newKey]))).map((row) => row.key)).toEqual([newKey]);
    expect((await db().select().from(sessions).where(eq(sessions.userId, t.ctx.userId)))).toHaveLength(1);
    expect(await readSession(valid.token)).not.toBeNull();
  });
});

describe("runJob", () => {
  it("runs a job in one worker at a time and frees the lock afterwards", async () => {
    let finish = () => {};
    let runs = 0;
    const job = { name: `test-${randomUUID()}`, everySeconds: 1, run: () => new Promise<void>((resolve) => ((finish = resolve), runs++)) };
    const first = runJob(job);
    await expect.poll(() => runs).toBe(1);
    expect(await runJob(job)).toBe("busy");
    finish();
    expect(await first).toBe("done");
    const again = runJob(job);
    await expect.poll(() => runs).toBe(2);
    finish();
    expect(await again).toBe("done");
  });

  it("reports a failure without throwing, and can run again", async () => {
    let fail = true;
    const job = { name: `test-${randomUUID()}`, everySeconds: 1, run: async () => { if (fail) throw new Error("boom"); } };
    expect(await runJob(job)).toBe("failed");
    fail = false;
    expect(await runJob(job)).toBe("done");
  });
});
