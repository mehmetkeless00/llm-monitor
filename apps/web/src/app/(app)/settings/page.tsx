import type { Metadata } from "next";
import { FilterBar } from "@/components/filter-bar";
import { PageHeader } from "@/components/page-header";
import { SearchFilter } from "@/components/search-filter";
import { ChangePassword, ThemeChoice } from "@/components/settings/account";
import { AddMember, MemberTable } from "@/components/settings/members";
import { AddPrice, Reprice } from "@/components/settings/prices";
import { Facts } from "@/components/ui/definition";
import { LinkTabs, OffsetPager, Pager } from "@/components/ui/nav-links";
import { EmptyState, Panel } from "@/components/ui/panel";
import { Tag } from "@/components/ui/status";
import { Table, Td, Th } from "@/components/ui/table";
import { auditAction, auditDetail } from "@/lib/audit-text";
import { count, date, dateTime, MISSING, usd } from "@/lib/format";
import { one, withParams, type SearchParams } from "@/lib/range";
import type { AuthContext } from "@/server/auth/context";
import { requireUser } from "@/server/auth/current";
import { byModel } from "@/server/services/analytics";
import { listAudit } from "@/server/services/audit";
import { listMembers } from "@/server/services/members";
import { listPrices } from "@/server/services/pricing";
import { allowed } from "../_lib/page";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, user] = await Promise.all([searchParams, requireUser()]);
  const sections = [
    { id: "account", label: "Account", show: true },
    { id: "members", label: "Members", show: allowed(user, "members") },
    { id: "prices", label: "Model prices", show: true },
    { id: "audit", label: "Audit log", show: allowed(user, "manage") },
  ].filter((section) => section.show);
  const section = sections.find(({ id }) => id === one(params, "section")) ?? sections[0]!;
  const page = Math.max(1, Math.trunc(Number(one(params, "page"))) || 1);
  return (
    <>
      <PageHeader title="Settings" description={user.orgName} />
      <div className="mb-4 border-b">
        <LinkTabs label="Settings" items={sections.map(({ id, label }) => ({ href: id === "account" ? "/settings" : `/settings?section=${id}`, label, active: id === section.id }))} />
      </div>
      {section.id === "account" && <Account user={user} />}
      {section.id === "members" && (
        <Panel title="Members" actions={!user.isDemo && <AddMember />} bodyClassName="px-0 pb-0 pt-2">
          <MemberTable members={await listMembers(user)} />
        </Panel>
      )}
      {section.id === "prices" && <Prices user={user} params={params} page={page} />}
      {section.id === "audit" && <Audit user={user} page={page} />}
    </>
  );
}

function Account({ user }: { user: AuthContext }) {
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Panel title="Your account">
        <Facts items={[["Name", user.userName], ["Email", user.userEmail], ["Role", <span key="role" className="capitalize">{user.role}</span>], ["Workspace", user.orgName]]} />
      </Panel>
      <Panel title="Theme">
        <ThemeChoice />
      </Panel>
      <Panel title="Password" description={user.isDemo ? undefined : "Changing it signs you out on other devices."}>
        {user.isDemo ? <p className="text-ink-2">The demo account has no password.</p> : <ChangePassword email={user.userEmail} />}
      </Panel>
    </div>
  );
}

const PRICES_PER_PAGE = 50;

