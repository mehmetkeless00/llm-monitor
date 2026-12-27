import { NextResponse } from "next/server";
import { MAX_OTLP_SPANS, otlpToEvents, TooManySpans } from "@/server/domain/otlp";
import { MAX_EVENTS } from "@/server/domain/telemetry";
import type { BodyLease } from "@/server/lib/body-budget";
import { env } from "@/server/lib/env";
import { AppError } from "@/server/lib/errors";
import { readJson, route } from "@/server/lib/http";
import { authenticateRequest, countEvents, ingest } from "@/server/services/ingest";

/** OTLP/HTTP trace receiver, JSON encoding. Point an exporter at `/api/v1/otlp`. */
export const POST = route("otlp", async (request, _, lease) => {
  const context = await authenticateRequest(request);
  lease.owner = context.orgId;
  if (/protobuf/i.test(request.headers.get("content-type") ?? "")) {
    throw new AppError(
      "unsupported_media_type",
      "Only the JSON encoding of OTLP is supported. Set the exporter protocol to http/json.",
    );
  }
  const { events, rejected: unreadable, problem } = convert(await readBody(request, lease), context.capturePayloads);
  await countEvents(context, events.length);

  let rejectedSpans = unreadable;
  let errorMessage = problem;
  for (let start = 0; start < events.length; start += MAX_EVENTS) {
    const chunk = events.slice(start, start + MAX_EVENTS);
    const result = await ingest(context, chunk);
    for (const { index, issues } of result.rejected) {
      if (chunk[index]!.type === "span") rejectedSpans++;
      errorMessage ??= issues.map((issue) => `${issue.path}: ${issue.message}`).join(" ");
    }
  }
  // Protobuf's JSON form writes 64-bit integers as strings. An empty object means full success.
  return NextResponse.json(
    rejectedSpans || errorMessage ? { partialSuccess: { rejectedSpans: String(rejectedSpans), errorMessage: errorMessage ?? "" } } : {},
  );
});

function convert(body: unknown, captureContent: boolean) {
  try {
    return otlpToEvents(body, { captureContent });
  } catch (error) {
    if (!(error instanceof TooManySpans)) throw error;
    throw new AppError("payload_too_large", `Send at most ${MAX_OTLP_SPANS} spans in one request.`);
  }
}

/** Exporters often compress. The size limit applies to the unpacked body, which stops a zip bomb early. */
async function readBody(request: Request, lease: BodyLease): Promise<unknown> {
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
  const limit = env().INGEST_MAX_BODY_BYTES;
  if (!encoding || encoding === "identity") return readJson(request, lease, limit);
  if (encoding !== "gzip") throw new AppError("unsupported_media_type", "Send the body uncompressed or with gzip.");
  if (!request.body) throw new AppError("invalid_request", "The body is empty.");
  const unpacked = new Request(request.url, {
    method: "POST",
    headers: { "content-type": request.headers.get("content-type") ?? "" },
    body: request.body.pipeThrough(new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>),
    duplex: "half",
  } as RequestInit);
  try {
    return await readJson(unpacked, lease, limit);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("invalid_request", "The body is not valid gzip.");
  }
}
