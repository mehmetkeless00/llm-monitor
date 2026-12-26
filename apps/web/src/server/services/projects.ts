import "server-only";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { authorize, requireProject, type AuthContext, type Project } from "../auth/context";
import { db, type Executor } from "../db/client";
import { environments, projects, type JsonObject } from "../db/schema";
import { AppError, notFound } from "../lib/errors";
import { slugify } from "../lib/slug";
import { recordAudit } from "./audit";
import { dateOrNull, isUuid, num, numOrNull } from "./sql";

export type ProjectView = {
  id: string;
  name: string;
  slug: string;
  description: string;
  capturePayloads: boolean;
  redactionEnabled: boolean;
  /** NULL keeps traces for ever. */
  retentionDays: number | null;
  monthlyBudgetUsd: number | null;
  archivedAt: Date | null;
  createdAt: Date;
};
export type EnvironmentView = { id: string; name: string; createdAt: Date };
export type ProjectListItem = ProjectView & { environmentCount: number; activeKeyCount: number; callsLast30Days: number; lastTraceAt: Date | null };
export type ProjectDetail = ProjectView & { environments: EnvironmentView[] };

const toView = (row: Project): ProjectView => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  description: row.description,
  capturePayloads: row.capturePayloads,
  redactionEnabled: row.redactionEnabled,
  retentionDays: row.retentionDays,
  monthlyBudgetUsd: numOrNull(row.monthlyBudgetUsd),
  archivedAt: row.archivedAt,
  createdAt: row.createdAt,
});

export async function listProjects(ctx: AuthContext, options: { includeArchived?: boolean } = {}): Promise<ProjectListItem[]> {
  authorize(ctx, "read");
  // `projects.id` is written out: in a query without joins Drizzle drops the table name, and it would mean the inner table's id.
  const rows = await db()
    .select({
      project: projects,
      environmentCount: sql<number>`(select count(*)::int from environments e where e.project_id = projects.id)`,
      activeKeyCount: sql<number>`(select count(*)::int from api_keys k where k.project_id = projects.id
        and k.revoked_at is null and (k.expires_at is null or k.expires_at > now()))`,
      callsLast30Days: sql<string>`(select count(*) from spans s where s.project_id = projects.id
        and s.kind in ('llm', 'embedding') and s.started_at >= now() - interval '30 days')`,
      lastTraceAt: sql<string | null>`(select t.started_at from traces t where t.project_id = projects.id
        order by t.started_at desc nulls last limit 1)`,
    })
    .from(projects)
    .where(and(eq(projects.orgId, ctx.orgId), options.includeArchived ? undefined : isNull(projects.archivedAt)))
    .orderBy(projects.name, projects.id);
  return rows.map((row) => ({
    ...toView(row.project),
    environmentCount: row.environmentCount,
    activeKeyCount: row.activeKeyCount,
    callsLast30Days: num(row.callsLast30Days),
    lastTraceAt: dateOrNull(row.lastTraceAt),
  }));
}

export async function getProject(ctx: AuthContext, projectId: string): Promise<ProjectDetail> {
  const project = await requireProject(ctx, projectId, "read");
  return { ...toView(project), environments: await environmentsOf(db(), project.id) };
}

async function environmentsOf(tx: Executor, projectId: string): Promise<EnvironmentView[]> {
  return tx
    .select({ id: environments.id, name: environments.name, createdAt: environments.createdAt })
    .from(environments)
    .where(eq(environments.projectId, projectId))
    .orderBy(environments.createdAt, environments.name);
}

const name = z.string().trim().min(1, "Enter a name.").max(100);
const description = z.string().trim().max(500);
const environmentName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "Use 1 to 40 lower-case letters, digits, - or _.");

export const DEFAULT_ENVIRONMENTS = ["production", "development"];
export const createProjectSchema = z.object({ name, description: description.default("") });

export async function createProject(ctx: AuthContext, input: z.input<typeof createProjectSchema>): Promise<ProjectDetail> {
  authorize(ctx, "manage");
  const data = createProjectSchema.parse(input);
  const base = slugify(data.name);
  return db().transaction(async (tx) => {
    let project: Project | undefined;
    // The unique index decides, so two people using one name at once both succeed.
    for (let n = 1; !project && n <= 50; n++) {
      const slug = n === 1 ? base : `${base}-${n}`;
      [project] = await tx.insert(projects).values({ ...data, slug, orgId: ctx.orgId }).onConflictDoNothing().returning();
    }
    if (!project) throw new AppError("conflict", "Too many projects have this name. Choose another one.");
    await tx.insert(environments).values(DEFAULT_ENVIRONMENTS.map((item) => ({ projectId: project.id, name: item })));
    await recordAudit(tx, ctx, "project.created", { type: "project", id: project.id }, { name: project.name });
    return { ...toView(project), environments: await environmentsOf(tx, project.id) };
  });
}

