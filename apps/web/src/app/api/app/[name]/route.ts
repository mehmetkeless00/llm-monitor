import { currentUser } from "@/server/auth/current";
import { AppError, notFound } from "@/server/lib/errors";
import { readJson, route } from "@/server/lib/http";
import { MAX_FORM_BYTES } from "@/lib/upload";
import { LARGE_FORMS } from "@/server/large-forms";
import { MAX_IMPORT_VALUES } from "@/server/services/datasets";
import { MAX_INPUT_VALUES } from "@/server/services/evaluations";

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
  const args = await readJson(request, lease, MAX_FORM_BYTES, name === "evaluation-create" ? MAX_INPUT_VALUES : undefined);
  if (!Array.isArray(args)) throw new AppError("invalid_request", "Expected a list of arguments.");
  if (name === "dataset-import") await lease.startNested(String(args[1]), MAX_IMPORT_VALUES);
  if (name === "evaluation-create") lease.startRun(String(args[0]?.answers ?? ""), MAX_INPUT_VALUES);
  return Response.json(await (LARGE_FORMS[name as keyof typeof LARGE_FORMS] as (...args: unknown[]) => Promise<unknown>)(...args));
});
