"use client";

import { useFilterParams } from "../filter-bar";

/** Adds a model to the side-by-side view. The choice lives in the address. */
export function CompareToggle({ id, name, chosen, max }: { id: string; name: string; chosen: string[]; max: number }) {
  const { update, pending } = useFilterParams();
  const checked = chosen.includes(id);
  const full = !checked && chosen.length >= max;
  return (
    <input
      type="checkbox"
      className="size-4 align-middle accent-accent"
      aria-label={`Compare ${name}`}
      title={full ? `Compare at most ${max} models` : undefined}
      checked={checked}
      disabled={pending || full}
      onChange={() => update({ compare: (checked ? chosen.filter((item) => item !== id) : [...chosen, id]).join(",") || undefined })}
    />
  );
}
