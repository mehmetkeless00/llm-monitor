import type { Metadata } from "next";
import { FilterBar } from "@/components/filter-bar";
import { CreateKey, RevokeKey, RotateKey } from "@/components/keys/key-dialogs";
import { PageHeader } from "@/components/page-header";
import { LinkTabs } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Tag } from "@/components/ui/status";
import { Table, Td, Th } from "@/components/ui/table";
import { count, date, dateTime, MISSING } from "@/lib/format";
import { one, withParams, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { listApiKeys } from "@/server/services/api-keys";
import { getProject } from "@/server/services/projects";
import { allowed, chosenProjects, projectSelect } from "../_lib/page";

export const metadata: Metadata = { title: "API keys" };

export default async function ApiKeysPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user] = await Promise.all([searchParams, requireUser()]);
  const header = (actions?: React.ReactNode) => <PageHeader title="API keys" description="Programs use a key to send telemetry and to read prompts and datasets of one project." actions={actions} />;
  if (!allowed(user, "manage")) {
    return (
      <>
        {header()}
        <Panel>
          <EmptyState title="Your role cannot see API keys">Ask an owner or admin of this workspace to create a key for you.</EmptyState>
        </Panel>
      </>
    );
  }

  const projectId = one(params, "project");
  const { projects, chosen } = await chosenProjects(projectId);
  const [lists, details] = await Promise.all([
    Promise.all(chosen.map(async (project) => (await listApiKeys(user, project.id)).map((key) => ({ ...key, project: project.name })))),
    Promise.all(projects.map((project) => getProject(user, project.id))),
  ]);
  const all = lists.flat().sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const stopped = one(params, "view") === "stopped";
  const keys = all.filter((key) => (key.state === "active") !== stopped);
  const active = all.filter((key) => key.state === "active").length;
  const rotated = new Set(all.map((key) => key.rotatedFromId));

  return (
    <>
      {header(<CreateKey projects={details.map(({ id, name, environments }) => ({ id, name, environments: environments.map((environment) => ({ id: environment.id, name: environment.name })) }))} projectId={projectId} />)}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <LinkTabs
          label="Key state"
          items={[
            { href: withParams("/api-keys", params, { view: undefined }), label: "Active", active: !stopped, count: count(active) },
            { href: withParams("/api-keys", params, { view: "stopped" }), label: "Expired and revoked", active: stopped, count: count(all.length - active) },
          ]}
        />
        {projects.length > 1 && <FilterBar range={false} selects={[projectSelect(projects)]} />}
      </div>
      <Panel bodyClassName="p-0">
        {keys.length === 0 ? (
          <EmptyState title={stopped ? "No expired or revoked keys" : "No active keys"}>{!stopped && "Create one, then set it as LLM_MONITOR_API_KEY in your application."}</EmptyState>
        ) : (
          <Table label="API keys">
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Key</Th>
                <Th>Project</Th>
                <Th>Last used</Th>
                <Th>{stopped ? "Stopped" : "Expires"}</Th>
                <Th>Created</Th>
                {!stopped && (
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                )}
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => (
                <tr key={key.id}>
                  <Td className="max-w-60 min-w-36">
                    <span className="block truncate font-medium" title={key.name}>
                      {key.name}
                    </span>
                    {key.state === "active" && rotated.has(key.id) && <Tag tone="warn">Replaced, running out</Tag>}
                  </Td>
                  <Td className="font-mono text-xs whitespace-nowrap">{key.prefix}…</Td>
                  <Td className="max-w-52 min-w-28">
                    <span className="block truncate" title={key.project}>
                      {key.project}
                    </span>
                    <span className="block text-xs text-ink-2">{key.environment}</span>
                  </Td>
                  <Td className="num whitespace-nowrap">{key.lastUsedAt ? dateTime(key.lastUsedAt) : "Never"}</Td>
                  <Td className="num whitespace-nowrap">
                    {stopped ? (key.state === "revoked" ? `Revoked ${date(key.revokedAt)}` : `Expired ${date(key.expiresAt)}`) : key.expiresAt ? date(key.expiresAt) : "Never"}
                  </Td>
                  <Td className="whitespace-nowrap">
                    <span className="num block">{date(key.createdAt)}</span>
                    <span className="block max-w-40 truncate text-xs text-ink-2">{key.createdBy ?? MISSING}</span>
                  </Td>
                  {!stopped && (
                    <Td>
                      <span className="flex justify-end gap-2">
                        {!rotated.has(key.id) && <RotateKey keyId={key.id} name={key.name} />}
                        <RevokeKey keyId={key.id} name={key.name} />
                      </span>
                    </Td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}
