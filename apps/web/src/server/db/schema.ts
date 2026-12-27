import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => at("created_at").notNull().defaultNow();
const updatedAt = () => at("updated_at").notNull().defaultNow();
const id = () => uuid("id").primaryKey().defaultRandom();
/** USD. Read as a string by the driver; convert once, in the service layer. */
const usd = (name: string) => numeric(name, { precision: 20, scale: 10 });

/**
 * Drizzle's own jsonb column parses a value again after the driver has done so,
 * which turns the stored text "1" into the number 1. This one does not.
 */
const jsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => value,
});

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const role = pgEnum("role", ["owner", "admin", "member", "viewer"]);
export const runStatus = pgEnum("run_status", ["running", "ok", "error"]);
export const spanKind = pgEnum("span_kind", [
  "llm",
  "embedding",
  "retrieval",
  "tool",
  "agent",
  "chain",
  "other",
]);
/** Where a span's cost came from. `unpriced`: tokens are known, no price matched. */
export const costSource = pgEnum("cost_source", ["calculated", "provided", "unpriced"]);
export const priceMatch = pgEnum("price_match", ["exact", "prefix"]);
export const promptStatus = pgEnum("prompt_status", ["draft", "published", "archived"]);
export const evalStatus = pgEnum("eval_status", ["queued", "running", "completed", "failed"]);
export const alertMetric = pgEnum("alert_metric", ["error_rate", "latency_p95", "cost", "tokens"]);
export const alertStatus = pgEnum("alert_status", ["firing", "resolved"]);

// --- Tenancy and identity ------------------------------------------------

export const organizations = pgTable("organizations", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  /** Holds synthetic data only. The UI labels it. */
  isDemo: boolean("is_demo").notNull().default(false),
  createdAt: createdAt(),
});

export const users = pgTable("users", {
  id: id(),
  /** Always stored lower-case. */
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  disabledAt: at("disabled_at"),
  createdAt: createdAt(),
});

export const memberships = pgTable(
  "memberships",
  {
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    role: role("role").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] }), index("memberships_user_idx").on(t.userId)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    /** HMAC of the cookie value. The value itself is never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    expiresAt: at("expires_at").notNull(),
    lastSeenAt: at("last_seen_at").notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expires_idx").on(t.expiresAt)],
);

export const projects = pgTable(
  "projects",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description").notNull().default(""),
    /** When false, inputs and outputs are dropped at ingestion and never stored. */
    capturePayloads: boolean("capture_payloads").notNull().default(true),
    redactionEnabled: boolean("redaction_enabled").notNull().default(true),
    /** Traces older than this are deleted by the worker. NULL keeps them. */
    retentionDays: integer("retention_days"),
    monthlyBudgetUsd: usd("monthly_budget_usd"),
    archivedAt: at("archived_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("projects_org_slug_idx").on(t.orgId, t.slug),
    check("projects_retention_positive", sql`${t.retentionDays} is null or ${t.retentionDays} > 0`),
  ],
);

