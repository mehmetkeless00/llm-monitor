import "server-only";
import { randomUUID } from "node:crypto";
import { unstable_rethrow } from "next/navigation";
import { z } from "zod";
import type { ActionResult } from "@/lib/action-result";
import { currentUser } from "../auth/current";
import { AppError } from "./errors";
import { safeError } from "./http";
import { logger } from "./logger";
import { rateLimit } from "./rate-limit";

/**
 * Runs the body of a server action. Next.js itself refuses calls whose Origin
 * does not match the host, which is the CSRF defence together with SameSite cookies.
 */
export async function runAction<T>(name: string, body: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    // Every change made in the browser passes here. Demo visitors share one account.
    const user = await currentUser();
    if (user) await rateLimit(`action:${user.userId}`, user.isDemo ? 120 : 300, 60);
    return { ok: true, data: await body() };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof AppError) return { ok: false, message: error.message };
    if (error instanceof z.ZodError) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues) fields[issue.path.join(".")] ??= issue.message;
      return { ok: false, message: Object.values(fields)[0] ?? "Check the form.", fields };
    }
    const requestId = randomUUID();
    logger.error({ requestId, action: name, err: safeError(error) }, "action failed");
    return { ok: false, message: `Something went wrong on the server. Reference: ${requestId.slice(0, 8)}` };
  }
}
