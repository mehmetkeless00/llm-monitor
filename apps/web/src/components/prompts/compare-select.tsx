"use client";

import { useFilterParams } from "../filter-bar";
import { SelectField } from "../ui/field";
import { mayLeave } from "../ui/unsaved";

export function CompareSelect({ versions, current }: { versions: number[]; current: number }) {
  const { params, update } = useFilterParams();
  return (
    <SelectField label="Compare with" className="flex items-center gap-2 [&_select]:h-8 [&_select]:w-36" value={params.get("against") ?? ""} onChange={(event) => mayLeave() && update({ against: event.target.value || undefined })}>
      <option value="">Nothing</option>
      {versions.filter((version) => version !== current).map((version) => (
        <option key={version} value={version}>
          Version {version}
        </option>
      ))}
    </SelectField>
  );
}
