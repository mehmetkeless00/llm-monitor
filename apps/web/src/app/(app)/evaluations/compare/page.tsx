import type { Metadata } from "next";
import Link from "next/link";
import { ResultStatus } from "@/components/evaluations/eval-status";
import { PageHeader } from "@/components/page-header";
import { buttonStyles } from "@/components/ui/button";
import { LinkTabs, OffsetPager } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Tag } from "@/components/ui/status";
import { Table, Td, Th } from "@/components/ui/table";
import { count, MISSING, percent, score } from "@/lib/format";
import { one, withParams, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { AppError } from "@/server/lib/errors";
import { compareRuns, type ItemChange } from "@/server/services/evaluations";
import { orNotFound } from "../../_lib/page";

export const metadata: Metadata = { title: "Compare runs" };

const SIZE = 100;
const CHANGES: Record<ItemChange, React.ReactNode> = {
  regression: <Tag tone="danger">Worse</Tag>,
  improvement: <Tag tone="accent">Better</Tag>,
  same: null,
  not_comparable: null,
};

export default async function ComparePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user] = await Promise.all([searchParams, requireUser()]);
  const ids = (one(params, "runs", 400) ?? "").split(",").filter(Boolean);
  const back = <Link href="/evaluations" className={buttonStyles()}>All runs</Link>;
  const result = await orNotFound(
    compareRuns(user, ids).catch((error: unknown) => {
      if (error instanceof AppError && error.code !== "not_found") return { problem: error.message };
      throw error;
    }),
  );
  if ("problem" in result) {
    return (
      <>
        <PageHeader title="Compare runs" />
        <Panel>
          <EmptyState title="These runs cannot be compared" action={back}>{result.problem}</EmptyState>
        </Panel>
      </>
    );
  }
  const { runs, items, totals, sameEvaluators } = result;
  const show = one(params, "show");
  const wanted: ItemChange | undefined = show === "regression" || show === "improvement" ? show : undefined;
  const matching = (change: ItemChange) => items.filter((item) => item.changes.includes(change));
  const rows = wanted ? matching(wanted) : items;
  const page = Math.max(1, Math.trunc(Number(one(params, "page"))) || 1);
  const tab = (value: ItemChange | undefined, label: string, n: number) => ({ href: withParams("/evaluations/compare", params, { show: value, page: undefined }), label, active: wanted === value, count: count(n) });

  return (
    <>
      <PageHeader title="Compare runs" description={<>Dataset <Link href={`/datasets/${runs[0]!.datasetId}`} className="text-accent underline underline-offset-4">{runs[0]!.datasetName}</Link>. Every run is compared with the baseline.</>} actions={back} />
      {!sameEvaluators && (
        <p className="mb-4 rounded-md bg-warn-soft px-3 py-2.5 text-warn">These runs used different evaluators or pass marks, so their scores measure different things.</p>
      )}
      <Panel title="Summary" bodyClassName="px-0 pb-0 pt-2">
        <Table label="Summary of the runs">
          <thead>
            <tr>
              <Th>Run</Th>
              <Th>Model</Th>
              <Th numeric>Passed</Th>
              <Th numeric>Average score</Th>
              <Th numeric>Not scored</Th>
              <Th numeric>Worse items</Th>
              <Th numeric>Better items</Th>
              <Th numeric>Not comparable</Th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run, i) => {
              const change = totals[i - 1];
              return (
                <tr key={run.id}>
                  <Td className="max-w-80 min-w-44">
                    <Link href={`/evaluations/${run.id}`} className="block truncate font-medium underline-offset-4 hover:underline" title={run.name}>{run.name}</Link>
                    {i === 0 && <span className="text-xs text-ink-2">Baseline</span>}
                  </Td>
                  <Td className="max-w-52 truncate" title={run.model ?? undefined}>{run.model ?? MISSING}</Td>
                  <Td numeric>{percent(run.passRate)}</Td>
                  <Td numeric>{score(run.avgScore)}</Td>
                  <Td numeric>{count(run.erroredItems)}</Td>
                  <Td numeric className={change?.regressions ? "font-medium text-danger" : undefined}>{count(change?.regressions)}</Td>
                  <Td numeric>{count(change?.improvements)}</Td>
                  <Td numeric>{count(change?.notComparable)}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </Panel>
      <div className="mt-6 mb-3 flex flex-wrap items-end justify-between gap-3">
        <h2 className="text-base font-semibold">Items</h2>
        <LinkTabs label="Change" items={[tab(undefined, "All", items.length), tab("regression", "Worse", matching("regression").length), tab("improvement", "Better", matching("improvement").length)]} />
      </div>
      <Panel bodyClassName="p-0">
        {rows.length === 0 ? (
          <EmptyState title={wanted === "regression" ? "No item got worse" : wanted === "improvement" ? "No item got better" : "These runs have no items in common"} />
        ) : (
          <Table label="Items side by side">
            <thead>
              <tr>
                <Th numeric>#</Th>
                <Th>Input</Th>
                {runs.map((run, i) => (
                  <Th key={run.id} className="max-w-52 align-bottom" title={run.name}>
                    {i === 0 && <span className="block font-normal">Baseline</span>}
                    <span className="block truncate">{run.name}</span>
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice((page - 1) * SIZE, page * SIZE).map((item) => (
                <tr key={item.itemId}>
                  <Td numeric className="text-ink-2">{item.position}</Td>
                  <Td className="max-w-96 min-w-56"><span className="line-clamp-2 [overflow-wrap:anywhere]" title={item.inputPreview}>{item.inputPreview}</span>{item.edited && <span className="block text-xs text-warn">Edited after it was scored</span>}</Td>
                  {item.cells.map((cell, i) => (
                    <Td key={i} className="min-w-40 whitespace-nowrap">
                      <span className="inline-flex items-center gap-2">
                        <span className="num w-10">{score(cell.score)}</span>
                        <ResultStatus status={cell.status} />
                        {i > 0 && CHANGES[item.changes[i - 1]!]}
                      </span>
                    </Td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {rows.length > SIZE && <OffsetPager label="Pages of items" page={page} size={SIZE} total={rows.length} href={(next) => withParams("/evaluations/compare", params, { page: next > 1 ? String(next) : undefined })} />}
      </Panel>
    </>
  );
}
