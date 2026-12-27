"use server";

import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import * as datasets from "../services/datasets";

type Details = { name: string; description: string };

export async function createDatasetAction(projectId: string, input: Details) {
  return runAction("dataset-create", async () => ({ id: (await datasets.createDataset(await requireUser(), projectId, input)).id }));
}

export async function updateDatasetAction(datasetId: string, input: Details) {
  return runAction("dataset-update", async () => void (await datasets.updateDataset(await requireUser(), datasetId, input)));
}

export async function deleteDatasetAction(datasetId: string) {
  return runAction("dataset-delete", async () => datasets.deleteDataset(await requireUser(), datasetId));
}

/** Without an item id a new item is added. */
export async function saveItemAction(datasetId: string, itemId: string | null, input: datasets.DatasetItemInput) {
  return runAction("dataset-item-save", async () => {
    const user = await requireUser();
    await (itemId === null ? datasets.addItem(user, datasetId, input) : datasets.updateItem(user, datasetId, itemId, input));
  });
}

export async function deleteItemAction(datasetId: string, itemId: string) {
  return runAction("dataset-item-delete", async () => datasets.deleteItem(await requireUser(), datasetId, itemId));
}

export async function importItemsAction(datasetId: string, json: string) {
  return runAction("dataset-import", async () => datasets.importItems(await requireUser(), datasetId, String(json)));
}
