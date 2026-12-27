import "server-only";
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { Client } from "pg";
import { z } from "zod";
import { requireProject, type ApiKeyContext, type AuthContext } from "../auth/context";
import { db, type Executor } from "../db/client";
import {
  datasetItems,
  datasets,
  evalResults,
  evalRuns,
  modelPrices,
  organizations,
  projects,
  promptVersions,
  type EvalTarget,
  type EvaluatorConfig,
  type EvaluatorResult,
  type Json,
  type PromptMessage,
} from "../db/schema";
import { calculateCost, fromUnits, selectPrice, toUnits, type Price } from "../domain/cost";
import { createScorer, EvaluatorError, evaluatorConfigsSchema, nextTurn, usesModel, withSharedBudget, type ItemScore } from "../domain/evaluators";
import { cleanString, hasMoreValues, isObject } from "../domain/payload";
import { renderPrompt } from "../domain/prompt";
import { redactString } from "../domain/redaction";
import { env } from "../lib/env";
import { AppError, notFound } from "../lib/errors";
import { FairLine } from "../lib/fair-line";
import { safeError } from "../lib/http";
import { logger } from "../lib/logger";
import { rateLimit } from "../lib/rate-limit";
import { parseCost, readerOf, reserveRead, ROW_COST } from "../lib/read-budget";
import { availableProviders, ProviderError, type Completion, type LlmProvider } from "../providers";
import { recordAudit } from "./audit";
import { MAX_DATASET_ITEMS, MAX_VALUE_CHARS, pageOf, valueText, type Dataset, type Page } from "./datasets";
import { ownedDataset, ownedPromptVersion, ownedRun } from "./owned";
import { date, dateOrNull, isUuid, num, numOrNull, uuids } from "./sql";

/** Runs that call a model are slow and may cost money, so they are kept smaller than a dataset can be. */
export const MAX_MODEL_RUN_ITEMS = 200;
const CONCURRENCY = 2;
/** A run that takes its worker down this often is given up, or it would do so for ever. */
const MAX_ATTEMPTS = 5;
/** Scoring in the request shares the process with everyone else, so it pauses often and ends early. */
const SCORING_SLICE_MS = 15;
const SCORING_BUDGET_MS = 5_000;
/** For checking and compiling all evaluators of a request. */
const CHECK_BUDGET_MS = 500;
/** The worker blocks nobody, so a run that was accepted is not refused there on a slow machine. */
const WORKER_CHECK_BUDGET_MS = 10_000;
/** What one workspace may use of the web process in a minute, for checking and scoring together. */
const SCORING_MS_PER_MINUTE = 15_000;
/** Values in the input of a run. It waits in line in memory, so it must be small there. */
export const MAX_INPUT_VALUES = 50_000;
const MAX_WAITING = 100;
const MAX_WAITING_PER_WORKSPACE = 10;

const label = (max: number) => z.string().trim().max(max).transform(cleanString);
const optionalLabel = (max: number) => label(max).optional().transform((value) => value || undefined);
const answer = z.string().max(MAX_VALUE_CHARS, `Use at most ${MAX_VALUE_CHARS} characters.`).transform(cleanString);
const common = {
  name: optionalLabel(150),
  evaluators: evaluatorConfigsSchema,
  /** An item passes when its weighted score reaches this. */
  passThreshold: z.number().min(0).max(1).default(1),
};

export const createRunSchema = z
  .object({
    ...common,
    datasetId: z.string(),
    target: z.discriminatedUnion("source", [
      z.object({ source: z.literal("recorded"), provider: optionalLabel(100), model: optionalLabel(200) }),
      z.object({ source: z.literal("submitted"), provider: optionalLabel(100), model: optionalLabel(200) }),
      z.object({
        source: z.literal("provider"),
        provider: label(100).pipe(z.string().min(1, "Choose a provider.")),
        model: label(200).pipe(z.string().min(1, "Enter a model.")),
        promptVersionId: z.string().min(1, "Choose a prompt version."),
      }),
    ]),
    /** Item id to answer. Only for the source `submitted`. */
    outputs: z.record(z.string(), answer).optional(),
  })
  .refine(({ target, outputs }) => target.source !== "submitted" || (outputs && Object.keys(outputs).length > 0), {
    path: ["outputs"],
    message: "Submit at least one answer.",
  });
export type CreateRunInput = z.input<typeof createRunSchema>;

export const submitEvaluationSchema = z.strictObject({
  ...common,
  datasetId: z.string(),
  /** Names of what produced the answers, for comparison. Nothing is called. */
  provider: optionalLabel(100),
  model: optionalLabel(200),
  outputs: z.array(z.strictObject({ itemId: z.string(), output: answer })).min(1, "Submit at least one answer.").max(MAX_DATASET_ITEMS),
});

export type EvalStatus = "queued" | "running" | "completed" | "failed";
export type RunSummary = {
  id: string;
  projectId: string;
  datasetId: string;
  datasetName: string;
  name: string;
  status: EvalStatus;
  target: EvalTarget;
  provider: string | null;
  model: string | null;
  /** Set when the answers came from a prompt version that still exists. */
  prompt: { id: string; name: string; version: number } | null;
  evaluators: EvaluatorConfig[];
  passThreshold: number;
  totalItems: number;
  /** passed + failed + errored. Below `totalItems` while the run is working or after it stopped early. */
  finishedItems: number;
  passedItems: number;
  failedItems: number;
  /** No answer, a failed call, or an evaluator that could not judge. Not part of `passRate` or `avgScore`. */
  erroredItems: number;
  /** passed / (passed + failed). NULL when nothing could be judged. */
  passRate: number | null;
  avgScore: number | null;
  /** Answers and judges together. NULL when no part has a known price, as with local models. */
  costUsd: number | null;
  /** Items answered or judged by a model whose cost is unknown and missing from `costUsd`. */
  unpricedItems: number;
  /** Why the run failed. */
  error: string | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
};

