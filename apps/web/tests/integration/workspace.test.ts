import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { login } from "@/server/auth/accounts";
import { createSession, readSession } from "@/server/auth/sessions";
import { closeDb, db } from "@/server/db/client";
import { alertRules, apiKeys, memberships, organizations, users } from "@/server/db/schema";
import { hashPassword } from "@/server/lib/crypto";
import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey } from "@/server/services/api-keys";
import { listAudit } from "@/server/services/audit";
import { authenticateApiKey, ingest } from "@/server/services/ingest";
import { addMember, changeMemberRole, changeOwnPassword, listMembers, removeMember, resetMemberPassword } from "@/server/services/members";
import {
  addEnvironment, archiveProject, createProject, getProject, listProjects, removeEnvironment, restoreProject, updateProject,
} from "@/server/services/projects";
import { addUser, createTenant, expectAll } from "./helpers";

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let t: Tenant;
let other: Tenant;
beforeEach(async () => {
  [t, other] = await Promise.all([createTenant(), createTenant()]);
});
afterAll(closeDb);

const notFound = { code: "not_found" };
const forbidden = { code: "forbidden" };
const conflict = { code: "conflict" };
const bearer = (key: string) => authenticateApiKey(`Bearer ${key}`);
const actions = async () => (await listAudit(t.ctx)).entries.map((entry) => entry.action);
const newKey = (over: object = {}) => createApiKey(t.ctx, { projectId: t.project.id, environmentId: t.environment.id, name: "ci", ...over });

