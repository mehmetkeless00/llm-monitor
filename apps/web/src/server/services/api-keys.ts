import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { authorize, requireProject, type AuthContext } from "../auth/context";
import { db, type Executor } from "../db/client";
import { apiKeys, environments, projects, users } from "../db/schema";
import { hashToken, randomToken } from "../lib/crypto";
import { AppError, notFound } from "../lib/errors";
import { recordAudit } from "./audit";
import { isUuid } from "./sql";

const DAY = 86_400_000;

export type ApiKeyView = {
  id: string;
  projectId: string;
  environmentId: string;
  environment: string;
  name: string;
  /** The first characters, for recognition. */
  prefix: string;
  state: "active" | "expired" | "revoked";
  expiresAt: Date | null;
  revokedAt: Date | null;
  rotatedFromId: string | null;
  lastUsedAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
};
/** `key` is the only copy of the secret. Show it once; it cannot be read again. */
export type CreatedApiKey = { key: string; record: ApiKeyView };

type KeyRow = typeof apiKeys.$inferSelect;

const toView = (row: KeyRow, environment: string, createdBy: string | null): ApiKeyView => ({
  id: row.id,
  projectId: row.projectId,
  environmentId: row.environmentId,
  environment,
  name: row.name,
  prefix: row.prefix,
  state: row.revokedAt ? "revoked" : row.expiresAt && row.expiresAt.getTime() <= Date.now() ? "expired" : "active",
  expiresAt: row.expiresAt,
  revokedAt: row.revokedAt,
  rotatedFromId: row.rotatedFromId,
  lastUsedAt: row.lastUsedAt,
  createdBy,
  createdAt: row.createdAt,
});

export async function listApiKeys(ctx: AuthContext, projectId: string): Promise<ApiKeyView[]> {
  const project = await requireProject(ctx, projectId, "manage");
  const rows = await db()
    .select({ key: apiKeys, environment: environments.name, createdBy: users.name })
    .from(apiKeys)
    .innerJoin(environments, eq(environments.id, apiKeys.environmentId))
    .leftJoin(users, eq(users.id, apiKeys.createdBy))
    .where(eq(apiKeys.projectId, project.id))
    .orderBy(desc(apiKeys.createdAt), apiKeys.id);
  return rows.map((row) => toView(row.key, row.environment, row.createdBy));
}

const expiry = z.coerce.date().refine((value) => value.getTime() > Date.now(), "Choose a time in the future.");
export const createApiKeySchema = z.object({
  projectId: z.string(),
  environmentId: z.string(),
  name: z.string().trim().min(1, "Enter a name.").max(100),
  expiresAt: expiry.nullish().transform((value) => value ?? null),
});

async function insertKey(tx: Executor, ctx: AuthContext, values: Omit<typeof apiKeys.$inferInsert, "prefix" | "keyHash" | "createdBy">) {
  const key = `llmm_${randomToken()}`;
  const [row] = await tx
    .insert(apiKeys)
    .values({ ...values, prefix: key.slice(0, 12), keyHash: hashToken(key), createdBy: ctx.userId })
    .returning();
  return { key, row: row! };
}

export async function createApiKey(ctx: AuthContext, input: z.input<typeof createApiKeySchema>): Promise<CreatedApiKey> {
  const project = await requireProject(ctx, input.projectId, "manage");
  const data = createApiKeySchema.parse(input);
  if (project.archivedAt) throw new AppError("conflict", "This project is archived. Restore it first.");
  if (!isUuid(data.environmentId)) throw notFound("Environment");
  return db().transaction(async (tx) => {
    const [environment] = await tx
      .select()
      .from(environments)
      .where(and(eq(environments.id, data.environmentId), eq(environments.projectId, project.id)));
    if (!environment) throw notFound("Environment");
    const { key, row } = await insertKey(tx, ctx, { ...data, projectId: project.id });
    await recordAudit(tx, ctx, "api_key.created", { type: "api_key", id: row.id }, { project: project.name, environment: environment.name, name: row.name, prefix: row.prefix });
    return { key, record: toView(row, environment.name, ctx.userName) };
  });
}

/** Locks the key, so two people cannot rotate it at the same time. */
async function ownedKey(tx: Executor, ctx: AuthContext, keyId: string) {
  if (!isUuid(keyId)) throw notFound("API key");
  const [row] = await tx
    .select({ key: apiKeys, environment: environments.name, project: projects.name, archivedAt: projects.archivedAt })
    .from(apiKeys)
    .innerJoin(projects, eq(projects.id, apiKeys.projectId))
    .innerJoin(environments, eq(environments.id, apiKeys.environmentId))
    .where(and(eq(apiKeys.id, keyId), eq(projects.orgId, ctx.orgId)))
    .for("update", { of: apiKeys });
  if (!row) throw notFound("API key");
  authorize(ctx, "manage");
  return row;
}

export const rotateApiKeySchema = z.object({
  /** How long the old key keeps working. 0 stops it at once. */
  graceDays: z.number().int().min(0).max(7).default(1),
  /** Default: as long as the old key was meant to live, counted from now. */
  expiresAt: expiry.nullable().optional(),
});

/** Creates a replacement for the same project and environment, and lets the old key run out. */
export async function rotateApiKey(ctx: AuthContext, keyId: string, input: z.input<typeof rotateApiKeySchema> = {}): Promise<CreatedApiKey> {
  return db().transaction(async (tx) => {
    const { key: old, environment, project, archivedAt } = await ownedKey(tx, ctx, keyId);
    const { graceDays, expiresAt } = rotateApiKeySchema.parse(input);
    const now = new Date();
    if (archivedAt) throw new AppError("conflict", "This project is archived. Restore it first.");
    if (old.revokedAt || (old.expiresAt && old.expiresAt <= now)) throw new AppError("conflict", "This key no longer works. Create a new one instead.");
    const [replacement] = await tx.select({ id: apiKeys.id }).from(apiKeys).where(eq(apiKeys.rotatedFromId, old.id)).limit(1);
    if (replacement) throw new AppError("conflict", "This key was already rotated.");

    const lifetime = old.expiresAt && new Date(now.getTime() + (old.expiresAt.getTime() - old.createdAt.getTime()));
    const { key, row } = await insertKey(tx, ctx, {
      projectId: old.projectId,
      environmentId: old.environmentId,
      name: old.name,
      rotatedFromId: old.id,
      expiresAt: expiresAt === undefined ? lifetime : expiresAt,
    });
    const end = new Date(now.getTime() + graceDays * DAY);
    await tx
      .update(apiKeys)
      // Rotation may shorten the life of the old key, never extend it.
      .set(graceDays === 0 ? { revokedAt: now } : { expiresAt: old.expiresAt && old.expiresAt < end ? old.expiresAt : end })
      .where(eq(apiKeys.id, old.id));
    await recordAudit(tx, ctx, "api_key.rotated", { type: "api_key", id: old.id }, { project, environment, name: old.name, prefix: old.prefix, newPrefix: row.prefix, graceDays });
    return { key, record: toView(row, environment, ctx.userName) };
  });
}

/** Stops a key at once. Revoking it again changes nothing. */
export async function revokeApiKey(ctx: AuthContext, keyId: string): Promise<void> {
  await db().transaction(async (tx) => {
    const { key, environment, project } = await ownedKey(tx, ctx, keyId);
    if (key.revokedAt) return;
    await tx.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, key.id));
    await recordAudit(tx, ctx, "api_key.revoked", { type: "api_key", id: key.id }, { project, environment, name: key.name, prefix: key.prefix });
  });
}
