"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import type { ActionResult } from "@/lib/action-result";

/**
 * Runs a server action, refreshes the page data and reports the outcome.
 * Field errors come back so a form can show them next to the right input.
 */
export function useAction() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [fields, setFields] = useState<Record<string, string>>({});

  function run<T>(action: () => Promise<ActionResult<T>>, options: { success?: string; onSuccess?: (data: T) => void } = {}) {
    start(async () => {
      setFields({});
      let result: ActionResult<T>;
      try {
        result = await action();
      } catch {
        toast.error("Could not reach the server. Nothing was changed.");
        return;
      }
      if (!result.ok) {
        setFields(result.fields ?? {});
        toast.error(result.message);
        return;
      }
      if (options.success) toast.success(options.success);
      options.onSuccess?.(result.data);
      router.refresh();
    });
  }
  return { run, pending, fields };
}
