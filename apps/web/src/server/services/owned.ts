import "server-only";
import { and, eq } from "drizzle-orm";
import { authorize, type AuthContext } from "../auth/context";
import type { Permission } from "../auth/permissions";
import { db, type Executor } from "../db/client";
import { datasets, evalRuns, projects, prompts, promptVersions } from "../db/schema";
import { notFound } from "../lib/errors";
import { isUuid } from "./sql";

// The tenant boundary for records reached by their own id. The organization is part
// of the query, so another tenant's record gives the same answer as a missing one.
// The role is checked after that: "forbidden" would confirm that the record exists.

export async function ownedPrompt(ctx: AuthContext, promptId: string, permission: Permission, tx: Executor = db()) {
  if (!isUuid(promptId)) throw notFound("Prompt");
  const [row] = await tx
    .select({ prompt: prompts })
    .from(prompts)
    .innerJoin(projects, eq(projects.id, prompts.projectId))
    .where(and(eq(prompts.id, promptId), eq(projects.orgId, ctx.orgId)));
  if (!row) throw notFound("Prompt");
  authorize(ctx, permission);
  return row.prompt;
}

export async function ownedPromptVersion(ctx: AuthContext, versionId: string, permission: Permission, tx: Executor = db()) {
  if (!isUuid(versionId)) throw notFound("Prompt version");
  const [row] = await tx
    .select({ version: promptVersions, prompt: prompts })
    .from(promptVersions)
    .innerJoin(prompts, eq(prompts.id, promptVersions.promptId))
    .innerJoin(projects, eq(projects.id, prompts.projectId))
    .where(and(eq(promptVersions.id, versionId), eq(projects.orgId, ctx.orgId)));
  if (!row) throw notFound("Prompt version");
  authorize(ctx, permission);
  return row;
}

export async function ownedDataset(ctx: AuthContext, datasetId: string, permission: Permission, tx: Executor = db()) {
  if (!isUuid(datasetId)) throw notFound("Dataset");
  const [row] = await tx
    .select({ dataset: datasets })
    .from(datasets)
    .innerJoin(projects, eq(projects.id, datasets.projectId))
    .where(and(eq(datasets.id, datasetId), eq(projects.orgId, ctx.orgId)));
  if (!row) throw notFound("Dataset");
  authorize(ctx, permission);
  return row.dataset;
}

export async function ownedRun(ctx: AuthContext, runId: string, permission: Permission, tx: Executor = db()) {
  if (!isUuid(runId)) throw notFound("Evaluation run");
  const [row] = await tx
    .select({ run: evalRuns })
    .from(evalRuns)
    .innerJoin(projects, eq(projects.id, evalRuns.projectId))
    .where(and(eq(evalRuns.id, runId), eq(projects.orgId, ctx.orgId)));
  if (!row) throw notFound("Evaluation run");
  authorize(ctx, permission);
  return row.run;
}

export const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Error && ((error.cause ?? error) as { code?: string }).code === "23505";
