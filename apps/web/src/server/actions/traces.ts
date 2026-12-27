"use server";

import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import { addItemFromSpan } from "../services/datasets";
import { getSpanPayload } from "../services/traces";

export async function loadPayloadAction(projectId: string, spanId: string) {
  return runAction("span-payload", async () => getSpanPayload(await requireUser(), projectId, spanId));
}

/** `target` is an existing dataset, or the name of a new one. */
export async function addSpanToDatasetAction(projectId: string, spanId: string, target: { datasetId: string } | { name: string }) {
  return runAction("dataset-from-span", async () => {
    const user = await requireUser();
    return { datasetId: (await addItemFromSpan(user, projectId, spanId, target)).datasetId };
  });
}
