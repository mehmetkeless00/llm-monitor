import "server-only";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { authorize, readableProjectIds, requireProject, type AuthContext } from "../auth/context";
import type { Permission } from "../auth/permissions";
import { db, type Executor } from "../db/client";
import { alertEvents, alertMetric, alertRules, alertStatus, environments, projects, users } from "../db/schema";
import { AppError, notFound } from "../lib/errors";
import { safeError } from "../lib/http";
import { logger } from "../lib/logger";
import { recordAudit } from "./audit";
import { isUuid, num, numOrNull } from "./sql";

export type AlertMetric = (typeof alertMetric.enumValues)[number];
export type AlertStatus = (typeof alertStatus.enumValues)[number];

export type AlertRuleView = {
  id: string;
  projectId: string;
  projectName: string;
  name: string;
  metric: AlertMetric;
  /** Fires above this. `error_rate`: 0 to 1, `latency_p95`: ms, `cost`: USD, `tokens`: input + output. */
  threshold: number;
  windowMinutes: number;
  minSamples: number;
  environmentId: string | null;
  environment: string | null;
  model: string | null;
  enabled: boolean;
  /** NULL when the last check found fewer calls than `minSamples`. */
  lastValue: number | null;
  lastCheckedAt: Date | null;
  firing: boolean;
  createdAt: Date;
};

const ruleFields = {
  name: z.string().trim().min(1, "Enter a name.").max(100),
  metric: z.enum(alertMetric.enumValues),
  threshold: z.number().min(0).max(1_000_000_000_000),
  windowMinutes: z.number().int().min(1).max(44_640, "Use at most 31 days."),
  minSamples: z.number().int().min(1).max(1_000_000),
  environmentId: z.string().nullable(),
  model: z.string().trim().max(200).nullable().transform((value) => value || null),
  enabled: z.boolean(),
};
const rateLimitCheck = { path: ["threshold"], message: "An error rate is between 0 and 1. It fires above the threshold, so use less than 1." };
const validRate = (rule: { metric?: AlertMetric; threshold?: number }) => rule.metric !== "error_rate" || (rule.threshold ?? 0) < 1;

export const createAlertRuleSchema = z
  .object({
    ...ruleFields,
    minSamples: ruleFields.minSamples.default(1),
    environmentId: ruleFields.environmentId.default(null),
    model: ruleFields.model.default(null),
    enabled: ruleFields.enabled.default(true),
  })
  .refine(validRate, rateLimitCheck);
export const updateAlertRuleSchema = z.object(ruleFields).partial();

const ruleQuery = (tx: Executor) =>
  tx
    .select({
      rule: alertRules,
      projectName: projects.name,
      environment: environments.name,
      firing: sql<boolean>`exists (select 1 from alert_events e where e.rule_id = ${alertRules.id} and e.status = 'firing')`,
    })
    .from(alertRules)
    .innerJoin(projects, eq(projects.id, alertRules.projectId))
    .leftJoin(environments, eq(environments.id, alertRules.environmentId));

type RuleRow = Awaited<ReturnType<typeof ruleQuery>>[number];
const toRule = ({ rule, projectName, environment, firing }: RuleRow): AlertRuleView => ({
  id: rule.id,
  projectId: rule.projectId,
  projectName,
  name: rule.name,
  metric: rule.metric,
  threshold: rule.threshold,
  windowMinutes: rule.windowMinutes,
  minSamples: rule.minSamples,
  environmentId: rule.environmentId,
  environment,
  model: rule.model,
  enabled: rule.enabled,
  lastValue: rule.lastValue,
  lastCheckedAt: rule.lastCheckedAt,
  firing,
  createdAt: rule.createdAt,
});

export async function listAlertRules(ctx: AuthContext, projectId?: string): Promise<AlertRuleView[]> {
  const ids = await readableProjectIds(ctx, projectId);
  if (!ids.length) return [];
  const rows = await ruleQuery(db()).where(inArray(alertRules.projectId, ids)).orderBy(alertRules.createdAt, alertRules.id);
  return rows.map(toRule);
}

