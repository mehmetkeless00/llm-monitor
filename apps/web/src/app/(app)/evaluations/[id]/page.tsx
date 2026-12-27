import type { Metadata } from "next";
import Link from "next/link";
import { DeleteRun } from "@/components/evaluations/delete-run";
import { EvalStatus, ResultStatus } from "@/components/evaluations/eval-status";
import { PageHeader } from "@/components/page-header";
import { AutoRefresh } from "@/components/ui/auto-refresh";
import { buttonStyles } from "@/components/ui/button";
import { Facts } from "@/components/ui/definition";
import { LinkTabs, OffsetPager } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { count, dateTime, duration, MISSING, percent, plural, preview, score, usd } from "@/lib/format";
import { one, withParams, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { EVALUATORS } from "@/server/domain/evaluators/metadata";
import { getRun, MAX_SHOWN_CHARS, type ResultFilter, type RunResult, type RunSummary } from "@/server/services/evaluations";
import { allowed, orNotFound } from "../../_lib/page";

export const metadata: Metadata = { title: "Evaluation run" };

const SIZE = 50;
const evaluatorLabel = (type: string) => EVALUATORS.find((meta) => meta.type === type)?.label ?? type;
const SOURCES = { recorded: "Recorded answers of the dataset", submitted: "Submitted answers", provider: "A model" } as const;

export default async function RunPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const [{ id }, query, user] = await Promise.all([params, searchParams, requireUser()]);
  const status = one(query, "status");
  const filter: ResultFilter = status === "passed" || status === "failed" || status === "errored" ? status : "all";
  const page = Math.max(1, Math.trunc(Number(one(query, "page"))) || 1);
  const { run, results, total } = await orNotFound(getRun(user, id, { filter, limit: SIZE, offset: (page - 1) * SIZE }));
  const working = run.status === "queued" || run.status === "running";
  const canWrite = allowed(user, "write");
  const tab = (value: ResultFilter, label: string, n: number) => ({
    href: withParams(`/evaluations/${run.id}`, query, { status: value === "all" ? undefined : value, page: undefined }), label, active: filter === value, count: count(n),
  });
  return (
    <>
      {working && <AutoRefresh seconds={3} />}
      <PageHeader
        title={<span className="break-words">{run.name}</span>}
        description={
          <span className="flex flex-wrap items-center gap-x-3">
            <EvalStatus status={run.status} />
            <Link href={`/datasets/${run.datasetId}`} className="text-accent underline underline-offset-4">{run.datasetName}</Link>
            <span>{dateTime(run.createdAt)}</span>
          </span>
        }
        actions={
          <>
            <Link href={`/evaluations?project=${run.projectId}&dataset=${run.datasetId}`} className={buttonStyles()}>Other runs of this dataset</Link>
            {canWrite && <DeleteRun id={run.id} name={run.name} />}
          </>
        }
      />
      {run.status === "queued" && (
        <p className="mb-4 rounded-md bg-warn-soft px-3 py-2.5 text-warn" role="status">
          Waiting for the worker process. If this takes long, check that <code className="font-mono text-xs">pnpm worker</code> is running.
        </p>
      )}
      {run.status === "running" && <p className="mb-4 text-ink-2" role="status">{count(run.finishedItems)} of {plural(run.totalItems, "item")} done. This page refreshes itself.</p>}
      {run.error && (
        <div className="mb-4 rounded-md bg-danger-soft px-3 py-2.5 text-danger" role="alert">
          <p className="font-medium">The run stopped after {plural(run.finishedItems, "item")}</p>
          <p className="break-words">{run.error}</p>
        </div>
      )}
      <Summary run={run} />

      <div className="mt-6 mb-3 flex flex-wrap items-end justify-between gap-3">
        <h2 className="text-base font-semibold">Results</h2>
        <LinkTabs label="Result status" items={[tab("all", "All", run.finishedItems), tab("failed", "Failed", run.failedItems), tab("errored", "Not scored", run.erroredItems), tab("passed", "Passed", run.passedItems)]} />
      </div>
      <Panel bodyClassName="p-0">
        {results.length === 0 ? (
          <EmptyState title={working ? "No results yet" : filter === "all" ? "This run has no results" : "No items with this result"} />
        ) : (
          <ol aria-label="Results" className="divide-y">
            {results.map((result) => (
              <Result key={result.itemId} result={result} open={results.length <= 5} />
            ))}
          </ol>
        )}
        {total > SIZE && <OffsetPager label="Pages of results" page={page} size={SIZE} total={total} href={(next) => withParams(`/evaluations/${run.id}`, query, { page: next > 1 ? String(next) : undefined })} />}
      </Panel>
    </>
  );
}

