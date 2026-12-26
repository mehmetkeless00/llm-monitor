import "server-only";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db, type Executor } from "../db/client";
import { memberships, organizations, sessions, users } from "../db/schema";
import { hashToken, randomToken } from "../lib/crypto";
import type { AuthContext } from "./context";

export const SESSION_DAYS = 7;

export async function createSession(userId: string, orgId: string, tx: Executor = db()) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  await tx.insert(sessions).values({ tokenHash: hashToken(token), userId, orgId, expiresAt });
  return { token, expiresAt };
}

/**
 * Role and membership are read on every request, so removing someone or changing
 * their role takes effect at once.
 */
export async function readSession(token: string): Promise<AuthContext | null> {
  const tokenHash = hashToken(token);
  const [row] = await db()
    .select({
      userId: users.id,
      userName: users.name,
      userEmail: users.email,
      orgId: organizations.id,
      orgName: organizations.name,
      isDemo: organizations.isDemo,
      role: memberships.role,
      lastSeenAt: sessions.lastSeenAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(organizations, eq(organizations.id, sessions.orgId))
    .innerJoin(memberships, and(eq(memberships.orgId, sessions.orgId), eq(memberships.userId, sessions.userId)))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, sql`now()`), isNull(users.disabledAt)));
  if (!row) return null;
  const { lastSeenAt, ...context } = row;
  if (Date.now() - lastSeenAt.getTime() > 5 * 60_000) {
    await db().update(sessions).set({ lastSeenAt: new Date() }).where(eq(sessions.tokenHash, tokenHash));
  }
  return context;
}

export async function deleteSession(token: string): Promise<void> {
  await db().delete(sessions).where(eq(sessions.tokenHash, hashToken(token)));
}

export async function deleteUserSessions(userId: string, tx: Executor = db()): Promise<void> {
  await tx.delete(sessions).where(eq(sessions.userId, userId));
}

export async function deleteExpiredSessions(): Promise<number> {
  const result = await db().delete(sessions).where(lt(sessions.expiresAt, sql`now()`));
  return result.rowCount ?? 0;
}
