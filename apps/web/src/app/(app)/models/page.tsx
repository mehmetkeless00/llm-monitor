import type { Metadata } from "next";
import Link from "next/link";
import { TimeChart } from "@/components/charts/time-chart";
import { FilterBar } from "@/components/filter-bar";
import { CompareToggle } from "@/components/models/compare-toggle";
import { PageHeader } from "@/components/page-header";
import { SortTh } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Table, Td, Th } from "@/components/ui/table";
import { compact, count, duration, MISSING, percent, plural, score, usd } from "@/lib/format";
import { one, readFilter, withParams, type SearchParams } from "@/lib/range";
import { seriesColors } from "@/lib/series-color";
import { requireUser } from "@/server/auth/current";
import { modelComparison, timeseries, type ModelComparison } from "@/server/services/analytics";
import { orNotFound, telemetryFilters } from "../_lib/page";

export const metadata: Metadata = { title: "Model comparison" };

const MAX_COMPARED = 4;
type Better = "low" | "high" | null;
type Column = { key: string; label: string; value: (row: ModelComparison) => number | null; show: (row: ModelComparison) => React.ReactNode; better: Better; title?: string; /** Without the short forms of the table head. */ full?: string };

const COLUMNS: Column[] = [
  { key: "calls", label: "Calls", value: (row) => row.calls, show: (row) => compact(row.calls), better: null },
  { key: "errors", label: "Error rate", value: (row) => row.errorRate, show: (row) => percent(row.errorRate), better: "low" },
  { key: "p50", label: "P50", value: (row) => row.latencyP50Ms, show: (row) => duration(row.latencyP50Ms), better: "low", title: "Median latency", full: "Median latency" },
  { key: "p95", label: "P95", value: (row) => row.latencyP95Ms, show: (row) => duration(row.latencyP95Ms), better: "low", title: "95th percentile latency", full: "P95 latency" },
  { key: "ttft", label: "First token", value: (row) => row.ttftP50Ms, show: (row) => duration(row.ttftP50Ms), better: "low", title: "Median time to the first token", full: "Median time to first token" },
  { key: "speed", label: "Tokens/s", value: (row) => row.outputTokensPerSecond, show: (row) => (row.outputTokensPerSecond === null ? MISSING : row.outputTokensPerSecond.toFixed(1)), better: "high", title: "Output tokens per second of latency", full: "Output tokens per second" },
  { key: "input", label: "Input tokens", value: (row) => row.inputTokens, show: (row) => compact(row.inputTokens), better: null },
  { key: "output", label: "Output tokens", value: (row) => row.outputTokens, show: (row) => compact(row.outputTokens), better: null },
  {
    key: "cost", label: "Cost", value: (row) => row.costUsd, better: null,
    show: (row) => (
      <>
        {usd(row.costUsd)}
        {row.unpricedCount > 0 && <span className="block text-xs text-warn">{count(row.unpricedCount)} unpriced</span>}
      </>
    ),
  },
  { key: "percall", label: "Cost per call", value: (row) => row.costPerCallUsd, show: (row) => usd(row.costPerCallUsd), better: "low", title: "Average over the calls with a known cost" },
  {
    key: "score", label: "Eval score", value: (row) => row.evalScore, better: "high", title: "From evaluation runs completed in this period, 0 to 1",
    show: (row) => (
      <>
        {score(row.evalScore)}
        {row.evalScore !== null && <span className="block text-xs text-ink-2">{plural(row.evalItems, "item")}</span>}
      </>
    ),
  },
];

const idOf = (row: { provider: string | null; model: string | null }) => `${row.provider ?? ""}/${row.model ?? ""}`;
const nameOf = (row: { model: string | null }) => row.model ?? "Unknown model";