async function ownedRule(tx: Executor, ctx: AuthContext, ruleId: string, permission: Permission) {
  if (!isUuid(ruleId)) throw notFound("Alert rule");
  const [row] = await tx
    .select({ rule: alertRules })
    .from(alertRules)
    .innerJoin(projects, eq(projects.id, alertRules.projectId))
    .where(and(eq(alertRules.id, ruleId), eq(projects.orgId, ctx.orgId)))
    .for("update", { of: alertRules });
  if (!row) throw notFound("Alert rule");
  authorize(ctx, permission);
  return row.rule;
}

async function requireEnvironment(tx: Executor, projectId: string, environmentId: string | null | undefined): Promise<void> {
  if (!environmentId) return;
  const [row] = isUuid(environmentId)
    ? await tx.select({ id: environments.id }).from(environments).where(and(eq(environments.id, environmentId), eq(environments.projectId, projectId)))
    : [];
  if (!row) throw notFound("Environment");
}

const readRule = async (tx: Executor, id: string) => toRule((await ruleQuery(tx).where(eq(alertRules.id, id)))[0]!);

export async function createAlertRule(ctx: AuthContext, projectId: string, input: z.input<typeof createAlertRuleSchema>): Promise<AlertRuleView> {
  const project = await requireProject(ctx, projectId, "write");
  const data = createAlertRuleSchema.parse(input);
  await requireEnvironment(db(), project.id, data.environmentId);
  const [row] = await db().insert(alertRules).values({ ...data, projectId: project.id, createdBy: ctx.userId }).returning({ id: alertRules.id });
  await recordAudit(db(), ctx, "alert_rule.created", { type: "alert_rule", id: row!.id }, { name: data.name });
  return readRule(db(), row!.id);
}

const resolveOpen = (tx: Executor, ruleId: string, at: Date) =>
  tx.update(alertEvents).set({ status: "resolved", resolvedAt: at }).where(and(eq(alertEvents.ruleId, ruleId), eq(alertEvents.status, "firing")));

/** A changed condition closes the open alert; the next check opens a new one if the new condition is also met. */
export async function updateAlertRule(ctx: AuthContext, ruleId: string, input: z.input<typeof updateAlertRuleSchema>): Promise<AlertRuleView> {
  return db().transaction(async (tx) => {
    const rule = await ownedRule(tx, ctx, ruleId, "write");
    const data = updateAlertRuleSchema.parse(input);
    const next = { ...rule, ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) } as typeof rule;
    if (!validRate(next)) throw new AppError("invalid_request", rateLimitCheck.message);
    await requireEnvironment(tx, rule.projectId, data.environmentId);
    const condition = ["metric", "threshold", "windowMinutes", "minSamples", "environmentId", "model"] as const;
    const changed = condition.some((field) => next[field] !== rule[field]);
    await tx
      .update(alertRules)
      .set({ ...data, updatedAt: new Date(), ...(changed ? { lastValue: null, lastCheckedAt: null } : {}) })
      .where(eq(alertRules.id, rule.id));
    if (changed || !next.enabled) await resolveOpen(tx, rule.id, new Date());
    await recordAudit(tx, ctx, "alert_rule.updated", { type: "alert_rule", id: rule.id }, { name: next.name, enabled: next.enabled });
    return readRule(tx, rule.id);
  });
}

/** Deletes the rule and its history. Disable a rule to keep the history. */
export async function deleteAlertRule(ctx: AuthContext, ruleId: string): Promise<void> {
  await db().transaction(async (tx) => {
    const rule = await ownedRule(tx, ctx, ruleId, "write");
    await tx.delete(alertRules).where(eq(alertRules.id, rule.id));
    await recordAudit(tx, ctx, "alert_rule.deleted", { type: "alert_rule", id: rule.id }, { name: rule.name });
  });
}

