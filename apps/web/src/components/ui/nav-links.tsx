import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { buttonStyles } from "./button";
import { Th } from "./table";

/** Views of one page. They are links, so each view has an address. */
export function LinkTabs({ label, items }: { label: string; items: { href: string; label: string; active: boolean; count?: string }[] }) {
  return (
    <nav aria-label={label} className="flex max-w-full gap-5 overflow-x-auto">
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          scroll={false}
          aria-current={item.active ? "page" : undefined}
          className={cn("flex h-9 shrink-0 items-center gap-1.5 border-b-2 border-transparent text-ink-2 -outline-offset-2 hover:text-ink", item.active && "border-accent font-medium text-ink")}
        >
          {item.label}
          {item.count !== undefined && <span className="num text-xs text-ink-2">{item.count}</span>}
        </Link>
      ))}
    </nav>
  );
}

export function SortTh({ label, href, direction, numeric, title }: { label: string; href: string; direction: "asc" | "desc" | null; numeric?: boolean; title?: string }) {
  const Icon = direction === "asc" ? ArrowUp : direction === "desc" ? ArrowDown : ArrowUpDown;
  return (
    <Th numeric={numeric} aria-sort={direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none"}>
      <Link href={href} scroll={false} title={title} className={cn("group inline-flex items-center gap-1 rounded-sm hover:text-ink", direction && "text-ink")}>
        {label}
        <Icon aria-hidden className={cn("size-3", !direction && "opacity-0 group-hover:opacity-60 group-focus-visible:opacity-60")} />
      </Link>
    </Th>
  );
}

/** Next and previous as links, so back and forward in the browser work too. */
export function Pager({ label, status, previous, next }: { label: string; status: string; previous?: { href: string; label: string }; next?: { href: string; label: string } }) {
  if (!previous && !next) return null;
  return (
    <nav aria-label={label} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <p className="num text-xs text-ink-2">{status}</p>
      <div className="flex gap-2">
        {previous && (
          <Link href={previous.href} className={buttonStyles({ size: "sm" })}>
            {previous.label}
          </Link>
        )}
        {next && (
          <Link href={next.href} className={buttonStyles({ size: "sm" })}>
            {next.label}
          </Link>
        )}
      </div>
    </nav>
  );
}

/** Pages of `size` for lists that are read by offset. */
export function OffsetPager({ label, page, size, total, href }: { label: string; page: number; size: number; total: number; href: (page: number) => string }) {
  const first = (page - 1) * size + 1;
  return (
    <Pager
      label={label}
      status={`${first} to ${Math.min(page * size, total)} of ${total}`}
      previous={page > 1 ? { href: href(page - 1), label: "Previous" } : undefined}
      next={page * size < total ? { href: href(page + 1), label: "Next" } : undefined}
    />
  );
}