export default async function ModelsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const user = await requireUser();
  const filter = readFilter(params);
  const [{ selects, models: allModels }, rows] = await Promise.all([telemetryFilters(user, filter.projectId), orNotFound(modelComparison(user, filter))]);

  const sort = COLUMNS.find((column) => column.key === one(params, "sort")) ?? COLUMNS[0]!;
  const direction = one(params, "dir") === "asc" ? "asc" : "desc";
  const sorted = [...rows].sort((a, b) => {
    const [x, y] = [sort.value(a), sort.value(b)];
    // A missing value is not a small value: it goes last either way.
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return direction === "asc" ? x - y : y - x;
  });
  const requested = (one(params, "compare", 1200) ?? "").split(",");
  const chosen = requested.flatMap((id) => rows.filter((row) => idOf(row) === id)).slice(0, MAX_COMPARED);
  const chosenIds = chosen.map(idOf);
  const color = seriesColors(allModels);

  return (
    <>
      <PageHeader title="Model comparison" description="Measured on your own calls. Models that do different work are not directly comparable." />
      <FilterBar selects={selects} />
      {chosen.length >= 2 && <SideBySide rows={chosen} color={color} filter={filter} user={user} clearHref={withParams("/models", params, { compare: undefined })} />}
      <Panel className="mt-4" title="All models" description={`Tick 2 to ${MAX_COMPARED} models to see them side by side.`} bodyClassName="px-0 pb-0 pt-2">
        {rows.length === 0 ? (
          <EmptyState title="No model calls in this selection">Try a longer date range or remove a filter.</EmptyState>
        ) : (
          <Table label="All models">
            <thead>
              <tr>
                <Th>
                  <span className="sr-only">Compare</span>
                </Th>
                <Th>Model</Th>
                {COLUMNS.map((column) => (
                  <SortTh
                    key={column.key}
                    numeric
                    label={column.label}
                    title={column.title}
                    direction={sort === column ? direction : null}
                    href={withParams("/models", params, { sort: column.key, dir: sort === column && direction === "desc" ? "asc" : "desc" })}
                  />
                ))}
              </tr>
            </thead>
            <tbody>
              {sorted.map((row) => (
                <tr key={idOf(row)} className="hover:bg-sunken">
                  <Td className="w-8 pr-0">
                    <CompareToggle id={idOf(row)} name={nameOf(row)} chosen={chosenIds} max={MAX_COMPARED} />
                  </Td>
                  <Td className="max-w-60 min-w-40">
                    <span className="block truncate font-medium" title={nameOf(row)}>{nameOf(row)}</span>
                    <span className="block truncate text-xs text-ink-2">{row.provider ?? "Unknown provider"}</span>
                  </Td>
                  {COLUMNS.map((column) => (
                    <Td key={column.key} numeric>{column.show(row)}</Td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}

async function SideBySide({ rows, color, filter, user, clearHref }: {
  rows: ModelComparison[];
  color: (name: string) => string;
  filter: ReturnType<typeof readFilter>;
  user: Awaited<ReturnType<typeof requireUser>>;
  clearHref: string;
}) {
  // A filter cannot ask for "no model" or "no provider", so such rows have no line.
  const drawn = rows.flatMap((row) => (row.model && row.provider ? [{ ...row, model: row.model, provider: row.provider }] : []));
  const series = await Promise.all(drawn.map(({ model, provider }) => timeseries(user, { ...filter, model, provider })));
  const data = (series[0]?.points ?? []).map((point, i) => ({
    t: point.time.toISOString(),
    ...Object.fromEntries(series.map((one, n) => [`m${n}`, one.points[i]?.latencyP95Ms ?? null])),
  }));
  const best = (column: Column): number | null => {
    const values = rows.map(column.value).filter((value) => value !== null);
    if (!column.better || values.length < 2 || new Set(values).size === 1) return null;
    return column.better === "low" ? Math.min(...values) : Math.max(...values);
  };
  return (
    <Panel
      className="mt-4"
      title="Side by side"
      description="Bold marks the best value in a row, where one direction is clearly better."
      actions={<Link href={clearHref} scroll={false} className="text-ink-2 underline-offset-4 hover:text-ink hover:underline">Clear selection</Link>}
      bodyClassName="grid gap-6 px-0 pt-2 lg:grid-cols-2"
    >
      <Table label="Models side by side">
        <thead>
          <tr>
            <Th>Metric</Th>
            {rows.map((row) => (
              <Th key={idOf(row)} numeric className="max-w-40">
                <span className="flex items-center justify-end gap-1.5">
                  <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: color(row.model ?? "") }} />
                  <span className="truncate text-ink" title={nameOf(row)}>{nameOf(row)}</span>
                </span>
              </Th>
            ))}
          </tr>
        </thead>
        <tbody>
          {COLUMNS.map((column) => {
            const winner = best(column);
            return (
              <tr key={column.key}>
                <Td className="text-ink-2">{column.full ?? column.label}</Td>
                {rows.map((row) => (
                  <Td key={idOf(row)} numeric className={winner !== null && column.value(row) === winner ? "font-semibold" : undefined}>
                    {column.show(row)}
                  </Td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </Table>
      <div className="min-w-0 px-4">
        <h3 className="mb-2 text-sm font-medium">P95 latency over time</h3>
        {series[0] && <TimeChart title="P95 latency over time" data={data} bucket={series[0].granularity} kind="line" format="duration" height={280} series={drawn.map((row, n) => ({ key: `m${n}`, label: row.model, color: color(row.model) }))} />}
        {drawn.length < rows.length && <p className="mt-2 text-xs text-ink-2">Calls sent without a model or provider name are not in the chart.</p>}
      </div>
    </Panel>
  );
}
