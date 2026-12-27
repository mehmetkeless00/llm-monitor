"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { PromptMessage } from "@/server/db/schema";
import { archiveVersionAction, publishVersionAction, updatePromptAction } from "@/server/actions/prompts";
import { sendLargeForm } from "@/lib/upload";
import { Button } from "../ui/button";
import { ConfirmButton } from "../ui/confirm";
import { Dialog } from "../ui/dialog";
import { SelectField, TextArea, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { useAction } from "../ui/use-action";
import { useUnsavedWarning } from "../ui/unsaved";
import { editable, MessagesEditor, plainMessages, PromptMessages } from "./messages";

const tagList = (text: string) => text.split(",").map((tag) => tag.trim()).filter(Boolean);
const tagError = (fields: Record<string, string>) => Object.entries(fields).find(([path]) => path.startsWith("tags"))?.[1];
const sameMessages = (a: PromptMessage[], b: PromptMessage[]) => a.length === b.length && a.every((message, i) => message.role === b[i]!.role && message.content === b[i]!.content);
/** Errors that no field on the form shows. */
const rest = (message: string | undefined, fields: Record<string, string>) => (Object.keys(fields).length ? undefined : message);

export function NewPrompt({ projects, projectId }: { projects: { id: string; name: string }[]; projectId?: string }) {
  const router = useRouter();
  const [values, setValues] = useState({ projectId: projectId ?? projects[0]?.id ?? "", name: "", slug: "", description: "", tags: "" });
  const [messages, setMessages] = useState(() => editable([{ role: "system", content: "" }, { role: "user", content: "" }]));
  const { run, pending, message, fields } = useAction();
  useUnsavedWarning(Boolean(values.name || values.slug || values.description || values.tags || messages.some(({ content }) => content)));
  const bind = (key: "name" | "slug" | "description" | "tags") => ({
    value: values[key], onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValues({ ...values, [key]: event.target.value }),
  });
  return (
    <Form
      submit="Create prompt"
      pendingLabel="Creating…"
      pending={pending}
      fields={fields}
      message={rest(message, fields)}
      action={() =>
        run(
          () =>
            sendLargeForm("prompt-create", values.projectId, {
              name: values.name, slug: values.slug.trim() || undefined, description: values.description, tags: tagList(values.tags), messages: plainMessages(messages),
            }),
          { inline: true, success: "Prompt created as a draft", onSuccess: ({ id }) => router.push(`/prompts/${id}`) },
        )
      }
    >
      <SelectField label="Project" value={values.projectId} onChange={(event) => setValues({ ...values, projectId: event.target.value })}>
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </SelectField>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Name" {...bind("name")} error={fields.name} maxLength={100} required />
        <TextField label="Slug (optional)" {...bind("slug")} error={fields.slug} hint="The SDKs use it. Made from the name when empty. It cannot be changed later." maxLength={60} />
      </div>
      <TextArea label="Description (optional)" rows={2} {...bind("description")} error={fields.description} maxLength={2000} />
      <TextField label="Tags (optional)" {...bind("tags")} error={tagError(fields)} hint="Separated by commas." />
      <MessagesEditor messages={messages} onChange={setMessages} fields={fields} />
    </Form>
  );
}

export function EditPromptDetails({ prompt }: { prompt: { id: string; name: string; description: string; tags: string[] } }) {
  const initial = { name: prompt.name, description: prompt.description, tags: prompt.tags.join(", ") };
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState(initial);
  const { run, pending, message, fields, reset } = useAction();
  const bind = (key: keyof typeof initial) => ({
    value: values[key], onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValues({ ...values, [key]: event.target.value }),
  });
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={(next) => {
        setOpen(next);
        reset();
        if (next) setValues(initial);
      }}
      title="Edit details"
      trigger={<Button>Edit details</Button>}
    >
      <Form
        submit="Save details"
        pending={pending}
        fields={fields}
        message={rest(message, fields)}
        onCancel={() => setOpen(false)}
        action={() =>
          run(() => updatePromptAction(prompt.id, { name: values.name, description: values.description, tags: tagList(values.tags) }), {
            inline: true, success: "Details saved", onSuccess: () => setOpen(false),
          })
        }
      >
        <TextField label="Name" {...bind("name")} error={fields.name} maxLength={100} required />
        <TextArea label="Description (optional)" rows={3} {...bind("description")} error={fields.description} maxLength={2000} />
        <TextField label="Tags (optional)" {...bind("tags")} error={tagError(fields)} hint="Separated by commas." />
      </Form>
    </Dialog>
  );
}

