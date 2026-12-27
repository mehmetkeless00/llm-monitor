"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Json, JsonObject } from "@/server/db/schema";
import { createDatasetAction, deleteDatasetAction, deleteItemAction, loadItemAction, updateDatasetAction } from "@/server/actions/datasets";
import { plural } from "@/lib/format";
import { readField, showField } from "@/lib/json-field";
import { MAX_UPLOAD_BYTES, sendLargeForm, TOO_LARGE, tooLarge } from "@/lib/upload";
import { Button } from "../ui/button";
import { ConfirmButton } from "../ui/confirm";
import { Dialog } from "../ui/dialog";
import { Field, SelectField, TextArea, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { Skeleton } from "../ui/panel";
import { useAction } from "../ui/use-action";

/** Creates a dataset, or edits the name and description of one. */
export function DatasetDialog({ projects = [], projectId, dataset }: { projects?: { id: string; name: string }[]; projectId?: string; dataset?: { id: string; name: string; description: string } }) {
  const router = useRouter();
  const initial = { projectId: projectId ?? projects[0]?.id ?? "", name: dataset?.name ?? "", description: dataset?.description ?? "" };
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState(initial);
  const { run, pending, message, fields, reset } = useAction();
  const submit = () => {
    const input = { name: values.name, description: values.description };
    if (dataset) run(() => updateDatasetAction(dataset.id, input), { inline: true, success: "Details saved", onSuccess: () => setOpen(false) });
    else run(() => createDatasetAction(values.projectId, input), { inline: true, success: "Dataset created", onSuccess: ({ id }) => router.push(`/datasets/${id}`) });
  };
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={(next) => {
        setOpen(next);
        reset();
        if (next) setValues(initial);
      }}
      title={dataset ? "Edit details" : "Create dataset"}
      description={dataset ? undefined : "A set of test cases for one task. Add the cases afterwards."}
      trigger={<Button variant={dataset ? "secondary" : "primary"}>{dataset ? "Edit details" : "Create dataset"}</Button>}
    >
      <Form submit={dataset ? "Save details" : "Create dataset"} pending={pending} fields={fields} message={Object.keys(fields).length ? undefined : message} onCancel={() => setOpen(false)} action={submit}>
        {!dataset && (
          <SelectField label="Project" value={values.projectId} onChange={(event) => setValues({ ...values, projectId: event.target.value })}>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </SelectField>
        )}
        <TextField label="Name" value={values.name} onChange={(event) => setValues({ ...values, name: event.target.value })} error={fields.name} maxLength={100} required />
        <TextArea label="Description (optional)" rows={2} value={values.description} onChange={(event) => setValues({ ...values, description: event.target.value })} error={fields.description} maxLength={2000} />
      </Form>
    </Dialog>
  );
}

export function DeleteDataset({ dataset, runs }: { dataset: { id: string; name: string }; runs: number }) {
  const router = useRouter();
  return (
    <ConfirmButton
      variant="remove"
      title={`Delete ${dataset.name}?`}
      description={`Deletes all its items${runs ? ` and the results of ${plural(runs, "evaluation run")}` : ""}. This cannot be undone.`}
      confirm="Delete dataset"
      success="Dataset deleted"
      onDone={() => router.push("/datasets")}
      action={() => deleteDatasetAction(dataset.id)}
    >
      Delete dataset
    </ConfirmButton>
  );
}

type Values = { input: Json; expected: Json | null; recordedOutput: string | null; metadata: JsonObject };

/** Without an item it adds one. The list holds only the start of each value, so an item is loaded when it is opened. */
export function ItemDialog({ datasetId, item }: { datasetId: string; item?: { id: string; position: number } }) {
  const [open, setOpen] = useState(false);
  const [stored, setStored] = useState<Values>();
  const [problem, setProblem] = useState<string>();
  const load = async (id: string) => {
    setStored(undefined);
    setProblem(undefined);
    try {
      const result = await loadItemAction(datasetId, id);
      if (result.ok) setStored(result.data);
      else setProblem(result.message);
    } catch {
      setProblem("Could not reach the server.");
    }
  };
  return (
    <Dialog
      open={open}
      guard
      wide
      onOpenChange={(next) => {
        setOpen(next);
        if (next && item) void load(item.id);
      }}
      title={item ? `Edit item ${item.position}` : "Add item"}
      trigger={
        <Button size={item ? "sm" : "md"} aria-label={item ? `Edit item ${item.position}` : undefined}>
          {item ? "Edit" : "Add item"}
        </Button>
      }
    >
      {problem && item ? (
        <div className="flex flex-wrap items-center gap-3" role="alert">
          <p className="text-danger">The item could not be loaded. {problem}</p>
          <Button size="sm" onClick={() => load(item.id)}>
            Try again
          </Button>
        </div>
      ) : item && !stored ? (
        <div role="status">
          <span className="sr-only">Loading the item</span>
          <Skeleton className="h-40" />
        </div>
      ) : (
        <ItemForm datasetId={datasetId} itemId={item?.id ?? null} stored={item && stored} onClose={() => setOpen(false)} />
      )}
    </Dialog>
  );
}

