"use client";

import { useState } from "react";
import type { AlertMetric, AlertRuleView } from "@/server/services/alerts";
import { createAlertRuleAction, deleteAlertRuleAction, acknowledgeAlertAction, updateAlertRuleAction } from "@/server/actions/alerts";
import { fromStored, METRICS, toStored, windowLabel, WINDOWS } from "@/lib/alert-units";
import { Button } from "../ui/button";
import { ConfirmButton } from "../ui/confirm";
import { Dialog } from "../ui/dialog";
import { Field, inputStyles, SelectField, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { useAction } from "../ui/use-action";

export type AlertProject = { id: string; name: string; environments: { id: string; name: string }[] };

const unitFor = (metric: AlertMetric, stored?: number) => {
  const units = METRICS[metric].units;
  // 250 ms reads better in ms, 8000 ms in seconds.
  return (metric === "latency_p95" && stored !== undefined && stored < 1000 ? units[1] : units[0])!;
};

export function RuleDialog({ projects, models, rule }: { projects: AlertProject[]; models: string[]; rule?: AlertRuleView }) {
  const [open, setOpen] = useState(false);
  const { run, pending, message, fields, reset } = useAction();
  const initial = () => {
    const metric = rule?.metric ?? "error_rate";
    const unit = unitFor(metric, rule?.threshold);
    return {
      projectId: rule?.projectId ?? projects[0]?.id ?? "",
      name: rule?.name ?? "",
      metric,
      unit: unit.value,
      threshold: rule ? String(fromStored(rule.threshold, unit.factor)) : "",
      windowMinutes: rule?.windowMinutes ?? 60,
      minSamples: String(rule?.minSamples ?? 10),
      environmentId: rule?.environmentId ?? "",
      model: rule?.model ?? "",
    };
  };
  const [values, setValues] = useState(initial);
  const set = (changes: Partial<typeof values>) => setValues({ ...values, ...changes });
  const metric = METRICS[values.metric];
  const unit = metric.units.find((candidate) => candidate.value === values.unit) ?? metric.units[0]!;
  const environments = projects.find((project) => project.id === values.projectId)?.environments ?? [];
  const windows = WINDOWS.some(([minutes]) => minutes === values.windowMinutes) ? WINDOWS : ([...WINDOWS, [values.windowMinutes, windowLabel(values.windowMinutes)]] as const);

  const input = () => ({
    name: values.name,
    metric: values.metric,
    threshold: values.threshold.trim() === "" ? Number.NaN : toStored(Number(values.threshold), unit.factor),
    windowMinutes: values.windowMinutes,
    minSamples: Number(values.minSamples),
    environmentId: values.environmentId || null,
    model: values.model.trim() || null,
  });
  const thresholdError = fields.threshold && values.threshold.trim() === "" ? "Enter a threshold." : fields.threshold && values.metric === "error_rate" ? "Enter a value from 0 to below 100." : fields.threshold;

  return (
    <Dialog
      open={open}
      guard
      onOpenChange={(next) => {
        setOpen(next);
        reset();
        if (next) setValues(initial());
      }}
      title={rule ? `Edit ${rule.name}` : "Create alert rule"}
      description={rule ? "Changing the condition closes an alert that is firing now." : "The worker checks each rule about once a minute."}
      trigger={
        rule ? (
          <Button size="sm" aria-label={`Edit ${rule.name}`}>
            Edit
          </Button>
        ) : (
          <Button variant="primary" disabled={!projects.length}>
            Create alert rule
          </Button>
        )
      }
    >
      <Form
        submit={rule ? "Save rule" : "Create rule"}
        pending={pending}
        fields={fields}
        message={Object.keys(fields).length ? undefined : message}
        onCancel={() => setOpen(false)}
        action={() =>
          run(() => (rule ? updateAlertRuleAction(rule.id, input()) : createAlertRuleAction(values.projectId, input())), {
            inline: true,
            success: rule ? "Rule saved" : "Rule created",
            onSuccess: () => setOpen(false),
          })
        }
      >
        <TextField label="Name" value={values.name} onChange={(event) => set({ name: event.target.value })} error={fields.name} maxLength={100} required />
        {!rule && (
          <SelectField label="Project" value={values.projectId} onChange={(event) => set({ projectId: event.target.value, environmentId: "" })}>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </SelectField>
        )}
        <SelectField
          label="Metric"
          value={values.metric}
          hint={metric.help}
          onChange={(event) => {
            const next = event.target.value as AlertMetric;
            set({ metric: next, unit: METRICS[next].units[0]!.value, threshold: "" });
          }}
        >
          {Object.entries(METRICS).map(([value, { label }]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectField>
        <Field label="Alert when above" error={thresholdError}>
          {(control) => (
            <div className="flex items-center gap-2">
              <input {...control} type="number" inputMode="decimal" min={0} step="any" required value={values.threshold} onChange={(event) => set({ threshold: event.target.value })} className={inputStyles} />
              {metric.units.length > 1 ? (
                <select aria-label="Unit" value={values.unit} onChange={(event) => set({ unit: event.target.value })} className={`${inputStyles} w-36 shrink-0`}>
                  {metric.units.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="shrink-0 text-ink-2">{unit.label}</span>
              )}
            </div>
          )}
        </Field>
        <SelectField label="Over the last" value={values.windowMinutes} onChange={(event) => set({ windowMinutes: Number(event.target.value) })} error={fields.windowMinutes}>
          {windows.map(([minutes, label]) => (
            <option key={minutes} value={minutes}>
              {label}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Only with at least this many calls"
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          value={values.minSamples}
          onChange={(event) => set({ minSamples: event.target.value })}
          error={fields.minSamples && "Enter a whole number from 1 to 1,000,000."}
          hint="Keeps one bad call in a quiet hour from raising an alert."
          required
        />
        <SelectField label="Environment" value={values.environmentId} onChange={(event) => set({ environmentId: event.target.value })}>
          <option value="">All environments</option>
          {environments.map((environment) => (
            <option key={environment.id} value={environment.id}>
              {environment.name}
            </option>
          ))}
        </SelectField>
        <TextField label="Model (optional)" value={values.model} onChange={(event) => set({ model: event.target.value })} error={fields.model} list="alert-models" hint="Leave empty for all models." maxLength={200} />
        <datalist id="alert-models">
          {models.map((model) => (
            <option key={model} value={model} />
          ))}
        </datalist>
      </Form>
    </Dialog>
  );
}

export function ToggleRule({ rule }: { rule: Pick<AlertRuleView, "id" | "name" | "enabled"> }) {
  const { run, pending } = useAction();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={rule.enabled}
      aria-label={`${rule.name} is on`}
      disabled={pending}
      onClick={() => run(() => updateAlertRuleAction(rule.id, { enabled: !rule.enabled }), { success: rule.enabled ? "Rule turned off" : "Rule turned on" })}
      className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full bg-line-strong transition-colors before:absolute before:-inset-2 disabled:opacity-60 aria-checked:bg-accent"
    >
      <span aria-hidden className={`size-4 rounded-full bg-surface transition-transform ${rule.enabled ? "translate-x-4.5" : "translate-x-0.5"}`} />
    </button>
  );
}

export function DeleteRule({ rule }: { rule: Pick<AlertRuleView, "id" | "name"> }) {
  return (
    <ConfirmButton
      size="sm"
      variant="remove"
      label={`Delete ${rule.name}`}
      title={`Delete ${rule.name}?`}
      description="This also deletes the history of its alerts. Turn the rule off instead to keep the history."
      confirm="Delete rule"
      success="Rule deleted"
      action={() => deleteAlertRuleAction(rule.id)}
    >
      Delete
    </ConfirmButton>
  );
}

export function AcknowledgeAlert({ eventId, name }: { eventId: string; name: string }) {
  const { run, pending } = useAction();
  return (
    <Button size="sm" disabled={pending} aria-label={`Acknowledge ${name}`} onClick={() => run(() => acknowledgeAlertAction(eventId), { success: "Alert acknowledged" })}>
      {pending ? "Saving…" : "Acknowledge"}
    </Button>
  );
}
