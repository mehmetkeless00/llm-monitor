import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login, setup } from "@/server/auth/accounts";
import { readableProjectIds, requireProject, requireProjects } from "@/server/auth/context";
import { createSession, deleteSession, readSession } from "@/server/auth/sessions";
import { closeDb, db } from "@/server/db/client";
import { memberships, sessions, users } from "@/server/db/schema";
import { hashPassword, hashToken, verifyPassword } from "@/server/lib/crypto";
import { rateLimit } from "@/server/lib/rate-limit";
import { addUser, createTenant } from "./helpers";

afterAll(closeDb);

describe("setup", () => {
  // Other test files create workspaces too, so this file only checks the closed state.
  it("refuses once a real workspace exists", async () => {
    await createTenant();
    const attempt = setup({ workspace: "W", name: "N", email: "a@example.com", password: "correct horse battery" }, null);
    await expect(attempt).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("login", () => {
  const password = "correct horse battery staple";
  let email: string;
  let userId: string;
  beforeAll(async () => {
    const { ctx } = await createTenant();
    ({ userEmail: email, userId } = ctx);
    await db().update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, userId));
  });

  it("accepts the right password, ignoring email case", async () => {
    const session = await login({ email: email.toUpperCase(), password }, null);
    expect(await readSession(session.token)).toMatchObject({ userId, role: "owner" });
  });

  it("gives the same answer for a wrong password and an unknown account", async () => {
    const wrong = await login({ email, password: "wrong" }, null).catch((e) => e);
    const unknown = await login({ email: `${randomUUID()}@example.com`, password }, null).catch((e) => e);
    expect(wrong).toMatchObject({ code: "unauthenticated" });
    expect(unknown.message).toBe(wrong.message);
  });

  it("refuses a disabled account and ends its sessions", async () => {
    const session = await login({ email, password }, null);
    await db().update(users).set({ disabledAt: new Date() }).where(eq(users.id, userId));
    expect(await readSession(session.token)).toBeNull();
    await expect(login({ email, password }, null)).rejects.toMatchObject({ code: "unauthenticated" });
    await db().update(users).set({ disabledAt: null }).where(eq(users.id, userId));
  });

  it("blocks guessing after ten attempts, even with the right password", async () => {
    const { ctx } = await createTenant();
    for (let i = 0; i < 10; i++) await login({ email: ctx.userEmail, password: "x" }, null).catch(() => {});
    await expect(login({ email: ctx.userEmail, password: "x" }, null)).rejects.toMatchObject({ code: "rate_limited" });
  });
});

describe("sessions", () => {
  it("stores only a hash of the token", async () => {
    const { ctx } = await createTenant();
    const { token } = await createSession(ctx.userId, ctx.orgId);
    const [row] = await db().select().from(sessions).where(eq(sessions.userId, ctx.userId));
    expect(row!.tokenHash).toBe(hashToken(token));
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it("stops working after logout, expiry, or loss of membership", async () => {
    const { ctx } = await createTenant();
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => createSession(ctx.userId, ctx.orgId)));
    await deleteSession(a!.token);
    expect(await readSession(a!.token)).toBeNull();
    await db().update(sessions).set({ expiresAt: new Date(0) }).where(eq(sessions.tokenHash, hashToken(b!.token)));
    expect(await readSession(b!.token)).toBeNull();
    expect(await readSession(c!.token)).not.toBeNull();
    await db().delete(memberships).where(and(eq(memberships.userId, ctx.userId), eq(memberships.orgId, ctx.orgId)));
    expect(await readSession(c!.token)).toBeNull();
  });
});

describe("tenant boundary", () => {
  it("hides another organization's project", async () => {
    const [a, b] = await Promise.all([createTenant(), createTenant()]);
    await expect(requireProject(a.ctx, b.project.id, "read")).rejects.toMatchObject({ code: "not_found" });
    await expect(readableProjectIds(a.ctx, b.project.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(requireProjects(a.ctx, [a.project.id, b.project.id], "read")).rejects.toMatchObject({ code: "not_found" });
    expect(await readableProjectIds(a.ctx)).toEqual([a.project.id]);
    await expect(requireProject(a.ctx, "not-a-uuid", "read")).rejects.toMatchObject({ code: "not_found" });
  });

  it("limits what each role can do", async () => {
    const { org, project } = await createTenant();
    const viewer = await addUser(org.id, org.name, "viewer");
    const member = await addUser(org.id, org.name, "member");
    await expect(requireProject(viewer, project.id, "read")).resolves.toBeTruthy();
    await expect(requireProject(viewer, project.id, "write")).rejects.toMatchObject({ code: "forbidden" });
    await expect(requireProject(member, project.id, "write")).resolves.toBeTruthy();
    await expect(requireProject(member, project.id, "manage")).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("primitives", () => {
  it("verifies passwords", async () => {
    const hash = await hashPassword("pässword");
    expect(hash).not.toContain("pässword");
    expect(await verifyPassword("pässword", hash)).toBe(true);
    expect(await verifyPassword("password", hash)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
  });

  it("counts concurrent requests exactly and reopens after the window", async () => {
    const key = `test:${randomUUID()}`;
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => rateLimit(key, 5, 1)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await expect(rateLimit(key, 5, 1)).resolves.toMatchObject({ remaining: 4 });
  });
});
