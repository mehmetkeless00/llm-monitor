import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { SetupForm } from "@/components/auth-forms";
import { setupState } from "@/server/auth/accounts";

export const metadata: Metadata = { title: "Set up" };

export default async function SetupPage() {
  const state = await setupState();
  if (state === "done") redirect("/login");
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Create your workspace</h1>
      {state === "locked" ? (
        <p className="mt-2 text-ink-2">
          Setup is closed because <code className="font-mono text-xs">SETUP_TOKEN</code> is not set. Set it on the server (at least 16 characters),
          restart, and enter the same value here.
        </p>
      ) : (
        <SetupForm needsToken={state === "needs_token"} />
      )}
    </>
  );
}