function ItemForm({ datasetId, itemId, stored, onClose }: { datasetId: string; itemId: string | null; stored?: Values; onClose: () => void }) {
  const initial = {
    input: stored ? showField(stored.input) : "",
    expected: stored ? showField(stored.expected) : "",
    recordedOutput: stored?.recordedOutput ?? "",
    metadata: stored && Object.keys(stored.metadata).length ? JSON.stringify(stored.metadata, null, 2) : "",
  };
  const [values, setValues] = useState(initial);
  const [local, setLocal] = useState<Record<string, string>>({});
  const { run, pending, message, fields } = useAction();
  const errors: Record<string, string> = Object.keys(local).length ? local : fields;
  const bind = (key: keyof typeof initial) => ({
    value: values[key], error: errors[key], mono: true,
    onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => setValues({ ...values, [key]: event.target.value }),
  });
  const submit = () => {
    // An untouched value goes back as it was: a stored number looks like text in the box.
    const read = (key: "input" | "expected") => (stored && values[key] === initial[key] ? { value: stored[key] as Json } : readField(values[key]));
    const input = read("input");
    const expected = read("expected");
    const metadata = values.metadata.trim() ? readField(values.metadata) : { value: {} };
    const problems: Record<string, string> = {};
    if ("error" in input) problems.input = input.error;
    if ("error" in expected) problems.expected = expected.error;
    if ("error" in metadata || typeof metadata.value !== "object" || metadata.value === null || Array.isArray(metadata.value)) problems.metadata = "Enter a JSON object, or leave it empty.";
    setLocal(problems);
    if (Object.keys(problems).length || "error" in input || "error" in expected || "error" in metadata) return;
    run(
      () =>
        sendLargeForm("dataset-item-save", datasetId, itemId, {
          input: input.value, expected: values.expected.trim() ? expected.value : null, recordedOutput: values.recordedOutput || null, metadata: metadata.value as JsonObject,
        }),
      { inline: true, success: itemId ? "Item saved" : "Item added", onSuccess: onClose },
    );
  };
  return (
    <Form submit={itemId ? "Save item" : "Add item"} pending={pending} fields={errors} message={Object.keys(errors).length ? undefined : message} onCancel={onClose} action={submit}>
      <TextArea label="Input" rows={4} {...bind("input")} hint="Text, or JSON. The fields of an object fill the prompt variables with the same names; text fills {{ input }}." required />
      <TextArea label="Expected answer" rows={3} {...bind("expected")} hint="Text or JSON. Optional, but most evaluators compare with it." />
      <TextArea label="Recorded answer" rows={3} {...bind("recordedOutput")} hint="An answer your application already gave. Runs over recorded answers score this." />
      <TextArea label="Metadata" rows={2} {...bind("metadata")} hint="A JSON object. Optional." />
    </Form>
  );
}

export function DeleteItem({ datasetId, item }: { datasetId: string; item: { id: string; position: number } }) {
  return (
    <ConfirmButton
      size="sm"
      variant="remove"
      label={`Delete item ${item.position}`}
      title={`Delete item ${item.position}?`}
      description="Its results in earlier runs are deleted too. The totals of those runs stay as they were."
      confirm="Delete item"
      success="Item deleted"
      action={() => deleteItemAction(datasetId, item.id)}
    >
      Delete
    </ConfirmButton>
  );
}

const EXAMPLE = '[{ "input": { "question": "…" }, "expected": "…", "recordedOutput": "…" }]';

/** A browser needs many seconds to draw a file of one long line, so of a large file only the start is shown. */
const MAX_SHOWN = 100_000;

export function ImportItems({ datasetId }: { datasetId: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [isFile, setIsFile] = useState(false);
  const [fileProblem, setFileProblem] = useState<string>();
  const { run, pending, message, reset } = useAction();
  const problem = tooLarge(text) ? TOO_LARGE : message;
  const cut = isFile && text.length > MAX_SHOWN;
  return (
    <Dialog
      open={open}
      guard
      wide
      onOpenChange={(next) => {
        setOpen(next);
        reset();
        setFileProblem(undefined);
        if (next) {
          setText("");
          setIsFile(false);
        }
      }}
      title="Import items"
      description="Adds items to this dataset. If one item is not valid, nothing is imported."
      trigger={<Button>Import JSON</Button>}
    >
      <Form
        submit="Import items"
        pendingLabel="Importing…"
        pending={pending}
        fields={problem ? { json: problem } : {}}
        onCancel={() => setOpen(false)}
        action={() => !tooLarge(text) && run(() => sendLargeForm("dataset-import", datasetId, text), { inline: true, success: ({ added }) => `${plural(added, "item")} imported`, onSuccess: () => setOpen(false) })}
      >
        <Field label="File" error={fileProblem}>
          {(control) => (
            <input
              {...control}
              type="file"
              accept=".json,application/json"
              className="text-sm file:mr-3 file:h-8 file:rounded-md file:border file:border-line-strong file:bg-surface file:px-2.5 file:text-xs file:font-medium"
              onChange={async (event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                if (file.size > MAX_UPLOAD_BYTES) return setFileProblem(TOO_LARGE);
                setFileProblem(undefined);
                setText(await file.text());
                setIsFile(true);
              }}
            />
          )}
        </Field>
        <TextArea
          label="JSON"
          mono
          rows={12}
          value={cut ? text.slice(0, 2_000) : text}
          readOnly={cut}
          onChange={(event) => {
            setText(event.target.value);
            setIsFile(false);
          }}
          error={problem}
          spellCheck={false}
          hint={cut ? `The file is large, so only its beginning is shown. All ${(text.length / 1_000_000).toFixed(1)} million characters will be imported.` : <>A list of items, up to 1,000. Only the input is required: <code className="font-mono">{EXAMPLE}</code></>}
          required
        />
      </Form>
    </Dialog>
  );
}