export type RunResult = {
  itemId: string;
  position: number;
  /** Text for display, at most `MAX_SHOWN_CHARS` each. Empty where texts were not asked for. */
  input: string;
  expected: string | null;
  output: string | null;
  /** One of them is longer than shown. */
  shortened: boolean;
  score: number | null;
  /** NULL while pending and when the item is errored. */
  passed: boolean | null;
  status: "pending" | "passed" | "failed" | "errored";
  error: string | null;
  details: EvaluatorResult[];
  latencyMs: number | null;
  costUsd: number | null;
  /** The item was changed after it was scored: input and expected answer are the new ones. */
  edited: boolean;
};

/** Of each input and answer on the page of a run. */
export const MAX_SHOWN_CHARS = 20_000;

// --- Creating --------------------------------------------------------------------

type Outcome = { itemId: string; output: string | null; latencyMs?: number | null; costUsd?: string | null } & ItemScore;
type Plan = {
  dataset: Dataset;
  name: string;
  target: EvalTarget;
  evaluators: EvaluatorConfig[];
  passThreshold: number;
  outputs: Map<string, string>;
  createdBy: string | null;
  redact: boolean;
};

type Clock = { ms: number };
const line = new FairLine<() => void>();
let working = false;

function nextInLine(finished: string): void {
  line.toEnd(finished);
  const next = line.take();
  working = next !== undefined;
  next?.entry();
}

/**
 * Runs CPU-heavy work, one piece at a time, and charges its time to the workspace.
 * Waiting in line makes the limit hold for many requests at once: each one is
 * checked after the time of the one before it was charged.
 */
async function scoringTurn<T>(orgId: string, work: (clock: Clock) => T | Promise<T>): Promise<T> {
  if (working) {
    if (line.count(orgId) >= MAX_WAITING_PER_WORKSPACE || line.size >= MAX_WAITING) {
      throw new AppError("unavailable", "Too many evaluations are running. Try again in a moment.", { headers: { "retry-after": "5" } });
    }
    await new Promise<void>((resolve) => line.add(orgId, resolve));
  }
  // Set before any await, also by `nextInLine`, so nobody can slip in between.
  working = true;
  const key = `eval-time:${orgId}`;
  const clock: Clock = { ms: 0 };
  try {
    await rateLimit(key, SCORING_MS_PER_MINUTE, 60, 0);
    return await work(clock);
  } finally {
    try {
      if (clock.ms >= 1) await rateLimit(key, Infinity, 60, Math.ceil(clock.ms));
    } finally {
      nextInLine(orgId);
    }
  }
}

/** Checking evaluators compiles their patterns and schemas, so it counts as work too. */
const parseTimed = <T>(orgId: string, parse: () => T): Promise<T> =>
  scoringTurn(orgId, (clock) => {
    const started = performance.now();
    try {
      return withSharedBudget(CHECK_BUDGET_MS, parse);
    } finally {
      clock.ms = performance.now() - started;
    }
  });

/**
 * Starts a run. Recorded or submitted answers with deterministic evaluators are scored
 * at once and the run comes back completed. Anything that calls a model is queued for the worker.
 */
export async function createRun(ctx: AuthContext, input: CreateRunInput): Promise<RunSummary> {
  // Access first: a caller without it learns nothing about the rest of the input.
  const dataset = await ownedDataset(ctx, String((input as { datasetId?: unknown } | null)?.datasetId ?? ""), "write");
  await rateLimit(`eval-run:${ctx.userId}`, 60, 60);
  refuseLarge(input);
  const outputs = (input as { outputs?: unknown } | null)?.outputs;
  if (outputs && Object.keys(outputs).length > MAX_DATASET_ITEMS) throw new AppError("invalid_request", `Submit at most ${MAX_DATASET_ITEMS} answers.`);
  const data = await parseTimed(ctx.orgId, () => createRunSchema.parse(input));
  const project = await requireProject(ctx, dataset.projectId, "write");

  if (data.target.source === "provider") {
    const { prompt } = await ownedPromptVersion(ctx, data.target.promptVersionId, "write");
    if (prompt.projectId !== dataset.projectId) throw notFound("Prompt version");
  }
  const wanted = data.evaluators.flatMap(({ type, params }) => (type === "llm_judge" ? [String(params.provider)] : []));
  if (data.target.source === "provider") wanted.push(data.target.provider);
  const providers = wanted.length ? availableProviders(ctx).map(({ id }) => id as string) : [];
  for (const id of wanted) if (!providers.includes(id)) throw new AppError("invalid_request", unavailable(id, ctx.isDemo));

  const plan: Plan = {
    dataset,
    name: data.name ?? `Run of ${dataset.name}`,
    target: data.target,
    evaluators: data.evaluators,
    passThreshold: data.passThreshold,
    outputs: new Map(data.target.source === "submitted" ? Object.entries(data.outputs ?? {}) : []),
    createdBy: ctx.userId,
    redact: project.redactionEnabled,
  };
  const queued = data.target.source === "provider" || usesModel(data.evaluators);
  const { id, items } = queued ? await queueRun(plan) : await scoreNow(ctx.orgId, plan);
  // These can cost money, so it is on record who started them.
  if (queued) await recordAudit(db(), ctx, "evaluation.queued", { type: "eval_run", id }, { name: plan.name, providers: [...new Set(wanted)], items });
  return (await readRuns(sql`r.id = ${id}`))[0]!;
}

