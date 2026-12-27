"use server";

import type { z } from "zod";
import { requireUser } from "../auth/current";
import { runAction } from "../lib/action";
import * as alerts from "../services/alerts";

export type AlertRuleInput = z.input<typeof alerts.createAlertRuleSchema>;

export async function createAlertRuleAction(projectId: string, input: AlertRuleInput) {
  return runAction("alert-create", async () => void (await alerts.createAlertRule(await requireUser(), projectId, input)));
}

export async function updateAlertRuleAction(ruleId: string, input: Partial<AlertRuleInput>) {
  return runAction("alert-update", async () => void (await alerts.updateAlertRule(await requireUser(), ruleId, input)));
}

export async function deleteAlertRuleAction(ruleId: string) {
  return runAction("alert-delete", async () => alerts.deleteAlertRule(await requireUser(), ruleId));
}

export async function acknowledgeAlertAction(eventId: string) {
  return runAction("alert-acknowledge", async () => void (await alerts.acknowledgeAlert(await requireUser(), eventId)));
}
