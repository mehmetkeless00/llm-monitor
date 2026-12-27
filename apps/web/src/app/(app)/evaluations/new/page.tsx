import type { Metadata } from "next";
import Link from "next/link";
import { NewRun, type PromptChoice } from "@/components/evaluations/new-run";
import { PageHeader } from "@/components/page-header";
import { buttonStyles } from "@/components/ui/button";
import { EmptyState, Panel } from "@/components/ui/panel";
import { one, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { EVALUATORS, LIMITS } from "@/server/domain/evaluators/metadata";
import { providerOptions } from "@/server/providers";
import { listDatasets } from "@/server/services/datasets";
import { MAX_MODEL_RUN_ITEMS } from "@/server/services/evaluations";
import { getPrompt, listPrompts } from "@/server/services/prompts";
import { allowed, workspaceProjects } from "../../_lib/page";

export const metadata: Metadata = { title: "New evaluation" };

export default async function NewEvaluationPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user, projects] = await Promise.all([searchParams, requireUser(), workspaceProjects(false)]);
  const canWrite = allowed(user, "write");
  const providers = providerOptions(user);
  const lists = canWrite ? await Promise.all(projects.map(async (project) => ({ project, datasets: await listDatasets(user, project.id) }))) : [];
  const datasets = lists.flatMap(({ project, datasets }) => datasets.map(({ id, name, itemCount }) => ({ id, name, projectId: project.id, project: project.name, items: itemCount })));

  // Prompt versions matter only when a model can be asked.
  const prompts: PromptChoice[] = [];
  if (providers.length) {
    for (const { project } of lists.filter((list) => list.datasets.length)) {
      const { prompts: found } = await listPrompts(user, project.id);
      const details = await Promise.all(found.map((prompt) => getPrompt(user, prompt.id)));
      for (const { prompt, versions } of details) {
        for (const version of versions) prompts.push({ versionId: version.id, projectId: project.id, label: `${prompt.name}, version ${version.version} (${version.status})`, variables: version.variables });
      }
    }
  }
  return (
    <div className="max-w-3xl">
      <PageHeader title="New evaluation" />
      <Panel>
        {!canWrite ? (
          <EmptyState title="Your role can only read">A member, admin or owner can start an evaluation.</EmptyState>
        ) : datasets.length === 0 ? (
          <EmptyState title="No dataset to evaluate" action={<Link href="/datasets" className={buttonStyles()}>Open datasets</Link>}>Create a dataset with a few items first.</EmptyState>
        ) : (
          <NewRun datasets={datasets} datasetId={one(params, "dataset")} prompts={prompts} providers={providers} metas={EVALUATORS} maxEvaluators={LIMITS.evaluators} maxModelItems={MAX_MODEL_RUN_ITEMS} />
        )}
      </Panel>
    </div>
  );
}