const unavailable = (id: string, isDemo: boolean) =>
  isDemo ? "The demo can only use a local Ollama server, and none is configured." : `The provider "${id.slice(0, 50)}" is not configured on this server.`;

function refuseLarge(input: unknown): void {
  if (hasMoreValues(input, MAX_INPUT_VALUES)) throw new AppError("payload_too_large", "This run has too many values. Use fewer or simpler evaluators.");
}

/** For the public API. Deterministic evaluators only, so an API key cannot spend money. */
export async function submitEvaluation(ctx: ApiKeyContext, input: unknown): Promise<{ run: RunSummary; results: RunResult[] }> {
  refuseLarge(input);
  // The dataset first: checking the evaluators is expensive.
  const datasetId = isObject(input as Json) ? (input as { datasetId?: unknown }).datasetId : undefined;
  const [dataset] = isUuid(datasetId)
    ? await db().select().from(datasets).where(and(eq(datasets.id, datasetId), eq(datasets.projectId, ctx.projectId)))
    : [];
  if (!dataset && typeof datasetId === "string") throw notFound("Dataset");
  const data = await parseTimed(ctx.orgId, () => submitEvaluationSchema.parse(input));
  if (!dataset) throw notFound("Dataset");
  if (usesModel(data.evaluators)) throw new AppError("invalid_request", "The API accepts only evaluators that do not call a model.");
  const outputs = new Map(data.outputs.map(({ itemId, output }) => [itemId, output]));
  if (outputs.size !== data.outputs.length) throw new AppError("invalid_request", "An item appears more than once in the outputs.");
  const { id } = await scoreNow(
    ctx.orgId,
    {
      dataset,
      name: data.name ?? `Run of ${dataset.name}`,
      target: { source: "submitted", provider: data.provider, model: data.model },
      evaluators: data.evaluators,
      passThreshold: data.passThreshold,
      outputs,
      createdBy: null,
      redact: ctx.redactionEnabled,
    },
  );
  const [run] = await readRuns(sql`r.id = ${id}`);
  return { run: run!, results: await readResults(id, sql`true`, { limit: MAX_DATASET_ITEMS }, MAX_DATASET_ITEMS, false) };
}

/** `input` and `expected` are JSON text. Parsed one item at a time, because a whole dataset of objects can be huge. */
type StoredItem = { id: string; input: string; expected: string | null; recordedOutput: string | null };
const loadItems = (datasetId: string): Promise<StoredItem[]> =>
  db()
    .select({
      id: datasetItems.id,
      input: sql<string>`${datasetItems.input}::text`,
      expected: sql<string | null>`${datasetItems.expected}::text`,
      recordedOutput: datasetItems.recordedOutput,
    })
    .from(datasetItems)
    .where(eq(datasetItems.datasetId, datasetId))
    .orderBy(asc(datasetItems.position), asc(datasetItems.id));
const valuesOf = ({ input, expected }: StoredItem): { input: Json; expected: Json | null } => ({ input: JSON.parse(input), expected: expected === null ? null : JSON.parse(expected) });

function checkItems({ outputs }: Plan, items: { id: string }[]): void {
  if (!items.length) throw new AppError("conflict", "The dataset is empty. Add items first.");
  const known = new Set(items.map(({ id }) => id));
  const strangers = [...outputs.keys()].filter((id) => !known.has(id)).length;
  if (strangers) throw new AppError("invalid_request", `${strangers} of the submitted answers belong to no item of this dataset.`);
}

const runValues = ({ dataset, name, target, evaluators, passThreshold, createdBy }: Plan, totalItems: number) => ({
  projectId: dataset.projectId,
  datasetId: dataset.id,
  name,
  target,
  provider: target.provider ?? null,
  model: target.model ?? null,
  evaluators,
  passThreshold,
  totalItems,
  createdBy,
});

const errored = (itemId: string, error: string, output: string | null = null): Outcome => ({
  itemId,
  output,
  score: null,
  passed: null,
  error,
  details: [],
});
const missingAnswer = (source: EvalTarget["source"]) =>
  source === "submitted" ? "No answer was submitted for this case." : "This case has no recorded answer.";
const stored = (text: string | null, redact: boolean) => (text === null || !redact ? text : redactString(text).value);

/** A judge may quote the answer, secrets included, in its reason. */
const masked = (score: ItemScore, redact: boolean): ItemScore => ({
  ...score,
  details: score.details.map((detail) => ({ ...detail, reason: stored(detail.reason, redact) ?? "" })),
});

function prepareScorer({ evaluators, passThreshold }: Plan, deps: Parameters<typeof createScorer>[2]) {
  try {
    return withSharedBudget(CHECK_BUDGET_MS, () => createScorer(evaluators, passThreshold, deps));
  } catch (error) {
    // Checked before, but the clock can run out on a busy server.
    if (error instanceof EvaluatorError || error instanceof z.ZodError) throw new AppError("invalid_request", "These evaluators are too complex. Use fewer or simpler ones.");
    throw error;
  }
}

