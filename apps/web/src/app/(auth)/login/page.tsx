import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { DemoButton, LoginForm } from "@/components/auth-forms";
import { setupState } from "@/server/auth/accounts";
import { currentUser } from "@/server/auth/current";
import { env } from "@/server/lib/env";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage() {
  if (await currentUser()) redirect("/overview");
  const needsSetup = (await setupState()) !== "done";
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
      {needsSetup ? (
        <p className="mt-2 text-ink-2">
          This instance has no workspace yet.{" "}
          <a href="/setup" className="font-medium text-accent underline underline-offset-4">
            Create the first one
          </a>
          .
        </p>
      ) : (
        <LoginForm />
      )}
      {env().DEMO_MODE && (
        <div className="mt-8 border-t pt-6">
          <DemoButton />
          <p className="mt-2 text-xs text-ink-2">Opens a workspace filled with synthetic data. No account or API key needed.</p>
        </div>
      )}
    </>
  );
}
