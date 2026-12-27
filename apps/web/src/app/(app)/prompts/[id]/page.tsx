import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { CompareSelect } from "@/components/prompts/compare-select";
import { DiffView } from "@/components/prompts/diff-view";
import { EditPromptDetails, VersionPanel } from "@/components/prompts/prompt-forms";
import { CodeTabs } from "@/components/ui/code";
import { Panel } from "@/components/ui/panel";
import { Tag } from "@/components/ui/status";
import { Table, Td, Th } from "@/components/ui/table";
import { cn } from "@/lib/cn";
import { count, dateTime, duration, MISSING, percent, plural, usd } from "@/lib/format";
import { one, withParams, type SearchParams } from "@/lib/range";
import { promptSnippets } from "@/lib/snippets";
import { requireUser } from "@/server/auth/current";
import { diffLines } from "@/server/domain/diff";
import { promptText } from "@/server/domain/prompt";
import { getProject } from "@/server/services/projects";
import { getPrompt, promptUsage, type PromptStatus, versionMessages } from "@/server/services/prompts";
import { allowed, orNotFound } from "../../_lib/page";

export const metadata: Metadata = { title: "Prompt" };

const STATUS: Record<PromptStatus, React.ReactNode> = {
  published: <Tag tone="accent">Published</Tag>,
  draft: <Tag>Draft</Tag>,
  archived: <span className="text-xs text-ink-2">Archived</span>,
};

export default async function PromptPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const [{ id }, query, user] = await Promise.all([params, searchParams, requireUser()]);
  const [{ prompt, versions }, usage] = await orNotFound(Promise.all([getPrompt(user, id), promptUsage(user, id)]));
  const project = await orNotFound(getProject(user, prompt.projectId));
  const published = versions.find((version) => version.status === "published");
  const current = versions.find((version) => version.version === Number(one(query, "v"))) ?? published ?? versions[0]!;
  const other = versions.find((version) => version.version === Number(one(query, "against")) && version !== current);
  // Always from the older to the newer one, whichever was opened first.
  const [older, newer] = other && (other.version < current.version ? [other, current] : [current, other]) || [];
  const texts = await orNotFound(versionMessages(user, id, other ? [current.id, other.id] : [current.id]));
  const messages = (version: { id: string }) => texts.get(version.id) ?? [];
  const diff = older && newer ? diffLines(promptText(messages(older)), promptText(messages(newer))) : null;
  const changed = diff?.filter((line) => line.kind !== "same") ?? [];
  const canWrite = allowed(user, "write");

  return (
    <>
      <PageHeader
        title={<span className="break-words">{prompt.name}</span>}
        description={
          <>
            {prompt.description && <span className="block break-words">{prompt.description}</span>}
            <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <code className="mr-1.5 font-mono text-xs">{prompt.slug}</code>
              <span className="mr-1.5">{project.name}</span>
              {prompt.tags.map((tag) => (
                <Tag key={tag}>{tag}</Tag>
              ))}
            </span>
          </>
        }
        actions={canWrite && <EditPromptDetails prompt={{ id: prompt.id, name: prompt.name, description: prompt.description, tags: prompt.tags }} />}
      />

      <div className="grid items-start gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
        <Panel title="Versions" bodyClassName="px-0 pb-1 pt-2">
          <ul className="max-h-[32rem] overflow-y-auto">
            {versions.map((version) => (
              <li key={version.id}>
                <Link
                  href={withParams(`/prompts/${prompt.id}`, query, { v: String(version.version), against: undefined })}
                  scroll={false}
                  aria-current={version === current ? "true" : undefined}
                  className={cn("block border-l-2 border-transparent px-4 py-2 -outline-offset-2 hover:bg-sunken", version === current && "border-accent bg-accent-soft hover:bg-accent-soft")}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-medium">Version {version.version}</span>
                    {STATUS[version.status]}
                  </span>
                  {version.note && <span className="block truncate text-xs text-ink-2" title={version.note}>{version.note}</span>}
                </Link>
              </li>
            ))}
          </ul>
        </Panel>

        <div className="grid min-w-0 gap-4">
          <Panel
            title={other ? `Version ${older!.version} compared with version ${newer!.version}` : `Version ${current.version}`}
            description={other ? (changed.length ? `${plural(changed.filter((line) => line.kind === "added").length, "line")} added, ${plural(changed.filter((line) => line.kind === "removed").length, "line")} removed` : "The text is the same.") : `Created ${dateTime(current.createdAt)}${current.publishedAt ? `, published ${dateTime(current.publishedAt)}` : ""}`}
            actions={versions.length > 1 && <CompareSelect versions={versions.map((version) => version.version)} current={current.version} />}
          >
            {diff ? (
              <DiffView lines={diff} label="Changed lines" />
            ) : (
              <>
                <VersionPanel key={current.id} promptId={prompt.id} version={{ id: current.id, version: current.version, status: current.status, messages: messages(current), note: current.note }} published={published?.version ?? null} canWrite={canWrite} />
                <p className="mt-4 text-xs text-ink-2">
                  {current.variables.length ? (
                    <>
                      Variables: <span className="font-mono">{current.variables.join(", ")}</span>
                    </>
                  ) : (
                    "This version has no variables."
                  )}
                </p>
              </>
            )}
          </Panel>

          <Panel title="Usage by version" description="Model calls that were sent with the version id." bodyClassName="px-0 pb-0 pt-2">
            <Table label="Usage by version">
              <thead>
                <tr>
                  <Th>Version</Th>
                  <Th numeric>Calls</Th>
                  <Th numeric>Error rate</Th>
                  <Th numeric>Average latency</Th>
                  <Th numeric>Cost</Th>
                  <Th>Last used</Th>
                </tr>
              </thead>
              <tbody>
                {usage.map((row) => (
                  <tr key={row.versionId}>
                    <Td className="whitespace-nowrap">Version {row.version}</Td>
                    <Td numeric>
                      {row.calls > 0 ? (
                        <Link href={`/traces?range=90d&prompt=${row.versionId}`} aria-label={`${count(row.calls)} calls of version ${row.version}, show traces`} className="text-accent underline underline-offset-4">
                          {count(row.calls)}
                        </Link>
                      ) : (
                        count(row.calls)
                      )}
                    </Td>
                    <Td numeric>{percent(row.errorRate)}</Td>
                    <Td numeric>{duration(row.avgLatencyMs)}</Td>
                    <Td numeric>
                      {usd(row.costUsd)}
                      {row.unpricedCalls > 0 && <span className="block text-xs text-warn">{count(row.unpricedCalls)} unpriced</span>}
                    </Td>
                    <Td className="num whitespace-nowrap">{row.lastUsedAt ? dateTime(row.lastUsedAt) : MISSING}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Panel>

          <Panel title="Use it in your application" description={published ? `Without a version number, applications get the published one: version ${published.version}.` : "Publish a version first. Until then the SDKs get nothing for this slug."}>
            <CodeTabs label="Load this prompt" snippets={promptSnippets(prompt.slug, (published ?? current).variables)} />
          </Panel>
        </div>
      </div>
    </>
  );
}