async function scoreItems(plan: Plan, items: StoredItem[], clock: Clock): Promise<Outcome[]> {
  let slice = performance.now();
  /** Lets others work. Only the time of this run is counted, not theirs. */
  const pause = async () => {
    clock.ms += performance.now() - slice;
    slice = performance.now();
    if (clock.ms > SCORING_BUDGET_MS) {
      throw new AppError("invalid_request", "These evaluators take too long on this dataset. Use fewer or simpler ones, or shorter answers.");
    }
    await nextTurn();
    slice = performance.now();
  };
  const outcomes: Outcome[] = [];
  try {
    const score = prepareScorer(plan, { pause });
    for (const item of items) {
      if (performance.now() - slice > SCORING_SLICE_MS) await pause();
      const output = plan.target.source === "submitted" ? plan.outputs.get(item.id) : item.recordedOutput;
      if (!output) outcomes.push(errored(item.id, missingAnswer(plan.target.source)));
      else outcomes.push({ itemId: item.id, output: stored(output, plan.redact), ...masked(await score({ ...valuesOf(item), output }), plan.redact) });
    }
    return outcomes;
  } finally {
    clock.ms += performance.now() - slice;
  }
}

/** Scores in memory and stores run and results together, so a crash leaves nothing half done. */
async function scoreNow(orgId: string, plan: Plan): Promise<{ id: string; items: number }> {
  const startedAt = new Date();
  // Loaded only when it is this run's turn, so that waiting runs do not each hold a dataset in memory.
  const outcomes = await scoringTurn(orgId, async (clock) => {
    const items = await loadItems(plan.dataset.id);
    checkItems(plan, items);
    return scoreItems(plan, items, clock);
  });
  return db().transaction(async (tx) => {
    const [run] = await tx
      .insert(evalRuns)
      .values({ ...runValues(plan, outcomes.length), status: "running", startedAt })
      .returning({ id: evalRuns.id });
    // An item deleted since it was read is left out, as if it had been deleted before.
    const present = new Set(
      (await tx.select({ id: datasetItems.id }).from(datasetItems).where(eq(datasetItems.datasetId, plan.dataset.id)).for("key share")).map(({ id }) => id),
    );
    const rows = outcomes.filter(({ itemId }) => present.has(itemId)).map((outcome) => ({ ...outcome, runId: run!.id }));
    if (rows.length) await tx.insert(evalResults).values(rows);
    await finish(tx, run!.id, "completed", null);
    return { id: run!.id, items: outcomes.length };
  });
}

async function queueRun(plan: Plan): Promise<{ id: string; items: number }> {
  const items = await db().select({ id: datasetItems.id }).from(datasetItems).where(eq(datasetItems.datasetId, plan.dataset.id));
  checkItems(plan, items);
  if (items.length > MAX_MODEL_RUN_ITEMS) {
    throw new AppError("conflict", `A run that calls a model can have at most ${MAX_MODEL_RUN_ITEMS} items. This dataset has ${items.length}.`);
  }
  return db().transaction(async (tx) => {
    const [run] = await tx.insert(evalRuns).values(runValues(plan, items.length)).returning({ id: evalRuns.id });
    // Submitted answers wait in their result rows; the worker fills in the scores.
    const rows = [...plan.outputs].filter(([, output]) => output).map(([itemId, output]) => ({ runId: run!.id, itemId, output: stored(output, plan.redact) }));
    if (rows.length) await tx.insert(evalResults).values(rows);
    return { id: run!.id, items: items.length };
  });
}

/** Totals come from the stored results, never from counters kept on the side. */
async function finish(tx: Executor, runId: string, status: "completed" | "failed", error: string | null): Promise<void> {
  await tx.execute(sql`
    update eval_runs r set status = ${status}, error = ${error}, completed_at = now(),
      total_items = case when ${status} = 'completed' then t.total else r.total_items end,
      passed_items = t.passed, errored_items = t.errored, avg_score = t.avg_score
    from (select count(*)::int as total, count(*) filter (where passed)::int as passed,
        count(*) filter (where error is not null)::int as errored, avg(score) filter (where error is null) as avg_score
      from eval_results where run_id = ${runId}) t
    where r.id = ${runId}`);
}

// --- Working through the queue ---------------------------------------------------

/**
 * Processes one queued run, or one left behind by a worker that died. Returns
 * whether there was one. While a run is worked on, its worker holds a PostgreSQL
 * session lock on it; the lock disappears with the worker's connection. So a run
 * that says "running" but is not locked was abandoned, and no timeout has to guess.
 */
