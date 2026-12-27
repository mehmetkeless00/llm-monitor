"use server";

import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import * as evaluations from "../services/evaluations";

export async function deleteRunAction(runId: string) {
  return runAction("evaluation-delete", async () => evaluations.deleteRun(await requireUser(), runId));
}
