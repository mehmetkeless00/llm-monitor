"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { EvaluatorMeta } from "@/server/domain/evaluators/metadata";
import { createRunAction } from "@/server/actions/evaluations";
import { plural } from "@/lib/format";
import { TOO_LARGE, tooLarge } from "@/lib/upload";
import { SelectField, TextArea, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { useAction } from "../ui/use-action";
import { EvaluatorEditor, readEvaluators, type DraftEvaluator, type Problems, type ProviderChoice } from "./evaluator-editor";

export type DatasetChoice = { id: string; name: string; projectId: string; project: string; items: number };
export type PromptChoice = { versionId: string; projectId: string; label: string; variables: string[] };
type Source = "recorded" | "submitted" | "provider";

export function NewRun({
  datasets, datasetId, prompts, providers, metas, maxEvaluators, maxModelItems,
}: {
  datasets: DatasetChoice[];
  datasetId?: string;
  prompts: PromptChoice[];
  providers: ProviderChoice[];
  metas: readonly EvaluatorMeta[];
  maxEvaluators: number;
  maxModelItems: number;
}) {
  const router = useRouter();
  const [values, setValues] = useState({
    datasetId: datasets.find((dataset) => dataset.id === datasetId)?.id ?? datasets[0]!.id,
    name: "", source: "recorded" as Source, provider: "", model: "", promptVersionId: "", answers: "", passThreshold: "1",
  });
  const [drafts, setDrafts] = useState<DraftEvaluator[]>([]);
  const [problems, setProblems] = useState<Problems>({});
  const { run, pending, message, fields } = useAction();
  const set = (changes: Partial<typeof values>) => setValues({ ...values, ...changes });

  const dataset = datasets.find((candidate) => candidate.id === values.datasetId)!;
  const versions = prompts.filter((prompt) => prompt.projectId === dataset.projectId);
  const version = versions.find((prompt) => prompt.versionId === values.promptVersionId);
  const provider = providers.find((candidate) => candidate.id === values.provider);
  const errors = Object.keys(problems).length ? problems : fields;
  const callsModel = values.source === "provider" || drafts.some((draft) => metas.find((meta) => meta.type === draft.type)!.usesModel);
  const projects = [...new Set(datasets.map((candidate) => candidate.project))];

  const submit = () => {
    const { evaluators, problems } = readEvaluators(drafts, metas);
    if (!drafts.length) problems.evaluators = "Add at least one evaluator.";
    if (values.source === "submitted" && !values.answers.trim()) problems.answers = "Enter the answers.";
    else if (values.source === "submitted" && tooLarge(values.answers)) problems.answers = TOO_LARGE;
    setProblems(problems);
    if (Object.keys(problems).length) return;
    const label = { provider: values.provider.trim() || undefined, model: values.model.trim() || undefined };
    run(
      () =>
        createRunAction({
          datasetId: values.datasetId, name: values.name.trim() || undefined, evaluators, passThreshold: values.passThreshold.trim() === "" ? Number.NaN : Number(values.passThreshold),
          target: values.source === "provider" ? { source: "provider", provider: values.provider, model: values.model, promptVersionId: version?.versionId ?? "" } : { source: values.source, ...label },
          answers: values.source === "submitted" ? values.answers : undefined,
        }),
      { inline: true, onSuccess: ({ id }) => router.push(`/evaluations/${id}`) },
    );
  };
  const sources: [Source, string, string][] = [
    ["recorded", "Recorded answers", "Scores the recorded answer of each item."],
    ["submitted", "Answers I paste", "Scores answers you produced elsewhere."],
    ["provider", "Ask a model", providers.length ? "Sends a prompt version with each item to a provider." : "No provider is set up on this server."],
  ];
  // Problems the form has no place for are listed at the end.
  const shown = new Set(["name", "passThreshold", "answers", "outputs", "target.provider", "target.model", "target.promptVersionId"]);
  const other = Object.entries(errors).filter(([path]) => !shown.has(path) && !path.startsWith("evaluators"));

  return (
    <Form
      submit={callsModel ? "Queue run" : "Run evaluation"}
      pendingLabel={callsModel ? "Queueing…" : "Scoring…"}
      pending={pending}
      fields={errors}
      message={Object.keys(errors).length ? other.map(([, text]) => text).join(" ") || undefined : message}
      className="gap-6"
      action={submit}
    >
      <SelectField label="Dataset" value={values.datasetId} onChange={(event) => set({ datasetId: event.target.value, promptVersionId: "" })} hint={dataset.items ? plural(dataset.items, "item") : "This dataset is empty. Add items first."}>
        {projects.map((project) => (
          <optgroup key={project} label={project}>
            {datasets.filter((candidate) => candidate.project === project).map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </optgroup>
        ))}
      </SelectField>

      <fieldset className="grid gap-2">
        <legend className="mb-1.5 text-sm font-medium">Answers to score</legend>
        {sources.map(([value, label, hint]) => (
          <label key={value} className="flex items-start gap-2.5 has-disabled:opacity-60">
            <input type="radio" name="source" aria-labelledby={`source-${value}`} aria-describedby={`source-${value}-hint`} value={value} checked={values.source === value} disabled={value === "provider" && !providers.length} onChange={() => set({ source: value, provider: value === "provider" ? providers[0]!.id : "", model: "" })} className="mt-0.5 size-4 shrink-0 accent-accent" />
            <span>
              <span id={`source-${value}`} className="font-medium">{label}</span>
              <span id={`source-${value}-hint`} className="block text-xs text-ink-2">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {values.source === "submitted" && (
        <TextArea label="Answers" mono rows={6} value={values.answers} onChange={(event) => set({ answers: event.target.value })} error={errors.answers ?? errors.outputs} spellCheck={false} hint={'A JSON list with one answer per item, in the order of the dataset: ["first answer", "second answer"]. Or an object from item id to answer.'} />
      )}
      {values.source === "provider" ? (
        <>
          <SelectField label="Prompt version" value={version?.versionId ?? ""} onChange={(event) => set({ promptVersionId: event.target.value })} error={errors["target.promptVersionId"]} hint={version ? (version.variables.length ? `Each item must give: ${version.variables.join(", ")}.` : "This version has no variables, so every item gets the same prompt.") : versions.length ? undefined : "The project of this dataset has no prompts."}>
            <option value="">Choose a version</option>
            {versions.map((prompt) => (
              <option key={prompt.versionId} value={prompt.versionId}>
                {prompt.label}
              </option>
            ))}
          </SelectField>
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectField label="Provider" value={values.provider} onChange={(event) => set({ provider: event.target.value })} error={errors["target.provider"]}>
              {providers.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.label}
                </option>
              ))}
            </SelectField>
            <TextField label="Model" value={values.model} onChange={(event) => set({ model: event.target.value })} error={errors["target.model"]} autoComplete="off" spellCheck={false} required />
          </div>
        </>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Provider (optional)" value={values.provider} onChange={(event) => set({ provider: event.target.value })} error={errors["target.provider"]} hint="What gave the answers. Only a label; nothing is called." placeholder="openai" autoComplete="off" />
          <TextField label="Model (optional)" value={values.model} onChange={(event) => set({ model: event.target.value })} error={errors["target.model"]} hint="With both set, the score appears in model comparison." autoComplete="off" />
        </div>
      )}

      <EvaluatorEditor
        drafts={drafts}
        onChange={(next) => {
          setDrafts(next);
          setProblems({});
        }}
        metas={metas}
        providers={providers}
        fields={errors}
        max={maxEvaluators}
      />

      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Pass mark" type="number" min={0} max={1} step="any" value={values.passThreshold} onChange={(event) => set({ passThreshold: event.target.value })} error={errors.passThreshold && "Enter a number from 0 to 1."} hint="The score an item needs, from 0 to 1. With 1, every evaluator must give full marks." required />
        <TextField label="Name of the run (optional)" value={values.name} onChange={(event) => set({ name: event.target.value })} error={errors.name} maxLength={150} />
      </div>

      {callsModel && (
        <p className="rounded-md bg-warn-soft px-3 py-2.5 text-warn">
          This run calls a model{values.source === "provider" && provider ? `: ${plural(dataset.items, "call")} to ${provider.label}` : " for each item"}
          {(values.source === "provider" ? provider?.local : providers.every((choice) => choice.local)) ? "." : ", which can cost money."} The worker process does the work, for at most {maxModelItems} items.
        </p>
      )}
    </Form>
  );
}
