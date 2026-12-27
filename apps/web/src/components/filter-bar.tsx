"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState, useTransition } from "react";
import { cn } from "@/lib/cn";
import { customRange, DEFAULT_RANGE, RANGES } from "@/lib/range";
import { Button } from "./ui/button";

export type FilterOption = { value: string; label: string };
export type FilterSelect = { param: string; label: string; all: string; options: FilterOption[] };

const control = "h-8 max-w-52 rounded-md border border-line-strong bg-surface px-2 text-xs max-sm:h-10 max-sm:w-[calc(50%-0.25rem)] max-sm:text-base";

/** Parts of the address that say how to look, not what to look at. "Clear" leaves them. */
const VIEW = ["section", "sort", "dir"];
const POSITION = ["cursor", "page"];

/** Filters live in the address, so a view can be shared and the back button works. */
export function useFilterParams() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, start] = useTransition();
  const update = (changes: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    // A page position means nothing once the filter changes.
    for (const key of POSITION) next.delete(key);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    start(() => router.push(`${pathname}?${next}`, { scroll: false }));
  };
  const clear = () => {
    const kept = new URLSearchParams([...params].filter(([key]) => VIEW.includes(key)));
    start(() => router.push(kept.size ? `${pathname}?${kept}` : pathname, { scroll: false }));
  };
  return { params, update, pending, clear };
}

export function FilterBar({ selects, range = true, children }: { selects: FilterSelect[]; range?: boolean; children?: React.ReactNode }) {
  const { params, update, pending, clear } = useFilterParams();
  const address = `${params.get("from") ?? ""}/${params.get("to") ?? ""}`;
  const custom = address !== "/";
  const [picking, setPicking] = useState(custom);
  const [problem, setProblem] = useState<string>();
  // The back button changes the address without a click here.
  const [seen, setSeen] = useState(address);
  if (seen !== address) {
    setSeen(address);
    setPicking(custom);
    setProblem(undefined);
  }
  const refused = range && custom ? customRange(params.get("from") ?? undefined, params.get("to") ?? undefined) : null;
  const shown = problem ?? (refused && "problem" in refused ? `${refused.problem} Showing another period: ${(RANGES.find(({ value }) => value === params.get("range")) ?? RANGES.find(({ value }) => value === DEFAULT_RANGE)!).label.toLowerCase()}.` : undefined);
  const active = [...params.keys()].some((key) => ![...VIEW, ...POSITION].includes(key));

  return (
    <div role="group" aria-label="Filters" className={cn("flex flex-wrap items-center gap-2 transition-opacity max-sm:w-full", pending && "opacity-60")} aria-busy={pending}>
      {children}
      {range && (
        <select
          aria-label="Date range"
          className={control}
          value={picking ? "custom" : (params.get("range") ?? DEFAULT_RANGE)}
          onChange={(event) => {
            const value = event.target.value;
            setPicking(value === "custom");
            setProblem(undefined);
            if (value !== "custom") update({ range: value, from: undefined, to: undefined });
          }}
        >
          {RANGES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
          <option value="custom">Custom dates</option>
        </select>
      )}
      {range && picking && (
        <form
          key={`${params.get("from")}-${params.get("to")}`}
          className="flex flex-wrap items-center gap-2 max-sm:w-full"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const [from, to] = [String(form.get("from")), String(form.get("to"))];
            const chosen = customRange(from, to);
            if (chosen && "problem" in chosen) return setProblem(chosen.problem);
            setProblem(undefined);
            update({ from, to, range: undefined });
          }}
        >
          <input type="date" name="from" aria-label="From (UTC)" required defaultValue={params.get("from") ?? ""} className={control} />
          <input type="date" name="to" aria-label="To (UTC), included" required defaultValue={params.get("to") ?? ""} className={control} />
          <Button type="submit" size="sm">
            Apply
          </Button>
          {shown && <p role="alert" className="text-xs text-danger">{shown}</p>}
        </form>
      )}
      {selects.map((select) => {
        const value = params.get(select.param) ?? "";
        const known = !value || select.options.some((option) => option.value === value);
        return (
          <select key={select.param} aria-label={select.label} className={control} value={value} onChange={(event) => update({ [select.param]: event.target.value || undefined })}>
            <option value="">{select.all}</option>
            {/* Keep showing a filter that matches nothing, or it could not be seen or removed. */}
            {!known && <option value={value}>{value}</option>}
            {select.options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        );
      })}
      {active && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setPicking(false);
            clear();
          }}
        >
          Clear
        </Button>
      )}
    </div>
  );
}
