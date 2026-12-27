import { CircleAlert } from "lucide-react";
import type { Metadata } from "next";
import { AcknowledgeAlert, DeleteRule, RuleDialog, ToggleRule } from "@/components/alerts/rule-dialog";
import { FilterBar } from "@/components/filter-bar";
import { PageHeader } from "@/components/page-header";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Tag } from "@/components/ui/status";
import { Table, Td, Th } from "@/components/ui/table";
import { METRICS, metricValue, windowLabel } from "@/lib/alert-units";
import { count, dateTime, duration, MISSING, plural } from "@/lib/format";
import { one, type SearchParams } from "@/lib/range";
import { requireUser } from "@/server/auth/current";
import { listAlertEvents, listAlertRules, type AlertEventView, type AlertRuleView } from "@/server/services/alerts";
import { getProject } from "@/server/services/projects";
import { traceFilterOptions } from "@/server/services/traces";
import { allowed, chosenProjects, projectSelect } from "../_lib/page";

export const metadata: Metadata = { title: "Alerts" };

/** The worker checks every minute. Several missed rounds mean it is not running. */
const LATE_MS = 5 * 60_000;

function CheckState({ rules, now }: { rules: AlertRuleView[]; now: number }) {
  const enabled = rules.filter((rule) => rule.enabled);
  if (!enabled.length) return null;
  const last = Math.max(...enabled.map((rule) => rule.lastCheckedAt?.getTime() ?? 0));
  if (last && now - last <= LATE_MS) return <p className="mb-4 text-ink-2">Rules were last checked at {dateTime(new Date(last))}.</p>;
  return (
    <div className="mb-4 rounded-md bg-warn-soft px-3 py-2.5 text-warn" role="status">
      <p className="font-medium">Rules are not being checked</p>
      <p>
        {last ? `The last check was at ${dateTime(new Date(last))}. ` : "No rule has been checked since it was created or changed. "}
        Alerts need the worker process. Start it with <code className="font-mono text-xs">pnpm worker</code>.
      </p>
    </div>
  );
}

