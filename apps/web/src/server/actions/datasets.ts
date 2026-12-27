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

export async function deleteItemAction(datasetId: string, itemId: string) {
  return runAction("dataset-item-delete", async () => datasets.deleteItem(await requireUser(), datasetId, itemId));
}

/** The whole item, when its editor is opened. */
export async function loadItemAction(datasetId: string, itemId: string) {
  return runAction("dataset-item", async () => datasets.getItem(await requireUser(), datasetId, itemId));
}