export async function processNextRun(): Promise<boolean> {
  const { rowCount } = await db().execute(sql`select 1 from eval_runs where status in ('queued', 'running') limit 1`);
  if (!rowCount) return false;
  // Its own connection: one from the pool could starve the work it guards.
  const guard = new Client({ connectionString: env().DATABASE_URL, connectionTimeoutMillis: 5_000 });
  guard.on("error", (error) => logger.warn({ message: error.message }, "evaluation lock connection lost"));
  await guard.connect();
  try {
    const runId = await claim(guard);
    if (!runId) return false;
    try {
      // Counted before the work, because a crash leaves no chance to count it after.
      const { rows } = await db().execute<{ attempts: number }>(sql`
        update eval_runs set attempts = attempts + 1 where id = ${runId} returning attempts`);
      if ((rows[0]?.attempts ?? 0) > MAX_ATTEMPTS) {
        await finish(db(), runId, "failed", `This run was interrupted ${MAX_ATTEMPTS} times and has been stopped.`);
      } else {
        await work(runId);
      }
    } catch (error) {
      logger.error({ runId, err: safeError(error) }, "evaluation run failed");
      await finish(db(), runId, "failed", "An internal error stopped this run. The server log has the details.");
    }
    return true;
  } finally {
    await guard.end().catch(() => {});
  }
}

async function claim(guard: Client): Promise<string | null> {
  const lock = async (id: string) =>
    (await guard.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtextextended('eval-run:' || $1, 0)) as locked", [id])).rows[0]!.locked;

  await guard.query("begin");
  const queued = await guard.query<{ id: string }>(
    "select id from eval_runs where status = 'queued' order by created_at limit 1 for update skip locked",
  );
  const next = queued.rows[0]?.id;
  if (next && (await lock(next))) {
    await guard.query("update eval_runs set status = 'running', started_at = now() where id = $1", [next]);
    await guard.query("commit");
    return next;
  }
  await guard.query("rollback");

  const running = await guard.query<{ id: string }>("select id from eval_runs where status = 'running' order by created_at limit 50");
  for (const { id } of running.rows) {
    if (!(await lock(id))) continue;
    // It may have finished between the two queries.
    const { rowCount } = await guard.query("select 1 from eval_runs where id = $1 and status = 'running'", [id]);
    if (rowCount) return id;
  }
  return null;
}

/** Stops the whole run: the next items would fail in the same way. */
class Fatal extends Error {}
const isHopeless = (error: ProviderError) => error.kind === "auth" || error.kind === "not_found";

async function work(runId: string): Promise<void> {
  const [row] = await db()
    .select({ run: evalRuns, orgId: projects.orgId, isDemo: organizations.isDemo, redact: projects.redactionEnabled })
    .from(evalRuns)
    .innerJoin(projects, eq(projects.id, evalRuns.projectId))
    .innerJoin(organizations, eq(organizations.id, projects.orgId))
    .where(eq(evalRuns.id, runId));
  if (!row) return;
  const { run, orgId, isDemo, redact } = row;
  const { source } = run.target;

  // Checked again here: the configuration may have changed since the run was queued.
  const providers = new Map<string, LlmProvider>(availableProviders({ isDemo }).map((provider) => [provider.id, provider]));
  const [items, results] = await Promise.all([loadItems(run.datasetId), db().select().from(evalResults).where(eq(evalResults.runId, runId))]);
  const previous = new Map(results.map((result) => [result.itemId, result]));
  // After a crash, finished items keep their result and are not paid for twice.
  const todo = items.filter(({ id }) => {
    const result = previous.get(id);
    return !result || (result.score === null && result.error === null);
  });

  let prompt: PromptMessage[] = [];
  if (source === "provider") {
    if (!providers.has(run.target.provider ?? "")) return finish(db(), runId, "failed", unavailable(run.target.provider ?? "", isDemo));
    const [version] = await db().select().from(promptVersions).where(eq(promptVersions.id, run.target.promptVersionId!));
    if (!version) return finish(db(), runId, "failed", "The prompt version was deleted.");
    prompt = version.messages;
  }
  const prices = await loadPrices(orgId);

  let fatal: Fatal | null = null;
  let deleted = false;
  let broken = false;
  const queue = todo[Symbol.iterator]();

  const lane = async () => {
    // One item at a time per lane, so these belong to the current item.
    let costs: (string | null)[] = [];
    const call = async (provider: LlmProvider, request: { model: string; messages: PromptMessage[] }): Promise<Completion> => {
      const at = new Date();
      try {
        const completion = await provider.complete({ ...request, temperature: provider.local ? 0 : undefined });
        costs.push(costOf(prices, provider.id, request.model, completion, at));
        return completion;
      } catch (error) {
        if (error instanceof ProviderError && isHopeless(error)) throw new Fatal(error.message);
        throw error;
      }
    };
    const score = withSharedBudget(WORKER_CHECK_BUDGET_MS, () => createScorer(run.evaluators, run.passThreshold, {
      complete: async ({ provider: id, model, messages }) => {
        const provider = providers.get(id);
        if (!provider) throw new Fatal(unavailable(id, isDemo));
        try {
          return await call(provider, { model, messages });
        } catch (error) {
          throw error instanceof ProviderError ? new EvaluatorError(error.message) : error;
        }
      },
    }));

    const process = async (item: StoredItem): Promise<Outcome> => {
      const values = valuesOf(item);
      let output: string;
      let latencyMs: number | null = null;
      if (source === "provider") {
        const variables = isObject(values.input) ? values.input : { input: values.input };
        const { messages, missing } = renderPrompt(prompt, variables);
        if (missing.length) return errored(item.id, `The input of this case has no value for: ${missing.slice(0, 10).join(", ")}.`);
        try {
          const completion = await call(providers.get(run.target.provider!)!, { model: run.target.model!, messages });
          output = cleanString(completion.text);
          latencyMs = completion.latencyMs;
        } catch (error) {
          if (error instanceof ProviderError) return errored(item.id, error.message);
          throw error;
        }
      } else {
        output = (source === "submitted" ? previous.get(item.id)?.output : item.recordedOutput) ?? "";
        if (!output) return errored(item.id, missingAnswer(source));
      }
      const result = masked(await score({ ...values, output }), redact);
      return { itemId: item.id, output: stored(output, redact), latencyMs, ...result };
    };

    for (const item of queue) {
      if (fatal || deleted || broken) return;
      costs = [];
      try {
        const outcome = await process(item);
        deleted ||= !(await saveResult(runId, { ...outcome, costUsd: addCosts(costs) }));
      } catch (error) {
        if (!(error instanceof Fatal)) {
          broken = true;
          throw error;
        }
        fatal = error;
      }
    }
  };

  // Both lanes end before the run does, so nothing writes to a finished run.
  const lanes = await Promise.allSettled(Array.from({ length: CONCURRENCY }, lane));
  for (const result of lanes) if (result.status === "rejected") throw result.reason;
  if (deleted) return;
  const failure = fatal as Fatal | null;
  await finish(db(), runId, failure ? "failed" : "completed", failure?.message ?? null);
}