describe("projects", () => {
  it("creates with default environments and a unique slug, also at the same time", async () => {
    const made = await Promise.all([1, 2, 3].map(() => createProject(t.ctx, { name: "Çağrı Merkezi" })));
    expect(new Set(made.map((p) => p.slug))).toEqual(new Set(["cagri-merkezi", "cagri-merkezi-2", "cagri-merkezi-3"]));
    expect(made[0]!.environments.map((e) => e.name).sort()).toEqual(["development", "production"]);
    expect(await actions()).toEqual(Array(3).fill("project.created"));
  });

  it("lists counts per project", async () => {
    await newKey();
    await revokeApiKey(t.ctx, (await newKey()).record.id);
    const now = new Date().toISOString();
    await ingest(t.key, [{ id: "e", type: "span", body: { id: "s", traceId: "t", kind: "llm", startedAt: now } }]);
    await createProject(t.ctx, { name: "Empty" });
    expect(await listProjects(t.ctx)).toMatchObject([
      { name: "Empty", environmentCount: 2, activeKeyCount: 0, callsLast30Days: 0, lastTraceAt: null },
      { name: "Project", environmentCount: 1, activeKeyCount: 1, callsLast30Days: 1, lastTraceAt: new Date(now) },
    ]);
  });

  it("changes only the given settings, and records them", async () => {
    const updated = await updateProject(t.ctx, t.project.id, { retentionDays: 30, monthlyBudgetUsd: 12.5, capturePayloads: false });
    expect(updated).toMatchObject({ name: "Project", retentionDays: 30, monthlyBudgetUsd: 12.5, capturePayloads: false, redactionEnabled: true });
    expect(await updateProject(t.ctx, t.project.id, { retentionDays: null, monthlyBudgetUsd: null })).toMatchObject({ retentionDays: null, monthlyBudgetUsd: null, capturePayloads: false });
    expect((await listAudit(t.ctx)).entries[1]!.detail).toEqual({ retentionDays: 30, monthlyBudgetUsd: 12.5, capturePayloads: false });
    await expect(updateProject(t.ctx, t.project.id, { retentionDays: 0 })).rejects.toThrow();
    const { key } = await newKey();
    expect(await bearer(key)).toMatchObject({ capturePayloads: false });
  });

  it("archives and restores, which stops and starts its keys", async () => {
    const { key } = await newKey();
    await archiveProject(t.ctx, t.project.id);
    await expect(bearer(key)).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(newKey()).rejects.toMatchObject(conflict);
    expect(await listProjects(t.ctx)).toEqual([]);
    expect(await listProjects(t.ctx, { includeArchived: true })).toHaveLength(1);
    expect((await restoreProject(t.ctx, t.project.id)).archivedAt).toBeNull();
    await expect(bearer(key)).resolves.toBeTruthy();
  });

  it("removes only unused environments, and never the last", async () => {
    await expect(removeEnvironment(t.ctx, t.project.id, t.environment.id)).rejects.toMatchObject(conflict);
    const env = await addEnvironment(t.ctx, t.project.id, { name: " Staging " });
    expect(env.name).toBe("staging");
    await expect(addEnvironment(t.ctx, t.project.id, { name: "staging" })).rejects.toMatchObject(conflict);
    await expect(addEnvironment(t.ctx, t.project.id, { name: "bad name" })).rejects.toThrow();

    const { record } = await newKey({ environmentId: env.id });
    await expect(removeEnvironment(t.ctx, t.project.id, env.id)).rejects.toThrow(/active API keys/);
    await revokeApiKey(t.ctx, record.id);
    const [rule] = await db().insert(alertRules).values({ projectId: t.project.id, environmentId: env.id, name: "r", metric: "cost", threshold: 1, windowMinutes: 5 }).returning();
    await expect(removeEnvironment(t.ctx, t.project.id, env.id)).rejects.toThrow(/alert rules/);
    await db().delete(alertRules).where(eq(alertRules.id, rule!.id));
    await ingest({ ...t.key, environmentId: env.id }, [{ id: "e", type: "trace", body: { id: "t" } }]);
    await expect(removeEnvironment(t.ctx, t.project.id, env.id)).rejects.toThrow(/traces/);

    const unused = await addEnvironment(t.ctx, t.project.id, { name: "unused" });
    await removeEnvironment(t.ctx, t.project.id, unused.id);
    expect((await getProject(t.ctx, t.project.id)).environments.map((e) => e.name)).toEqual(["production", "staging"]);
  });

  it("checks tenant and role on every function", async () => {
    const id = t.project.id;
    await expectAll(notFound, [
      getProject(other.ctx, id), updateProject(other.ctx, id, { name: "x" }), archiveProject(other.ctx, id), restoreProject(other.ctx, id),
      addEnvironment(other.ctx, id, { name: "x" }), removeEnvironment(other.ctx, id, t.environment.id),
      removeEnvironment(other.ctx, other.project.id, t.environment.id),
    ]);
    const member = await addUser(t.org.id, t.org.name, "member");
    await expectAll(forbidden, [
      createProject(member, { name: "x" }), updateProject(member, id, { name: "x" }), archiveProject(member, id), restoreProject(member, id),
      addEnvironment(member, id, { name: "x" }), removeEnvironment(member, id, t.environment.id), listAudit(member),
    ]);
    expect((await listProjects(other.ctx)).map((p) => p.id)).toEqual([other.project.id]);
    expect((await listAudit(other.ctx)).entries).toEqual([]);
  });
});

