import type { Metadata } from "next";
import Link from "next/link";
import { DatasetDialog } from "@/components/datasets/dataset-forms";
import { FilterBar } from "@/components/filter-bar";
import { PageHeader } from "@/components/page-header";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Table, Td, Th } from "@/components/ui/table";
import { count, dateTime } from "@/lib/format";
import { one, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { listDatasets } from "@/server/services/datasets";
import { allowed, chosenProjects, projectSelect } from "../../_lib/page";

export const metadata: Metadata = { title: "Datasets" };

export default async function DatasetsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user] = await Promise.all([searchParams, requireUser()]);
  const projectId = one(params, "project");
  const { projects, chosen } = await chosenProjects(projectId);
  const lists = await Promise.all(chosen.map(async (project) => (await listDatasets(user, project.id)).map((dataset) => ({ ...dataset, project: project.name }))));
  const datasets = lists.flat().sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  const canWrite = allowed(user, "write") && projects.length > 0;
  return (
    <>
      <PageHeader title="Datasets" description="Test cases for evaluations. Write them, import them, or add them from a trace." actions={canWrite && <DatasetDialog projects={projects.map(({ id, name }) => ({ id, name }))} projectId={projectId} />} />
      {projects.length > 1 && (
        <div className="mb-4">
          <FilterBar range={false} selects={[projectSelect(projects)]} />
        </div>
      )}
      <Panel bodyClassName="p-0">
        {datasets.length === 0 ? (
          <EmptyState title="No datasets yet">{canWrite ? "Create one with a few cases whose right answer you know." : "A member, admin or owner can create one."}</EmptyState>
        ) : (
          <Table label="Datasets">
            <thead>
              <tr>
                <Th>Dataset</Th>
                <Th numeric>Items</Th>
                <Th numeric>Runs</Th>
                <Th>Last run</Th>
                <Th>Project</Th>
                <Th>Changed</Th>
              </tr>
            </thead>
            <tbody>
              {datasets.map((dataset) => (
                <tr key={dataset.id} className="hover:bg-sunken">
                  <Td className="max-w-96 min-w-44">
                    <Link href={`/datasets/${dataset.id}`} className="block truncate font-medium underline-offset-4 hover:underline" title={dataset.name}>
                      {dataset.name}
                    </Link>
                    {dataset.description && <span className="block truncate text-xs text-ink-2" title={dataset.description}>{dataset.description}</span>}
                  </Td>
                  <Td numeric>{count(dataset.itemCount)}</Td>
                  <Td numeric>{count(dataset.runCount)}</Td>
                  <Td className="num whitespace-nowrap">{dataset.lastRunAt ? dateTime(dataset.lastRunAt) : "Never"}</Td>
                  <Td className="max-w-52 min-w-28 truncate" title={dataset.project}>{dataset.project}</Td>
                  <Td className="num whitespace-nowrap">{dateTime(dataset.updatedAt)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}
