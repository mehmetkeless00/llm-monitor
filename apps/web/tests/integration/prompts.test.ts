import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET } from "@/app/api/v1/prompts/[slug]/route";
import type { AuthContext } from "@/server/auth/context";
import { closeDb, db } from "@/server/db/client";
import { apiKeys, promptVersions, spans, traces } from "@/server/db/schema";
import { hashToken } from "@/server/lib/crypto";
import {
  archiveVersion, createPrompt, createVersion, getPrompt, getPromptBySlug, listPrompts, promptUsage, publishVersion, updateDraftVersion, updatePrompt, versionMessages } from "@/server/services/prompts";
import { addUser, createTenant } from "./helpers";

afterAll(closeDb);

const messages = (content = "Answer {{ question }} in {{language}}.") => [{ role: "user" as const, content }];
type Tenant = Awaited<ReturnType<typeof createTenant>>;
let a: Tenant;
let b: Tenant;
let viewer: AuthContext;
beforeAll(async () => {
  [a, b] = await Promise.all([createTenant(), createTenant()]);
  viewer = await addUser(a.org.id, a.org.name, "viewer");
});
const make = (name: string, extra: object = {}) => createPrompt(a.ctx, a.project.id, { name, messages: messages(), ...extra });

describe("prompts", () => {
  it("starts as a draft with its variables extracted", async () => {
    const { prompt, version } = await make("Support Yanıtı", { tags: ["Support", "support", "tr"] });
    expect(prompt).toMatchObject({ slug: "support-yaniti", tags: ["support", "tr"] });
    expect(version).toMatchObject({ version: 1, status: "draft", variables: ["question", "language"] });
    await expect(make("Support Yanıtı")).rejects.toMatchObject({ code: "conflict" });
    expect(await updatePrompt(a.ctx, prompt.id, { description: "New" })).toMatchObject({ description: "New", tags: ["support", "tr"], name: "Support Yanıtı" });
  });

  it("lists with counts, search and tag filter", async () => {
    const { prompt, version } = await make("Findable 100%", { tags: ["findme"] });
    await publishVersion(a.ctx, version.id);
    await createVersion(a.ctx, prompt.id, { messages: messages("x") });
    const { prompts, tags } = await listPrompts(a.ctx, a.project.id, { tag: "findme" });
    expect(prompts).toEqual([expect.objectContaining({ id: prompt.id, versionCount: 2, latestVersion: 2, publishedVersion: 1 })]);
    expect(tags).toContain("findme");
    expect((await listPrompts(a.ctx, a.project.id, { search: "100%" })).prompts).toHaveLength(1);
    expect((await listPrompts(a.ctx, a.project.id, { search: "%nothing%" })).prompts).toHaveLength(0);
  });

  it("allows edits of drafts only", async () => {
    const { version } = await make("Immutable");
    expect(await updateDraftVersion(a.ctx, version.id, { messages: messages("{{only}}") })).toMatchObject({ variables: ["only"] });
    expect(await updateDraftVersion(a.ctx, version.id, {})).toMatchObject({ variables: ["only"] });
    await publishVersion(a.ctx, version.id);
    await expect(updateDraftVersion(a.ctx, version.id, { note: "x" })).rejects.toMatchObject({ code: "conflict" });
    await archiveVersion(a.ctx, version.id);
    await expect(updateDraftVersion(a.ctx, version.id, { note: "x" })).rejects.toMatchObject({ code: "conflict" });
  });

  it("publishes one version at a time and can go back", async () => {
    const { prompt, version: first } = await make("Publishing");
    const second = await createVersion(a.ctx, prompt.id, { messages: messages("two") });
    await publishVersion(a.ctx, first.id);
    await publishVersion(a.ctx, second.id);
    const states = async () => (await getPrompt(a.ctx, prompt.id)).versions.map((v) => `${v.version}:${v.status}`);
    expect(await states()).toEqual(["2:published", "1:archived"]);
    expect(await getPromptBySlug(a.key, "publishing")).toMatchObject({ version: 2, versionId: second.id });
    expect(await getPromptBySlug(a.key, "publishing", 1)).toMatchObject({ version: 1, status: "archived" });
    await publishVersion(a.ctx, first.id);
    expect(await states()).toEqual(["2:archived", "1:published"]);
    await archiveVersion(a.ctx, first.id);
    await expect(getPromptBySlug(a.key, "publishing")).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps numbers and the published version consistent under concurrency", async () => {
    const { prompt } = await make("Concurrent");
    const created = await Promise.all(Array.from({ length: 12 }, (_, i) => createVersion(a.ctx, prompt.id, { messages: messages(`${i}`) })));
    expect(created.map((v) => v.version).sort((x, y) => x - y)).toEqual(Array.from({ length: 12 }, (_, i) => i + 2));
    await Promise.all(created.map((v) => publishVersion(a.ctx, v.id)));
    const { versions } = await getPrompt(a.ctx, prompt.id);
    expect(versions.filter((v) => v.status === "published")).toHaveLength(1);
    expect(versions.filter((v) => v.status === "archived")).toHaveLength(11);
  });

  it("reports use per version from this project's model calls only", async () => {
    const { prompt, version } = await make("Used");
    const unused = await createVersion(a.ctx, prompt.id, { messages: messages("x") });
    const call = async (tenant: Tenant, id: string, values: Partial<typeof spans.$inferInsert>) => {
      const base = { projectId: tenant.project.id, environmentId: tenant.environment.id, startedAt: new Date(), name: "n" };
      await db().insert(traces).values({ ...base, id });
      await db().insert(spans).values({ ...base, id, traceId: id, kind: "llm", promptVersionId: version.id, ...values });
    };
    await call(a, "u1", { status: "ok", latencyMs: 100, costUsd: "0.5", costSource: "calculated" });
    await call(a, "u2", { status: "error", latencyMs: 300, costSource: "unpriced" });
    await call(a, "u3", { status: "running" });
    await call(a, "u4", { status: "error", kind: "tool", latencyMs: 9_999 });
    await call(b, "u5", { status: "error", costUsd: "99", latencyMs: 9_999 });
    const usage = await promptUsage(a.ctx, prompt.id);
    expect(usage[1]).toMatchObject({ versionId: version.id, calls: 3, errorRate: 0.5, avgLatencyMs: 200, costUsd: 0.5, unpricedCalls: 1 });
    expect(usage[0]).toMatchObject({ versionId: unused.id, calls: 0, errorRate: null, avgLatencyMs: null, costUsd: null, lastUsedAt: null });
  });

  it("rejects bad input", async () => {
    for (const bad of [{ messages: [] }, { messages: messages("") }, { slug: "Not Ok" }, { name: " " }, { tags: Array(21).fill("x") }]) {
      await expect(make("Bad", bad)).rejects.toMatchObject({ name: "ZodError" });
    }
  });
});

