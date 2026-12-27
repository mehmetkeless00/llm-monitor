import type { Metadata } from "next";
import Link from "next/link";
import { BarList } from "@/components/charts/bar-list";
import { SegmentedBar } from "@/components/charts/segmented-bar";
import { TimeChart } from "@/components/charts/time-chart";
import { FilterBar } from "@/components/filter-bar";
import { PageHeader } from "@/components/page-header";
import { LinkTabs } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Meter } from "@/components/ui/stat";
import { RunStatus, Tag } from "@/components/ui/status";
import { Table, Td, Th } from "@/components/ui/table";
import { compact, count, date, dateTime, duration, MISSING, percent, plural, usd } from "@/lib/format";
import { one, readFilter, withParams, type SearchParams } from "@/lib/range";
import { seriesColors } from "@/lib/series-color";
import { requireUser } from "@/server/auth/current";
import {
  budgetStatus, byModel, byProject, byProvider, costBreakdown, optimizationHints, topCalls, type BudgetStatus, type Metrics, type OptimizationHint,
} from "@/server/services/analytics";
import { allowed, orNotFound, telemetryFilters } from "../_lib/page";

export const metadata: Metadata = { title: "Cost analytics" };

const TOP = 8;

export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const user = await requireUser();
  const { range, ...filter } = readFilter(params);
  const [{ selects, models: allModels }, [cost, providers, models, projects, calls, budgets, hints]] = await Promise.all([
    telemetryFilters(user, filter.projectId),
    orNotFound(
      Promise.all([
        costBreakdown(user, filter), byProvider(user, filter), byModel(user, filter), byProject(user, filter),
        topCalls(user, filter), budgetStatus(user, filter.projectId), optimizationHints(user, filter),
      ]),
    ),
  ]);
  const monthly = one(params, "by") === "month";
  const points = (monthly ? cost.monthly : cost.daily).map((point) => ({
    t: point.time.toISOString(), cost: point.costUsd, input: point.inputTokens, output: point.outputTokens,
  }));
  const sum = (key: "calls" | "inputTokens" | "cachedInputTokens" | "outputTokens" | "unpricedCount") => models.reduce((total, model) => total + model[key], 0);
  const known = models.filter((model) => model.costUsd !== null);
  const totalCost = known.length ? known.reduce((total, model) => total + model.costUsd!, 0) : null;
  const [input, cached, output, unpriced] = [sum("inputTokens"), sum("cachedInputTokens"), sum("outputTokens"), sum("unpricedCount")];
  const tokens = input + output;
  const color = seriesColors(allModels);
  const canManage = allowed(user, "manage");
  const filterLink = (param: string, value: string) => withParams("/analytics", params, { [param]: value });
  const share = (value: number) => (totalCost ? percent(value / totalCost) : undefined);

  const ranked = <T extends Metrics>(rows: T[], describe: (row: T) => { id: string; label: string; href?: string; color?: string }) =>
    rows
      .filter((row) => row.costUsd !== null && row.costUsd > 0)
      .slice(0, TOP)
      .map((row) => ({ ...describe(row), value: row.costUsd!, display: usd(row.costUsd), note: share(row.costUsd!) }));
  const groups = [
    {
      title: "By provider",
      rows: ranked(providers, (row) => ({ id: row.provider ?? "", label: row.provider ?? "Unknown provider", href: row.provider ? filterLink("provider", row.provider) : undefined })),
    },
    {
      title: "By model",
      rows: ranked(models, (row) => ({
        id: `${row.provider}/${row.model}`, label: row.model ?? "Unknown model", color: color(row.model ?? ""), href: row.model ? filterLink("model", row.model) : undefined,
      })),
    },
    { title: "By project", rows: ranked(projects, (row) => ({ id: row.projectId, label: row.projectName, href: filterLink("project", row.projectId) })) },
  ];

  return (
    <>
      <PageHeader title="Cost analytics" description="Costs are estimates: tokens multiplied by the price that was valid when the call started, unless the client sent a cost." />
      <FilterBar selects={selects} />

      {sum("calls") === 0 ? (
        <Panel className="mt-4">
          <EmptyState title="No model calls in this selection">Try a longer date range or remove a filter. Budgets below always cover the current month.</EmptyState>
        </Panel>
      ) : (
        <>
          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <Panel
              className="xl:col-span-2"
              title={`Estimated cost ${usd(totalCost)}`}
              description={[
                `${date(filter.from)} to ${date(new Date(filter.to.getTime() - 1))}`,
                unpriced > 0 ? `${plural(unpriced, "call")} without a known price not included` : null,
                range !== "custom" || monthly ? `first and last ${monthly ? "month" : "day"} partial` : null,
              ].filter(Boolean).join(", ")}
              actions={
                <LinkTabs
                  label="Cost period"
                  items={[
                    { href: withParams("/analytics", params, { by: undefined }), label: "Daily", active: !monthly },
                    { href: withParams("/analytics", params, { by: "month" }), label: "Monthly", active: monthly },
                  ]}
                />
              }
            >
              <TimeChart title={monthly ? "Estimated cost per month" : "Estimated cost per day"} data={points} bucket={monthly ? "month" : "day"} kind="bar" format="usd" height={260} series={[{ key: "cost", label: "Estimated cost", color: "var(--s1)" }]} />
            </Panel>
            <Panel title="Tokens" description={`${count(tokens)} in total`} bodyClassName="grid content-start gap-5">
              <SegmentedBar
                label="Tokens by type"
                parts={[
                  { label: "Input", value: input - cached, color: "var(--s1)" },
                  { label: "Cached input", value: cached, color: "var(--s2)" },
                  { label: "Output", value: output, color: "var(--s3)" },
                ].map((part) => ({ ...part, display: compact(part.value), share: percent(tokens ? part.value / tokens : null) }))}
              />
              <TimeChart title="Tokens over time" data={points} bucket={monthly ? "month" : "day"} kind="bar" format="compact" height={150} series={[{ key: "input", label: "Input, cached included", color: "var(--s1)" }, { key: "output", label: "Output", color: "var(--s3)" }]} />
            </Panel>
          </div>

          <div className="mt-4 grid gap-4 lg:grid-cols-3">
            {groups.map((group) => (
              <Panel key={group.title} title={group.title}>
                {group.rows.length ? <BarList label={`Cost ${group.title.toLowerCase()}`} rows={group.rows} /> : <p className="text-ink-2">No call here has a known cost.</p>}
              </Panel>
            ))}
          </div>
        </>
      )}

      <Budgets rows={budgets.projects} method={budgets.method} from={budgets.monthStart} to={budgets.monthEnd} canManage={canManage} />

      {unpriced > 0 && (
        <Panel
          className="mt-4"
          title="Calls without a known price"
          description="Their cost is unknown and missing from every total on this page."
          actions={canManage && <Link href="/settings?section=prices" className="text-accent underline-offset-4 hover:underline">Add a price</Link>}
          bodyClassName="px-0 pb-0 pt-2"
        >
          <Table label="Calls without a known price">
            <thead>
              <tr>
                <Th>Model</Th>
                <Th>Provider</Th>
                <Th numeric>Unpriced calls</Th>
                <Th numeric>Share of its calls</Th>
              </tr>
            </thead>
            <tbody>
              {models.filter((model) => model.unpricedCount > 0).map((model) => (
                <tr key={`${model.provider}/${model.model}`}>
                  <Td className="break-all">{model.model ?? "Unknown model"}</Td>
                  <Td>{model.provider ?? MISSING}</Td>
                  <Td numeric>{count(model.unpricedCount)}</Td>
                  <Td numeric>{percent(model.unpricedCount / model.calls)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Panel>
      )}

      {calls.length > 0 && (
        <Panel className="mt-4" title="Most expensive calls" bodyClassName="px-0 pb-0 pt-2">
          <Table label="Most expensive calls">
            <thead>
              <tr>
                <Th>Call</Th>
                <Th>Model</Th>
                <Th numeric>Cost</Th>
                <Th numeric>Input tokens</Th>
                <Th numeric>Output tokens</Th>
                <Th numeric>Latency</Th>
                <Th>Status</Th>
                <Th>Started</Th>
              </tr>
            </thead>
            <tbody>
              {calls.map((call) => (
                <tr key={`${call.projectId}/${call.spanId}`} className="hover:bg-sunken">
                  <Td className="max-w-64 min-w-40">
                    <Link href={`/traces/${call.projectId}/${encodeURIComponent(call.traceId)}?span=${encodeURIComponent(call.spanId)}`} className="block truncate font-medium underline-offset-4 hover:underline" title={call.name}>
                      {call.name}
                    </Link>
                    <span className="block truncate text-xs text-ink-2">{call.projectName}</span>
                  </Td>
                  <Td className="max-w-52 truncate" title={call.model ?? undefined}>{call.model ?? MISSING}</Td>
                  <Td numeric>{usd(call.costUsd)}</Td>
                  <Td numeric>{count(call.inputTokens)}</Td>
                  <Td numeric>{count(call.outputTokens)}</Td>
                  <Td numeric>{duration(call.latencyMs)}</Td>
                  <Td><RunStatus status={call.status} /></Td>
                  <Td className="num whitespace-nowrap">{dateTime(call.startedAt)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Panel>
      )}

      <Hints hints={hints} />
    </>
  );
}

const STATES: Record<BudgetStatus["state"], React.ReactNode> = {
  none: <span className="text-ink-2">No budget</span>,
  ok: <span className="text-ink-2">Within budget</span>,
  at_risk: <Tag tone="warn">Likely to go over</Tag>,
  over: <Tag tone="danger">Over budget</Tag>,
};

function Budgets({ rows, method, from, to, canManage }: { rows: BudgetStatus[]; method: string; from: Date; to: Date; canManage: boolean }) {
  return (
    <Panel
      className="mt-4"
      title="Budgets this month"
      description={`${date(from)} to ${date(new Date(to.getTime() - 1))}, whatever dates are selected above. The projection is ${method.charAt(0).toLowerCase()}${method.slice(1)}`}
      bodyClassName="px-0 pb-0 pt-2"
    >
      <Table label="Budgets this month">
        <thead>
          <tr>
            <Th>Project</Th>
            <Th className="w-1/4 min-w-32">Used</Th>
            <Th numeric>Spent</Th>
            <Th numeric>Budget</Th>
            <Th numeric>Projected</Th>
            <Th>State</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.projectId}>
              <Td className="max-w-64 min-w-36">
                <Link href={`/projects/${row.projectId}`} className="block truncate underline-offset-4 hover:underline" title={row.projectName}>
                  {row.projectName}
                </Link>
              </Td>
              <Td>
                {row.budgetUsd === null ? (
                  canManage ? <Link href={`/projects/${row.projectId}`} className="text-xs text-accent underline-offset-4 hover:underline">Set a budget</Link> : MISSING
                ) : (
                  <Meter value={row.spentUsd} max={row.budgetUsd} projected={row.projectedUsd ?? undefined} label={`Budget used by ${row.projectName}`} />
                )}
              </Td>
              <Td numeric>
                {usd(row.spentUsd)}
                {row.unpricedCount > 0 && <span className="block text-xs text-warn">{count(row.unpricedCount)} unpriced</span>}
              </Td>
              <Td numeric>{usd(row.budgetUsd)}</Td>
              <Td numeric>{usd(row.projectedUsd)}</Td>
              <Td className="whitespace-nowrap">{STATES[row.state]}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Panel>
  );
}

const evidenceValue = ({ value, unit }: OptimizationHint["evidence"][number]) => (unit === "usd" ? usd(value) : unit === "percent" ? percent(value) : count(value));

const SHOWN_HINTS = 3;

function Hints({ hints }: { hints: OptimizationHint[] }) {
  const more = hints.slice(SHOWN_HINTS);
  return (
    <Panel className="mt-4" title="Ways to spend less" description="Found by fixed rules over the calls selected above. Savings are estimates." bodyClassName="px-0 pb-0 pt-2">
      {hints.length === 0 ? (
        <p className="px-4 pb-4 text-ink-2">No rule matched the selected calls.</p>
      ) : (
        <>
          <HintList hints={hints.slice(0, SHOWN_HINTS)} />
          {more.length > 0 && (
            <details className="border-t">
              <summary className="cursor-pointer px-4 py-3 text-accent -outline-offset-2">{plural(more.length, "smaller saving")}</summary>
              <HintList hints={more} />
            </details>
          )}
        </>
      )}
    </Panel>
  );
}

const HintList = ({ hints }: { hints: OptimizationHint[] }) => (
  <ul>
    {hints.map((hint) => (
      <li key={hint.id} className="grid gap-x-8 gap-y-2 border-t px-4 py-3.5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="min-w-0">
          <h3 className="font-medium break-words">{hint.title}</h3>
          <p className="text-xs text-ink-2">{hint.projectName}</p>
          <p className="mt-1.5">
            Up to <span className="font-semibold">{usd(hint.estimate.savingUsd)}</span> in this period
          </p>
        </div>
        <div className="min-w-0">
          <dl className="grid gap-1">
            {hint.evidence.map((item) => (
              <div key={item.label} className="flex justify-between gap-4">
                <dt className="min-w-0 break-words text-ink-2">{item.label}</dt>
                <dd className="num shrink-0">{evidenceValue(item)}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-2 text-xs text-ink-2">{hint.estimate.basis}</p>
        </div>
      </li>
    ))}
  </ul>
);