export default async function AlertsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user] = await Promise.all([searchParams, requireUser()]);
  const projectId = one(params, "project");
  const { projects } = await chosenProjects(projectId);
  const canWrite = allowed(user, "write");
  const state = one(params, "state");
  const status = state === "firing" || state === "resolved" ? state : undefined;
  const [rules, events, firing, options, details] = await Promise.all([
    listAlertRules(user, projectId),
    listAlertEvents(user, { projectId, status, limit: 100 }),
    listAlertEvents(user, { projectId, status: "firing", limit: 200 }),
    canWrite ? traceFilterOptions(user) : null,
    canWrite ? Promise.all(projects.map((project) => getProject(user, project.id))) : [],
  ]);
  const choices = details.map(({ id, name, environments }) => ({ id, name, environments: environments.map((environment) => ({ id: environment.id, name: environment.name })) }));
  const models = options?.models ?? [];
  // eslint-disable-next-line react-hooks/purity -- a server component renders once per request
  const now = Date.now();

  return (
    <>
      <PageHeader title="Alerts" description="Rules over recent model calls. Alerts are shown here; nothing is sent by email or chat." actions={canWrite && <RuleDialog projects={choices} models={models} />} />
      <CheckState rules={rules} now={now} />

      {firing.length > 0 && (
        <section aria-label="Firing now" className="mb-4 rounded-lg border border-danger/40 bg-danger-soft">
          <h2 className="flex items-center gap-2 px-4 pt-3 font-semibold text-danger">
            <CircleAlert aria-hidden className="size-4" />
            {plural(firing.length, "alert")} firing
          </h2>
          <ul className="px-4 pt-1 pb-2">
            {firing.map((event) => (
              <li key={event.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
                <div className="min-w-0">
                  <p className="font-medium break-words">{event.ruleName}</p>
                  <p className="text-ink-2">
                    {METRICS[event.metric].label} is {metricValue(event.metric, event.value)}, above {metricValue(event.metric, event.threshold)}, in {event.projectName} since {dateTime(event.triggeredAt)}
                  </p>
                </div>
                <Seen event={event} canWrite={canWrite} />
              </li>
            ))}
          </ul>
        </section>
      )}

      <Panel title="Rules" bodyClassName="px-0 pb-0 pt-2" actions={projects.length > 1 && <FilterBar range={false} selects={[projectSelect(projects)]} />}>
        {rules.length === 0 ? (
          <EmptyState title="No alert rules">{canWrite ? "Create one to be told when errors, latency, cost or tokens go above a limit." : "A member, admin or owner can create one."}</EmptyState>
        ) : (
          <Table label="Alert rules">
            <thead>
              <tr>
                <Th>Rule</Th>
                <Th>Condition</Th>
                <Th>Applies to</Th>
                <Th numeric>Last value</Th>
                <Th>State</Th>
                {canWrite && <Th><span className="sr-only">Actions</span></Th>}
              </tr>
            </thead>
            <tbody>
              {rules.map((rule) => (
                <tr key={rule.id}>
                  <Td className="max-w-60 min-w-36">
                    <span className="block truncate font-medium" title={rule.name}>{rule.name}</span>
                    <span className="block truncate text-xs text-ink-2">{rule.projectName}</span>
                  </Td>
                  <Td className="min-w-52">
                    {METRICS[rule.metric].label} above {metricValue(rule.metric, rule.threshold)}
                    <span className="block text-xs text-ink-2">
                      over {windowLabel(rule.windowMinutes)}, from {plural(rule.minSamples, "call")}
                    </span>
                  </Td>
                  <Td className="max-w-52 min-w-32">
                    <span className="block truncate" title={rule.model ?? undefined}>{rule.model ?? "All models"}</span>
                    <span className="block text-xs text-ink-2">{rule.environment ?? "All environments"}</span>
                  </Td>
                  <Td numeric>
                    {metricValue(rule.metric, rule.lastValue)}
                    {rule.lastCheckedAt && rule.lastValue === null && <span className="block text-xs text-ink-2">too few calls</span>}
                  </Td>
                  <Td className="whitespace-nowrap">{rule.firing ? <Tag tone="danger">Firing</Tag> : <span className="text-ink-2">{!rule.enabled ? "Off" : rule.lastCheckedAt ? "OK" : "Not checked yet"}</span>}</Td>
                  {canWrite && (
                    <Td>
                      <span className="flex items-center justify-end gap-2">
                        <ToggleRule rule={rule} />
                        <RuleDialog projects={choices} models={models} rule={rule} />
                        <DeleteRule rule={rule} />
                      </span>
                    </Td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>

      <Panel
        className="mt-4"
        title="History"
        description="The latest 100 alerts, with the condition as it was at the time."
        bodyClassName="px-0 pb-0 pt-2"
        actions={<FilterBar range={false} selects={[{ param: "state", label: "Alert state", all: "Any state", options: [{ value: "firing", label: "Firing" }, { value: "resolved", label: "Resolved" }] }]} />}
      >
        {events.length === 0 ? (
          <EmptyState title={status ? "No alerts in this state" : "No alerts yet"} />
        ) : (
          <Table label="Alert history">
            <thead>
              <tr>
                <Th>Alert</Th>
                <Th>State</Th>
                <Th numeric>Value</Th>
                <Th numeric>Threshold</Th>
                <Th numeric>Calls</Th>
                <Th>Started</Th>
                <Th>Lasted</Th>
                <Th>Seen by</Th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <Td className="max-w-60 min-w-36">
                    <span className="block truncate font-medium" title={event.ruleName}>{event.ruleName}</span>
                    <span className="block truncate text-xs text-ink-2">{event.projectName}</span>
                  </Td>
                  <Td>{event.status === "firing" ? <Tag tone="danger">Firing</Tag> : <span className="text-ink-2">Resolved</span>}</Td>
                  <Td numeric>{metricValue(event.metric, event.value)}<span className="block text-xs text-ink-2">{METRICS[event.metric].short}</span></Td>
                  <Td numeric>{metricValue(event.metric, event.threshold)}</Td>
                  <Td numeric>{count(event.sampleCount)}</Td>
                  <Td className="num whitespace-nowrap">{dateTime(event.triggeredAt)}</Td>
                  <Td className="num whitespace-nowrap">{event.resolvedAt ? lasted(event.resolvedAt.getTime() - event.triggeredAt.getTime()) : MISSING}</Td>
                  <Td className="whitespace-nowrap"><Seen event={event} canWrite={canWrite} /></Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}

const lasted = (ms: number) => (ms >= 86_400_000 ? plural(Number((ms / 86_400_000).toFixed(1)), "day") : ms >= 3_600_000 ? `${Number((ms / 3_600_000).toFixed(1))} h` : duration(ms));

function Seen({ event, canWrite }: { event: AlertEventView; canWrite: boolean }) {
  if (event.acknowledgedAt) return <span className="text-ink-2" title={dateTime(event.acknowledgedAt)}>{event.acknowledgedBy ?? "Someone who left"}</span>;
  return canWrite ? <AcknowledgeAlert eventId={event.id} name={event.ruleName} /> : <span className="text-ink-2">Nobody yet</span>;
}
