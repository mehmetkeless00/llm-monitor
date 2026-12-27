"use client";

import Link from "next/link";
import { useState } from "react";
import { addSpanToDatasetAction } from "@/server/actions/traces";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { SelectField, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { useAction } from "../ui/use-action";

const NEW = "new";

export function AddToDataset({ projectId, spanId, datasets, disabledReason }: { projectId: string; spanId: string; datasets: { id: string; name: string }[]; disabledReason?: string }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState(datasets[0]?.id ?? NEW);
  const [name, setName] = useState("");
  const [added, setAdded] = useState<string>();
  const { run, pending, message, fields, reset } = useAction();
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={(next) => {
        setOpen(next);
        setAdded(undefined);
        reset();
      }}
      title={added ? "Added to the dataset" : "Add to dataset"}
      description={added ? "The input of this span is now a test case, and its output is the recorded answer." : "The input becomes a test case and the output its recorded answer. You can add an expected answer later."}
      trigger={
        <Button size="sm" disabled={Boolean(disabledReason)} title={disabledReason}>
          Add to dataset
        </Button>
      }
    >
      {added ? (
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setOpen(false)}>
            Close
          </Button>
          <Button asChild variant="primary">
            <Link href={`/datasets/${added}`}>Open dataset</Link>
          </Button>
        </div>
      ) : (
        <Form
          submit="Add to dataset"
          pendingLabel="Adding…"
          pending={pending}
          message={fields.name ? undefined : message}
          fields={fields}
          onCancel={() => setOpen(false)}
          action={() =>
            run(() => addSpanToDatasetAction(projectId, spanId, target === NEW ? { name } : { datasetId: target }), {
              inline: true,
              onSuccess: ({ datasetId }) => setAdded(datasetId),
            })
          }
        >
          <SelectField label="Dataset" value={target} onChange={(event) => setTarget(event.target.value)}>
            {datasets.map((dataset) => (
              <option key={dataset.id} value={dataset.id}>
                {dataset.name}
              </option>
            ))}
            <option value={NEW}>New dataset…</option>
          </SelectField>
          {target === NEW && <TextField label="Name of the new dataset" value={name} onChange={(event) => setName(event.target.value)} error={fields.name} required />}
        </Form>
      )}
    </Dialog>
  );
}
