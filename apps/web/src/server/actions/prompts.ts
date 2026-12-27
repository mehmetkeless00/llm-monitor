"use server";

import type { z } from "zod";
import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import * as prompts from "../services/prompts";

export type VersionInput = z.input<typeof prompts.createVersionSchema>;

export async function createPromptAction(projectId: string, input: z.input<typeof prompts.createPromptSchema>) {
  return runAction("prompt-create", async () => ({ id: (await prompts.createPrompt(await requireUser(), projectId, input)).prompt.id }));
}

export async function updatePromptAction(promptId: string, input: z.input<typeof prompts.updatePromptSchema>) {
  return runAction("prompt-update", async () => void (await prompts.updatePrompt(await requireUser(), promptId, input)));
}

export async function createVersionAction(promptId: string, input: VersionInput) {
  return runAction("prompt-version-create", async () => ({ version: (await prompts.createVersion(await requireUser(), promptId, input)).version }));
}

export async function updateDraftAction(versionId: string, input: VersionInput) {
  return runAction("prompt-draft-update", async () => ({ version: (await prompts.updateDraftVersion(await requireUser(), versionId, input)).version }));
}

export async function publishVersionAction(versionId: string) {
  return runAction("prompt-publish", async () => void (await prompts.publishVersion(await requireUser(), versionId)));
}

export async function archiveVersionAction(versionId: string) {
  return runAction("prompt-archive", async () => void (await prompts.archiveVersion(await requireUser(), versionId)));
}
