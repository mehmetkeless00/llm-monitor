import "server-only";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { readableProjectIds, requireProject, type ApiKeyContext, type AuthContext } from "../auth/context";
import { db, type Executor } from "../db/client";
import { prompts, promptVersions, type PromptMessage } from "../db/schema";
import { cleanString } from "../domain/payload";
import { extractVariables } from "../domain/prompt";
import { AppError, notFound } from "../lib/errors";
import { slugify } from "../lib/slug";
import { recordAudit } from "./audit";
import { ownedPrompt, ownedPromptVersion } from "./owned";
import { date, dateOrNull, isUuid, likePattern, num, numOrNull, uuids } from "./sql";

export type PromptStatus = "draft" | "published" | "archived";
export type Prompt = typeof prompts.$inferSelect;
export type PromptVersion = typeof promptVersions.$inferSelect;

const text = (max: number) => z.string().max(max).transform(cleanString);
const tagsSchema = z
  .array(text(50).pipe(z.string().trim().toLowerCase().min(1, "Remove the empty tag.")))
  .max(20, "Use at most 20 tags.")
  .transform((tags) => [...new Set(tags)]);
const messagesSchema = z
  .array(
    z.strictObject({
      role: z.enum(["system", "user", "assistant"]),
      content: text(100_000).pipe(z.string().min(1, "A message is empty.")),
    }),
  )
  .min(1, "Add at least one message.")
  .max(50, "Use at most 50 messages.")
  .refine((messages) => messages.reduce((sum, { content }) => sum + content.length, 0) <= 200_000, "The prompt is longer than 200000 characters.");

const details = {
  name: text(100).pipe(z.string().trim().min(1, "Enter a name.")),
  description: text(2_000).pipe(z.string().trim()),
  tags: tagsSchema,
};
const noteSchema = text(500).pipe(z.string().trim());

export const createPromptSchema = z.object({
  ...details,
  description: details.description.default(""),
  tags: details.tags.default([]),
  /** Made from the name when left out. The SDKs use it, so it never changes. */
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lower-case letters, digits and single hyphens.")
    .max(60)
    .optional(),
  messages: messagesSchema,
  note: noteSchema.default(""),
});
export const updatePromptSchema = z.object(details).partial();
export const createVersionSchema = z.object({ messages: messagesSchema, note: noteSchema.default("") });
export const updateVersionSchema = z.object({ messages: messagesSchema, note: noteSchema }).partial();

// --- Reading ---------------------------------------------------------------------

export type PromptSummary = {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  description: string;
  tags: string[];
  versionCount: number;
  latestVersion: number;
  /** NULL when no version is published. */
  publishedVersion: number | null;
  publishedAt: Date | null;
  updatedAt: Date;
};

/** At most 200 prompts, latest change first. */
export async function listPrompts(
  ctx: AuthContext,
  projectId: string,
  filter: { search?: string; tag?: string } = {},
): Promise<{ prompts: PromptSummary[]; tags: string[] }> {
  await requireProject(ctx, projectId, "read");
  const search = filter.search && cleanString(filter.search.trim().slice(0, 200));
  const tag = filter.tag?.trim().toLowerCase();
  const [list, tags] = await Promise.all([
    db().execute<PromptRow>(sql`
      select p.id, p.project_id, p.name, p.slug, p.description, p.tags, p.updated_at,
        count(v.id) as version_count, coalesce(max(v.version), 0) as latest_version,
        max(v.version) filter (where v.status = 'published') as published_version,
        max(v.published_at) filter (where v.status = 'published') as published_at
      from prompts p left join prompt_versions v on v.prompt_id = p.id
      where p.project_id = ${projectId}
        ${search ? sql`and (p.name || ' ' || p.slug || ' ' || p.description) ilike ${likePattern(search)}` : sql``}
        ${tag ? sql`and ${tag} = any(p.tags)` : sql``}
      group by p.id order by p.updated_at desc, p.id limit 200`),
    db().execute<{ tag: string }>(sql`select distinct unnest(tags) as tag from prompts where project_id = ${projectId} order by tag limit 200`),
  ]);
  return {
    prompts: list.rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      slug: row.slug,
      description: row.description,
      tags: row.tags,
      versionCount: num(row.version_count),
      latestVersion: num(row.latest_version),
      publishedVersion: numOrNull(row.published_version),
      publishedAt: dateOrNull(row.published_at),
      updatedAt: date(row.updated_at),
    })),
    tags: tags.rows.map((row) => row.tag),
  };
}

