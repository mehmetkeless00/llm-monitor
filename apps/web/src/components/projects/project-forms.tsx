"use client";

import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { ProjectDetail } from "@/server/services/projects";
import { addEnvironmentAction, archiveProjectAction, createProjectAction, removeEnvironmentAction, updateProjectAction } from "@/server/actions/projects";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { ConfirmButton } from "../ui/confirm";
import { Dialog } from "../ui/dialog";
import { TextArea, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { useAction } from "../ui/use-action";

export function CreateProject() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState({ name: "", description: "" });
  const { run, pending, message, fields, reset } = useAction();
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={(next) => {
        setOpen(next);
        reset();
      }}
      title="Create project"
      description="One project for each application. It starts with the environments production and development."
      trigger={<Button variant="primary">Create project</Button>}
    >
      <Form
        submit="Create project"
        pendingLabel="Creating…"
        pending={pending}
        fields={fields}
        message={Object.keys(fields).length ? undefined : message}
        onCancel={() => setOpen(false)}
        action={() => run(() => createProjectAction(values), { inline: true, success: "Project created", onSuccess: ({ id }) => router.push(`/projects/${id}`) })}
      >
        <TextField label="Name" value={values.name} onChange={(event) => setValues({ ...values, name: event.target.value })} error={fields.name} maxLength={100} required />
        <TextArea label="Description (optional)" value={values.description} onChange={(event) => setValues({ ...values, description: event.target.value })} error={fields.description} rows={2} maxLength={500} />
      </Form>
    </Dialog>
  );
}

const numberOrNull = (text: string) => (text.trim() === "" ? null : Number(text));

export function ProjectSettings({ project, canManage }: { project: ProjectDetail; canManage: boolean }) {
  const [values, setValues] = useState({
    name: project.name,
    description: project.description,
    capturePayloads: project.capturePayloads,
    redactionEnabled: project.redactionEnabled,
    retentionDays: project.retentionDays?.toString() ?? "",
    monthlyBudgetUsd: project.monthlyBudgetUsd?.toString() ?? "",
  });
  const { run, pending, message, fields } = useAction();
  const text = (key: "name" | "description" | "retentionDays" | "monthlyBudgetUsd") => ({
    value: values[key],
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValues({ ...values, [key]: event.target.value }),
    error: fields[key],
  });
  const flag = (key: "capturePayloads" | "redactionEnabled") => ({
    checked: values[key],
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => setValues({ ...values, [key]: event.target.checked }),
  });
  return (
    <fieldset disabled={!canManage} className="min-w-0">
      <legend className="sr-only">Project settings</legend>
      <Form
        submit="Save settings"
        pending={pending}
        disabled={!canManage}
        fields={fields}
        message={Object.keys(fields).length ? undefined : message}
        action={() =>
          run(
            () => updateProjectAction(project.id, { ...values, retentionDays: numberOrNull(values.retentionDays), monthlyBudgetUsd: numberOrNull(values.monthlyBudgetUsd) }),
            { inline: true, success: "Settings saved" },
          )
        }
      >
        <TextField label="Name" {...text("name")} maxLength={100} required />
        <TextArea label="Description (optional)" {...text("description")} rows={2} maxLength={500} />
        <Checkbox label="Keep inputs and outputs" hint="Off: only names, timing, tokens, cost, errors and metadata are stored. Applies to telemetry received from now on." {...flag("capturePayloads")} />
        <Checkbox label="Mask secrets and personal data" hint="Known patterns, such as keys, email addresses and card numbers, are masked before storage. It cannot find everything." {...flag("redactionEnabled")} />
        <TextField label="Delete traces after (days)" type="number" inputMode="numeric" min={1} max={3650} step={1} hint="Leave empty to keep traces for ever." {...text("retentionDays")} />
        <TextField label="Monthly budget (USD)" type="number" inputMode="decimal" min={0} step="any" hint="Shown in cost analytics. It does not stop any calls. Leave empty for no budget." {...text("monthlyBudgetUsd")} />
      </Form>
    </fieldset>
  );
}

export function Environments({ project, canManage }: { project: ProjectDetail; canManage: boolean }) {
  const [name, setName] = useState("");
  const { run, pending, message } = useAction();
  return (
    <div className="grid gap-4">
      <ul aria-label="Environments" className="divide-y rounded-md border">
        {project.environments.map((environment) => (
          <li key={environment.id} className="flex min-h-10 items-center justify-between gap-3 px-3">
            <span className="min-w-0 break-all">{environment.name}</span>
            {canManage && project.environments.length > 1 && (
              <ConfirmButton
                variant="ghost"
                size="icon"
                className="size-8"
                label={`Remove ${environment.name}`}
                title={`Remove ${environment.name}?`}
                description="Only an environment without traces, active API keys and alert rules can be removed."
                confirm="Remove environment"
                success="Environment removed"
                action={() => removeEnvironmentAction(project.id, environment.id)}
              >
                <Trash2 />
              </ConfirmButton>
            )}
          </li>
        ))}
      </ul>
      {canManage && (
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            run(() => addEnvironmentAction(project.id, name), { inline: true, success: "Environment added", onSuccess: () => setName("") });
          }}
        >
          <TextField label="New environment" className="flex-1" value={name} onChange={(event) => setName(event.target.value)} error={message} placeholder="staging" maxLength={40} required />
          <Button type="submit" disabled={pending} className={message ? "mb-5.5" : undefined}>
            {pending ? "Adding…" : "Add"}
          </Button>
        </form>
      )}
    </div>
  );
}

export function ArchiveProject({ project }: { project: Pick<ProjectDetail, "id" | "name" | "archivedAt"> }) {
  const archived = project.archivedAt !== null;
  return (
    <ConfirmButton
      variant={archived ? "secondary" : "remove"}
      tone={archived ? "primary" : "danger"}
      title={archived ? `Restore ${project.name}?` : `Archive ${project.name}?`}
      description={archived ? "It appears in lists again and its API keys work again." : "It disappears from every list and its API keys stop working at once. Stored traces stay until their retention ends. You can restore it later."}
      confirm={archived ? "Restore project" : "Archive project"}
      success={archived ? "Project restored" : "Project archived"}
      action={() => archiveProjectAction(project.id, !archived)}
    >
      {archived ? "Restore project" : "Archive project"}
    </ConfirmButton>
  );
}
