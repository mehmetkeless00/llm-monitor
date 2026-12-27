"use client";

import { useState } from "react";
import { createApiKeyAction, revokeApiKeyAction, rotateApiKeyAction } from "@/server/actions/api-keys";
import { Button } from "../ui/button";
import { ConfirmButton } from "../ui/confirm";
import { CopyButton } from "../ui/copy-button";
import { Dialog } from "../ui/dialog";
import { SelectField, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { useAction } from "../ui/use-action";

type ProjectOption = { id: string; name: string; environments: { id: string; name: string }[] };

function Reveal({ secret, onClose }: { secret: string; onClose: () => void }) {
  return (
    <div className="grid gap-4">
      <div className="rounded-md border bg-sunken p-3">
        <label htmlFor="new-api-key" className="text-xs text-ink-2">
          API key
        </label>
        <input
          id="new-api-key"
          readOnly
          autoFocus
          value={secret}
          onFocus={(event) => event.target.select()}
          className="mt-1 w-full rounded-sm bg-transparent font-mono text-xs"
          data-testid="api-key-secret"
        />
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <CopyButton text={secret} label="Copy key" showLabel className="h-9 px-3.5 text-sm" />
        <Button variant="primary" onClick={onClose}>
          I have stored the key
        </Button>
      </div>
    </div>
  );
}
const REVEAL = { title: "Store this key now", description: "It is shown only once. The server keeps just a hash of it, so nobody can read it again." };

const LIFETIMES = [["", "Never"], ["30", "In 30 days"], ["90", "In 90 days"], ["365", "In 1 year"]] as const;

export function CreateKey({ projects, projectId }: { projects: ProjectOption[]; projectId?: string }) {
  const start = projects.find((project) => project.id === projectId) ?? projects[0];
  const initial = { projectId: start?.id ?? "", environmentId: start?.environments[0]?.id ?? "", name: "", days: "" };
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState(initial);
  const [secret, setSecret] = useState<string>();
  const { run, pending, message, fields, reset } = useAction();
  const project = projects.find((candidate) => candidate.id === values.projectId);
  const close = (next: boolean) => {
    setOpen(next);
    reset();
    setSecret(undefined);
    if (next) setValues(initial);
  };
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={close}
      title={secret ? REVEAL.title : "Create API key"}
      description={secret ? REVEAL.description : "Everything sent with the key is stored in one project and one environment."}
      trigger={
        <Button variant="primary" disabled={!projects.length}>
          Create API key
        </Button>
      }
    >
      {secret ? (
        <Reveal secret={secret} onClose={() => close(false)} />
      ) : (
        <Form
          submit="Create API key"
          pendingLabel="Creating…"
          pending={pending}
          fields={fields}
          message={Object.keys(fields).length ? undefined : message}
          onCancel={() => close(false)}
          action={() =>
            run(
              () =>
                createApiKeyAction({
                  projectId: values.projectId,
                  environmentId: values.environmentId,
                  name: values.name,
                  expiresAt: values.days ? new Date(Date.now() + Number(values.days) * 86_400_000) : null,
                }),
              { inline: true, onSuccess: ({ key }) => setSecret(key) },
            )
          }
        >
          <TextField label="Name" value={values.name} onChange={(event) => setValues({ ...values, name: event.target.value })} error={fields.name} hint="What uses it, for example “checkout service”." maxLength={100} required />
          <SelectField
            label="Project"
            value={values.projectId}
            onChange={(event) => {
              const next = projects.find((candidate) => candidate.id === event.target.value);
              setValues({ ...values, projectId: event.target.value, environmentId: next?.environments[0]?.id ?? "" });
            }}
          >
            {projects.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </SelectField>
          <SelectField label="Environment" value={values.environmentId} onChange={(event) => setValues({ ...values, environmentId: event.target.value })}>
            {project?.environments.map((environment) => (
              <option key={environment.id} value={environment.id}>
                {environment.name}
              </option>
            ))}
          </SelectField>
          <SelectField label="Expires" value={values.days} onChange={(event) => setValues({ ...values, days: event.target.value })} error={fields.expiresAt}>
            {LIFETIMES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectField>
        </Form>
      )}
    </Dialog>
  );
}

export function RotateKey({ keyId, name }: { keyId: string; name: string }) {
  const [open, setOpen] = useState(false);
  const [grace, setGrace] = useState("1");
  const [secret, setSecret] = useState<string>();
  const { run, pending, message, reset, refresh } = useAction();
  const close = (next: boolean) => {
    setOpen(next);
    reset();
    setSecret(undefined);
    // Not earlier: the new list has no place for this button, and the key would vanish with it.
    if (secret) refresh();
  };
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={close}
      title={secret ? REVEAL.title : `Rotate ${name}`}
      description={secret ? REVEAL.description : "Creates a new key for the same project and environment, and lets the old one run out."}
      trigger={
        <Button size="sm" aria-label={`Rotate ${name}`}>
          Rotate
        </Button>
      }
    >
      {secret ? (
        <Reveal secret={secret} onClose={() => close(false)} />
      ) : (
        <Form
          submit="Rotate key"
          pendingLabel="Rotating…"
          pending={pending}
          fields={{}}
          message={message}
          onCancel={() => close(false)}
          action={() => run(() => rotateApiKeyAction(keyId, Number(grace)), { inline: true, refresh: false, onSuccess: ({ key }) => setSecret(key) })}
        >
          <SelectField label="The old key stops" value={grace} onChange={(event) => setGrace(event.target.value)} hint="Replace it everywhere before then.">
            <option value="0">Immediately</option>
            <option value="1">In 1 day</option>
            <option value="3">In 3 days</option>
            <option value="7">In 7 days</option>
          </SelectField>
        </Form>
      )}
    </Dialog>
  );
}

export function RevokeKey({ keyId, name }: { keyId: string; name: string }) {
  return (
    <ConfirmButton
      size="sm"
      variant="remove"
      label={`Revoke ${name}`}
      title={`Revoke ${name}?`}
      description="Programs that use this key can no longer send telemetry, starting now. This cannot be undone."
      confirm="Revoke key"
      success="Key revoked"
      action={() => revokeApiKeyAction(keyId)}
    >
      Revoke
    </ConfirmButton>
  );
}
