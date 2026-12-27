"use server";

import { plural } from "@/lib/format";
import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import { AppError } from "../lib/errors";
import { getDataset, MAX_DATASET_ITEMS } from "../services/datasets";
import * as evaluations from "../services/evaluations";

export type NewRun = Omit<evaluations.CreateRunInput, "outputs"> & {
  /** JSON text: a list of answers in the order of the items, or an object from item id to answer. */
  answers?: string;
};

/** Answers in item order become answers by item id. */
async function readAnswers(datasetId: string, text: string): Promise<Record<string, string>> {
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

export async function createRunAction({ answers, ...input }: NewRun) {
  return runAction("evaluation-create", async () => {
    const user = await requireUser();
    const outputs = input.target?.source === "submitted" ? await readAnswers(String(input.datasetId), String(answers ?? "")) : undefined;
    return { id: (await evaluations.createRun(user, { ...input, outputs })).id };
  });
}

export async function deleteRunAction(runId: string) {
  return runAction("evaluation-delete", async () => evaluations.deleteRun(await requireUser(), runId));
}
