import "server-only";
import { desc, eq, sql } from "drizzle-orm";
import { authorize, type AuthContext } from "../auth/context";
import { db, type Executor } from "../db/client";
import { auditLogs, users, type JsonObject } from "../db/schema";

/** Pass the caller's transaction, so a change and its record are stored together. Never put a secret in `detail`. */
export async function recordAudit(
  tx: Executor,
  ctx: Pick<AuthContext, "orgId" | "userId">,
  action: string,
  target: { type: string; id: string },
  detail: JsonObject = {},
): Promise<void> {
  await tx.insert(auditLogs).values({ orgId: ctx.orgId, userId: ctx.userId, action, targetType: target.type, targetId: target.id, detail });
}

export type AuditEntry = {
  id: string;
  action: string;
  targetType: string;
  targetId: string;
  detail: JsonObject;
  createdAt: Date;
  userName: string | null;
  userEmail: string | null;
};

export async function listAudit(
  ctx: AuthContext,
  options: { limit?: number; offset?: number } = {},
): Promise<{ entries: AuditEntry[]; hasMore: boolean }> {
  authorize(ctx, "manage");
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const offset = Math.min(Math.max(Math.trunc(options.offset ?? 0), 0), 10_000);
  const rows = await db()
    .select({
      id: auditLogs.id,
      action: auditLogs.action,
      targetType: auditLogs.targetType,
      targetId: auditLogs.targetId,
      detail: auditLogs.detail,
      createdAt: auditLogs.createdAt,
      userName: users.name,
      userEmail: users.email,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.userId))
    .where(eq(auditLogs.orgId, ctx.orgId))
    .orderBy(sql`${auditLogs.createdAt} desc nulls last`, desc(auditLogs.id))
    .limit(limit + 1)
    .offset(offset);
  return { entries: rows.slice(0, limit), hasMore: rows.length > limit };
}
