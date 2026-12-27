"use server";

import type { z } from "zod";
import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import * as prompts from "../services/prompts";

export async function updatePromptAction(promptId: string, input: z.input<typeof prompts.updatePromptSchema>) {
  return runAction("prompt-update", async () => void (await prompts.updatePrompt(await requireUser(), promptId, input)));
}

export async function publishVersionAction(versionId: string) {
  return runAction("prompt-publish", async () => void (await prompts.publishVersion(await requireUser(), versionId)));
}

export async function archiveVersionAction(versionId: string) {
  return runAction("prompt-archive", async () => void (await prompts.archiveVersion(await requireUser(), versionId)));
}
