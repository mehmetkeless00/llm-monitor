import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { TraceView } from "@/components/traces/trace-view";
import { AutoRefresh } from "@/components/ui/auto-refresh";
import { CopyButton } from "@/components/ui/copy-button";
import { Facts } from "@/components/ui/definition";
import { EmptyState, Panel } from "@/components/ui/panel";
import { RunStatus, Tag } from "@/components/ui/status";
import { count, dateTime, duration, plural, usd } from "@/lib/format";
import { one, type SearchParams } from "@/lib/range";
import { toWaterfall } from "@/lib/waterfall";
import { requireUser } from "@/server/auth/current";
import { buildSpanTree } from "@/server/domain/span-tree";
import { listDatasets } from "@/server/services/datasets";
import { getProject } from "@/server/services/projects";
import { getTrace, type SpanDetail } from "@/server/services/traces";
import { allowed, orNotFound } from "../../../_lib/page";

export const metadata: Metadata = { title: "Trace" };

/** Characters of input and output sent with the page. The browser asks for the rest when a span is opened. */
const INLINE_CONTENT = 200_000;

function trimContent(spans: SpanDetail[], first: string): SpanDetail[] {
  let left = INLINE_CONTENT;
  const sizes = new Map(spans.map((span) => [span.id, span.payload === "stored" ? JSON.stringify([span.input, span.output]).length : 0]));
  left -= sizes.get(first) ?? 0;
  return spans.map((span) => {
    if (span.id === first || span.payload !== "stored") return span;
    const size = sizes.get(span.id)!;
    if (size > left) return { ...span, payload: "omitted", input: null, output: null };
    left -= size;
    return span;
  });
}

export default async function TracePage({ params, searchParams }: { params: Promise<{ projectId: string; traceId: string }>; searchParams: Promise<SearchParams> }) {
  const [{ projectId, traceId }, query, user] = await Promise.all([params, searchParams, requireUser()]);
  let id: string;
  try {
    id = decodeURIComponent(traceId);
  } catch {
    notFound();
  }
  const [{ trace, spans, spansTruncated }, project, datasets] = await orNotFound(
    Promise.all([getTrace(user, projectId, id), getProject(user, projectId), listDatasets(user, projectId)]),
  );
  const wanted = one(query, "span");
  const { rows, totalMs } = toWaterfall(buildSpanTree(spans));
  // A failure is what most people come for, then the first span with something to read.
  const initial =
    spans.find((span) => span.id === wanted) ??
    spans.findLast((span) => span.status === "error") ??
    spans.find((span) => span.payload !== "none") ??
    spans.find((span) => span.id === rows[0]?.id);
  const hasMetadata = Object.keys(trace.metadata).length > 0;

  return (
    <>
      {trace.status === "running" && <AutoRefresh seconds={5} />}
      <PageHeader
        title={<span className="break-words">{trace.name}</span>}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <RunStatus status={trace.status} />
            <span>
              {trace.projectName}, {trace.environment}
            </span>
            <span className="inline-flex min-w-0 items-center font-mono text-xs">
              <span className="max-w-[60vw] truncate sm:max-w-80" title={trace.id}>
                {trace.id}
              </span>
              <CopyButton text={trace.id} label="Copy trace id" />
            </span>
          </span>
        }
      />
      <Panel className="mb-4">
        <Facts
          items={[
            ["Started", dateTime(trace.startedAt)],
            ["Latency", duration(trace.latencyMs)],
            [
              "Cost",
              <>
                {usd(trace.costUsd)}
                {trace.unpricedCount > 0 && <span className="block text-xs text-warn">{plural(trace.unpricedCount, "call")} without a price</span>}
              </>,
            ],
            ["Input tokens", count(trace.inputTokens)],
            ["Output tokens", count(trace.outputTokens)],
            ["Model calls", count(trace.modelCallCount)],
            ["Failed spans", trace.errorCount ? <span className="font-medium text-danger">{count(trace.errorCount)}</span> : "0"],
            ...(trace.userId ? ([["User", <Related key="user" param="user" value={trace.userId} />]] as [string, React.ReactNode][]) : []),
            ...(trace.sessionId ? ([["Session", <Related key="session" param="session" value={trace.sessionId} />]] as [string, React.ReactNode][]) : []),
            ...(trace.tags.length
              ? ([["Tags", <span key="tags" className="flex flex-wrap gap-1">{trace.tags.map((tag) => <Tag key={tag} className="max-w-full"><span className="truncate">{tag}</span></Tag>)}</span>]] as [string, React.ReactNode][])
              : []),
          ]}
        />
        {hasMetadata && (
          <details className="mt-4">
            <summary className="w-fit cursor-pointer rounded-sm text-xs text-ink-2 hover:text-ink">Trace metadata</summary>
            <pre className="mt-2 max-h-80 overflow-auto rounded-md border bg-sunken p-3 font-mono text-xs break-words whitespace-pre-wrap" tabIndex={0} role="region" aria-label="Trace metadata">
              {JSON.stringify(trace.metadata, null, 2)}
            </pre>
          </details>
        )}
      </Panel>
      {initial ? (
        <TraceView
          projectId={projectId}
          rows={rows}
          totalMs={totalMs}
          spans={trimContent(spans, initial.id)}
          fallback={initial.id}
          note={spansTruncated ? `Showing the first ${count(spans.length)} of ${count(trace.spanCount)} spans.` : undefined}
          datasets={datasets.map(({ id, name }) => ({ id, name }))}
          canWrite={allowed(user, "write")}
          capturing={project.capturePayloads}
        />
      ) : (
        <Panel>
          <EmptyState title="No spans yet">The trace has arrived, but none of its steps. They appear here as soon as they are sent.</EmptyState>
        </Panel>
      )}
    </>
  );
}

/** Leads to the other traces of the same user or session. */
const Related = ({ param, value }: { param: "user" | "session"; value: string }) => (
  <Link href={`/traces?range=90d&${param}=${encodeURIComponent(value)}`} title={`All traces of this ${param}`} className="text-accent underline underline-offset-4">
    {value}
  </Link>
);
