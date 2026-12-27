"use server";

import type { z } from "zod";
import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import * as keys from "../services/api-keys";

export async function createApiKeyAction(input: z.input<typeof keys.createApiKeySchema>) {
  return runAction("api-key-create", async () => ({ key: (await keys.createApiKey(await requireUser(), input)).key }));
}

export async function rotateApiKeyAction(keyId: string, graceDays: number) {
  return runAction("api-key-rotate", async () => ({ key: (await keys.rotateApiKey(await requireUser(), keyId, { graceDays })).key }));
}

export async function revokeApiKeyAction(keyId: string) {
  return runAction("api-key-revoke", async () => keys.revokeApiKey(await requireUser(), keyId));
}
