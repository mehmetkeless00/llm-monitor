import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar } from "@/components/filter-bar";
import { PageHeader } from "@/components/page-header";
import { SearchFilter } from "@/components/search-filter";
import { buttonStyles } from "@/components/ui/button";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Tag } from "@/components/ui/status";
import { Table, Td, Th } from "@/components/ui/table";
import { count, dateTime } from "@/lib/format";
import { one, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { listPrompts } from "@/server/services/prompts";
import { allowed, chosenProjects, projectSelect } from "../../_lib/page";

export const metadata: Metadata = { title: "Prompts" };

export default async function PromptsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user] = await Promise.all([searchParams, requireUser()]);
  const projectId = one(params, "project");
  const [search, tag] = [one(params, "q"), one(params, "tag")];
  const { projects, chosen } = await chosenProjects(projectId);
  const lists = await Promise.all(chosen.map(async (project) => ({ project, ...(await listPrompts(user, project.id, { search, tag })) })));
  const prompts = lists.flatMap(({ project, prompts }) => prompts.map((prompt) => ({ ...prompt, project: project.name }))).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  const tags = [...new Set(lists.flatMap((list) => list.tags))].sort();
  const filtered = Boolean(search || tag);
  const canWrite = allowed(user, "write") && projects.length > 0;
  const create = (
    <Link href={projectId ? `/prompts/new?project=${projectId}` : "/prompts/new"} className={buttonStyles({ variant: "primary" })}>
      Create prompt
    </Link>
  );
  return (
    <>
      <PageHeader title="Prompts" description="Versioned prompts that applications load by slug, so a change needs no deployment." actions={canWrite && create} />
      <FilterBar range={false} selects={[projectSelect(projects), { param: "tag", label: "Tag", all: "Any tag", options: tags.map((value) => ({ value, label: value })) }]}>
        <SearchFilter label="Search prompts" placeholder="Name, slug or description" />
      </FilterBar>
      <Panel className="mt-4" bodyClassName="p-0">
        {prompts.length === 0 ? (
          <EmptyState title={filtered ? "No prompts match" : "No prompts yet"}>
            {filtered ? "Remove a filter to see more." : canWrite ? "Create one, publish it, and load it with the SDK." : "A member, admin or owner can create one."}
          </EmptyState>
        ) : (
          <Table label="Prompts">
            <thead>
              <tr>
                <Th>Prompt</Th>
                <Th>Published</Th>
                <Th numeric>Versions</Th>
                <Th>Tags</Th>
                <Th>Project</Th>
                <Th>Changed</Th>
              </tr>
            </thead>
            <tbody>
              {prompts.map((prompt) => (
                <tr key={prompt.id} className="hover:bg-sunken">
                  <Td className="max-w-80 min-w-44">
                    <Link href={`/prompts/${prompt.id}`} className="block truncate font-medium underline-offset-4 hover:underline" title={prompt.name}>
                      {prompt.name}
                    </Link>
                    <span className="block truncate font-mono text-xs text-ink-2" title={prompt.slug}>
                      {prompt.slug}
                    </span>
                  </Td>
                  <Td className="whitespace-nowrap">{prompt.publishedVersion === null ? <span className="text-ink-2">Not published</span> : `Version ${prompt.publishedVersion}`}</Td>
                  <Td numeric>{count(prompt.versionCount)}</Td>
                  <Td className="min-w-32">
                    <span className="flex flex-wrap gap-1">
                      {prompt.tags.map((value) => (
                        <Tag key={value}>{value}</Tag>
                      ))}
                    </span>
                  </Td>
                  <Td className="max-w-52 min-w-28 truncate" title={prompt.project}>{prompt.project}</Td>
                  <Td className="num whitespace-nowrap">{dateTime(prompt.updatedAt)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}
