import { currentUser } from "@/server/auth/current";
import { AppError, notFound } from "@/server/lib/errors";
import { readJson, route } from "@/server/lib/http";
import { MAX_FORM_BYTES } from "@/lib/upload";
import { LARGE_FORMS } from "@/server/large-forms";
import { MAX_INPUT_VALUES } from "@/server/services/evaluations";

/** Below the usual limit. An import is an id and a text. */
const MAX_VALUES: Record<string, number> = { "dataset-import": 10, "evaluation-create": MAX_INPUT_VALUES };

/**
 * Forms whose content can be large. Next.js reads the whole body of a Server Action
 * before any code of ours runs; here the session comes first and the body has a budget.
 */
export const POST = route<{ params: Promise<{ name: string }> }>("app.form", async (request, { params }, lease) => {
  // Server Actions get this check from Next.js. SameSite cookies are the other half.
  const origin = request.headers.get("origin");
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host"))?.split(",")[0]?.trim();
  if (!origin || !URL.canParse(origin) || new URL(origin).host !== host) throw new AppError("forbidden", "This request came from another site.");
  const user = await currentUser();
  if (!user) throw new AppError("unauthenticated", "Sign in first.");
  const { name } = await params;
  if (!Object.hasOwn(LARGE_FORMS, name)) throw notFound("Form");
  lease.owner = user.orgId;
  const args = await readJson(request, lease, MAX_FORM_BYTES, MAX_VALUES[name]);
  if (!Array.isArray(args)) throw new AppError("invalid_request", "Expected a list of arguments.");
  // It may wait in line for its turn. Other work must not wait with it.
  if (name === "evaluation-create") lease.startRun();
  return Response.json(await (LARGE_FORMS[name as keyof typeof LARGE_FORMS] as (...args: unknown[]) => Promise<unknown>)(...args));
});
