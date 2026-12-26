import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import type { ApiKeyContext, AuthContext } from "@/server/auth/context";
import type { Role } from "@/server/auth/permissions";
import { db } from "@/server/db/client";
import { environments, memberships, organizations, projects, users } from "@/server/db/schema";

/** A fresh organization with one project, one environment and one user. */
export async function createTenant(role: Role = "owner") {
  const tag = randomUUID().slice(0, 8);
  const [org] = await db().insert(organizations).values({ name: `Org ${tag}`, slug: `org-${tag}` }).returning();
  const ctx = await addUser(org!.id, org!.name, role);
  const [project] = await db().insert(projects).values({ orgId: org!.id, name: "Project", slug: "project" }).returning();
  const [environment] = await db().insert(environments).values({ projectId: project!.id, name: "production" }).returning();
  const key: ApiKeyContext = {
    apiKeyId: randomUUID(),
    orgId: org!.id,
    projectId: project!.id,
    environmentId: environment!.id,
    isDemo: false,
    capturePayloads: true,
    redactionEnabled: true,
  };
  return { ctx, org: org!, project: project!, environment: environment!, key };
}

export async function addUser(orgId: string, orgName: string, role: Role): Promise<AuthContext> {
  const email = `user-${randomUUID().slice(0, 8)}@example.com`;
  const [user] = await db().insert(users).values({ email, name: "Test user", passwordHash: "unusable" }).returning();
  await db().insert(memberships).values({ orgId, userId: user!.id, role });
  return { userId: user!.id, userName: user!.name, userEmail: email, orgId, orgName, isDemo: false, role };
}

/** Every attempt must be refused in the same way. Waits for all, so no rejection is left unhandled. */
export async function expectAll(error: object, attempts: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(attempts);
  expect(results).toEqual(attempts.map(() => ({ status: "rejected", reason: expect.objectContaining(error) })));
}