describe("access", () => {
  it("hides another organization's prompts and stops viewers from writing", async () => {
    const { prompt, version } = await make("Private");
    const calls = (ctx: AuthContext): Record<string, () => Promise<unknown>> => ({
      list: () => listPrompts(ctx, a.project.id),
      get: () => getPrompt(ctx, prompt.id),
      usage: () => promptUsage(ctx, prompt.id),
      messages: () => versionMessages(ctx, prompt.id, [version.id]),
      create: () => createPrompt(ctx, a.project.id, { name: "x", messages: messages() }),
      update: () => updatePrompt(ctx, prompt.id, { name: "x" }),
      createVersion: () => createVersion(ctx, prompt.id, { messages: messages() }),
      updateDraft: () => updateDraftVersion(ctx, version.id, { note: "x" }),
      publish: () => publishVersion(ctx, version.id),
      archive: () => archiveVersion(ctx, version.id),
    });
    for (const [name, call] of Object.entries(calls(b.ctx))) await expect(call(), name).rejects.toMatchObject({ code: "not_found" });
    const own = await createPrompt(b.ctx, b.project.id, { name: "Own", messages: messages() });
    expect((await versionMessages(b.ctx, own.prompt.id, [version.id])).size).toBe(0);
    expect([...(await versionMessages(a.ctx, prompt.id, [version.id])).values()]).toEqual([messages()]);
    const asViewer = calls(viewer);
    for (const name of ["list", "get", "usage", "messages"]) await expect(asViewer[name]!(), name).resolves.toBeTruthy();
    for (const name of ["create", "update", "createVersion", "updateDraft", "publish", "archive"]) {
      await expect(asViewer[name]!(), name).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(getPromptBySlug(b.key, "private", 1)).rejects.toMatchObject({ code: "not_found" });
    const [row] = await db().select().from(promptVersions).where(eq(promptVersions.id, version.id));
    expect(row).toMatchObject({ status: "draft", note: "" });
  });

  it("serves published prompts over HTTP", async () => {
    const { version } = await make("Over HTTP");
    const token = `llmm_${randomUUID()}`;
    await db().insert(apiKeys).values({ projectId: a.project.id, environmentId: a.environment.id, name: "k", prefix: "llmm_", keyHash: hashToken(token) });
    const get = (query = "", key = token) =>
      GET(new Request(`http://localhost/api/v1/prompts/over-http${query}`, { headers: { authorization: `Bearer ${key}` } }), { params: Promise.resolve({ slug: "over-http" }) });
    expect((await get()).status).toBe(404);
    expect((await get("?version=1")).status).toBe(200);
    await publishVersion(a.ctx, version.id);
    const response = await get();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ slug: "over-http", version: 1, versionId: version.id, status: "published", variables: ["question", "language"] });
    expect((await get("?version=abc")).status).toBe(400);
    expect((await get("", `llmm_${randomUUID()}`)).status).toBe(401);
  });
});