export const environments = pgTable(
  "environments",
  {
    id: id(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("environments_project_name_idx").on(t.projectId, t.name)],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: id(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    environmentId: uuid("environment_id").notNull().references(() => environments.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** First characters of the key, for recognition in the UI. Not a secret. */
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    expiresAt: at("expires_at"),
    revokedAt: at("revoked_at"),
    /** The key this one replaced. */
    rotatedFromId: uuid("rotated_from_id"),
    lastUsedAt: at("last_used_at"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("api_keys_project_idx").on(t.projectId)],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    detail: jsonb("detail").$type<JsonObject>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("audit_logs_org_created_idx").on(t.orgId, t.createdAt.desc())],
);

// --- Telemetry -----------------------------------------------------------

export const traces = pgTable(
  "traces",
  {
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    /** Chosen by the client. Unique within a project only. */
    id: text("id").notNull(),
    environmentId: uuid("environment_id").notNull().references(() => environments.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    status: runStatus("status").notNull().default("running"),
    userId: text("user_id"),
    sessionId: text("session_id"),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    metadata: jsonb("metadata").$type<JsonObject>().notNull().default({}),
    startedAt: at("started_at").notNull(),
    endedAt: at("ended_at"),
    latencyMs: integer("latency_ms"),
    // Totals over the trace's spans, recomputed whenever one of them changes.
    spanCount: integer("span_count").notNull().default(0),
    modelCallCount: integer("model_call_count").notNull().default(0),
    errorCount: integer("error_count").notNull().default(0),
    unpricedCount: integer("unpriced_count").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    costUsd: usd("cost_usd"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.id] }),
    index("traces_project_started_idx").on(t.projectId, t.startedAt.desc(), t.id.desc()),
    index("traces_project_status_started_idx").on(t.projectId, t.status, t.startedAt.desc()),
    index("traces_search_idx").using("gin", sql`(${t.name} || ' ' || ${t.id}) gin_trgm_ops`),
  ],
);

export const spans = pgTable(
  "spans",
  {
    projectId: uuid("project_id").notNull(),
    id: text("id").notNull(),
    traceId: text("trace_id").notNull(),
    /** May name a span that has not arrived yet, so there is no foreign key. */
    parentSpanId: text("parent_span_id"),
    environmentId: uuid("environment_id").notNull().references(() => environments.id, { onDelete: "cascade" }),
    kind: spanKind("kind").notNull(),
    name: text("name").notNull(),
    status: runStatus("status").notNull().default("running"),
    provider: text("provider"),
    model: text("model"),
    startedAt: at("started_at").notNull(),
    endedAt: at("ended_at"),
    latencyMs: integer("latency_ms"),
    ttftMs: integer("ttft_ms"),
    /** Includes cached input tokens. */
    inputTokens: integer("input_tokens"),
    cachedInputTokens: integer("cached_input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: usd("cost_usd"),
    costSource: costSource("cost_source"),
    priceId: uuid("price_id"),
    errorType: text("error_type"),
    errorMessage: text("error_message"),
    metadata: jsonb("metadata").$type<JsonObject>().notNull().default({}),
    promptVersionId: uuid("prompt_version_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.id] }),
    foreignKey({ columns: [t.projectId, t.traceId], foreignColumns: [traces.projectId, traces.id] }).onDelete("cascade"),
    index("spans_trace_idx").on(t.projectId, t.traceId),
    // Every dashboard query reads model calls by project and time.
    index("spans_model_calls_idx")
      .on(t.projectId, t.startedAt, t.provider, t.model)
      .where(sql`${t.kind} in ('llm', 'embedding')`),
    index("spans_prompt_version_idx").on(t.promptVersionId).where(sql`${t.promptVersionId} is not null`),
  ],
);

/** Kept apart from spans so analytics never read prompt text. */
export const spanPayloads = pgTable(
  "span_payloads",
  {
    projectId: uuid("project_id").notNull(),
    spanId: text("span_id").notNull(),
    input: jsonb("input").$type<Json>(),
    output: jsonb("output").$type<Json>(),
    /** Size as text. The stored size is compressed and says little about the memory a reader needs. */
    inputBytes: integer("input_bytes").notNull().default(0),
    outputBytes: integer("output_bytes").notNull().default(0),
    /** How many values the server masked before storing. */
    redactions: integer("redactions").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.spanId] }),
    foreignKey({ columns: [t.projectId, t.spanId], foreignColumns: [spans.projectId, spans.id] }).onDelete("cascade"),
  ],
);

/** Event ids already applied. The worker deletes rows after seven days. */
export const ingestEvents = pgTable(
  "ingest_events",
  {
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    eventId: text("event_id").notNull(),
    receivedAt: at("received_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.eventId] }), index("ingest_events_received_idx").on(t.receivedAt)],
);

/** Fixed-window counters, shared by every app instance. */
export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: at("window_start").notNull(),
  count: integer("count").notNull(),
});

