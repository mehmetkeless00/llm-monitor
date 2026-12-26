/**
 * Fills the demo workspace with synthetic data, through the same services real
 * data goes through. Only ever touches the organization marked `is_demo`.
 *
 *   pnpm db:seed            create it, or leave an existing one alone
 *   pnpm db:seed --reset    delete the demo workspace and create it again
 */
import { and, eq } from "drizzle-orm";
import { DEMO_EMAIL } from "../src/server/auth/accounts";
import type { AuthContext } from "../src/server/auth/context";
import { closeDb, db } from "../src/server/db/client";
import { environments, memberships, organizations, projects, users } from "../src/server/db/schema";
import { hashPassword, randomToken } from "../src/server/lib/crypto";
import { slugify } from "../src/server/lib/slug";
import { createAlertRule, evaluateRules } from "../src/server/services/alerts";
import { createDataset, getDataset, importItems } from "../src/server/services/datasets";
import { createRun } from "../src/server/services/evaluations";
import { ingest } from "../src/server/services/ingest";
import { syncCatalog } from "../src/server/services/pricing";
import { createPrompt, createVersion, publishVersion } from "../src/server/services/prompts";
import { JSON_CASES, PROJECTS, PROMPTS, QA_CASES, TOPIC_SCHEMA } from "./demo/content";
import { buildTrace, rng, type DemoEvent, type DemoModels, type Scenario } from "./demo/telemetry";

const DAYS = 45;
const HOUR = 3_600_000;
const MODELS: DemoModels = {
  small: { provider: "openai", model: "gpt-6-sol", msPerToken: 9, ttft: 380 },
  large: { provider: "anthropic", model: "claude-opus-5-5", msPerToken: 17, ttft: 900 },
  alt: { provider: "anthropic", model: "claude-sonnet-5-5", msPerToken: 11, ttft: 520 },
  altSmall: { provider: "google", model: "gemini-3.5-flash-lite", msPerToken: 4, ttft: 210 },
  local: { provider: "ollama", model: "llama3.2:3b", msPerToken: 28, ttft: 640 },
  embedding: { provider: "openai", model: "text-embedding-3-small", msPerToken: 0, ttft: 0 },
};

const reset = process.argv.includes("--reset");
const [existing] = await db().select().from(organizations).where(eq(organizations.isDemo, true));
if (existing && !reset) {
  console.log("The demo workspace already exists. Use --reset to create it again.");
  await closeDb();
  process.exit(0);
}
if (existing) {
  await db().delete(organizations).where(and(eq(organizations.id, existing.id), eq(organizations.isDemo, true)));
  await db().delete(users).where(eq(users.email, DEMO_EMAIL));
}
await syncCatalog();

const [org] = await db().insert(organizations).values({ name: "Demo workspace", slug: "demo", isDemo: true }).returning();
// Nobody knows this password: the only way in is the demo button, and only with DEMO_MODE on.
const [user] = await db().insert(users).values({ email: DEMO_EMAIL, name: "Demo visitor", passwordHash: await hashPassword(randomToken()) }).returning();
// Visitors can try prompts, evaluations and alerts, but not create API keys or projects.
await db().insert(memberships).values({ orgId: org!.id, userId: user!.id, role: "member" });
const ctx: AuthContext = { userId: user!.id, userName: user!.name, userEmail: DEMO_EMAIL, orgId: org!.id, orgName: org!.name, isDemo: true, role: "member" };

const random = rng(20261227);
const now = Date.now();
/** Busy on weekday afternoons, quiet at night and on weekends. */
const activity = (at: Date) => (0.25 + 0.75 * Math.max(0, Math.sin(((at.getUTCHours() - 5) / 16) * Math.PI))) * ([0, 6].includes(at.getUTCDay()) ? 0.45 : 1);
/** Two outages, so alerts and error charts have something to show. */
const incident = (scenario: Scenario, at: number) =>
  (scenario === "support" && now - at > 30 * HOUR && now - at < 33 * HOUR) || (scenario === "rag" && now - at > 9.5 * 24 * HOUR && now - at < 9.7 * 24 * HOUR);

let traceCount = 0;
let eventCount = 0;
const projectIds = {} as Record<Scenario, string>;