export type AlertEventView = {
  id: string;
  ruleId: string;
  ruleName: string;
  projectId: string;
  projectName: string;
  status: AlertStatus;
  /** The condition as it was when the alert fired. */
  metric: AlertMetric;
  threshold: number;
  /** The latest value measured while firing. */
  value: number;
  sampleCount: number;
  triggeredAt: Date;
  resolvedAt: Date | null;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
};

const eventQuery = (tx: Executor) =>
  tx
    .select({ event: alertEvents, ruleName: alertRules.name, projectName: projects.name, acknowledgedBy: users.name })
    .from(alertEvents)
    .innerJoin(alertRules, eq(alertRules.id, alertEvents.ruleId))
    .innerJoin(projects, eq(projects.id, alertEvents.projectId))
    .leftJoin(users, eq(users.id, alertEvents.acknowledgedBy));

const toEvent = ({ event, ruleName, projectName, acknowledgedBy }: Awaited<ReturnType<typeof eventQuery>>[number]): AlertEventView => ({
  id: event.id,
  ruleId: event.ruleId,
  ruleName,
  projectId: event.projectId,
  projectName,
  status: event.status,
  metric: event.metric,
  threshold: event.threshold,
  value: event.value,
  sampleCount: event.sampleCount,
  triggeredAt: event.triggeredAt,
  resolvedAt: event.resolvedAt,
  acknowledgedAt: event.acknowledgedAt,
  acknowledgedBy,
});

/** Newest first, at most 200. */
export async function listAlertEvents(
  ctx: AuthContext,
  filter: { projectId?: string; ruleId?: string; status?: AlertStatus; limit?: number } = {},
): Promise<AlertEventView[]> {
  const ids = await readableProjectIds(ctx, filter.projectId);
  if (!ids.length || (filter.ruleId && !isUuid(filter.ruleId))) return [];
  const rows = await eventQuery(db())
    .where(
      and(
        inArray(alertEvents.projectId, ids),
        filter.ruleId ? eq(alertEvents.ruleId, filter.ruleId) : undefined,
        filter.status ? eq(alertEvents.status, filter.status) : undefined,
      ),
    )
    .orderBy(desc(alertEvents.triggeredAt), alertEvents.id)
    .limit(Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200));
  return rows.map(toEvent);
}

/** Records who has seen an alert. The first person stays on record. */
export async function acknowledgeAlert(ctx: AuthContext, eventId: string): Promise<AlertEventView> {
  if (!isUuid(eventId)) throw notFound("Alert");
  const owned = and(eq(alertEvents.id, eventId), eq(projects.orgId, ctx.orgId));
  const [row] = await eventQuery(db()).where(owned);
  if (!row) throw notFound("Alert");
  authorize(ctx, "write");
  await db()
    .update(alertEvents)
    .set({ acknowledgedAt: new Date(), acknowledgedBy: ctx.userId })
    .where(and(eq(alertEvents.id, eventId), sql`${alertEvents.acknowledgedAt} is null`));
  return toEvent((await eventQuery(db()).where(owned))[0]!);
}

// --- Evaluation ------------------------------------------------------------------

export type AlertRunSummary = { checked: number; fired: number; resolved: number; failed: number };

/**
 * Checks every enabled rule over its window. Each rule has its own short transaction
 * and a lock that a second worker skips, so one slow or broken rule holds up nobody.
 *
 * With fewer calls than `minSamples` the rule cannot be judged, and an open alert is
 * resolved: the calls that raised it have left the window, and without traffic it
 * would otherwise stay open for ever. It fires again when enough new calls are bad.
 */
