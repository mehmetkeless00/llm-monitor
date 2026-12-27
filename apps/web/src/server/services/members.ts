import "server-only";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { emailSchema, passwordSchema } from "../auth/accounts";
import { authorize, type AuthContext } from "../auth/context";
import type { Role } from "../auth/permissions";
import { createSession, deleteUserSessions } from "../auth/sessions";
import { db, type Executor } from "../db/client";
import { memberships, role as roleEnum, sessions, users } from "../db/schema";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { AppError, notFound } from "../lib/errors";
import { rateLimit } from "../lib/rate-limit";
import { recordAudit } from "./audit";
import { isUuid } from "./sql";

export type MemberView = { userId: string; name: string; email: string; role: Role; joinedAt: Date; isYou: boolean };

export async function listMembers(ctx: AuthContext): Promise<MemberView[]> {
  authorize(ctx, "members");
  const rows = await db()
    .select({ userId: users.id, name: users.name, email: users.email, role: memberships.role, joinedAt: memberships.createdAt })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.orgId, ctx.orgId))
    .orderBy(memberships.createdAt, users.id);
  return rows.map((row) => ({ ...row, isYou: row.userId === ctx.userId }));
}

/**
 * Every change to members goes through here, one at a time per organization. The
 * caller's role is read again under the lock: an owner demoted a moment ago has no say.
 */
async function changeMembers<T>(ctx: AuthContext, change: (tx: Executor) => Promise<T>): Promise<T> {
  authorize(ctx, "members");
  return db().transaction(async (tx) => {
    const { rows } = await tx.execute<{ is_demo: boolean }>(sql`select is_demo from organizations where id = ${ctx.orgId} for update`);
    if (!rows[0]) throw notFound("Workspace");
    if (rows[0].is_demo) throw new AppError("forbidden", "Members of the demo workspace cannot be changed.");
    const [actor] = await tx
      .select({ role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.orgId, ctx.orgId), eq(memberships.userId, ctx.userId)));
    authorize({ ...ctx, role: actor?.role ?? "viewer" }, "members");
    return change(tx);
  });
}

async function requireMember(tx: Executor, ctx: AuthContext, userId: string) {
  if (!isUuid(userId)) throw notFound("Member");
  const [row] = await tx
    .select({ role: memberships.role, email: users.email, name: users.name, joinedAt: memberships.createdAt })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.orgId, ctx.orgId), eq(memberships.userId, userId)));
  if (!row) throw notFound("Member");
  return row;
}

async function keepOneOwner(tx: Executor, ctx: AuthContext, leaving: string): Promise<void> {
  const [other] = await tx
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(and(eq(memberships.orgId, ctx.orgId), eq(memberships.role, "owner"), ne(memberships.userId, leaving)))
    .limit(1);
  if (!other) throw new AppError("conflict", "A workspace needs at least one owner. Make someone else an owner first.");
}

const roleSchema = z.enum(roleEnum.enumValues);
export const addMemberSchema = z.object({
  email: emailSchema,
  name: z.string().trim().min(1, "Enter a name.").max(100),
  role: roleSchema,
  /** Tell them in person; they can change it after signing in. */
  password: passwordSchema,
});

/**
 * Creates an account in this workspace. An email that belongs to another workspace is
 * refused: accepting it would let one workspace set or take over another's login. An
 * account that belongs to no workspace any more is opened again with the new password.
 */
export async function addMember(ctx: AuthContext, input: z.input<typeof addMemberSchema>): Promise<MemberView> {
  authorize(ctx, "members");
  const data = addMemberSchema.parse(input);
  const passwordHash = await hashPassword(data.password);
  return changeMembers(ctx, async (tx) => {
    let [user] = await tx.insert(users).values({ email: data.email, name: data.name, passwordHash }).onConflictDoNothing().returning();
    if (!user) {
      // The row lock makes two workspaces that add the same free account take turns.
      const [existing] = await tx.select().from(users).where(eq(users.email, data.email)).for("update");
      const [membership] = await tx.select({ orgId: memberships.orgId }).from(memberships).where(eq(memberships.userId, existing!.id)).limit(1);
      if (membership?.orgId === ctx.orgId) throw new AppError("conflict", "This person is already a member.");
      if (membership || existing!.disabledAt) throw new AppError("conflict", "This email address cannot be added. Use another one.");
      await deleteUserSessions(existing!.id, tx);
      [user] = await tx.update(users).set({ name: data.name, passwordHash }).where(eq(users.id, existing!.id)).returning();
    }
    const [membership] = await tx.insert(memberships).values({ orgId: ctx.orgId, userId: user!.id, role: data.role }).returning();
    await recordAudit(tx, ctx, "member.added", { type: "user", id: user!.id }, { email: data.email, role: data.role });
    return { userId: user!.id, name: user!.name, email: user!.email, role: data.role, joinedAt: membership!.createdAt, isYou: false };
  });
}

