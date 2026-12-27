import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar } from "@/components/filter-bar";
import { PageHeader } from "@/components/page-header";
import { SearchFilter } from "@/components/search-filter";
import { buttonStyles } from "@/components/ui/button";
import { Pager, SortTh } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { RunStatus, Tag } from "@/components/ui/status";
import { Table, Td, Th } from "@/components/ui/table";
import { compact, dateTime, duration, MISSING, usd } from "@/lib/format";
import { one, readFilter, withParams, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { AppError } from "@/server/lib/errors";
import { promptVersionLabel } from "@/server/services/prompts";
import { listTraces, traceFilterSchema, type TraceFilter } from "@/server/services/traces";
import { telemetryFilters } from "../_lib/page";

export const metadata: Metadata = { title: "Traces" };

const SORTS = ["time", "latency", "tokens", "cost"] as const;
type Sort = (typeof SORTS)[number];
const LATENCIES = [["1000", "1 s"], ["5000", "5 s"], ["10000", "10 s"], ["30000", "30 s"], ["60000", "1 min"]] as const;

export default async function TracesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const user = await requireUser();
  const filter = readFilter(params);
  const sort: Sort = SORTS.find((name) => name === one(params, "sort")) ?? "time";
  const order = one(params, "dir") === "asc" ? "asc" : "desc";
  const optional = traceFilterSchema.pick({ status: true, minLatencyMs: true, promptVersionId: true });
  const extra = optional.safeParse({ status: one(params, "status"), minLatencyMs: one(params, "min"), promptVersionId: one(params, "prompt") });
  const query: TraceFilter = {
    projectId: filter.projectId,
    environment: filter.environment,
    model: filter.model,
    provider: filter.provider,
    from: filter.from,
    to: filter.to,
    ...(extra.success ? extra.data : {}),
    tag: one(params, "tag"),
    search: one(params, "q"),
    sort,
    order,
    cursor: one(params, "cursor", 1000),
  };
  const [{ selects, tags }, prompt, result] = await Promise.all([
    telemetryFilters(user, filter.projectId),
    query.promptVersionId ? promptVersionLabel(user, query.promptVersionId) : null,
    listTraces(user, query).catch((error: unknown) => {
      if (error instanceof AppError && error.code === "invalid_request") return { problem: error.message };
      // The filters answer an unknown project with the "not found" page.
      if (error instanceof AppError && error.code === "not_found") return { problem: error.message };
      throw error;
    }),
  ]);

  const firstPage = withParams("/traces", params, { cursor: undefined, page: undefined });
  const page = Math.max(1, Math.trunc(Number(one(params, "page"))) || 1);
  const sortLink = (name: Sort) => withParams("/traces", params, { sort: name, dir: sort === name && order === "desc" ? "asc" : "desc", cursor: undefined, page: undefined });
  const header = (name: Sort, label: string, numeric = true) => <SortTh label={label} numeric={numeric} href={sortLink(name)} direction={sort === name ? order : null} />;

  return (
    <>
      <PageHeader title="Traces" description="Every recorded operation, with the steps inside it." />
      <FilterBar
        selects={[
          { param: "status", label: "Status", all: "Any status", options: [{ value: "error", label: "Failed" }, { value: "ok", label: "OK" }, { value: "running", label: "Running" }] },
          ...selects,
          { param: "tag", label: "Tag", all: "Any tag", options: tags.map((tag) => ({ value: tag, label: tag })) },
          // Reached from the page of a prompt, which lists its versions.
          ...(query.promptVersionId ? [{ param: "prompt", label: "Prompt version", all: "Any prompt", options: [{ value: query.promptVersionId, label: prompt ?? "Unknown prompt version" }] }] : []),
          { param: "min", label: "Minimum latency", all: "Any latency", options: LATENCIES.map(([value, label]) => ({ value, label: `${label} or longer` })) },
        ]}
      >
        <SearchFilter label="Search traces by name or id" placeholder="Name or trace id" />
      </FilterBar>

      <Panel className="mt-4" bodyClassName="p-0">
        {"problem" in result ? (
          <EmptyState title="This page could not be shown" action={<Link href={firstPage} className={buttonStyles()}>Go to the first page</Link>}>
            {result.problem}
          </EmptyState>
        ) : result.traces.length === 0 ? (
          <EmptyState title="No traces match" action={<Link href="/traces?range=90d" className={buttonStyles()}>Show the last 90 days</Link>}>
            Try a longer date range or remove a filter.
          </EmptyState>
        ) : (
          <>
            <Table label="Traces">
              <thead>
                <tr>
                  <Th>Trace</Th>
                  <Th>Status</Th>
                  {header("time", "Started", false)}
                  {header("latency", "Latency")}
                  {header("tokens", "Tokens")}
                  {header("cost", "Cost")}
                  <Th numeric>Spans</Th>
                  <Th>Project</Th>
                </tr>
              </thead>
              <tbody>
                {result.traces.map((trace) => (
                  <tr key={`${trace.projectId}/${trace.id}`} className="hover:bg-sunken">
                    <Td className="max-w-72 min-w-44">
                      <Link href={`/traces/${trace.projectId}/${encodeURIComponent(trace.id)}`} className="block truncate font-medium underline-offset-4 hover:underline" title={trace.name}>
                        {trace.name}
                      </Link>
                      <span className="block truncate text-xs text-ink-2" title={trace.models.join(", ")}>
                        {trace.models.join(", ") || trace.id}
                      </span>
                    </Td>
                    <Td>
                      <RunStatus status={trace.status} />
                    </Td>
                    <Td className="num whitespace-nowrap">{dateTime(trace.startedAt)}</Td>
                    <Td numeric>{duration(trace.latencyMs)}</Td>
                    <Td numeric>{trace.modelCallCount ? compact(trace.inputTokens + trace.outputTokens) : MISSING}</Td>
                    <Td numeric>
                      {usd(trace.costUsd)}
                      {trace.unpricedCount > 0 && <span className="block text-xs text-warn">{trace.unpricedCount} unpriced</span>}
                    </Td>
                    <Td numeric>{compact(trace.spanCount)}</Td>
                    <Td className="max-w-52 min-w-32">
                      <span className="block truncate" title={trace.projectName}>
                        {trace.projectName}
                      </span>
                      <span className="block truncate text-xs text-ink-2">{trace.environment}</span>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <Pager
              label="Pages of traces"
              status={`Page ${page}`}
              previous={query.cursor ? { href: firstPage, label: "First page" } : undefined}
              next={result.nextCursor ? { href: withParams("/traces", params, { cursor: result.nextCursor, page: String(page + 1) }), label: "Next page" } : undefined}
            />
          </>
        )}
      </Panel>
      {query.tag && !tags.includes(query.tag) && <p className="mt-2 text-xs text-ink-2">The tag filter <Tag>{query.tag}</Tag> is not used by recent traces.</p>}
    </>
  );
}
