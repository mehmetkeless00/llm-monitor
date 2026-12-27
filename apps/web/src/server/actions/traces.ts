"use server";

import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import { addItemFromSpan, createDataset } from "../services/datasets";
import { getSpanPayload } from "../services/traces";

export async function loadPayloadAction(projectId: string, spanId: string) {
  return runAction("span-payload", async () => getSpanPayload(await requireUser(), projectId, spanId));
}

/** `target` is an existing dataset, or the name of a new one. */
export async function addSpanToDatasetAction(projectId: string, spanId: string, target: { datasetId: string } | { name: string }) {
  return runAction("dataset-from-span", async () => {
    const user = await requireUser();
    const datasetId = "datasetId" in target ? target.datasetId : (await createDataset(user, projectId, { name: target.name })).id;
    const item = await addItemFromSpan(user, projectId, spanId, datasetId);
    return { datasetId: item.datasetId };
  });
}