type PromptRow = {
  id: string;
  project_id: string;
  name: string;
  slug: string;
  description: string;
  tags: string[];
  updated_at: string;
  version_count: string;
  latest_version: number;
  published_version: number | null;
  published_at: string | null;
};

/** Versions come newest first and without their text, see `versionMessages`. */
export async function getPrompt(ctx: AuthContext, promptId: string): Promise<{ prompt: Prompt; versions: Omit<PromptVersion, "messages">[] }> {
  const prompt = await ownedPrompt(ctx, promptId, "read");
  const { id, version, variables, note, status, createdBy, createdAt, publishedAt } = promptVersions;
  const versions = await db().select({ id, promptId: promptVersions.promptId, version, variables, note, status, createdBy, createdAt, publishedAt }).from(promptVersions).where(eq(promptVersions.promptId, prompt.id)).orderBy(desc(promptVersions.version));
  return { prompt, versions };
}

/** The text of one or two versions of a prompt, by version id. */
export async function versionMessages(ctx: AuthContext, promptId: string, versionIds: string[]): Promise<Map<string, PromptMessage[]>> {
  const prompt = await ownedPrompt(ctx, promptId, "read");
  const rows = await db()
    .select({ id: promptVersions.id, messages: promptVersions.messages })
    .from(promptVersions)
    .where(and(eq(promptVersions.promptId, prompt.id), inArray(promptVersions.id, versionIds.slice(0, 2))));
  return new Map(rows.map(({ id, messages }) => [id, messages]));
}

export type PublicPrompt = {
  id: string;
  slug: string;
  name: string;
  version: number;
  /** Send this as `promptVersionId` on the span to link the call to the prompt. */
  versionId: string;
  status: PromptStatus;
  messages: PromptMessage[];
  variables: string[];
};

/** For the SDKs. Without a version number only the published version is served. */
export async function getPromptBySlug(ctx: ApiKeyContext, slug: string, version?: number): Promise<PublicPrompt> {
  const [row] = await db()
    .select({ prompt: prompts, version: promptVersions })
    .from(prompts)
    .innerJoin(promptVersions, eq(promptVersions.promptId, prompts.id))
    .where(
      and(
        eq(prompts.projectId, ctx.projectId),
        eq(prompts.slug, cleanString(slug.slice(0, 200))),
        version === undefined ? eq(promptVersions.status, "published") : eq(promptVersions.version, version),
      ),
    );
  if (!row) throw notFound(version === undefined ? "Published prompt" : "Prompt version");
  return {
    id: row.prompt.id,
    slug: row.prompt.slug,
    name: row.prompt.name,
    version: row.version.version,
    versionId: row.version.id,
    status: row.version.status,
    messages: row.version.messages,
    variables: row.version.variables,
  };
}

export type PromptVersionUsage = {
  versionId: string;
  version: number;
  /** Model calls linked to this version, whatever their status. */
  calls: number;
  /** Failed / (succeeded + failed). NULL without finished calls. */
  errorRate: number | null;
  avgLatencyMs: number | null;
  /** NULL when no call has a known cost. */
  costUsd: number | null;
  /** Calls whose cost is unknown and therefore missing from `costUsd`. */
  unpricedCalls: number;
  lastUsedAt: Date | null;
};

