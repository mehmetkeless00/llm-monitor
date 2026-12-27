import { NextResponse } from "next/server";
import { env } from "@/server/lib/env";
import { readJson, route } from "@/server/lib/http";
import { authenticateRequest, countEvents, ingest, ingestRequestSchema } from "@/server/services/ingest";

export const POST = route("ingest", async (request, _, lease) => {
  const context = await authenticateRequest(request);
  lease.owner = context.orgId;
  const { events } = ingestRequestSchema.parse(await readJson(request, lease, env().INGEST_MAX_BODY_BYTES));
  await countEvents(context, events.length);
  return NextResponse.json(await ingest(context, events));
});