export const updateProjectSchema = z.object({
  name: name.optional(),
  description: description.optional(),
  capturePayloads: z.boolean().optional(),
  redactionEnabled: z.boolean().optional(),
  /** NULL turns the setting off. */
  retentionDays: z.number().int().min(1, "Keep at least 1 day.").max(3650, "Keep at most 3650 days.").nullable().optional(),
  monthlyBudgetUsd: z.number().positive("Enter an amount above 0.").max(1_000_000_000).nullable().optional(),
});

/** Changes only the fields that are given. New capture and redaction settings apply to telemetry received from now on. */
export async function updateProject(ctx: AuthContext, projectId: string, input: z.input<typeof updateProjectSchema>): Promise<ProjectView> {
  const project = await requireProject(ctx, projectId, "manage");
  const data = updateProjectSchema.parse(input);
  const changes = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) as JsonObject;
  if (!Object.keys(changes).length) return toView(project);
  return db().transaction(async (tx) => {
    const { monthlyBudgetUsd, ...rest } = data;
    const [row] = await tx
      .update(projects)
      .set({ ...rest, ...(monthlyBudgetUsd === undefined ? {} : { monthlyBudgetUsd: monthlyBudgetUsd?.toString() ?? null }) })
      .where(eq(projects.id, project.id))
      .returning();
    await recordAudit(tx, ctx, "project.updated", { type: "project", id: project.id }, changes);
    return toView(row!);
  });
}

/** Hides the project and stops its API keys. Data stays until its retention ends. */
export const archiveProject = (ctx: AuthContext, projectId: string) => setArchived(ctx, projectId, true);
export const restoreProject = (ctx: AuthContext, projectId: string) => setArchived(ctx, projectId, false);

async function setArchived(ctx: AuthContext, projectId: string, archived: boolean): Promise<ProjectView> {
  const project = await requireProject(ctx, projectId, "manage");
  if (Boolean(project.archivedAt) === archived) return toView(project);
  return db().transaction(async (tx) => {
    const [row] = await tx.update(projects).set({ archivedAt: archived ? new Date() : null }).where(eq(projects.id, project.id)).returning();
    await recordAudit(tx, ctx, archived ? "project.archived" : "project.restored", { type: "project", id: project.id }, { name: project.name });
    return toView(row!);
  });
}

export async function addEnvironment(ctx: AuthContext, projectId: string, input: { name: string }): Promise<EnvironmentView> {
  const project = await requireProject(ctx, projectId, "manage");
  const parsed = environmentName.parse(input.name);
  return db().transaction(async (tx) => {
    const [row] = await tx.insert(environments).values({ projectId: project.id, name: parsed }).onConflictDoNothing().returning();
    if (!row) throw new AppError("conflict", "This project already has an environment with that name.");
    await recordAudit(tx, ctx, "environment.added", { type: "environment", id: row.id }, { project: project.name, name: row.name });
    return { id: row.id, name: row.name, createdAt: row.createdAt };
  });
}

/** Removes an unused environment. Traces, working keys and alert rules would be deleted with it, so they block this. */
export async function removeEnvironment(ctx: AuthContext, projectId: string, environmentId: string): Promise<void> {
  const project = await requireProject(ctx, projectId, "manage");
  if (!isUuid(environmentId)) throw notFound("Environment");
  await db().transaction(async (tx) => {
    // Locks the project's environments: nothing can start using one of them, and the last one survives two removals at once.
    const rows = await tx.select().from(environments).where(eq(environments.projectId, project.id)).orderBy(environments.id).for("update");
    const environment = rows.find((row) => row.id === environmentId);
    if (!environment) throw notFound("Environment");
    if (rows.length === 1) throw new AppError("conflict", "A project needs at least one environment.");
    const { rows: used } = await tx.execute<{ data: boolean; keys: boolean; rules: boolean }>(sql`
      select exists (select 1 from traces where project_id = ${project.id} and environment_id = ${environmentId}) as data,
        exists (select 1 from api_keys where environment_id = ${environmentId} and revoked_at is null
          and (expires_at is null or expires_at > now())) as keys,
        exists (select 1 from alert_rules where environment_id = ${environmentId}) as rules`);
    const reasons = [used[0]!.data && "traces", used[0]!.keys && "active API keys", used[0]!.rules && "alert rules"].filter(Boolean);
    if (reasons.length) throw new AppError("conflict", `This environment still has ${reasons.join(" and ")}.`);
    await tx.delete(environments).where(eq(environments.id, environment.id));
    await recordAudit(tx, ctx, "environment.removed", { type: "environment", id: environment.id }, { project: project.name, name: environment.name });
  });
}
