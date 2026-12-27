"use client";

import { Trash2 } from "lucide-react";
import { useState } from "react";
import type { EvaluatorConfig } from "@/server/db/schema";
import type { EvaluatorField, EvaluatorMeta } from "@/server/domain/evaluators/metadata";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { SelectField, TextArea, TextField } from "../ui/field";

/** Values as typed. They become numbers, lists and objects when the form is sent. */
export type DraftEvaluator = { key: string; type: string; weight: string; values: Record<string, string | boolean> };
export type ProviderChoice = { id: string; label: string; local: boolean };

let next = 0;
export function draftEvaluator(meta: EvaluatorMeta, providers: ProviderChoice[]): DraftEvaluator {
  const values = Object.fromEntries(
    meta.fields.map((field) => [field.name, field.kind === "boolean" ? Boolean(field.default) : field.kind === "provider" ? (providers[0]?.id ?? "") : String(field.default ?? "")]),
  );
  return { key: `e${next++}`, type: meta.type, weight: "1", values };
}

export type Problems = Record<string, string>;

/** Turns what was typed into the configuration, or says what is wrong with it. */
export function readEvaluators(drafts: DraftEvaluator[], metas: readonly EvaluatorMeta[]): { evaluators: EvaluatorConfig[]; problems: Problems } {
  const problems: Problems = {};
  const evaluators = drafts.map((draft, i) => {
    const params: NonNullable<EvaluatorConfig["params"]> = {};
    for (const field of metas.find((meta) => meta.type === draft.type)!.fields) {
      const value = draft.values[field.name];
      if (typeof value === "boolean") params[field.name] = value;
      else if (field.kind === "strings") params[field.name] = (value ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
      else if (!value?.trim()) {
        if (field.required) problems[`evaluators.${i}.params.${field.name}`] = `${field.label} is required.`;
      } else if (field.kind === "number") params[field.name] = Number(value);
      else if (field.kind === "json") {
        try {
          params[field.name] = JSON.parse(value);
        } catch {
          problems[`evaluators.${i}.params.${field.name}`] = "This is not valid JSON.";
        }
      } else params[field.name] = value;
    }
    return { type: draft.type, weight: Number(draft.weight), params };
  });
  return { evaluators, problems };
}

export function EvaluatorEditor({
  drafts, onChange, metas, providers, fields, max,
}: {
  drafts: DraftEvaluator[];
  onChange: (drafts: DraftEvaluator[]) => void;
  metas: readonly EvaluatorMeta[];
  providers: ProviderChoice[];
  fields: Problems;
  max: number;
}) {
  const usable = metas.filter((meta) => !meta.usesModel || providers.length > 0);
  const [type, setType] = useState<string>(usable[0]!.type);
  const patch = (index: number, change: Partial<DraftEvaluator>) => onChange(drafts.map((draft, i) => (i === index ? { ...draft, ...change } : draft)));
  return (
    <fieldset className="grid min-w-0 gap-3">
      <legend className="mb-1.5 text-sm font-medium">Evaluators</legend>
      {drafts.length === 0 && <p className="text-ink-2">Add at least one. It decides whether an answer is right.</p>}
      {drafts.map((draft, i) => {
        const meta = metas.find((candidate) => candidate.type === draft.type)!;
        const error = (name: string) => Object.entries(fields).find(([path]) => path === `evaluators.${i}.${name}` || path.startsWith(`evaluators.${i}.${name}.`))?.[1];
        return (
          <div key={draft.key} role="group" aria-label={`Evaluator ${i + 1}: ${meta.label}`} className="rounded-md border border-line-strong p-3">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <p className="font-medium">{meta.label}</p>
                <p className="text-xs text-ink-2">{meta.description}</p>
              </div>
              <Button variant="ghost" size="icon" className="size-7" aria-label={`Remove evaluator ${i + 1}, ${meta.label}`} onClick={() => onChange(drafts.filter((_, n) => n !== i))}>
                <Trash2 />
              </Button>
            </div>
            <div className="grid gap-3">
              {meta.fields.map((field) => (
                <EvaluatorInput
                  key={field.name}
                  field={field}
                  value={draft.values[field.name]!}
                  error={error(`params.${field.name}`)}
                  providers={providers}
                  onChange={(value) => patch(i, { values: { ...draft.values, [field.name]: value } })}
                />
              ))}
              {error("params") && !meta.fields.some((field) => error(`params.${field.name}`)) && <p className="text-xs text-danger">{error("params")}</p>}
              {drafts.length > 1 && (
                <TextField label="Weight" type="number" min={0} max={100} step="any" className="max-w-40" value={draft.weight} onChange={(event) => patch(i, { weight: event.target.value })} error={error("weight")} hint="Share in the item's score." />
              )}
            </div>
          </div>
        );
      })}
      {fields.evaluators && <p role="alert" className="text-xs text-danger">{fields.evaluators}</p>}
      {drafts.length < max && (
        <div className="flex items-end gap-2">
          <SelectField label="Add an evaluator" className="min-w-0 flex-1 sm:max-w-64" value={type} onChange={(event) => setType(event.target.value)}>
            {metas.map((meta) => (
              <option key={meta.type} value={meta.type} disabled={!usable.includes(meta)}>
                {meta.label}
                {!usable.includes(meta) && " (no provider set up)"}
              </option>
            ))}
          </SelectField>
          <Button onClick={() => onChange([...drafts, draftEvaluator(metas.find((meta) => meta.type === type)!, providers)])}>Add</Button>
        </div>
      )}
    </fieldset>
  );
}

function EvaluatorInput({ field, value, error, providers, onChange }: { field: EvaluatorField; value: string | boolean; error?: string; providers: ProviderChoice[]; onChange: (value: string | boolean) => void }) {
  const label = field.required || field.kind === "boolean" ? field.label : `${field.label} (optional)`;
  if (typeof value === "boolean") return <Checkbox label={field.label} hint={field.help} checked={value} onChange={(event) => onChange(event.target.checked)} />;
  const common = { value, error, onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onChange(event.target.value) };
  switch (field.kind) {
    case "select":
      return (
        <SelectField label={field.label} hint={field.help} {...common}>
          {field.options?.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </SelectField>
      );
    case "provider":
      return (
        <SelectField label={field.label} hint={field.help} {...common}>
          {providers.map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.label}
            </option>
          ))}
        </SelectField>
      );
    case "strings":
      return <TextArea label={label} rows={3} hint={`One per line. ${field.help ?? ""}`} {...common} />;
    case "textarea":
    case "json":
      return <TextArea label={label} rows={field.kind === "json" ? 7 : 4} mono={field.kind === "json" || field.name === "expression"} hint={field.help} maxLength={field.maxLength} spellCheck={field.kind === "textarea" && field.name !== "expression"} {...common} />;
    case "number":
      return <TextField label={label} type="number" step="any" min={field.min} max={field.max} className="max-w-48" hint={field.help} {...common} />;
    default:
      return <TextField label={label} hint={field.help} maxLength={field.maxLength} autoComplete="off" spellCheck={false} {...common} />;
  }
}
