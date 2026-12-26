import "server-only";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { projects } from "../db/schema";
import { AppError, notFound } from "../lib/errors";
import { can, type Permission, type Role } from "./permissions";

/** A signed-in person acting inside one organization. */
export type AuthContext = {
  userId: string;
  userName: string;
  userEmail: string;
  orgId: string;
  orgName: string;
  isDemo: boolean;
  role: Role;
};

/** A program holding an API key. It can reach one project and one environment. */
export type ApiKeyContext = {
  apiKeyId: string;
  orgId: string;
  projectId: string;
  environmentId: string;
  isDemo: boolean;
  capturePayloads: boolean;
  redactionEnabled: boolean;
};

export type Project = typeof projects.$inferSelect;

export function authorize(ctx: AuthContext, permission: Permission): void {
  if (!can(ctx.role, permission)) {
    throw new AppError("forbidden", "Your role does not allow this.");
  }
}

const isUuid = (value: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

/**
 * The tenant boundary for people. Every service that takes a project id calls
 * this first. A project of another organization looks like a missing one.
 */
export async function requireProject(ctx: AuthContext, projectId: string, permission: Permission): Promise<Project> {
  if (!isUuid(projectId)) throw notFound("Project");
  const [project] = await db()
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.orgId, ctx.orgId)));
  if (!project) throw notFound("Project");
  authorize(ctx, permission);
  return project;
}

/** Turns an optional project filter into the list of project ids the caller may read. */
export async function readableProjectIds(ctx: AuthContext, only?: string): Promise<string[]> {
  authorize(ctx, "read");
  if (only) return [(await requireProject(ctx, only, "read")).id];
  const rows = await db()
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.orgId, ctx.orgId), isNull(projects.archivedAt)));
  return rows.map((row) => row.id);
}

/** For records that carry a project id, when several were selected by the client. */
export async function requireProjects(ctx: AuthContext, ids: string[], permission: Permission): Promise<void> {
  authorize(ctx, permission);
  const wanted = [...new Set(ids)];
  if (!wanted.every(isUuid)) throw notFound("Project");
  if (!wanted.length) return;
  const rows = await db()
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, wanted), eq(projects.orgId, ctx.orgId)));
  if (rows.length !== wanted.length) throw notFound("Project");
}