/** False when the run is gone. An item deleted meanwhile is skipped. */
async function saveResult(runId: string, outcome: Outcome): Promise<boolean> {
  const { itemId, output, score, passed, error, details, latencyMs = null, costUsd = null } = outcome;
  return db().transaction(async (tx) => {
    const [run] = await tx.select({ id: evalRuns.id }).from(evalRuns).where(eq(evalRuns.id, runId)).for("key share");
    if (!run) return false;
    const [item] = await tx.select({ id: datasetItems.id }).from(datasetItems).where(eq(datasetItems.id, itemId)).for("key share");
    if (!item) return true;
    const values = { output, score, passed, error, details, latencyMs, costUsd };
    await tx
      .insert(evalResults)
      .values({ runId, itemId, ...values })
      .onConflictDoUpdate({ target: [evalResults.runId, evalResults.itemId], set: values, setWhere: and(isNull(evalResults.score), isNull(evalResults.error)) });
    return true;
  });
}

async function loadPrices(orgId: string): Promise<Price[]> {
  return db()
    .select()
    .from(modelPrices)
    .where(sql`${modelPrices.orgId} is null or ${modelPrices.orgId} = ${orgId}`);
}

function costOf(prices: Price[], provider: string, model: string, usage: Completion, at: Date): string | null {
  const price = selectPrice(prices, { provider, model, at });
  // Half a usage report would give a cost that is too low.
  return price && usage.inputTokens !== null && usage.outputTokens !== null ? calculateCost(usage, price) : null;
}

/** NULL as soon as one part is unknown: a partial sum would look like the full cost. */
const addCosts = (costs: (string | null)[]): string | null =>
  costs.length && costs.every((cost) => cost !== null) ? fromUnits(costs.reduce((sum, cost) => sum + toUnits(cost!), 0n)) : null;

// --- Reading ---------------------------------------------------------------------

export async function listRuns(
  ctx: AuthContext,
  projectId: string,
  options: Page & { datasetId?: string } = {},
): Promise<{ runs: RunSummary[]; total: number }> {
  await requireProject(ctx, projectId, "read");
  const { datasetId } = options;
  if (datasetId !== undefined && !isUuid(datasetId)) return { runs: [], total: 0 };
  const [runs, total] = await Promise.all([
    readRuns(sql`r.project_id = ${projectId} ${datasetId ? sql`and r.dataset_id = ${datasetId}` : sql``}`, options),
    db().$count(evalRuns, and(eq(evalRuns.projectId, projectId), datasetId ? eq(evalRuns.datasetId, datasetId) : undefined)),
  ]);
  return { runs, total };
}

export type ResultFilter = "all" | "passed" | "failed" | "errored";
const FILTERS: Record<ResultFilter, SQL> = {
  all: sql`true`,
  passed: sql`e.passed`,
  failed: sql`not e.passed`,
  errored: sql`e.error is not null`,
};

/** Results in dataset order. `total` counts the results that match the filter. */
export async function getRun(
  ctx: AuthContext,
  runId: string,
  options: Page & { filter?: ResultFilter } = {},
): Promise<{ run: RunSummary; results: RunResult[]; total: number }> {
  const { id } = await ownedRun(ctx, runId, "read");
  const filter = FILTERS[options.filter ?? "all"] ?? FILTERS.all;
  const [[run], results, count] = await Promise.all([
    readRuns(sql`r.id = ${id}`),
    readResults(id, filter, options),
    db().execute<{ count: string }>(sql`select count(*) as count from eval_results e where e.run_id = ${id} and ${filter}`),
  ]);
  if (!run) throw notFound("Evaluation run");
  await reserveRead(readerOf(ctx), results.reduce((sum, { input, expected, output, details }) =>
    sum + ROW_COST + (input.length + (expected?.length ?? 0) + (output?.length ?? 0)) * 3 + parseCost([JSON.stringify(details)]), 0));
  return { run, results, total: num(count.rows[0]!.count) };
}

export async function deleteRun(ctx: AuthContext, runId: string): Promise<void> {
  const run = await ownedRun(ctx, runId, "write");
  await db().transaction(async (tx) => {
    await tx.delete(evalRuns).where(eq(evalRuns.id, run.id));
    await recordAudit(tx, ctx, "evaluation.deleted", { type: "evaluation", id: run.id }, { name: run.name });
  });
}

