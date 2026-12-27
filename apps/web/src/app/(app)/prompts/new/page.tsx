import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { NewPrompt } from "@/components/prompts/prompt-forms";
import { EmptyState, Panel } from "@/components/ui/panel";
import { one, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { allowed, chosenProjects } from "../../_lib/page";

export const metadata: Metadata = { title: "Create prompt" };

export default async function NewPromptPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user] = await Promise.all([searchParams, requireUser()]);
  const projectId = one(params, "project");
  const { projects } = await chosenProjects(projectId);
  return (
    <div className="max-w-3xl">
      <PageHeader title="Create prompt" description="It starts as version 1, a draft. Nothing uses it until you publish it." />
      <Panel>
        {allowed(user, "write") && projects.length ? (
          <NewPrompt projects={projects.map(({ id, name }) => ({ id, name }))} projectId={projectId} />
        ) : (
          <EmptyState title="You cannot create a prompt here">{projects.length ? "Your role can only read." : "Create a project first."}</EmptyState>
        )}
      </Panel>
    </div>
  );
}
