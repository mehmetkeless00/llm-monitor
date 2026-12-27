"use client";

import { useState } from "react";
import { addPriceAction, repriceAction } from "@/server/actions/settings";
import { plural } from "@/lib/format";
import { Button } from "../ui/button";
import { ConfirmButton } from "../ui/confirm";
import { Dialog } from "../ui/dialog";
import { SelectField, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { useAction } from "../ui/use-action";
import { toast } from "sonner";

export function AddPrice({ unpriced }: { unpriced: { provider: string; model: string }[] }) {
  const first = unpriced[0];
  const empty = { provider: first?.provider ?? "", model: first?.model ?? "", match: "exact" as "exact" | "prefix", input: "", cached: "", output: "", from: "", source: "" };
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState(empty);
  const { run, pending, message, fields, reset } = useAction();
  const bind = (key: Exclude<keyof typeof empty, "match">, field: string = key) => ({
    value: values[key], error: fields[field], onChange: (event: React.ChangeEvent<HTMLInputElement>) => setValues({ ...values, [key]: event.target.value }),
  });
  const money = { type: "number", inputMode: "decimal", min: 0, step: "any" } as const;
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={(next) => {
        setOpen(next);
        reset();
        if (next) setValues(empty);
      }}
      title="Add a price"
      description="In USD per million tokens. It applies to this workspace and wins over the built-in list."
      trigger={<Button variant="primary">Add a price</Button>}
    >
      <Form
        submit="Add price"
        pendingLabel="Adding…"
        pending={pending}
        fields={fields}
        message={Object.keys(fields).length ? undefined : message}
        onCancel={() => setOpen(false)}
        action={() =>
          run(
            () =>
              addPriceAction({
                provider: values.provider, model: values.model, match: values.match, inputPerMtok: values.input, cachedInputPerMtok: values.cached || null, outputPerMtok: values.output,
                effectiveFrom: values.from ? new Date(`${values.from}T00:00:00Z`) : undefined, source: values.source || undefined,
              }),
            { inline: true, success: "Price added", onSuccess: () => setOpen(false) },
          )
        }
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Provider" {...bind("provider")} placeholder="openai" maxLength={100} required />
          <TextField label="Model" {...bind("model")} maxLength={200} required />
        </div>
        <SelectField label="Applies to" value={values.match} onChange={(event) => setValues({ ...values, match: event.target.value as "exact" | "prefix" })}>
          <option value="exact">Exactly this model name</option>
          <option value="prefix">Every model name that starts with this</option>
        </SelectField>
        <div className="grid gap-4 sm:grid-cols-3">
          <TextField label="Input" {...money} {...bind("input", "inputPerMtok")} required />
          <TextField label="Cached input" {...money} {...bind("cached", "cachedInputPerMtok")} />
          <TextField label="Output" {...money} {...bind("output", "outputPerMtok")} required />
        </div>
        <p className="-mt-2 text-xs text-ink-2">Without a cached price, cached tokens cost the same as other input. For a free model, enter 0.</p>
        <TextField label="Valid from (UTC)" type="date" {...bind("from", "effectiveFrom")} hint="Calls that started earlier keep their price. Leave empty for now. To price calls already recorded, choose a date before them." />
        <TextField label="Source (optional)" {...bind("source")} hint="Where the price comes from, such as a link." maxLength={500} />
      </Form>
    </Dialog>
  );
}

export function Reprice() {
  return (
    <ConfirmButton
      tone="primary"
      title="Price calls that have no cost?"
      description="Looks for a price for every recorded call without one, using the price valid when the call started. Calls that already have a cost do not change. This can take a while."
      confirm="Price them now"
      action={async () => {
        const result = await repriceAction();
        if (result.ok) toast.success(`${plural(result.data.priced, "call")} priced, ${plural(result.data.stillUnpriced, "call")} still without a price`);
        return result;
      }}
    >
      Price unpriced calls
    </ConfirmButton>
  );
}