describe("API keys", () => {
  it("returns the key once and stores only its hash", async () => {
    const { key, record } = await newKey();
    expect(key).toMatch(/^llmm_[\w-]{43}$/);
    expect(record).toMatchObject({ prefix: key.slice(0, 12), state: "active", environment: "production", createdBy: "Test user" });
    const [row] = await db().select().from(apiKeys).where(eq(apiKeys.id, record.id));
    const everything = JSON.stringify([row, await listApiKeys(t.ctx, t.project.id), await listAudit(t.ctx)]);
    expect(everything).not.toContain(key.slice(12));
    expect(await bearer(key)).toMatchObject({ projectId: t.project.id, environmentId: t.environment.id, orgId: t.org.id });
  });

  it("rotates with a grace period, once", async () => {
    const old = await newKey();
    const results = await Promise.allSettled([rotateApiKey(t.ctx, old.record.id, { graceDays: 7 }), rotateApiKey(t.ctx, old.record.id, { graceDays: 7 })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const fresh = (results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof newKey>>>).value;
    expect(fresh.record).toMatchObject({ rotatedFromId: old.record.id, name: "ci", expiresAt: null });
    await expect(bearer(old.key)).resolves.toBeTruthy();
    await expect(bearer(fresh.key)).resolves.toBeTruthy();
    const [row] = await db().select().from(apiKeys).where(eq(apiKeys.id, old.record.id));
    expect(Math.round((row!.expiresAt!.getTime() - Date.now()) / 86_400_000)).toBe(7);
    await db().update(apiKeys).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(apiKeys.id, old.record.id));
    await expect(bearer(old.key)).rejects.toMatchObject({ code: "unauthenticated" });
    expect((await listApiKeys(t.ctx, t.project.id)).map((k) => k.state).sort()).toEqual(["active", "expired"]);
  });

  it("stops the old key at once without a grace period, and never extends its life", async () => {
    const a = await newKey();
    await rotateApiKey(t.ctx, a.record.id, { graceDays: 0 });
    await expect(bearer(a.key)).rejects.toMatchObject({ code: "unauthenticated" });
    const soon = new Date(Date.now() + 3_600_000);
    const b = await newKey({ expiresAt: soon });
    const { record } = await rotateApiKey(t.ctx, b.record.id, { graceDays: 7 });
    expect(Math.abs(record.expiresAt!.getTime() - soon.getTime())).toBeLessThan(5_000);
    expect((await listApiKeys(t.ctx, t.project.id)).find((k) => k.id === b.record.id)!.expiresAt).toEqual(soon);
    await expect(rotateApiKey(t.ctx, record.id, { graceDays: 8 })).rejects.toThrow();
  });

  it("revokes at once, and a revoked key cannot be rotated", async () => {
    const { key, record } = await newKey();
    await revokeApiKey(t.ctx, record.id);
    await revokeApiKey(t.ctx, record.id);
    await expect(bearer(key)).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(rotateApiKey(t.ctx, record.id)).rejects.toMatchObject(conflict);
    expect(await actions()).toEqual(["api_key.revoked", "api_key.created"]);
    await expect(newKey({ expiresAt: new Date(0) })).rejects.toThrow();
  });

  it("checks tenant and role on every function", async () => {
    const { record } = await newKey();
    const input = { projectId: other.project.id, environmentId: t.environment.id, name: "x" };
    await expectAll(notFound, [
      listApiKeys(other.ctx, t.project.id), revokeApiKey(other.ctx, record.id), rotateApiKey(other.ctx, record.id),
      createApiKey(other.ctx, { ...input, projectId: t.project.id }), createApiKey(other.ctx, input), revokeApiKey(t.ctx, "nope"),
    ]);
    const member = await addUser(t.org.id, t.org.name, "member");
    await expectAll(forbidden, [
      listApiKeys(member, t.project.id), revokeApiKey(member, record.id), rotateApiKey(member, record.id),
      createApiKey(member, { ...input, projectId: t.project.id }),
    ]);
  });
});

describe("members", () => {
  const password = "correct horse battery";
  const email = () => `new-${randomUUID().slice(0, 8)}@example.com`;

  it("adds a person who can sign in, and changes their role", async () => {
    const address = email();
    const added = await addMember(t.ctx, { email: address.toUpperCase(), name: "New", role: "viewer", password });
    expect(added).toMatchObject({ email: address, role: "viewer", isYou: false });
    const session = await login({ email: address, password }, null);
    expect(await readSession(session.token)).toMatchObject({ orgId: t.org.id, role: "viewer" });
    await changeMemberRole(t.ctx, added.userId, "admin");
    expect(await readSession(session.token)).toMatchObject({ role: "admin" });
    expect((await listMembers(t.ctx)).map((m) => [m.role, m.isYou])).toEqual([["owner", true], ["admin", false]]);
    await removeMember(t.ctx, added.userId);
    expect(await readSession(session.token)).toBeNull();
    expect(await actions()).toEqual(["member.removed", "member.role_changed", "session.started", "member.added"]);
    expect(JSON.stringify(await listAudit(t.ctx))).not.toContain(password);
  });

  it("never lets one workspace touch another's account", async () => {
    const hashOf = async (id: string) => (await db().select().from(users).where(eq(users.id, id)))[0]!.passwordHash;
    const before = await hashOf(other.ctx.userId);
    await expect(addMember(t.ctx, { email: other.ctx.userEmail, name: "x", role: "viewer", password })).rejects.toMatchObject(conflict);
    await expectAll(notFound, [
      resetMemberPassword(t.ctx, other.ctx.userId, password), changeMemberRole(t.ctx, other.ctx.userId, "viewer"), removeMember(t.ctx, other.ctx.userId),
      removeMember(t.ctx, "nope"),
    ]);
    // Someone who is in both workspaces: neither may set the password.
    await db().insert(memberships).values({ orgId: t.org.id, userId: other.ctx.userId, role: "viewer" });
    await expect(resetMemberPassword(t.ctx, other.ctx.userId, password)).rejects.toMatchObject(forbidden);
    expect(await hashOf(other.ctx.userId)).toBe(before);
  });

  it("opens a free account again for one workspace only", async () => {
    const address = email();
    const { userId } = await addMember(t.ctx, { email: address, name: "A", role: "member", password });
    await expect(addMember(t.ctx, { email: address, name: "A", role: "member", password })).rejects.toMatchObject(conflict);
    await removeMember(t.ctx, userId);
    const input = { email: address, name: "B", role: "member" as const, password: `${password}!` };
    const results = await Promise.allSettled([addMember(t.ctx, input), addMember(other.ctx, input)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(login({ email: address, password }, null)).rejects.toMatchObject({ code: "unauthenticated" });
  });

  it("keeps an owner, even when two leave at once", async () => {
    await expect(removeMember(t.ctx, t.ctx.userId)).rejects.toMatchObject(conflict);
    await expect(changeMemberRole(t.ctx, t.ctx.userId, "admin")).rejects.toMatchObject(conflict);
    const second = await addUser(t.org.id, t.org.name, "owner");
    await Promise.allSettled([changeMemberRole(t.ctx, second.userId, "viewer"), removeMember(second, t.ctx.userId), changeMemberRole(second, second.userId, "viewer")]);
    // Which call wins is open; that exactly one owner is left is not.
    const owners = await db().select().from(memberships).where(and(eq(memberships.orgId, t.org.id), eq(memberships.role, "owner")));
    expect(owners).toHaveLength(1);
  });

  it("resets a member's password and ends their sessions", async () => {
    const member = await addUser(t.org.id, t.org.name, "member");
    const session = await createSession(member.userId, t.org.id);
    await resetMemberPassword(t.ctx, member.userId, password);
    expect(await readSession(session.token)).toBeNull();
    await expect(login({ email: member.userEmail, password }, null)).resolves.toBeTruthy();
    await expect(resetMemberPassword(t.ctx, member.userId, "short")).rejects.toThrow();
    await expect(resetMemberPassword(t.ctx, t.ctx.userId, password)).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("changes your own password only with the current one, and replaces every session", async () => {
    const viewer = await addUser(t.org.id, t.org.name, "viewer");
    await db().update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, viewer.userId));
    const old = await createSession(viewer.userId, t.org.id);
    await expect(changeOwnPassword(viewer, { currentPassword: "wrong", newPassword: "another long password" })).rejects.toMatchObject({ code: "invalid_request" });
    const next = await changeOwnPassword(viewer, { currentPassword: password, newPassword: "another long password" });
    expect(await readSession(old.token)).toBeNull();
    expect(await readSession(next.token)).toMatchObject({ userId: viewer.userId });
  });

  it("leaves the demo workspace alone and checks roles", async () => {
    const admin = await addUser(t.org.id, t.org.name, "admin");
    const input = { email: email(), name: "x", role: "owner" as const, password };
    await expectAll(forbidden, [
      listMembers(admin), addMember(admin, input), changeMemberRole(admin, admin.userId, "owner"), removeMember(admin, t.ctx.userId),
      resetMemberPassword(admin, t.ctx.userId, password),
    ]);
    // A context that still claims to be an owner is checked again.
    await expect(changeMemberRole({ ...admin, role: "owner" }, admin.userId, "owner")).rejects.toMatchObject(forbidden);

    await db().update(organizations).set({ isDemo: true }).where(eq(organizations.id, t.org.id));
    await expectAll(forbidden, [
      addMember(t.ctx, input), changeMemberRole(t.ctx, admin.userId, "viewer"), removeMember(t.ctx, admin.userId),
      resetMemberPassword(t.ctx, admin.userId, password), changeOwnPassword({ ...t.ctx, isDemo: true }, { currentPassword: "x", newPassword: password }),
    ]);
  });
});
