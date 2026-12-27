import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { ArchiveProject, Environments, ProjectSettings } from "@/components/projects/project-forms";
import { buttonStyles } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { Tag } from "@/components/ui/status";
import { requireUser } from "@/server/auth/current";
import { getProject } from "@/server/services/projects";
import { allowed, orNotFound } from "../../_lib/page";

export const metadata: Metadata = { title: "Project" };

export default async function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const [{ id }, user] = await Promise.all([params, requireUser()]);
  const project = await orNotFound(getProject(user, id));
  const canManage = allowed(user, "manage");
  return (
    <>
      <PageHeader
        title={<span className="break-words">{project.name}</span>}
        description={project.archivedAt ? <Tag tone="warn">Archived</Tag> : project.description || undefined}
        actions={
          !project.archivedAt && (
            <>
              <Link href={`/traces?project=${project.id}`} className={buttonStyles()}>View traces</Link>
              {canManage && <Link href={`/api-keys?project=${project.id}`} className={buttonStyles()}>API keys</Link>}
            </>
          )
        }
      />
      {!canManage && <p className="mb-4 text-ink-2">Only owners and admins can change these settings.</p>}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel title="Settings">
          {/* Remounted when the stored values change, so the form never shows old ones. */}
          <ProjectSettings key={JSON.stringify(project)} project={project} canManage={canManage} />
        </Panel>
        <div className="grid gap-4">
          <Panel title="Environments" description="Telemetry goes to the environment of its API key.">
            <Environments project={project} canManage={canManage} />
          </Panel>
          {canManage && (
            <Panel title={project.archivedAt ? "Restore" : "Archive"} description={project.archivedAt ? "Bring this project back." : "Hide this project and stop its API keys."}>
              <ArchiveProject project={project} />
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}
