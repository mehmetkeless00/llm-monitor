import type { Metadata } from "next";
import Link from "next/link";
import { DatasetDialog, DeleteDataset, DeleteItem, ImportItems, ItemDialog } from "@/components/datasets/dataset-forms";
import { PageHeader } from "@/components/page-header";
import { buttonStyles } from "@/components/ui/button";
import { OffsetPager } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Table, Td, Th } from "@/components/ui/table";
import { MISSING, plural, preview } from "@/lib/format";
import { one, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { getDataset } from "@/server/services/datasets";
import { listRuns } from "@/server/services/evaluations";
import { getProject } from "@/server/services/projects";
import { allowed, orNotFound } from "../../_lib/page";

export const metadata: Metadata = { title: "Dataset" };

const SIZE = 50;

export default async function DatasetPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const [{ id }, query, user] = await Promise.all([params, searchParams, requireUser()]);
  const page = Math.max(1, Math.trunc(Number(one(query, "page"))) || 1);
  const { dataset, items, total } = await orNotFound(getDataset(user, id, { limit: SIZE, offset: (page - 1) * SIZE }));
  const [project, runs] = await orNotFound(Promise.all([getProject(user, dataset.projectId), listRuns(user, dataset.projectId, { datasetId: dataset.id, limit: 1 })]));
  const canWrite = allowed(user, "write");
  const cell = (value: unknown) => (
    <span className="line-clamp-3 [overflow-wrap:anywhere]" title={preview(value, 600)}>
      {preview(value, 300)}
    </span>
  );
  return (
    <>
      <PageHeader
        title={<span className="break-words">{dataset.name}</span>}
        description={
          <>
            {dataset.description && <span className="block break-words">{dataset.description}</span>}
            <span className="block">
              {project.name}, {plural(total, "item")},{" "}
              {runs.total > 0 ? (
                <Link href={`/evaluations?project=${dataset.projectId}&dataset=${dataset.id}`} className="text-accent underline underline-offset-4">
                  {plural(runs.total, "evaluation run")}
                </Link>
              ) : (
                "no evaluation runs"
              )}
            </span>
          </>
        }
        actions={
          <>
            {total > 0 && (
              <a href={`/datasets/${dataset.id}/export`} download className={buttonStyles()}>
                Export JSON
              </a>
            )}
            {canWrite && <DatasetDialog dataset={{ id: dataset.id, name: dataset.name, description: dataset.description }} />}
            {canWrite && total > 0 && (
              <Link href={`/evaluations/new?dataset=${dataset.id}`} className={buttonStyles({ variant: "primary" })}>
                Evaluate
              </Link>
            )}
          </>
        }
      />
      <Panel
        title="Items"
        actions={
          canWrite && (
            <div className="flex gap-2">
              <ImportItems datasetId={dataset.id} />
              <ItemDialog datasetId={dataset.id} />
            </div>
          )
        }
        bodyClassName="px-0 pb-0 pt-2"
      >
        {items.length === 0 ? (
          <EmptyState title={total ? "No items on this page" : "No items yet"}>{canWrite && !total && "Add one by hand, import a JSON file, or open a trace and choose “Add to dataset”."}</EmptyState>
        ) : (
          <>
            <Table label="Items">
              <thead>
                <tr>
                  <Th numeric>#</Th>
                  <Th>Input</Th>
                  <Th>Expected answer</Th>
                  <Th>Recorded answer</Th>
                  <Th>Source</Th>
                  {canWrite && <Th><span className="sr-only">Actions</span></Th>}
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} className="[&>td]:align-top">
                    <Td numeric className="text-ink-2">{item.position}</Td>
                    <Td className="max-w-96 min-w-56">{cell(item.input)}</Td>
                    <Td className="max-w-72 min-w-40">{item.expected === null ? MISSING : cell(item.expected)}</Td>
                    <Td className="max-w-72 min-w-40">{item.recordedOutput === null ? MISSING : cell(item.recordedOutput)}</Td>
                    <Td className="whitespace-nowrap">
                      {item.sourceTraceId ? (
                        <Link href={`/traces/${dataset.projectId}/${encodeURIComponent(item.sourceTraceId)}${item.sourceSpanId ? `?span=${encodeURIComponent(item.sourceSpanId)}` : ""}`} className="text-accent underline-offset-4 hover:underline">
                          Trace
                        </Link>
                      ) : (
                        MISSING
                      )}
                    </Td>
                    {canWrite && (
                      <Td>
                        <span className="flex justify-end gap-2">
                          <ItemDialog datasetId={dataset.id} item={{ id: item.id, position: item.position, input: item.input, expected: item.expected, recordedOutput: item.recordedOutput, metadata: item.metadata }} />
                          <DeleteItem datasetId={dataset.id} item={{ id: item.id, position: item.position }} />
                        </span>
                      </Td>
                    )}
                  </tr>
                ))}
              </tbody>
            </Table>
            {total > SIZE && <OffsetPager label="Pages of items" page={page} size={SIZE} total={total} href={(next) => `/datasets/${dataset.id}${next > 1 ? `?page=${next}` : ""}`} />}
          </>
        )}
      </Panel>
      {canWrite && (
        <div className="mt-6">
          <DeleteDataset dataset={{ id: dataset.id, name: dataset.name }} runs={runs.total} />
        </div>
      )}
    </>
  );
}
