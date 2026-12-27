import "server-only";
import type { z } from "zod";
import { plural } from "@/lib/format";
import { requireUser } from "./auth/current";
import { runAction } from "./lib/action";
import { countValues } from "./lib/body-budget";
import { AppError } from "./lib/errors";
import * as datasets from "./services/datasets";
import { getDataset, MAX_DATASET_ITEMS } from "./services/datasets";
import * as evaluations from "./services/evaluations";
import * as prompts from "./services/prompts";

/** Without an item id a new item is added. */
async function saveItem(datasetId: string, itemId: string | null, input: datasets.DatasetItemInput) {
  return runAction("dataset-item-save", async () => {
    const user = await requireUser();
    await (itemId === null ? datasets.addItem(user, datasetId, input) : datasets.updateItem(user, datasetId, itemId, input));
  });
}

async function importItems(datasetId: string, json: string) {
  return runAction("dataset-import", async () => datasets.importItems(await requireUser(), datasetId, String(json)));
}

export type NewRun = Omit<evaluations.CreateRunInput, "outputs"> & {
  /** JSON text: a list of answers in the order of the items, or an object from item id to answer. */
  answers?: string;
};

/** Answers in item order become answers by item id. */
async function readAnswers(datasetId: string, text: string): Promise<Record<string, string>> {
  if (countValues(Buffer.from(text), evaluations.MAX_INPUT_VALUES) > evaluations.MAX_INPUT_VALUES) throw new AppError("payload_too_large", "The answers have too many values.");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AppError("invalid_request", "The answers are not valid JSON.");
  }
  const toText = (answer: unknown) => (typeof answer === "string" ? answer : JSON.stringify(answer));
  if (typeof value !== "object" || value === null) throw new AppError("invalid_request", "Enter a JSON list of answers, or an object from item id to answer.");
  if (!Array.isArray(value)) return Object.fromEntries(Object.entries(value).flatMap(([id, answer]) => (answer === null ? [] : [[id, toText(answer)]])));

  const user = await requireUser();
  const ids: string[] = [];
  let total = 1;
  while (ids.length < Math.min(total, MAX_DATASET_ITEMS)) {
    const page = await getDataset(user, datasetId, { limit: 200, offset: ids.length });
    if (!page.items.length) break;
    ids.push(...page.items.map(({ id }) => id));
    total = page.total;
  }
  if (value.length !== ids.length) throw new AppError("invalid_request", `The list has ${plural(value.length, "answer")}, but the dataset has ${plural(ids.length, "item")}. Use null for a missing answer.`);
  return Object.fromEntries(value.flatMap((answer, i) => (answer === null ? [] : [[ids[i]!, toText(answer)]])));
}

async function createRun(form: NewRun) {
  const { answers, ...input } = form ?? {};
  return runAction("evaluation-create", async () => {
    const user = await requireUser();
    const outputs = input.target?.source === "submitted" ? await readAnswers(String(input.datasetId), String(answers ?? "")) : undefined;
    return { id: (await evaluations.createRun(user, { ...input, outputs })).id };
  });
}

type VersionInput = z.input<typeof prompts.createVersionSchema>;

async function createPrompt(projectId: string, input: z.input<typeof prompts.createPromptSchema>) {
  return runAction("prompt-create", async () => ({ id: (await prompts.createPrompt(await requireUser(), projectId, input)).prompt.id }));
}

async function createVersion(promptId: string, input: VersionInput) {
  return runAction("prompt-version-create", async () => ({ version: (await prompts.createVersion(await requireUser(), promptId, input)).version }));
}

async function updateDraft(versionId: string, input: VersionInput) {
  return runAction("prompt-draft-update", async () => ({ version: (await prompts.updateDraftVersion(await requireUser(), versionId, input)).version }));
}

/** Called by `sendLargeForm` through `/api/app/[name]`. Everything else is a Server Action. */
export const LARGE_FORMS = {
  "dataset-item-save": saveItem,
  "dataset-import": importItems,
  "evaluation-create": createRun,
  "prompt-create": createPrompt,
  "prompt-version-create": createVersion,
  "prompt-draft-update": updateDraft,
};
export type LargeForms = typeof LARGE_FORMS;
