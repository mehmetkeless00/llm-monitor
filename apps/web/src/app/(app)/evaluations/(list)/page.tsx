import type { Metadata } from "next";
import Link from "next/link";
import { RunList } from "@/components/evaluations/run-list";
import { FilterBar } from "@/components/filter-bar";
import { PageHeader } from "@/components/page-header";
import { AutoRefresh } from "@/components/ui/auto-refresh";
import { buttonStyles } from "@/components/ui/button";
import { OffsetPager } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { one, withParams, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { listDatasets } from "@/server/services/datasets";
import { listRuns, MAX_COMPARED_RUNS } from "@/server/services/evaluations";
import { allowed, chosenProjects, projectSelect } from "../../_lib/page";

export const metadata: Metadata = { title: "Evaluations" };

const SIZE = 50;

export default async function EvaluationsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user] = await Promise.all([searchParams, requireUser()]);
  const projectId = one(params, "project");
  const { projects, chosen } = await chosenProjects(projectId);
  const datasetId = one(params, "dataset");
  const datasets = (await Promise.all(chosen.map((project) => listDatasets(user, project.id)))).flat();
  // Runs are read per project, so only one project can be paged through.
  const paged = chosen.length === 1;
  const page = paged ? Math.max(1, Math.trunc(Number(one(params, "page"))) || 1) : 1;
  const lists = await Promise.all(
    chosen.map(async (project) => {
      const { runs, total } = await listRuns(user, project.id, { datasetId, limit: SIZE, offset: (page - 1) * SIZE });
      return { runs: runs.map((run) => ({ ...run, project: project.name })), total };
    }),
  );
  const total = lists.reduce((sum, list) => sum + list.total, 0);
  const runs = lists.flatMap((list) => list.runs).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, SIZE);
  const canWrite = allowed(user, "write");
  const usable = datasets.some((dataset) => dataset.itemCount > 0);
  return (
    <>
      {runs.some((run) => run.status === "queued" || run.status === "running") && <AutoRefresh seconds={5} />}
      <PageHeader
        title="Evaluations"
        description="Runs that score answers against a dataset."
        actions={canWrite && usable && <Link href={datasetId ? `/evaluations/new?dataset=${datasetId}` : "/evaluations/new"} className={buttonStyles({ variant: "primary" })}>New evaluation</Link>}
      />
      <FilterBar range={false} selects={[projectSelect(projects), { param: "dataset", label: "Dataset", all: "All datasets", options: datasets.map(({ id, name }) => ({ value: id, label: name })) }]} />
      <Panel className="mt-4" bodyClassName="p-0">
        {runs.length === 0 ? (
          <EmptyState title={datasetId || projectId ? "No runs match" : "No evaluation runs yet"} action={canWrite && !usable && <Link href="/datasets" className={buttonStyles()}>Open datasets</Link>}>
            {!canWrite ? "A member, admin or owner can start one." : usable ? "Start one to see how good the answers are." : "Create a dataset with a few items first."}
          </EmptyState>
        ) : (
          <RunList runs={runs} max={MAX_COMPARED_RUNS} />
        )}
        {paged && total > SIZE && <OffsetPager label="Pages of runs" page={page} size={SIZE} total={total} href={(next) => withParams("/evaluations", params, { page: next > 1 ? String(next) : undefined })} />}
        {!paged && total > runs.length && <p className="px-4 py-3 text-xs text-ink-2">Showing the latest {SIZE} of {total} runs. Choose a project to see older ones.</p>}
      </Panel>
    </>
  );
}
