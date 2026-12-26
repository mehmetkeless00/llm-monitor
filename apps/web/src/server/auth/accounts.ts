import "server-only";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { environments, memberships, organizations, projects, users } from "../db/schema";
import { hashPassword, safeEqual, verifyAgainstNothing, verifyPassword } from "../lib/crypto";
import { env } from "../lib/env";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rate-limit";
import { slugify } from "../lib/slug";
import { createSession, deleteSession } from "./sessions";

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address.")).pipe(z.string().max(254));
export const passwordSchema = z
  .string()
  .min(12, "Use at least 12 characters.")
  .max(200, "Use at most 200 characters.");
const nameSchema = z.string().trim().min(1, "Enter a name.").max(100);

const badLogin = () => new AppError("unauthenticated", "Email or password is incorrect.");

/** `ip` is null when it cannot be trusted; the per-account limit still applies. */
export async function login(input: { email: string; password: string }, ip: string | null) {
  const email = z.string().trim().toLowerCase().max(254).safeParse(input.email);
  if (!email.success || typeof input.password !== "string" || input.password.length > 200) throw badLogin();
  await rateLimit(`login:email:${email.data}`, 10, 15 * 60);
  if (ip) await rateLimit(`login:ip:${ip}`, 50, 15 * 60);

  const [user] = await db().select().from(users).where(eq(users.email, email.data));
  const valid = user ? await verifyPassword(input.password, user.passwordHash) : await verifyAgainstNothing(input.password);
  if (!user || !valid || user.disabledAt) throw badLogin();

  const [membership] = await db()
    .select({ orgId: memberships.orgId })
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .orderBy(asc(memberships.createdAt))
    .limit(1);
  if (!membership) throw new AppError("forbidden", "This account does not belong to a workspace any more.");
  return createSession(user.id, membership.orgId);
}

export const DEMO_EMAIL = "demo@llm-monitor.invalid";

/** Signs in to the synthetic workspace. Only when DEMO_MODE is on. */
export async function loginToDemo(ip: string | null) {
  if (!env().DEMO_MODE) throw new AppError("not_found", "Demo mode is off.");
  await rateLimit(`login:demo:${ip ?? "all"}`, 60, 15 * 60);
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

/** Setup is open until the first real (non-demo) workspace exists. */
export async function setupState(): Promise<"open" | "needs_token" | "locked" | "done"> {
  const [existing] = await db().select({ id: organizations.id }).from(organizations).where(eq(organizations.isDemo, false)).limit(1);
  if (existing) return "done";
  if (env().SETUP_TOKEN) return "needs_token";
  const { hostname } = new URL(env().APP_URL);
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname) ? "open" : "locked";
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
  await rateLimit(`setup:${ip ?? "all"}`, 20, 15 * 60);
  const data = setupSchema.parse(input);
  const state = await setupState();
  if (state === "done") throw new AppError("conflict", "This instance is already set up. Sign in instead.");
  if (state === "locked") throw new AppError("forbidden", "Set SETUP_TOKEN on the server to finish the setup.");
  if (state === "needs_token" && !safeEqual(data.setupToken ?? "", env().SETUP_TOKEN!)) {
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
    return createSession(user!.id, org!.id, tx);
  });
}