for (const config of PROJECTS) {
  const [project] = await db()
    .insert(projects)
    .values({ orgId: org!.id, name: config.name, slug: slugify(config.name), description: config.description, monthlyBudgetUsd: config.budget === null ? null : String(config.budget) })
    .returning();
  projectIds[config.scenario] = project!.id;
  const [production, staging] = await db().insert(environments).values(["production", "staging"].map((name) => ({ projectId: project!.id, name }))).returning();

  const content = PROMPTS[config.scenario];
  const [first, ...later] = content.versions;
  const created = await createPrompt(ctx, project!.id, { name: content.name, description: content.description, tags: content.tags, ...first! });
  const versionIds = [created.version.id];
  await publishVersion(ctx, created.version.id);
  for (const version of later) {
    const { id } = await createVersion(ctx, created.prompt.id, version);
    await publishVersion(ctx, id);
    versionIds.push(id);
  }
  if (content.draft) await createVersion(ctx, created.prompt.id, content.draft);

  const batches: Record<"production" | "staging", DemoEvent[]> = { production: [], staging: [] };
  for (let hour = DAYS * 24; hour > 0; hour--) {
    const start = now - hour * HOUR;
    const expected = (config.perDay / 24) * 1.6 * activity(new Date(start));
    const amount = Math.floor(expected) + (random() < expected % 1 ? 1 : 0);
    for (let i = 0; i < amount; i++) {
      // Leave room so that no trace ends in the future.
      const at = start + random() * (HOUR - 10 * 60_000);
      const id = `demo-${config.scenario}-${(++traceCount).toString().padStart(5, "0")}`;
      batches[random() < 0.88 ? "production" : "staging"].push(
        ...buildTrace(config.scenario, id, new Date(at), random, { models: MODELS, promptVersions: { [config.scenario]: versionIds } }, incident(config.scenario, at)),
      );
    }
  }
  for (const [name, events] of Object.entries(batches)) {
    const key = {
      apiKeyId: "00000000-0000-0000-0000-000000000000", orgId: org!.id, projectId: project!.id, isDemo: true,
      environmentId: (name === "production" ? production! : staging!).id, capturePayloads: true, redactionEnabled: true,
    };
    for (let i = 0; i < events.length; i += 500) {
      const result = await ingest(key, events.slice(i, i + 500));
      if (result.rejected.length) throw new Error(`Demo event rejected: ${JSON.stringify(result.rejected[0])}`);
      eventCount += result.accepted;
    }
  }
}

// --- Evaluations: scored by the real evaluators, over made-up answers -------------------
const qa = await createDataset(ctx, projectIds.rag, { name: "Help center questions", description: "Synthetic questions with the fact each answer must contain." });
await importItems(ctx, qa.id, JSON.stringify(QA_CASES.map(({ input, expected }) => ({ input, expected }))));
const { items } = await getDataset(ctx, qa.id);
for (const [index, model] of [MODELS.alt, MODELS.small, MODELS.altSmall].entries()) {
  await createRun(ctx, {
    name: `Baseline, ${model.model}`,
    datasetId: qa.id,
    target: { source: "submitted", provider: model.provider, model: model.model },
    outputs: Object.fromEntries(items.map((item, i) => [item.id, QA_CASES[i]!.answers[index]!])),
    evaluators: [
      { type: "contains", weight: 3, params: { ignoreCase: true } },
      { type: "length", weight: 1, params: { max: 25, unit: "words" } },
    ],
    passThreshold: 0.7,
  });
}
const topics = await createDataset(ctx, projectIds.support, { name: "Topic classifier output", description: "Synthetic classifier answers, checked against a JSON schema." });
await importItems(ctx, topics.id, JSON.stringify(JSON_CASES));
await createRun(ctx, { name: "Schema check", datasetId: topics.id, target: { source: "recorded" }, evaluators: [{ type: "json_schema", params: { schema: TOPIC_SCHEMA } }] });

// --- Alerts: history comes from replaying the real check over the last three days ----------
await createAlertRule(ctx, projectIds.support, { name: "Support errors", metric: "error_rate", threshold: 0.15, windowMinutes: 60, minSamples: 5 });
await createAlertRule(ctx, projectIds.support, { name: "Slow replies", metric: "latency_p95", threshold: 8000, windowMinutes: 120, minSamples: 10 });
await createAlertRule(ctx, projectIds.coding, { name: "Daily coding spend", metric: "cost", threshold: 3, windowMinutes: 1440 });
await createAlertRule(ctx, projectIds.rag, { name: "Daily token use", metric: "tokens", threshold: 5_000_000, windowMinutes: 1440 });
for (let step = 72 * 2; step >= 0; step--) await evaluateRules({ now: new Date(now - step * (HOUR / 2)), orgId: org!.id });

await closeDb();
console.log(`Demo workspace ready: ${traceCount} synthetic traces, ${eventCount} events, ${DAYS} days.`);
