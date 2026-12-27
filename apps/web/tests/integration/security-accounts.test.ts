/** Each test here keeps a finding of the security review of 2026-12-27 from coming back. */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { login, setupState } from "@/server/auth/accounts";
import { readSession } from "@/server/auth/sessions";
import { closeDb, db } from "@/server/db/client";
import { users } from "@/server/db/schema";
import { hashPassword } from "@/server/lib/crypto";
import { listAudit } from "@/server/services/audit";
import { resetMemberPassword } from "@/server/services/members";
import { addUser, createTenant } from "./helpers";

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let t: Tenant;
beforeAll(async () => {
  t = await createTenant();
});
afterAll(closeDb);

describe("accounts", () => {
  const password = "correct horse battery staple";
  const member = async () => {
    const user = await addUser(t.org.id, t.org.name, "member");
    await db().update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, user.userId));
    return user;
  };

  it("M2: a stranger's guesses do not lock out a browser that signed in before", async () => {
    const { userEmail: email } = await member();
    const { device } = await login({ email, password }, null);
    for (let i = 0; i < 11; i++) await login({ email, password: "wrong" }, null).catch(() => {});
    await expect(login({ email, password }, null)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(login({ email, password }, null, device)).resolves.toMatchObject({ device });
  });

  it("M2: a device token works for its own account only and has its own limit", async () => {
    const [mine, theirs] = await Promise.all([member(), member()]);
    const { device } = await login({ email: mine.userEmail, password }, null);
    for (let i = 0; i < 11; i++) await login({ email: theirs.userEmail, password: "wrong" }, null, device).catch(() => {});
    await expect(login({ email: theirs.userEmail, password }, null, device)).rejects.toMatchObject({ code: "rate_limited" });
    for (let i = 0; i < 10; i++) await login({ email: mine.userEmail, password: "wrong" }, null, device).catch(() => {});
    await expect(login({ email: mine.userEmail, password }, null, device)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("M2: successful sign-ins are not counted", async () => {
    const { userEmail: email } = await member();
    for (let i = 0; i < 12; i++) await login({ email, password }, null);
  });

  it("M5: a sign-in with the old password does not survive a reset", async () => {
    const user = await member();
    for (const delay of [0, 40, 80]) {
      await db().update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, user.userId));
      const reset = resetMemberPassword(t.ctx, user.userId, "a completely new password");
      await new Promise((resolve) => setTimeout(resolve, delay));
      const session = await login({ email: user.userEmail, password }, null).catch(() => null);
      await reset;
      expect(session && (await readSession(session.token))).toBeNull();
    }
  });

  it("second audit: an owner cannot reset the own password, however the id is written", async () => {
    for (const id of [t.ctx.userId, t.ctx.userId.toUpperCase()]) {
      await expect(resetMemberPassword(t.ctx, id, "a completely new password")).rejects.toMatchObject({ code: "invalid_request" });
    }
  });

  it("second audit: a blocked address cannot use up the attempts of an account", async () => {
    const { userEmail: email } = await member();
    const ip = randomUUID();
    await db().execute(sql`insert into rate_limits (key, window_start, count) values (${`login:ip:${ip}`}, now(), 50)`);
    for (let i = 0; i < 12; i++) await expect(login({ email, password: "wrong" }, ip)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(login({ email, password }, null)).resolves.toBeTruthy();
  });

  it("second audit: an address that a client wrote into the header is ignored", async () => {
    const read = async (trust: string, hops: string, header: string | null) => {
      vi.resetModules();
      vi.stubEnv("TRUST_PROXY", trust);
      vi.stubEnv("TRUST_PROXY_HOPS", hops);
      return (await import("@/server/lib/client-ip")).forwardedIp(header);
    };
    expect(await read("false", "1", "1.1.1.1")).toBeNull();
    expect(await read("true", "1", null)).toBeNull();
    expect(await read("true", "1", "6.6.6.6, 1.1.1.1")).toBe("1.1.1.1");
    expect(await read("true", "2", "6.6.6.6, 1.1.1.1, 10.0.0.1")).toBe("1.1.1.1");
    // Fewer entries than proxies: the request did not come the expected way.
    expect(await read("true", "2", "6.6.6.6")).toBeNull();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("M3: production setup needs a token", async () => {
    const [{ count }] = (await db().execute<{ count: number }>(sql`select count(*)::int as count from organizations where not is_demo`)).rows as [{ count: number }];
    vi.stubEnv("NODE_ENV", "production");
    // Once a workspace exists the answer is "done" whatever the mode; the open state is covered by the E2E suite.
    expect(await setupState()).toBe(count ? "done" : "locked");
    vi.unstubAllEnvs();
  });

  it("L9: sign-ins are on record", async () => {
    const user = await member();
    await login({ email: user.userEmail, password }, null);
    const { entries } = await listAudit(t.ctx);
    expect(entries).toContainEqual(expect.objectContaining({ action: "session.started", targetId: user.userId }));
  });
});