export async function evaluateRules(options: { now?: Date; orgId?: string } = {}): Promise<AlertRunSummary> {
  const now = options.now ?? new Date();
  const inOrg = options.orgId ? sql`and p.org_id = ${options.orgId}` : sql``;
  const summary: AlertRunSummary = { checked: 0, fired: 0, resolved: 0, failed: 0 };

  // Rules that are no longer checked must not leave an alert open.
  const closed = await db().execute(sql`
    update alert_events e set status = 'resolved', resolved_at = ${now.toISOString()}::timestamptz
    from alert_rules r join projects p on p.id = r.project_id
    where r.id = e.rule_id and e.status = 'firing' and (not r.enabled or p.archived_at is not null) ${inOrg}`);
  summary.resolved += closed.rowCount ?? 0;

  const { rows } = await db().execute<{ id: string }>(sql`
    select r.id from alert_rules r join projects p on p.id = r.project_id
    where r.enabled and p.archived_at is null ${inOrg} order by r.last_checked_at nulls first, r.id`);
  for (const { id } of rows) {
    try {
      const outcome = await db().transaction((tx) => evaluateRule(tx, id, now));
      if (outcome === "skipped") continue;
      summary.checked++;
      if (outcome !== "unchanged") summary[outcome]++;
    } catch (error) {
      summary.failed++;
      logger.error({ ruleId: id, err: safeError(error) }, "alert rule could not be checked");
    }
  }
  return summary;
}

async function evaluateRule(tx: Executor, id: string, now: Date): Promise<"skipped" | "unchanged" | "fired" | "resolved"> {
  const [rule] = await tx.select().from(alertRules).where(and(eq(alertRules.id, id), eq(alertRules.enabled, true))).for("update", { skipLocked: true });
  if (!rule) return "skipped";
  const { value, samples } = await measure(tx, rule, now);
  const judged = samples >= rule.minSamples ? value : null;
  await tx.update(alertRules).set({ lastValue: judged, lastCheckedAt: now }).where(eq(alertRules.id, id));

  if (judged === null || judged <= rule.threshold) {
    const { rowCount } = await resolveOpen(tx, id, now);
    return rowCount ? "resolved" : "unchanged";
  }
  // The partial unique index allows one firing alert per rule, whoever gets here first.
  const { rows } = await tx.execute<{ is_new: boolean }>(sql`
    insert into alert_events as e (rule_id, project_id, metric, threshold, value, sample_count, triggered_at)
    values (${id}, ${rule.projectId}, ${rule.metric}, ${rule.threshold}, ${judged}, ${samples}, ${now.toISOString()}::timestamptz)
    on conflict (rule_id) where status = 'firing' do update set value = excluded.value, sample_count = excluded.sample_count
    returning e.xmax = 0 as is_new`);
  return rows[0]!.is_new ? "fired" : "unchanged";
}

/** Rate and latency are judged on finished calls; cost and tokens on every call in the window. */
async function measure(tx: Executor, rule: typeof alertRules.$inferSelect, now: Date): Promise<{ value: number | null; samples: number }> {
  const finished = rule.metric === "error_rate" || rule.metric === "latency_p95";
  const value = {
    error_rate: sql`(count(*) filter (where s.status = 'error'))::float8 / nullif(count(*), 0)`,
    latency_p95: sql`percentile_cont(0.95) within group (order by s.latency_ms)`,
    cost: sql`coalesce(sum(s.cost_usd), 0)`,
    tokens: sql`coalesce(sum(coalesce(s.input_tokens, 0)::bigint + coalesce(s.output_tokens, 0)), 0)`,
  }[rule.metric];
  const from = new Date(now.getTime() - rule.windowMinutes * 60_000);
  const { rows } = await tx.execute<{ value: string | number | null; samples: number }>(sql`
    select ${value} as value, count(*)::int as samples from spans s
    where s.project_id = ${rule.projectId} and s.kind in ('llm', 'embedding')
      and s.started_at > ${from.toISOString()}::timestamptz and s.started_at <= ${now.toISOString()}::timestamptz
      ${finished ? sql`and s.status <> 'running'` : sql``}
      ${rule.metric === "latency_p95" ? sql`and s.latency_ms is not null` : sql``}
      ${rule.model ? sql`and s.model = ${rule.model}` : sql``}
      ${rule.environmentId ? sql`and s.environment_id = ${rule.environmentId}` : sql``}`);
  return { value: numOrNull(rows[0]!.value), samples: num(rows[0]!.samples) };
}
