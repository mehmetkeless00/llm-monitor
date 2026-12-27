"use server";

import { redirect } from "next/navigation";
import type { ActionResult } from "@/lib/action-result";
import * as accounts from "../auth/accounts";
import { clientIp, deviceToken, endSession, rememberDevice, startSession } from "../auth/current";
import { runAction } from "../lib/action";

const text = (form: FormData, name: string) => String(form.get(name) ?? "");

export async function loginAction(_: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("login", async () => {
    const credentials = { email: text(form, "email"), password: text(form, "password") };
    const session = await accounts.login(credentials, await clientIp(), await deviceToken());
    await startSession(session);
    await rememberDevice(session.device);
    redirect("/overview");
  });
}

export async function demoLoginAction(): Promise<ActionResult> {
  return runAction("demo-login", async () => {
    await startSession(await accounts.loginToDemo(await clientIp()));
    redirect("/overview");
  });
}

export async function setupAction(_: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("setup", async () => {
    const input = Object.fromEntries(["workspace", "name", "email", "password", "setupToken"].map((key) => [key, text(form, key)]));
    await startSession(await accounts.setup(input, await clientIp()));
    redirect("/overview");
  });
}

export async function logoutAction(): Promise<void> {
  await endSession();
  redirect("/login");
}
