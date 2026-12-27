"use client";

import { useRouter } from "next/navigation";
import { deleteRunAction } from "@/server/actions/evaluations";
import { ConfirmButton } from "../ui/confirm";

export function DeleteRun({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  return (
    <ConfirmButton
      variant="remove"
      title={`Delete ${name}?`}
      description="Deletes this run and all its results. The dataset stays."
      confirm="Delete run"
      success="Run deleted"
      onDone={() => router.push("/evaluations")}
      action={() => deleteRunAction(id)}
    >
      Delete run
    </ConfirmButton>
  );
}