export async function changeMemberRole(ctx: AuthContext, userId: string, role: Role): Promise<MemberView> {
  authorize(ctx, "members");
  const next = roleSchema.parse(role);
  return changeMembers(ctx, async (tx) => {
    const member = await requireMember(tx, ctx, userId);
    if (member.role !== next) {
      if (member.role === "owner") await keepOneOwner(tx, ctx, userId);
      await tx.update(memberships).set({ role: next }).where(and(eq(memberships.orgId, ctx.orgId), eq(memberships.userId, userId)));
      await recordAudit(tx, ctx, "member.role_changed", { type: "user", id: userId }, { email: member.email, from: member.role, to: next });
    }
    return { userId, name: member.name, email: member.email, role: next, joinedAt: member.joinedAt, isYou: userId.toLowerCase() === ctx.userId };
  });
}

/** Ends their access and their sessions here. The account row stays, so past audit entries keep a name. */
export async function removeMember(ctx: AuthContext, userId: string): Promise<void> {
  await changeMembers(ctx, async (tx) => {
    const member = await requireMember(tx, ctx, userId);
    if (member.role === "owner") await keepOneOwner(tx, ctx, userId);
    await tx.delete(memberships).where(and(eq(memberships.orgId, ctx.orgId), eq(memberships.userId, userId)));
    await tx.delete(sessions).where(and(eq(sessions.orgId, ctx.orgId), eq(sessions.userId, userId)));
    await recordAudit(tx, ctx, "member.removed", { type: "user", id: userId }, { email: member.email, role: member.role });
  });
}

/** Sets a new password for a member and signs them out everywhere. */
export async function resetMemberPassword(ctx: AuthContext, userId: string, newPassword: string): Promise<void> {
  authorize(ctx, "members");
  // A stolen session must not be able to replace its own password without knowing it.
  // PostgreSQL reads ids in any case, so this comparison must too.
  if (userId.toLowerCase() === ctx.userId) throw new AppError("invalid_request", "Change your own password in your account settings.");
  const passwordHash = await hashPassword(passwordSchema.parse(newPassword));
  await changeMembers(ctx, async (tx) => {
    const member = await requireMember(tx, ctx, userId);
    const [elsewhere] = await tx
      .select({ orgId: memberships.orgId })
      .from(memberships)
      .where(and(eq(memberships.userId, userId), ne(memberships.orgId, ctx.orgId)))
      .limit(1);
    if (elsewhere) throw new AppError("forbidden", "This person also belongs to another workspace and must change the password themselves.");
    await tx.update(users).set({ passwordHash }).where(eq(users.id, userId));
    await deleteUserSessions(userId, tx);
    await recordAudit(tx, ctx, "member.password_reset", { type: "user", id: userId }, { email: member.email });
  });
}

export const changePasswordSchema = z.object({ currentPassword: z.string().max(200), newPassword: passwordSchema });

/**
 * For the signed-in person, any role. Ends every session, including this one, and
 * returns a new one: pass it to `startSession` so the person stays signed in.
 */
export async function changeOwnPassword(
  ctx: AuthContext,
  input: z.input<typeof changePasswordSchema>,
): Promise<{ token: string; expiresAt: Date }> {
  if (ctx.isDemo) throw new AppError("forbidden", "The demo account's password cannot be changed.");
  await rateLimit(`password:${ctx.userId}`, 10, 15 * 60);
  const data = changePasswordSchema.parse(input);
  const [user] = await db().select().from(users).where(eq(users.id, ctx.userId));
  if (!user || !(await verifyPassword(data.currentPassword, user.passwordHash))) {
    throw new AppError("invalid_request", "The current password is incorrect.");
  }
  const passwordHash = await hashPassword(data.newPassword);
  return db().transaction(async (tx) => {
    // Matching the old hash as well stops this from undoing a reset that happened meanwhile.
    const changed = await tx
      .update(users)
      .set({ passwordHash })
      .where(and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash)))
      .returning({ id: users.id });
    if (!changed.length) throw new AppError("conflict", "The password was changed at the same time. Sign in again.");
    await deleteUserSessions(user.id, tx);
    await recordAudit(tx, ctx, "member.password_changed", { type: "user", id: user.id });
    return createSession(user.id, ctx.orgId, tx);
  });
}
