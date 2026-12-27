import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { CreateProject } from "@/components/projects/project-forms";
import { LinkTabs } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Table, Td, Th } from "@/components/ui/table";
import { compact, count, dateTime, MISSING, usd } from "@/lib/format";
import { one, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { allowed, workspaceProjects } from "../../_lib/page";

export const metadata: Metadata = { title: "Projects" };

export default async function ProjectsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user, all] = await Promise.all([searchParams, requireUser(), workspaceProjects(true)]);
  const archived = one(params, "view") === "archived";
  const rows = all.filter((project) => (project.archivedAt !== null) === archived);
  const archivedCount = all.filter((project) => project.archivedAt !== null).length;
  const canManage = allowed(user, "manage");
  return (
    <>
      <PageHeader title="Projects" description="One for each application. Traces, prompts, datasets and API keys belong to a project." actions={canManage && <CreateProject />} />
      {(archivedCount > 0 || archived) && (
        <div className="mb-3">
          <LinkTabs
            label="Project state"
            items={[
              { href: "/projects", label: "Active", active: !archived, count: count(all.length - archivedCount) },
              { href: "/projects?view=archived", label: "Archived", active: archived, count: count(archivedCount) },
            ]}
          />
        </div>
      )}
      <Panel bodyClassName="p-0">
        {rows.length === 0 ? (
          <EmptyState title={archived ? "No archived projects" : "No projects"}>{!archived && (canManage ? "Create one to get an API key for it." : "Ask an owner or admin to create one.")}</EmptyState>
        ) : (
          <Table label="Projects">
            <thead>
              <tr>
                <Th>Project</Th>
                <Th numeric>Calls, 30 days</Th>
                <Th>Last trace</Th>
                <Th numeric>Active keys</Th>
                <Th numeric>Environments</Th>
                <Th numeric>Monthly budget</Th>
                <Th>Retention</Th>
                <Th>Inputs and outputs</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((project) => (
                <tr key={project.id} className="hover:bg-sunken">
                  <Td className="max-w-80 min-w-44">
                    <Link href={`/projects/${project.id}`} className="block truncate font-medium underline-offset-4 hover:underline" title={project.name}>
                      {project.name}
                    </Link>
                    {project.description && (
                      <span className="block truncate text-xs text-ink-2" title={project.description}>
                        {project.description}
                      </span>
                    )}
                  </Td>
                  <Td numeric>{compact(project.callsLast30Days)}</Td>
                  <Td className="num whitespace-nowrap">{project.lastTraceAt ? dateTime(project.lastTraceAt) : "None yet"}</Td>
                  <Td numeric>{count(project.activeKeyCount)}</Td>
                  <Td numeric>{count(project.environmentCount)}</Td>
                  <Td numeric>{project.monthlyBudgetUsd === null ? MISSING : usd(project.monthlyBudgetUsd)}</Td>
                  <Td className="whitespace-nowrap">{project.retentionDays === null ? "For ever" : `${project.retentionDays} days`}</Td>
                  <Td className="whitespace-nowrap">{project.capturePayloads ? (project.redactionEnabled ? "Kept, masked" : "Kept, not masked") : "Not kept"}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}