type Version = { id: string; version: number; status: "draft" | "published" | "archived"; messages: PromptMessage[]; note: string };

/** One version: read it, edit it while it is a draft, or start the next version from it. */
export function VersionPanel({ promptId, version, published, canWrite }: { promptId: string; version: Version; published: number | null; canWrite: boolean }) {
  const router = useRouter();
  const [mode, setMode] = useState<"read" | "edit" | "new">("read");
  const [messages, setMessages] = useState(() => editable(version.messages));
  const [note, setNote] = useState("");
  const { run, pending, message, fields, reset } = useAction();
  const unchanged = sameMessages(messages, version.messages) && note === (mode === "edit" ? version.note : "");
  useUnsavedWarning(mode !== "read" && !unchanged);

  const begin = (next: "edit" | "new") => {
    setMessages(editable(version.messages));
    setNote(next === "edit" ? version.note : "");
    reset();
    setMode(next);
  };
  if (mode !== "read") {
    const input = { messages: plainMessages(messages), note };
    return (
      <Form
        submit={mode === "edit" ? "Save draft" : "Create draft"}
        pending={pending}
        fields={fields}
        message={rest(message, fields)}
        onCancel={() => setMode("read")}
        action={() =>
          run(() => (mode === "edit" ? sendLargeForm("prompt-draft-update", version.id, input) : sendLargeForm("prompt-version-create", promptId, input)), {
            inline: true,
            success: mode === "edit" ? "Draft saved" : "New draft created",
            onSuccess: (saved) => {
              setMode("read");
              if (mode === "new") router.push(`/prompts/${promptId}?v=${saved.version}`);
            },
          })
        }
      >
        <p className="font-medium">{mode === "edit" ? `Editing version ${version.version}` : `New version, starting from version ${version.version}`}</p>
        <MessagesEditor messages={messages} onChange={setMessages} fields={fields} />
        <TextField label="What changed" value={note} onChange={(event) => setNote(event.target.value)} error={fields.note} hint="A short note for the version list." maxLength={500} />
      </Form>
    );
  }
  return (
    <div className="grid gap-4">
      <PromptMessages messages={version.messages} />
      {canWrite && (
        <div className="flex flex-wrap gap-2">
          {version.status !== "published" && (
            <ConfirmButton
              variant="primary"
              tone="primary"
              title={`Publish version ${version.version}?`}
              description={published ? `Applications that load this prompt get version ${version.version} instead of version ${published}, usually within a minute.` : "Applications that load this prompt get this version."}
              confirm="Publish version"
              success={`Version ${version.version} published`}
              action={() => publishVersionAction(version.id)}
            >
              Publish
            </ConfirmButton>
          )}
          {version.status === "draft" && <Button onClick={() => begin("edit")}>Edit draft</Button>}
          <Button onClick={() => begin("new")}>New version from this</Button>
          {version.status !== "archived" && (
            <ConfirmButton
              variant="remove"
              title={`Archive version ${version.version}?`}
              description={version.status === "published" ? "No version will be published then, and applications that load this prompt get “not found”. To replace it, publish another version instead." : "The draft can no longer be edited. You can still publish it later."}
              confirm="Archive version"
              success={`Version ${version.version} archived`}
              action={() => archiveVersionAction(version.id)}
            >
              Archive
            </ConfirmButton>
          )}
        </div>
      )}
    </div>
  );
}
