"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import type { ActionResult } from "@/lib/action-result";

type Failure = { message?: string; fields: Record<string, string> };
const NONE: Failure = { fields: {} };

/**
 * Runs a server action, refreshes the page data and reports the outcome. A form passes
 * `inline` and shows `message` and `fields` itself, next to what has to be corrected.
 * `refresh: false` leaves the page alone until the caller calls `refresh`.
 */
export function useAction() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [failure, setFailure] = useState(NONE);

  function run<T>(action: () => Promise<ActionResult<T>>, options: { success?: string | ((data: T) => string); inline?: boolean; refresh?: boolean; onSuccess?: (data: T) => void } = {}) {
    start(async () => {
      let result: ActionResult<T>;
      try {
        result = await action();
      } catch {
        result = { ok: false, message: "Could not reach the server. Check whether the change was made before trying again." };
      }
      if (!result.ok) {
        setFailure({ message: result.message, fields: result.fields ?? {} });
        if (!options.inline) toast.error(result.message);
        return;
      }
      setFailure(NONE);
      if (options.success) toast.success(typeof options.success === "function" ? options.success(result.data) : options.success);
      options.onSuccess?.(result.data);
      if (options.refresh !== false) router.refresh();
    });
  }
  return { run, pending, refresh: () => router.refresh(), ...failure, reset: () => setFailure(NONE) };
}