/** One entry per version, newest first, including versions that were never used. */
export async function promptUsage(ctx: AuthContext, promptId: string): Promise<PromptVersionUsage[]> {
  const prompt = await ownedPrompt(ctx, promptId, "read");
  // A client can put any id in promptVersionId, so only this project's spans count.
  const { rows } = await db().execute<UsageRow>(sql`
    select v.id, v.version, count(s.id) as calls,
      count(*) filter (where s.status = 'error')::float8 / nullif(count(*) filter (where s.status in ('ok', 'error')), 0) as error_rate,
      avg(s.latency_ms)::float8 as avg_latency_ms, sum(s.cost_usd) as cost_usd,
      count(s.id) filter (where s.cost_source = 'unpriced') as unpriced, max(s.started_at) as last_used_at
    from prompt_versions v
    left join spans s on s.prompt_version_id = v.id and s.project_id = ${prompt.projectId} and s.kind in ('llm', 'embedding')
    where v.prompt_id = ${prompt.id} group by v.id order by v.version desc`);
  return rows.map((row) => ({
    versionId: row.id,
    version: row.version,
    calls: num(row.calls),
    errorRate: row.error_rate,
    avgLatencyMs: row.avg_latency_ms,
    costUsd: numOrNull(row.cost_usd),
    unpricedCalls: num(row.unpriced),
    lastUsedAt: dateOrNull(row.last_used_at),
  }));
}

/** Name and number of a version for display, or null when this workspace has no such version. */
export async function promptVersionLabel(ctx: AuthContext, versionId: string): Promise<string | null> {
  if (!isUuid(versionId)) return null;
  const { rows } = await db().execute<{ name: string; version: number }>(sql`
    select p.name, v.version from prompt_versions v join prompts p on p.id = v.prompt_id
    where v.id = ${versionId}::uuid and p.project_id = any(${uuids(await readableProjectIds(ctx))})`);
  return rows[0] ? `${rows[0].name}, version ${rows[0].version}` : null;
}

type UsageRow = {
  id: string;
  version: number;
  calls: string;
  error_rate: number | null;
  avg_latency_ms: number | null;
  cost_usd: string | null;
  unpriced: string;
  last_used_at: string | null;
};

// --- Writing ---------------------------------------------------------------------

/** Creates the prompt with version 1 as a draft. */
export async function createPrompt(
  ctx: AuthContext,
  projectId: string,
  input: z.input<typeof createPromptSchema>,
): Promise<{ prompt: Prompt; version: PromptVersion }> {
  await requireProject(ctx, projectId, "write");
  const { messages, note, slug, ...data } = createPromptSchema.parse(input);
  return db().transaction(async (tx) => {
    const [prompt] = await tx
      .insert(prompts)
      .values({ ...data, projectId, slug: slug ?? slugify(data.name), createdBy: ctx.userId })
      .onConflictDoNothing()
      .returning();
    if (!prompt) throw new AppError("conflict", "A prompt with this slug exists in the project. Choose another name or slug.");
    const version = await insertVersion(tx, ctx, prompt.id, 1, messages, note);
    await recordAudit(tx, ctx, "prompt.created", { type: "prompt", id: prompt.id }, { slug: prompt.slug });
    return { prompt, version };
  });
}

export async function updatePrompt(ctx: AuthContext, promptId: string, input: z.input<typeof updatePromptSchema>): Promise<Prompt> {
  const prompt = await ownedPrompt(ctx, promptId, "write");
  const data = updatePromptSchema.parse(input);
  const [row] = await db().update(prompts).set({ ...data, updatedAt: new Date() }).where(eq(prompts.id, prompt.id)).returning();
  if (!row) throw notFound("Prompt");
  return row;
}