/** `r` is the run, `e` a result. In lists the evaluators come without their settings, which can be large. */
async function readRuns(where: SQL, page?: Page): Promise<RunSummary[]> {
  const { limit, offset } = pageOf(page ?? {});
  const evaluators = page ? sql`(select coalesce(jsonb_agg(x - 'params'), '[]') from jsonb_array_elements(r.evaluators) x)` : sql`r.evaluators`;
  const { rows } = await db().execute<RunRow>(sql`
    select r.id, r.project_id, r.dataset_id, d.name as dataset_name, r.name, r.status, r.target, r.provider, r.model, ${evaluators} as evaluators,
      r.pass_threshold::float8 as pass_threshold, r.total_items, r.passed_items, r.errored_items, r.avg_score::float8 as avg_score,
      r.error, r.created_at, r.started_at, r.completed_at, p.id as prompt_id, p.name as prompt_name, v.version as prompt_version, t.*
    from eval_runs r
    join datasets d on d.id = r.dataset_id
    left join prompt_versions v on v.id = (r.target->>'promptVersionId')::uuid
    left join prompts p on p.id = v.prompt_id and p.project_id = r.project_id
    left join lateral (
      select count(*) filter (where e.passed) as live_passed, count(*) filter (where not e.passed) as live_failed,
        count(*) filter (where e.error is not null) as live_errored, avg(e.score) filter (where e.error is null) as live_score,
        sum(e.cost_usd) as cost_usd,
        count(*) filter (where e.output is not null and e.cost_usd is null and (e.score is not null or e.error is not null)) as without_cost
      from eval_results e where e.run_id = r.id) t on true
    where ${where} order by r.created_at desc, r.id limit ${limit} offset ${offset}`);
  return rows.map((row) => {
    // A completed run keeps the totals it ended with, even if items are deleted later.
    const done = row.status === "completed";
    const passed = done ? row.passed_items : num(row.live_passed);
    const erroredItems = done ? row.errored_items : num(row.live_errored);
    const failed = done ? row.total_items - passed - erroredItems : num(row.live_failed);
    const callsModel = row.target.source === "provider" || usesModel(row.evaluators);
    return {
      id: row.id,
      projectId: row.project_id,
      datasetId: row.dataset_id,
      datasetName: row.dataset_name,
      name: row.name,
      status: row.status,
      target: row.target,
      provider: row.provider,
      model: row.model,
      prompt: row.prompt_id ? { id: row.prompt_id, name: row.prompt_name!, version: row.prompt_version! } : null,
      evaluators: row.evaluators,
      passThreshold: rounded(row.pass_threshold)!,
      totalItems: row.total_items,
      finishedItems: passed + failed + erroredItems,
      passedItems: passed,
      failedItems: failed,
      erroredItems,
      passRate: passed + failed > 0 ? passed / (passed + failed) : null,
      avgScore: rounded(done ? row.avg_score : row.live_score),
      costUsd: numOrNull(row.cost_usd),
      unpricedItems: callsModel ? num(row.without_cost) : 0,
      error: row.error,
      createdAt: date(row.created_at),
      startedAt: dateOrNull(row.started_at),
      completedAt: dateOrNull(row.completed_at),
    };
  });
}

/** The columns are float4: 0.7 comes back as 0.699999988. */
const rounded = (value: number | null): number | null => (value === null ? null : Math.round(value * 1e6) / 1e6);

type RunRow = {
  id: string;
  project_id: string;
  dataset_id: string;
  dataset_name: string;
  name: string;
  status: EvalStatus;
  target: EvalTarget;
  provider: string | null;
  model: string | null;
  evaluators: EvaluatorConfig[];
  pass_threshold: number;
  total_items: number;
  passed_items: number;
  errored_items: number;
  avg_score: number | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  prompt_id: string | null;
  prompt_name: string | null;
  prompt_version: number | null;
  live_passed: string;
  live_failed: string;
  live_errored: string;
  live_score: number | null;
  cost_usd: string | null;
  without_cost: string;
};

const start = (value: SQL) => valueText(value, MAX_SHOWN_CHARS + 1, sql`jsonb_pretty(${value})`);
const shown = sql`${start(sql`i.input`)} as input, ${start(sql`i.expected`)} as expected, left(e.output, ${MAX_SHOWN_CHARS + 1}::int) as output`;
const cut = (text: string | null) => (text === null ? null : text.slice(0, MAX_SHOWN_CHARS));

/** Without `texts`, inputs and answers stay out: together they can be large. */
async function readResults(runId: string, filter: SQL, page: Page, max?: number, texts = true): Promise<RunResult[]> {
  const { limit, offset } = pageOf(page, max);
  const { rows } = await db().execute<ResultRow>(sql`
    select e.item_id, i.position, ${texts ? shown : sql`null as input, null as expected, null as output`}, e.score::float8 as score, e.passed, e.error, e.details, e.latency_ms, e.cost_usd, coalesce(i.edited_at > e.created_at, false) as edited
    from eval_results e join dataset_items i on i.id = e.item_id
    where e.run_id = ${runId} and ${filter} order by i.position, i.id limit ${limit} offset ${offset}`);
  return rows.map((row) => ({
    itemId: row.item_id,
    position: row.position,
    input: cut(row.input) ?? "",
    expected: cut(row.expected),
    output: cut(row.output),
    shortened: [row.input, row.expected, row.output].some((text) => text !== null && text.length > MAX_SHOWN_CHARS),
    score: rounded(row.score),
    passed: row.passed,
    status: statusOf(row),
    error: row.error,
    details: row.details,
    latencyMs: row.latency_ms,
    costUsd: numOrNull(row.cost_usd),
    edited: row.edited,
  }));
}

