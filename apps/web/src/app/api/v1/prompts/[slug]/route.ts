import { NextResponse } from "next/server";
import { AppError } from "@/server/lib/errors";
import { route } from "@/server/lib/http";
import { authenticateRequest } from "@/server/services/ingest";
import { getPromptBySlug } from "@/server/services/prompts";

export const GET = route<{ params: Promise<{ slug: string }> }>("prompts.get", async (request, { params }) => {
  const key = await authenticateRequest(request);
  const version = new URL(request.url).searchParams.get("version");
  if (version !== null && !/^[1-9]\d{0,8}$/.test(version)) throw new AppError("invalid_request", "version must be a positive whole number.");
  return NextResponse.json(await getPromptBySlug(key, (await params).slug, version === null ? undefined : Number(version)));
});