function Summary({ run }: { run: RunSummary }) {
  return (
    <Panel>
      <Facts
        items={[
          ["Passed", <span key="p" className="text-xl font-semibold tracking-tight">{percent(run.passRate)}</span>],
          ["Average score", <span key="s" className="text-xl font-semibold tracking-tight">{score(run.avgScore)}</span>],
          ["Items", `${count(run.passedItems)} passed, ${count(run.failedItems)} failed`],
          ...(run.erroredItems ? ([["Not scored", <span key="e" className="text-warn">{plural(run.erroredItems, "item")}, not part of the score</span>]] as [string, React.ReactNode][]) : []),
          ["Answers from", SOURCES[run.target.source]],
          ["Model", run.model ? `${run.model}${run.provider ? ` (${run.provider})` : ""}` : MISSING],
          ...(run.prompt ? ([["Prompt", <Link key="v" href={`/prompts/${run.prompt.id}?v=${run.prompt.version}`} className="text-accent underline underline-offset-4">{run.prompt.name}, version {run.prompt.version}</Link>]] as [string, React.ReactNode][]) : []),
          ["Pass mark", score(run.passThreshold)],
          ...(run.costUsd !== null || run.unpricedItems > 0 ? ([["Cost", <>{usd(run.costUsd)}{run.unpricedItems > 0 && <span className="block text-xs text-warn">{plural(run.unpricedItems, "item")} with unknown cost</span>}</>]] as [string, React.ReactNode][]) : []),
          ...(run.startedAt && run.completedAt ? ([["Took", duration(run.completedAt.getTime() - run.startedAt.getTime())]] as [string, React.ReactNode][]) : []),
        ]}
      />
      <details className="mt-4">
        <summary className="w-fit cursor-pointer rounded-sm text-ink-2 hover:text-ink">
          Evaluators: {run.evaluators.map(({ type }) => evaluatorLabel(type)).join(", ")}
        </summary>
        <ul className="mt-2 grid gap-2">
          {run.evaluators.map((evaluator, i) => (
            <li key={i} className="rounded-md border bg-sunken p-3">
              <p className="font-medium">{evaluatorLabel(evaluator.type)}{run.evaluators.length > 1 && <span className="font-normal text-ink-2">, weight {evaluator.weight ?? 1}</span>}</p>
              <pre className="mt-1 max-h-60 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-ink-2" tabIndex={0} role="region" aria-label={`Settings of evaluator ${i + 1}`}>{JSON.stringify(evaluator.params ?? {}, null, 2)}</pre>
            </li>
          ))}
        </ul>
      </details>
    </Panel>
  );
}

function Result({ result, open }: { result: RunResult; open: boolean }) {
  const block = (label: string, value: string | null) => (
    <div className="min-w-0">
      <p className="text-xs text-ink-2">{label}</p>
      {value === null ? <p className="text-ink-2">{MISSING}</p> : <pre className="mt-0.5 max-h-72 overflow-auto font-sans break-words whitespace-pre-wrap" tabIndex={0} role="region" aria-label={`${label} of item ${result.position}`}>{value}</pre>}
    </div>
  );
  return (
    <li>
      <details open={open || undefined} className="group">
        <summary className="grid cursor-pointer list-none grid-cols-[1.75rem_minmax(0,1fr)_auto] items-baseline gap-2 sm:grid-cols-[2.5rem_minmax(0,1fr)_auto] sm:gap-3 px-4 py-2.5 -outline-offset-2 hover:bg-sunken [&::-webkit-details-marker]:hidden">
          <span className="num text-ink-2">{result.position}</span>
          <span className="truncate">{preview(result.input)}</span>
          <span className="flex items-baseline gap-3">
            <span className="num">{score(result.score)}</span>
            <span className="w-19 text-right sm:w-24"><ResultStatus status={result.status} /></span>
          </span>
        </summary>
        <div className="grid gap-4 border-t bg-canvas/50 px-4 py-4 lg:pl-17">
          <div className="grid gap-4 lg:grid-cols-3">
            {block("Input", result.input)}
            {block("Expected answer", result.expected)}
            {block("Answer", result.output)}
          </div>
          {result.shortened && <p className="text-ink-2">Long texts are shortened here to {count(MAX_SHOWN_CHARS)} characters. They were scored in full.</p>}
          {result.edited && <p className="text-warn">This item was edited after it was scored. The input and expected answer above are the new ones.</p>}
          {result.error && <p className="text-warn">{result.error}</p>}
          {result.details.length > 0 && (
            <ul aria-label={`Evaluators for item ${result.position}`} className="grid gap-1.5">
              {result.details.map((detail, i) => (
                <li key={i} className="flex flex-wrap items-baseline gap-x-3">
                  <span className="font-medium">{evaluatorLabel(detail.type)}</span>
                  <span className="num">{score(detail.score)}</span>
                  <span className="min-w-0 break-words text-ink-2">{detail.reason}</span>
                </li>
              ))}
            </ul>
          )}
          {(result.latencyMs !== null || result.costUsd !== null) && (
            <p className="num text-xs text-ink-2">{[result.latencyMs !== null && duration(result.latencyMs), result.costUsd !== null && usd(result.costUsd)].filter(Boolean).join(", ")}</p>
          )}
        </div>
      </details>
    </li>
  );
}