type ResultRow = {
  edited: boolean;
  item_id: string;
  position: number;
  input: string | null;
  expected: string | null;
  output: string | null;
  score: number | null;
  passed: boolean | null;
  error: string | null;
  details: EvaluatorResult[];
  latency_ms: number | null;
  cost_usd: string | null;
};

const statusOf = ({ passed, error }: { passed: boolean | null; error: string | null }): RunResult["status"] =>
  error !== null ? "errored" : passed === null ? "pending" : passed ? "passed" : "failed";

// --- Comparing -------------------------------------------------------------------

export type ComparedCell = { score: number | null; status: RunResult["status"] | "missing" };
export type ItemChange = "regression" | "improvement" | "same" | "not_comparable";
export type RunComparison = {
  /** In the order asked for. The first one is the baseline. */
  runs: RunSummary[];
  /** False when evaluators or thresholds differ: scores then measure different things. */
  sameEvaluators: boolean;
  items: {
    itemId: string;
    position: number;
    /** The start of the input, for recognition. */
    inputPreview: string;
    /** Changed after at least one of these runs scored it. */
    edited: boolean;
    /** One per run, in the order of `runs`. */
    cells: ComparedCell[];
    /** One per run after the baseline. */
    changes: ItemChange[];
  }[];
  /** One per run after the baseline. */
  totals: { runId: string; regressions: number; improvements: number; same: number; notComparable: number }[];
};

export const MAX_COMPARED_RUNS = 5;

/** Two to five completed runs of one dataset, side by side. */
export async function compareRuns(ctx: AuthContext, runIds: string[]): Promise<RunComparison> {
  const ids = [...new Set(runIds)];
  if (ids.length < 2 || ids.length > MAX_COMPARED_RUNS) throw new AppError("invalid_request", `Choose 2 to ${MAX_COMPARED_RUNS} different runs.`);
  const owned = await Promise.all(ids.map((id) => ownedRun(ctx, id, "read")));
  if (new Set(owned.map(({ datasetId }) => datasetId)).size > 1) throw new AppError("invalid_request", "Choose runs of the same dataset.");
  if (owned.some(({ status }) => status !== "completed")) throw new AppError("conflict", "Only completed runs can be compared.");

  const [runs, rows] = await Promise.all([
    readRuns(sql`r.id = any(${uuids(ids)})`, {}),
    db()
      .select({
        runId: evalResults.runId,
        itemId: evalResults.itemId,
        position: datasetItems.position,
        input: sql<string>`left(${datasetItems.input}::text, 200)`,
        score: evalResults.score,
        passed: evalResults.passed,
        error: evalResults.error,
        edited: sql<boolean>`coalesce(${datasetItems.editedAt} > ${evalResults.createdAt}, false)`,
      })
      .from(evalResults)
      .innerJoin(datasetItems, eq(datasetItems.id, evalResults.itemId))
      .where(inArray(evalResults.runId, ids))
      .orderBy(asc(datasetItems.position), asc(datasetItems.id)),
  ]);

  const items = new Map<string, RunComparison["items"][number]>();
  for (const row of rows) {
    let item = items.get(row.itemId);
    if (!item) {
      const cells = ids.map((): ComparedCell => ({ score: null, status: "missing" }));
      items.set(row.itemId, (item = { itemId: row.itemId, position: row.position, inputPreview: row.input, edited: false, cells, changes: [] }));
    }
    item.edited ||= row.edited;
    item.cells[ids.indexOf(row.runId)] = { score: rounded(row.score), status: statusOf(row) };
  }
  for (const item of items.values()) item.changes = item.cells.slice(1).map((cell) => compareCells(item.cells[0]!, cell));

  const compared = [...items.values()];
  const byId = new Map(runs.map((run) => [run.id, run]));
  const rules = owned.map(({ evaluators, passThreshold }) => JSON.stringify([evaluators, passThreshold]));
  return {
    runs: ids.map((id) => byId.get(id)!),
    sameEvaluators: new Set(rules).size === 1,
    items: compared,
    totals: ids.slice(1).map((runId, i) => {
      const count = (change: ItemChange) => compared.filter(({ changes }) => changes[i] === change).length;
      return {
        runId,
        regressions: count("regression"),
        improvements: count("improvement"),
        same: count("same"),
        notComparable: count("not_comparable"),
      };
    }),
  };
}

/** Pass or fail decides first, then the score. An errored or missing side says nothing about quality. */
export function compareCells(before: ComparedCell, after: ComparedCell): ItemChange {
  const judged = ({ status }: ComparedCell) => status === "passed" || status === "failed";
  if (!judged(before) || !judged(after)) return "not_comparable";
  if (before.status !== after.status) return after.status === "passed" ? "improvement" : "regression";
  const difference = (after.score ?? 0) - (before.score ?? 0);
  if (Math.abs(difference) < 0.001) return "same";
  return difference > 0 ? "improvement" : "regression";
}
