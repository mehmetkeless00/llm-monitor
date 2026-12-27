"use client";

import { ChevronRight, CircleAlert } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { duration, MISSING } from "@/lib/format";
import { KINDS } from "@/lib/span-kind";
import { timeTicks, type WaterfallRow } from "@/lib/waterfall";

/** Deeper spans keep the indent of this level, so names stay readable. */
const MAX_INDENT = 10;
/** 500 ms, 1.5 s, 2 s: no trailing zeros on an axis. */
const tickLabel = (ms: number) => (ms === 0 ? "0" : duration(ms).replace(/\.0+ s$/, " s").replace(/(\.\d*[1-9])0+ s$/, "$1 s"));
const columns = "sm:grid sm:grid-cols-[minmax(9rem,2fr)_minmax(8rem,3fr)_4.75rem] sm:items-center sm:gap-3";

/**
 * Every span of a trace on one time scale, nested. A tree for assistive technology:
 * up and down move, right opens, left closes or goes to the parent.
 */
export function Waterfall({
  rows,
  totalMs,
  selected,
  onSelect,
  label,
}: {
  rows: WaterfallRow[];
  totalMs: number;
  selected: string | null;
  onSelect: (id: string) => void;
  label: string;
}) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const tree = useRef<HTMLDivElement>(null);

  const visible = useMemo(() => {
    const hidden = new Set<string>();
    return rows.filter((row) => {
      // Parents come first, so a hidden parent is already known.
      if (row.parentId && (closed.has(row.parentId) || hidden.has(row.parentId))) {
        hidden.add(row.id);
        return false;
      }
      return true;
    });
  }, [rows, closed]);
  // Children of a row, for aria-setsize and aria-posinset, which the flat markup cannot show.
  const position = useMemo(() => {
    const siblings = new Map<string | null, string[]>();
    for (const row of rows) {
      const ids = siblings.get(row.parentId);
      if (ids) ids.push(row.id);
      else siblings.set(row.parentId, [row.id]);
    }
    return new Map([...siblings.values()].flatMap((ids) => ids.map((id, i) => [id, { index: i + 1, size: ids.length }] as const)));
  }, [rows]);

  const active = visible.some((row) => row.id === selected) ? selected : (visible[0]?.id ?? null);
  const parents = rows.filter((row) => row.hasChildren);
  const kinds = [...new Set(rows.map((row) => KINDS[row.kind].color))].map((color) => ({
    color,
    label: [...new Set(rows.filter((row) => KINDS[row.kind].color === color).map((row) => KINDS[row.kind].label))].join(", "),
  }));
  const failed = rows.some((row) => row.status === "error");
  const ticks = timeTicks(totalMs);
  const at = (ms: number) => (totalMs > 0 ? `${Math.min(100, (ms / totalMs) * 100)}%` : "0%");

  const toggle = (id: string, open: boolean) =>
    setClosed((current) => {
      const next = new Set(current);
      if (open) next.delete(id);
      else next.add(id);
      return next;
    });
  const go = (id: string | null | undefined) => {
    if (!id) return;
    onSelect(id);
    tree.current?.querySelector<HTMLElement>(`[data-span="${CSS.escape(id)}"]`)?.focus();
  };

  const onKeyDown = (event: React.KeyboardEvent, row: WaterfallRow) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const index = visible.indexOf(row);
    const open = row.hasChildren && !closed.has(row.id);
    const actions: Record<string, () => void> = {
      ArrowDown: () => go(visible[index + 1]?.id),
      ArrowUp: () => go(visible[index - 1]?.id),
      Home: () => go(visible[0]?.id),
      End: () => go(visible.at(-1)?.id),
      ArrowRight: () => (open ? go(visible[index + 1]?.id) : row.hasChildren && toggle(row.id, true)),
      ArrowLeft: () => (open ? toggle(row.id, false) : go(row.parentId)),
      Enter: () => onSelect(row.id),
      " ": () => onSelect(row.id),
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };

  return (
    <div className="min-w-0">
      <div className="flex min-h-7 flex-wrap items-center gap-x-4 gap-y-1 px-3 pb-2 text-xs text-ink-2">
        {kinds.map((kind) => (
          <span key={kind.color} className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-2 w-3 rounded-[2px]" style={{ background: kind.color }} />
            {kind.label}
          </span>
        ))}
        {failed && (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-2 w-3 rounded-[2px] bg-danger" />
            Failed
          </span>
        )}
        {parents.length > 1 && (
          <button
            type="button"
            className="ml-auto rounded-sm underline-offset-4 hover:text-ink hover:underline"
            onClick={() => setClosed(closed.size ? new Set() : new Set(parents.map((row) => row.id)))}
          >
            {closed.size ? "Expand all" : "Collapse all"}
          </button>
        )}
      </div>

      <div aria-hidden className={cn("hidden border-b px-3 pb-1 text-2xs text-ink-2", columns)}>
        <span>Span</span>
        <span className="relative h-4">
          {ticks.map((tick) => (
            <span key={tick} className={cn("num absolute whitespace-nowrap", tick > 0 && (tick / totalMs > 0.93 ? "-translate-x-full" : "-translate-x-1/2"))} style={{ left: at(tick) }}>
              {tickLabel(tick)}
            </span>
          ))}
        </span>
        <span className="text-right">Duration</span>
      </div>

      <div ref={tree} role="tree" aria-label={label}>
        {visible.map((row) => {
          const kind = KINDS[row.kind];
          const open = row.hasChildren && !closed.has(row.id);
          const isSelected = row.id === selected;
          const failure = row.status === "error";
          const running = row.durationMs === null;
          const place = position.get(row.id)!;
          const width = running ? totalMs - row.startMs : row.durationMs!;
          return (
            <div
              key={row.id}
              role="treeitem"
              data-span={row.id}
              aria-level={row.depth + 1}
              aria-setsize={place.size}
              aria-posinset={place.index}
              aria-expanded={row.hasChildren ? open : undefined}
              aria-selected={isSelected}
              tabIndex={row.id === active ? 0 : -1}
              onClick={() => go(row.id)}
              onKeyDown={(event) => onKeyDown(event, row)}
              className={cn(
                "relative cursor-pointer px-3 py-1.5 -outline-offset-2 hover:bg-sunken sm:h-8 sm:py-0",
                columns,
                isSelected && "bg-accent-soft hover:bg-accent-soft",
              )}
            >
              {isSelected && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-accent" />}
              <span className="flex min-w-0 items-center" style={{ paddingLeft: `${Math.min(row.depth, MAX_INDENT) * 0.875}rem` }}>
                {row.hasChildren ? (
                  <span
                    aria-hidden
                    onClick={(event) => {
                      event.stopPropagation();
                      toggle(row.id, !open);
                    }}
                    className="grid size-6 shrink-0 place-items-center rounded-sm text-ink-2 hover:text-ink"
                  >
                    <ChevronRight className={cn("size-3.5", open && "rotate-90")} />
                  </span>
                ) : (
                  <span aria-hidden className="w-6 shrink-0" />
                )}
                {failure && <CircleAlert aria-hidden className="mr-1 size-3.5 shrink-0 text-danger" />}
                <span className={cn("truncate", failure && "font-medium text-danger")} title={row.name}>
                  {row.name}
                </span>
                <span className="sr-only">
                  , {kind.label}
                  {failure && ", failed"}
                  {running && ", no end recorded"}
                </span>
                {row.model && row.model !== row.name && <span className="ml-2 hidden min-w-0 shrink-[3] truncate text-xs text-ink-2 xl:inline">{row.model}</span>}
                <span className="num ml-auto shrink-0 pl-2 text-xs text-ink-2 sm:hidden">{running ? MISSING : duration(row.durationMs)}</span>
              </span>
              <span aria-hidden className="relative mt-1 block h-2.5 sm:mt-0 sm:h-full">
                {ticks.map((tick) => (
                  <span key={tick} className="absolute inset-y-0 w-px bg-line" style={{ left: at(tick) }} />
                ))}
                <span
                  className="absolute top-1/2 h-2.5 min-w-0.5 -translate-y-1/2 rounded-[2px]"
                  style={{
                    left: `min(${at(row.startMs)}, calc(100% - 2px))`,
                    width: at(width),
                    // A running span fades out: its end is not known.
                    background: running ? `linear-gradient(to right, ${kind.color}, transparent)` : failure ? "var(--danger)" : kind.color,
                  }}
                />
              </span>
              <span className="num hidden text-right text-xs text-ink-2 sm:block">{running ? MISSING : duration(row.durationMs)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
