import type { Metadata } from "next";
import Link from "next/link";
import { BarList } from "@/components/charts/bar-list";
import { TimeChart } from "@/components/charts/time-chart";
import { FilterBar } from "@/components/filter-bar";
import { Onboarding } from "@/components/onboarding";
import { PageHeader } from "@/components/page-header";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Delta, Stat } from "@/components/ui/stat";
import { compact, count, dateTime, duration, percent, plural, usd } from "@/lib/format";
import { readFilter, withParams, type SearchParams } from "@/lib/range";
import { seriesColors } from "@/lib/series-color";
import { startSnippets } from "@/lib/snippets";
import { requireUser } from "@/server/auth/current";
import { env } from "@/server/lib/env";
import { byModel, overview, timeseries } from "@/server/services/analytics";
import { listTraces } from "@/server/services/traces";
import { allowed, orNotFound, telemetryFilters, workspaceProjects } from "../_lib/page";

export const metadata: Metadata = { title: "Overview" };

const TOP = 6;

export default async function OverviewPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const user = await requireUser();
  const projects = await workspaceProjects(false);
  if (projects.every((project) => project.lastTraceAt === null)) {
    return (
      <>
        <PageHeader title="Send your first trace" description="No active project of this workspace has recorded anything yet." />
        <Onboarding snippets={startSnippets(env().APP_URL)} canManage={allowed(user, "manage")} hasKey={projects.some((project) => project.activeKeyCount > 0)} />
      </>
    );
  }

  const filter = readFilter(params);
  const { range, ...query } = filter;
  const [{ selects, models: allModels }, [{ current, previous }, series, models, failures]] = await Promise.all([
    telemetryFilters(user, filter.projectId),
    orNotFound(
      Promise.all([
        overview(user, query),
        timeseries(user, query),
        byModel(user, query),
        listTraces(user, { ...query, status: "error", limit: 6 }),
      ]),
    ),
  ]);
  const color = seriesColors(allModels);
  const points = series.points.map((point) => ({
    t: point.time.toISOString(), ok: point.ok, failed: point.failed, p50: point.latencyP50Ms, p95: point.latencyP95Ms, cost: point.costUsd,
  }));
  const delta = (key: "calls" | "ok" | "failed" | "errorRate" | "latencyAvgMs" | "latencyP50Ms" | "latencyP95Ms" | "latencyP99Ms" | "inputTokens" | "outputTokens" | "costUsd" | "activeModels", better: "up" | "down" | "neither") => (
    <Delta now={current[key]} before={previous[key]} better={better} />
  );
  const name = (model: string | null) => model ?? "Unknown model";
  const costed = models.filter((model) => model.costUsd !== null && model.costUsd > 0);
  const byCalls = [...models].sort((a, b) => b.calls - a.calls);
  const total = Math.max(current.calls, 1);
  const link = (path: string, changes: Record<string, string | undefined>) => withParams(path, params, changes);
  const failedLink = link("/traces", { status: "error" });
  const partial = range !== "custom" && series.granularity === "day" ? " The first and last day in the charts are partial." : "";

  return (
    <>
      <PageHeader title="Overview" description={`Model calls, in UTC. Changes compare with the period of the same length before.${partial}`} />
      <FilterBar selects={selects} />

      {current.calls === 0 ? (
        <Panel className="mt-4">
          <EmptyState title="No model calls in this selection">Try a longer date range or remove a filter.</EmptyState>
        </Panel>
      ) : (
        <>
          <div className="mt-4 grid gap-4 lg:grid-cols-3">
            <Panel title="Requests" bodyClassName="grid gap-5">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                <Stat label="Total" value={compact(current.calls)} delta={delta("calls", "neither")} note={current.running > 0 ? `${count(current.running)} still running` : undefined} />
                <Stat label="Error rate" value={percent(current.errorRate)} delta={delta("errorRate", "down")} />
                <Stat label="Successful" value={compact(current.ok)} delta={delta("ok", "neither")} />
                <Stat label="Failed" value={compact(current.failed)} delta={delta("failed", "down")} />
              </dl>
              <TimeChart title="Requests over time" data={points} bucket={series.granularity} kind="bar" format="count" series={[{ key: "ok", label: "Successful", color: "var(--s-other)" }, { key: "failed", label: "Failed", color: "var(--danger)" }]} />
            </Panel>
            <Panel title="Latency" bodyClassName="grid gap-5">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                <Stat label="P50" value={duration(current.latencyP50Ms)} delta={delta("latencyP50Ms", "down")} />
                <Stat label="P95" value={duration(current.latencyP95Ms)} delta={delta("latencyP95Ms", "down")} />
                <Stat label="Average" value={duration(current.latencyAvgMs)} delta={delta("latencyAvgMs", "down")} />
                <Stat label="P99" value={duration(current.latencyP99Ms)} delta={delta("latencyP99Ms", "down")} />
              </dl>
              <TimeChart title="Latency over time" data={points} bucket={series.granularity} kind="line" format="duration" series={[{ key: "p50", label: "P50", color: "var(--s1)" }, { key: "p95", label: "P95", color: "var(--s2)" }]} />
            </Panel>
            <Panel title="Cost and tokens" bodyClassName="grid gap-5">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                <Stat label="Estimated cost" value={usd(current.costUsd)} delta={delta("costUsd", "neither")} />
                <Stat label="Active models" value={count(current.activeModels)} delta={delta("activeModels", "neither")} />
                <Stat label="Input tokens" value={compact(current.inputTokens)} delta={delta("inputTokens", "neither")} />
                <Stat label="Output tokens" value={compact(current.outputTokens)} delta={delta("outputTokens", "neither")} />
              </dl>
              <TimeChart title="Estimated cost over time" data={points} bucket={series.granularity} kind="bar" format="usd" series={[{ key: "cost", label: "Estimated cost", color: "var(--s1)" }]} />
              {current.unpricedCount > 0 && (
                <p className="text-xs text-warn">
                  {plural(current.unpricedCount, "call")} without a known price {current.unpricedCount === 1 ? "is" : "are"} not in the cost.{" "}
                  <Link href={link("/analytics", {})} className="underline underline-offset-2">
                    See which models
                  </Link>
                </p>
              )}
            </Panel>
          </div>

          <div className="mt-4 grid gap-4 lg:grid-cols-3">
            <Panel title="Cost by model">
              {costed.length ? (
                <BarList
                  label="Cost by model"
                  rows={costed.slice(0, TOP).map((model) => ({
                    id: `${model.provider}/${model.model}`, label: name(model.model), value: model.costUsd!, display: usd(model.costUsd), color: color(model.model ?? ""),
                    href: model.model ? link("/overview", { model: model.model }) : undefined,
                  }))}
                />
              ) : (
                <p className="text-ink-2">No call in this selection has a known cost.</p>
              )}
              {costed.length > TOP && <More href={link("/models", { sort: "cost", dir: "desc" })} label={`Compare all ${count(models.length)} models`} />}
            </Panel>
            <Panel title="Calls by model">
              <BarList
                label="Calls by model"
                rows={byCalls.slice(0, TOP).map((model) => ({
                  id: `${model.provider}/${model.model}`, label: name(model.model), value: model.calls, display: percent(model.calls / total), note: compact(model.calls), color: color(model.model ?? ""),
                  href: model.model ? link("/overview", { model: model.model }) : undefined,
                }))}
              />
              {byCalls.length > TOP && <More href={link("/models", { sort: "calls", dir: "desc" })} label={`Compare all ${count(models.length)} models`} />}
            </Panel>
            <Panel title="Latest failed traces" bodyClassName="px-0 pb-1 pt-2">
              {failures.traces.length ? (
                <>
                  <ul>
                    {failures.traces.map((trace) => (
                      <li key={`${trace.projectId}/${trace.id}`} className="border-b last:border-b-0">
                        <Link href={`/traces/${trace.projectId}/${encodeURIComponent(trace.id)}`} className="block px-4 py-2 -outline-offset-2 hover:bg-sunken">
                          <span className="flex items-baseline justify-between gap-3">
                            <span className="truncate font-medium text-danger">{trace.name}</span>
                            <span className="num shrink-0 text-xs text-ink-2">{dateTime(trace.startedAt)}</span>
                          </span>
                          <span className="block truncate text-xs text-ink-2">{trace.projectName}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                  {failures.nextCursor && (
                    <div className="px-4 pb-2">
                      <More href={failedLink} label="All failed traces" />
                    </div>
                  )}
                </>
              ) : (
                <p className="px-4 pb-3 text-ink-2">No trace failed in this selection.</p>
              )}
            </Panel>
          </div>
        </>
      )}
    </>
  );
}

const More = ({ href, label }: { href: string; label: string }) => (
  <Link href={href} className="mt-3 inline-block rounded-sm text-accent underline-offset-4 hover:underline">
    {label}
  </Link>
);
