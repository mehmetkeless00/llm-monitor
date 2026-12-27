import "server-only";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { environments, memberships, organizations, projects, users } from "../db/schema";
import { hashPassword, hashToken, randomToken, safeEqual, verifyAgainstNothing, verifyPassword } from "../lib/crypto";
import { env } from "../lib/env";
import { AppError } from "../lib/errors";
import { clearRateLimit, rateLimit } from "../lib/rate-limit";
import { slugify } from "../lib/slug";
import { recordAudit } from "../services/audit";
import { createSession, deleteSession } from "./sessions";

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address.")).pipe(z.string().max(254));
export const passwordSchema = z
  .string()
  .min(12, "Use at least 12 characters.")
  .max(200, "Use at most 200 characters.");
const nameSchema = z.string().trim().min(1, "Enter a name.").max(100);

const badLogin = () => new AppError("unauthenticated", "Email or password is incorrect.");

/**
 * A browser that has signed in to an account keeps a token bound to it. It grants
 * nothing but its own counter of failed attempts. So a stranger who keeps guessing
 * locks out other strangers, not the owner of the account.
 */
const deviceProof = (email: string, id: string) => hashToken(`device:${email}:${id}`);
function newDevice(email: string): string {
  const id = randomToken(16);
  return `${id}.${deviceProof(email, id)}`;
}
function knownDevice(email: string, device: string | null | undefined): string | null {
  const [id, proof] = device?.split(".") ?? [];
  return id && proof && id.length < 64 && safeEqual(proof, deviceProof(email, id)) ? id : null;
}

/** `ip` is null when it cannot be trusted. Returns a session and a device token to keep. */
export async function login(input: { email: string; password: string }, ip: string | null, device?: string | null) {
  const email = z.string().trim().toLowerCase().max(254).safeParse(input.email);
  if (!email.success || typeof input.password !== "string" || input.password.length > 200) throw badLogin();
  const known = knownDevice(email.data, device);
  const counter = known ? `login:device:${known}` : `login:email:${email.data}`;
  // The address first: one that is blocked must not use up the attempts of an account.
  if (ip) await rateLimit(`login:ip:${ip}`, 50, 15 * 60);
  await rateLimit(counter, 10, 15 * 60);

  const [user] = await db().select().from(users).where(eq(users.email, email.data));
  const valid = user ? await verifyPassword(input.password, user.passwordHash) : await verifyAgainstNothing(input.password);
  if (!user || !valid || user.disabledAt) throw badLogin();
  await clearRateLimit(counter);

  const [membership] = await db()
    .select({ orgId: memberships.orgId })
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .orderBy(asc(memberships.createdAt))
    .limit(1);
  if (!membership) throw new AppError("forbidden", "This account does not belong to a workspace any more.");
  const session = await db().transaction(async (tx) => {
    // Checking a password takes a while. If it was reset or the account disabled
    // meanwhile, the sessions are already gone and no new one may appear.
    const [current] = await tx
      .select({ passwordHash: users.passwordHash, disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, user.id))
      .for("share");
    if (!current || current.passwordHash !== user.passwordHash || current.disabledAt) throw badLogin();
    await recordAudit(tx, { orgId: membership.orgId, userId: user.id }, "session.started", { type: "user", id: user.id });
    return createSession(user.id, membership.orgId, tx);
  });
  return { ...session, device: known ? device! : newDevice(user.email) };
}

export const DEMO_EMAIL = "demo@llm-monitor.invalid";

/** Signs in to the synthetic workspace. Only when DEMO_MODE is on. */
export async function loginToDemo(ip: string | null) {
  if (!env().DEMO_MODE) throw new AppError("not_found", "Demo mode is off.");
  // One counter for everybody has to be generous, or one visitor could use it up.
  await rateLimit(`login:demo:${ip ?? "all"}`, ip ? 60 : 1_000, 15 * 60);
  const [row] = await db()
    .select({ userId: users.id, orgId: organizations.id })
    .from(users)
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .innerJoin(organizations, eq(organizations.id, memberships.orgId))
    .where(and(eq(users.email, DEMO_EMAIL), eq(organizations.isDemo, true), isNull(users.disabledAt)));
  if (!row) throw new AppError("not_found", "The demo workspace is empty. Run `pnpm db:seed` first.");
  return createSession(row.userId, row.orgId);
}

export const logout = deleteSession;

/** Setup is possible until the first real (non-demo) workspace exists. In production it needs SETUP_TOKEN. */
export async function setupState(): Promise<"open" | "needs_token" | "locked" | "done"> {
  const [existing] = await db().select({ id: organizations.id }).from(organizations).where(eq(organizations.isDemo, false)).limit(1);
  if (existing) return "done";
  if (env().SETUP_TOKEN) return "needs_token";
  // Not judged by APP_URL: it says where the app should be, not who can reach it.
  return process.env.NODE_ENV === "production" ? "locked" : "open";
}

export const setupSchema = z.object({
  workspace: nameSchema,
  name: nameSchema,
  email: emailSchema,
  password: passwordSchema,
  setupToken: z.string().max(500).optional(),
});

/** Creates the first workspace, its owner and a starter project. */
export async function setup(input: unknown, ip: string | null) {
  const data = setupSchema.parse(input);
  const state = await setupState();
  if (state === "done") throw new AppError("conflict", "This instance is already set up. Sign in instead.");
  if (state === "locked") throw new AppError("forbidden", "Set SETUP_TOKEN on the server to finish the setup.");
  if (state === "needs_token" && !safeEqual(data.setupToken ?? "", env().SETUP_TOKEN!)) {
    // Only wrong tokens are counted, so nobody can keep out the person who has the right one.
    await rateLimit(`setup:${ip ?? "all"}`, 20, 15 * 60);
    throw new AppError("forbidden", "The setup token is incorrect.");
  }
  const passwordHash = await hashPassword(data.password);

  return db().transaction(async (tx) => {
    // Two people submitting at once: the second one waits, then sees the first.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('llm-monitor:setup'))`);
    const [existing] = await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.isDemo, false)).limit(1);
    if (existing) throw new AppError("conflict", "This instance is already set up. Sign in instead.");

    const [org] = await tx.insert(organizations).values({ name: data.workspace, slug: slugify(data.workspace) }).returning();
    const [user] = await tx.insert(users).values({ email: data.email, name: data.name, passwordHash }).returning();
    await tx.insert(memberships).values({ orgId: org!.id, userId: user!.id, role: "owner" });
    const [project] = await tx.insert(projects).values({ orgId: org!.id, name: "My project", slug: "my-project" }).returning();
    await tx.insert(environments).values(["production", "development"].map((name) => ({ projectId: project!.id, name })));
    await recordAudit(tx, { orgId: org!.id, userId: user!.id }, "workspace.created", { type: "organization", id: org!.id });
    return createSession(user!.id, org!.id, tx);
  });
}