async function Prices({ user, params, page }: { user: AuthContext; params: SearchParams; page: number }) {
  const canManage = allowed(user, "manage");
  const now = new Date();
  const [prices, recent] = await Promise.all([listPrices(user), canManage ? byModel(user, { from: new Date(now.getTime() - 90 * 86_400_000), to: now }) : []]);
  const search = one(params, "q")?.toLowerCase();
  const own = one(params, "origin");
  const shown = prices.filter((price) => (!search || `${price.provider} ${price.model}`.toLowerCase().includes(search)) && (!own || price.origin === own));
  const rows = shown.slice((page - 1) * PRICES_PER_PAGE, page * PRICES_PER_PAGE);
  const unpriced = recent.flatMap(({ provider, model, unpricedCount }) => (unpricedCount > 0 && provider && model ? [{ provider, model }] : []));
  return (
    <Panel
      title="Model prices"
      description="USD per million tokens. A call uses the price that was valid when it started. Workspace prices win over the built-in list."
      actions={
        canManage && (
          <div className="flex flex-wrap gap-2">
            <Reprice />
            <AddPrice unpriced={unpriced} />
          </div>
        )
      }
      bodyClassName="px-0 pb-0 pt-3"
    >
      <div className="px-4 pb-3">
        <FilterBar range={false} selects={[{ param: "origin", label: "Origin", all: "All prices", options: [{ value: "organization", label: "Workspace prices" }, { value: "catalog", label: "Built-in prices" }] }]}>
          <SearchFilter label="Search prices" placeholder="Provider or model" />
        </FilterBar>
        {unpriced.length > 0 && (
          <p className="mt-3 text-warn">
            Used in the last 90 days without a price: {unpriced.slice(0, 5).map(({ model }) => model).join(", ")}
            {unpriced.length > 5 && ` and ${unpriced.length - 5} more`}.
          </p>
        )}
      </div>
      {rows.length === 0 ? (
        <EmptyState title="No prices match" />
      ) : (
        <Table label="Model prices">
          <thead>
            <tr>
              <Th>Model</Th>
              <Th>Provider</Th>
              <Th numeric>Input</Th>
              <Th numeric>Cached input</Th>
              <Th numeric>Output</Th>
              <Th>Valid from</Th>
              <Th>Origin</Th>
              <Th>Source</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((price) => (
              <tr key={price.id}>
                <Td className="min-w-44 break-all">
                  {price.model}
                  {price.match === "prefix" && <span className="text-ink-2" title="Every model name that starts with this">*</span>}
                </Td>
                <Td>{price.provider}</Td>
                <Td numeric>{usd(price.inputPerMtok)}</Td>
                <Td numeric>{usd(price.cachedInputPerMtok)}</Td>
                <Td numeric>{usd(price.outputPerMtok)}</Td>
                <Td className="num whitespace-nowrap">{date(price.effectiveFrom)}</Td>
                <Td>{price.origin === "organization" ? <Tag tone="accent">Workspace</Tag> : <span className="text-ink-2">Built-in</span>}</Td>
                <Td className="max-w-56 truncate" title={price.source}>
                  {/* Only plain web addresses become links: workspace prices hold free text. */}
                  {price.source.startsWith("https://") && URL.canParse(price.source) ? (
                    <a href={price.source} target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">{new URL(price.source).hostname}</a>
                  ) : (
                    price.source
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {shown.length > PRICES_PER_PAGE && <OffsetPager label="Pages of prices" page={page} size={PRICES_PER_PAGE} total={shown.length} href={(next) => withParams("/settings", params, { page: next > 1 ? String(next) : undefined })} />}
      {prices.some((price) => price.match === "prefix") && <p className="border-t px-4 py-2.5 text-xs text-ink-2">* Applies to every model name that starts with this text. {count(prices.length)} prices in total.</p>}
    </Panel>
  );
}

const AUDIT_PER_PAGE = 50;

async function Audit({ user, page }: { user: AuthContext; page: number }) {
  const { entries, hasMore } = await listAudit(user, { limit: AUDIT_PER_PAGE, offset: (page - 1) * AUDIT_PER_PAGE });
  const href = (next: number) => `/settings?section=audit${next > 1 ? `&page=${next}` : ""}`;
  return (
    <Panel title="Audit log" description="Sign-ins, and changes to projects, keys, members, prices, prompts, alert rules and evaluation runs. Reading data is not recorded." bodyClassName="px-0 pb-0 pt-2">
      {entries.length === 0 ? (
        <EmptyState title={page > 1 ? "No older entries" : "Nothing recorded yet"} />
      ) : (
        <Table label="Audit log">
          <thead>
            <tr>
              <Th>When</Th>
              <Th>Who</Th>
              <Th>What</Th>
              <Th>Details</Th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <Td className="num whitespace-nowrap">{dateTime(entry.createdAt)}</Td>
                <Td className="max-w-52 min-w-32 truncate" title={entry.userEmail ?? undefined}>{entry.userName ?? MISSING}</Td>
                <Td className="whitespace-nowrap">{auditAction(entry.action)}</Td>
                <Td className="min-w-64 text-ink-2 [overflow-wrap:anywhere]">{auditDetail(entry.detail) || MISSING}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <Pager label="Pages of the audit log" status={`Page ${page}`} previous={page > 1 ? { href: href(page - 1), label: "Newer" } : undefined} next={hasMore ? { href: href(page + 1), label: "Older" } : undefined} />
    </Panel>
  );
}