/** Adds a draft with the next number. */
export async function createVersion(ctx: AuthContext, promptId: string, input: z.input<typeof createVersionSchema>): Promise<PromptVersion> {
  const { id } = await ownedPrompt(ctx, promptId, "write");
  const { messages, note } = createVersionSchema.parse(input);
  return db().transaction(async (tx) => {
    await lockPrompt(tx, id);
    const { rows } = await tx.execute<{ next: number }>(sql`select coalesce(max(version), 0) + 1 as next from prompt_versions where prompt_id = ${id}`);
    return insertVersion(tx, ctx, id, rows[0]!.next, messages, note);
  });
}

/** Only drafts change. A published or archived version stays what calls and evaluations were made with. */
export async function updateDraftVersion(ctx: AuthContext, versionId: string, input: z.input<typeof updateVersionSchema>): Promise<PromptVersion> {
  const { prompt } = await ownedPromptVersion(ctx, versionId, "write");
  const data = updateVersionSchema.parse(input);
  return db().transaction(async (tx) => {
    await lockPrompt(tx, prompt.id);
    // The status is part of the condition, so a publish that came first wins.
    // Setting the id to itself keeps the statement valid when nothing else changes.
    const [row] = await tx
      .update(promptVersions)
      .set({ ...data, ...(data.messages ? { variables: extractVariables(data.messages) } : {}), id: versionId })
      .where(and(eq(promptVersions.id, versionId), eq(promptVersions.status, "draft")))
      .returning();
    if (!row) throw new AppError("conflict", "Only a draft can be edited. Create a new version instead.");
    return row;
  });
}

/**
 * Makes this version the one the SDKs get. The version published before is archived
 * in the same transaction. An archived version can be published again to go back.
 */
export async function publishVersion(ctx: AuthContext, versionId: string): Promise<PromptVersion> {
  const { prompt } = await ownedPromptVersion(ctx, versionId, "write");
  return db().transaction(async (tx) => {
    await lockPrompt(tx, prompt.id);
    const [current] = await tx.select().from(promptVersions).where(eq(promptVersions.id, versionId));
    if (!current) throw notFound("Prompt version");
    if (current.status === "published") return current;
    await tx
      .update(promptVersions)
      .set({ status: "archived" })
      .where(and(eq(promptVersions.promptId, prompt.id), eq(promptVersions.status, "published")));
    const [row] = await tx
      .update(promptVersions)
      .set({ status: "published", publishedAt: new Date() })
      .where(eq(promptVersions.id, versionId))
      .returning();
    await recordAudit(tx, ctx, "prompt.published", { type: "prompt", id: prompt.id }, { slug: prompt.slug, version: row!.version });
    return row!;
  });
}

/** Takes a draft or the published version out of use. Without a published version the SDKs get "not found". */
export async function archiveVersion(ctx: AuthContext, versionId: string): Promise<PromptVersion> {
  const { prompt } = await ownedPromptVersion(ctx, versionId, "write");
  return db().transaction(async (tx) => {
    await lockPrompt(tx, prompt.id);
    const [row] = await tx.update(promptVersions).set({ status: "archived" }).where(eq(promptVersions.id, versionId)).returning();
    if (!row) throw notFound("Prompt version");
    await recordAudit(tx, ctx, "prompt.archived", { type: "prompt", id: prompt.id }, { slug: prompt.slug, version: row.version });
    return row;
  });
}

/** Changes to one prompt happen one after the other, so numbers have no gaps and one version is published. */
async function lockPrompt(tx: Executor, promptId: string): Promise<void> {
  const [row] = await tx.update(prompts).set({ updatedAt: new Date() }).where(eq(prompts.id, promptId)).returning({ id: prompts.id });
  if (!row) throw notFound("Prompt");
}

async function insertVersion(tx: Executor, ctx: AuthContext, promptId: string, version: number, messages: PromptMessage[], note: string) {
  const [row] = await tx
    .insert(promptVersions)
    .values({ promptId, version, messages, note, variables: extractVariables(messages), createdBy: ctx.userId })
    .returning();
  return row!;
}