/**
 * Prices in USD per million tokens. Rows are never edited: a change adds a row
 * with a later `effective_from`, so old spans keep the price they were given.
 */
export const modelPrices = pgTable(
  "model_prices",
  {
    id: id(),
    /** NULL: from the shared catalogue. Otherwise an organization's own price, which wins. */
    orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    match: priceMatch("match").notNull().default("exact"),
    inputPerMtok: usd("input_per_mtok").notNull(),
    cachedInputPerMtok: usd("cached_input_per_mtok"),
    outputPerMtok: usd("output_per_mtok").notNull(),
    effectiveFrom: at("effective_from").notNull(),
    /** Where the number comes from: a URL or a note. */
    source: text("source").notNull(),
    catalogVersion: text("catalog_version"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("model_prices_identity_idx").on(
      sql`coalesce(${t.orgId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      t.provider,
      t.model,
      t.match,
      t.effectiveFrom,
    ),
    check("model_prices_not_negative", sql`${t.inputPerMtok} >= 0 and ${t.outputPerMtok} >= 0`),
  ],
);

// --- Prompts -------------------------------------------------------------

export const prompts = pgTable(
  "prompts",
  {
    id: id(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Stable name used by the SDKs. */
    slug: text("slug").notNull(),
    description: text("description").notNull().default(""),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("prompts_project_slug_idx").on(t.projectId, t.slug)],
);

export type PromptMessage = { role: "system" | "user" | "assistant"; content: string };

export const promptVersions = pgTable(
  "prompt_versions",
  {
    id: id(),
    promptId: uuid("prompt_id").notNull().references(() => prompts.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    status: promptStatus("status").notNull().default("draft"),
    messages: jsonb("messages").$type<PromptMessage[]>().notNull(),
    /** Names found in `{{ }}`, stored so callers need not parse the text. */
    variables: text("variables").array().notNull().default(sql`'{}'::text[]`),
    note: text("note").notNull().default(""),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    publishedAt: at("published_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("prompt_versions_number_idx").on(t.promptId, t.version),
    uniqueIndex("prompt_versions_one_published_idx").on(t.promptId).where(sql`${t.status} = 'published'`),
  ],
);

// --- Evaluations ---------------------------------------------------------

export const datasets = pgTable(
  "datasets",
  {
    id: id(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("datasets_project_name_idx").on(t.projectId, t.name)],
);

export const datasetItems = pgTable(
  "dataset_items",
  {
    id: id(),
    datasetId: uuid("dataset_id").notNull().references(() => datasets.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    input: jsonb("input").$type<Json>().notNull(),
    expected: jsonb("expected").$type<Json>(),
    /** An answer recorded earlier. Lets a run be scored without calling a model. */
    recordedOutput: text("recorded_output"),
    metadata: jsonb("metadata").$type<JsonObject>().notNull().default({}),
    /** Last change after creation. A run scored before it saw other content. */
    editedAt: at("edited_at"),
    /** Set when the case was created from a trace. */
    sourceTraceId: text("source_trace_id"),
    sourceSpanId: text("source_span_id"),
    createdAt: createdAt(),
  },
  (t) => [index("dataset_items_dataset_idx").on(t.datasetId, t.position)],
);

export type EvaluatorConfig = {
  type: string;
  /** Relative weight in the item score. */
  weight?: number;
  params?: JsonObject;
};
/** Where the answers in a run came from. */
export type EvalTarget = {
  source: "recorded" | "submitted" | "provider";
  provider?: string;
  model?: string;
  promptVersionId?: string;
};
export type EvaluatorResult = {
  type: string;
  score: number | null;
  passed: boolean | null;
  reason: string;
};

export const evalRuns = pgTable(
  "eval_runs",
  {
    id: id(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    datasetId: uuid("dataset_id").notNull().references(() => datasets.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    status: evalStatus("status").notNull().default("queued"),
    target: jsonb("target").$type<EvalTarget>().notNull(),
    /** Copied out of target so model comparison can group by them. */
    provider: text("provider"),
    model: text("model"),
    evaluators: jsonb("evaluators").$type<EvaluatorConfig[]>().notNull(),
    /** An item passes when its weighted score reaches this. */
    passThreshold: real("pass_threshold").notNull().default(1),
    totalItems: integer("total_items").notNull().default(0),
    passedItems: integer("passed_items").notNull().default(0),
    erroredItems: integer("errored_items").notNull().default(0),
    avgScore: real("avg_score"),
    error: text("error"),
    /** How often a worker picked the run up. More than one means a worker died during it. */
    attempts: integer("attempts").notNull().default(0),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    startedAt: at("started_at"),
    completedAt: at("completed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("eval_runs_project_idx").on(t.projectId, t.createdAt.desc()),
    index("eval_runs_dataset_idx").on(t.datasetId, t.createdAt.desc()),
    index("eval_runs_queue_idx").on(t.createdAt).where(sql`${t.status} in ('queued', 'running')`),
  ],
);

export const evalResults = pgTable(
  "eval_results",
  {
    id: id(),
    runId: uuid("run_id").notNull().references(() => evalRuns.id, { onDelete: "cascade" }),
    itemId: uuid("item_id").notNull().references(() => datasetItems.id, { onDelete: "cascade" }),
    output: text("output"),
    score: real("score"),
    passed: boolean("passed"),
    details: jsonb("details").$type<EvaluatorResult[]>().notNull().default([]),
    latencyMs: integer("latency_ms"),
    costUsd: usd("cost_usd"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("eval_results_run_item_idx").on(t.runId, t.itemId), index("eval_results_item_idx").on(t.itemId)],
);

// --- Alerts --------------------------------------------------------------

export const alertRules = pgTable(
  "alert_rules",
  {
    id: id(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    metric: alertMetric("metric").notNull(),
    /** Fires when the value is above this. A rate is 0 to 1, latency is ms, cost is USD. */
    threshold: numeric("threshold", { precision: 20, scale: 6, mode: "number" }).notNull(),
    windowMinutes: integer("window_minutes").notNull(),
    /** Fewer model calls than this in the window: do not judge. */
    minSamples: integer("min_samples").notNull().default(1),
    environmentId: uuid("environment_id").references(() => environments.id, { onDelete: "cascade" }),
    model: text("model"),
    enabled: boolean("enabled").notNull().default(true),
    lastValue: numeric("last_value", { precision: 20, scale: 6, mode: "number" }),
    lastCheckedAt: at("last_checked_at"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("alert_rules_project_idx").on(t.projectId),
    check("alert_rules_window", sql`${t.windowMinutes} between 1 and 44640`),
  ],
);

export const alertEvents = pgTable(
  "alert_events",
  {
    id: id(),
    ruleId: uuid("rule_id").notNull().references(() => alertRules.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    status: alertStatus("status").notNull().default("firing"),
    /** The rule as it was when it fired; the rule may be edited later. */
    metric: alertMetric("metric").notNull(),
    threshold: numeric("threshold", { precision: 20, scale: 6, mode: "number" }).notNull(),
    value: numeric("value", { precision: 20, scale: 6, mode: "number" }).notNull(),
    sampleCount: integer("sample_count").notNull(),
    triggeredAt: at("triggered_at").notNull().defaultNow(),
    resolvedAt: at("resolved_at"),
    acknowledgedAt: at("acknowledged_at"),
    acknowledgedBy: uuid("acknowledged_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("alert_events_project_idx").on(t.projectId, t.triggeredAt.desc()),
    // Two workers cannot open the same alert twice.
    uniqueIndex("alert_events_one_firing_idx").on(t.ruleId).where(sql`${t.status} = 'firing'`),
  ],
);
