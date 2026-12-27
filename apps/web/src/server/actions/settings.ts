"use server";

import type { z } from "zod";
import { requireUser, startSession } from "../auth/current";
import type { Role } from "../auth/permissions";
import { runAction } from "../lib/action";
import * as members from "../services/members";
import * as pricing from "../services/pricing";

export async function changePasswordAction(input: { currentPassword: string; newPassword: string }) {
  return runAction("password-change", async () => startSession(await members.changeOwnPassword(await requireUser(), input)));
}

export async function addMemberAction(input: z.input<typeof members.addMemberSchema>) {
  return runAction("member-add", async () => void (await members.addMember(await requireUser(), input)));
}

export async function changeMemberRoleAction(userId: string, role: Role) {
  return runAction("member-role", async () => void (await members.changeMemberRole(await requireUser(), userId, role)));
}

export async function removeMemberAction(userId: string) {
  return runAction("member-remove", async () => members.removeMember(await requireUser(), userId));
}

export async function resetMemberPasswordAction(userId: string, password: string) {
  return runAction("member-password", async () => members.resetMemberPassword(await requireUser(), userId, password));
}

export async function addPriceAction(input: pricing.OrgPriceInput) {
  return runAction("price-add", async () => void (await pricing.addOrgPrice(await requireUser(), input)));
}

export async function repriceAction() {
  return runAction("price-reprice", async () => pricing.repriceUnpriced(await requireUser()));
}
