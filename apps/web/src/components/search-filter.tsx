"use client";

import { Search } from "lucide-react";
import { useFilterParams } from "./filter-bar";

export function SearchFilter({ label, placeholder, param = "q" }: { label: string; placeholder: string; param?: string }) {
  const { params, update } = useFilterParams();
  const value = params.get(param) ?? "";
  return (
    <form
      role="search"
      className="relative w-full sm:w-64"
      onSubmit={(event) => {
        event.preventDefault();
        update({ [param]: String(new FormData(event.currentTarget).get(param)).trim() || undefined });
      }}
    >
      <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-2" />
      {/* The key puts a new address, such as after "Clear", back into the box. */}
      <input
        key={value}
        type="search"
        name={param}
        aria-label={label}
        placeholder={placeholder}
        defaultValue={value}
        maxLength={200}
        className="h-8 w-full rounded-md border border-line-strong bg-surface pr-2 pl-8 text-xs placeholder:text-ink-3 max-sm:h-10 max-sm:text-base"
      />
    </form>
  );
}
