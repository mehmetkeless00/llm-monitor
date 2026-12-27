import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BodyLease, countSeparators, countValues } from "./body-budget";
import { AppError } from "./errors";
import { logger } from "./logger";

type Handler<Context> = (request: Request, context: Context, lease: BodyLease) => Promise<Response>;
/** Far above any real batch: 4 MB of OTLP hold about 300,000. */
const MAX_VALUES = 400_000;

/** Wraps a route handler: request id, one error format, no leaked internals. */
export function route<Context = unknown>(name: string, handler: Handler<Context>) {
  return async (request: Request, context: Context): Promise<Response> => {
    const requestId = randomUUID();
    const started = performance.now();
    const lease = new BodyLease();
    let response: Response;
    try {
      response = await handler(request, context, lease);
    } catch (error) {
      response = errorResponse(error, requestId, name);
    } finally {
      lease.release();
    }
    response.headers.set("x-request-id", requestId);
    response.headers.set("cache-control", "no-store");
    logger.info({
      requestId,
      route: name,
      method: request.method,
      status: response.status,
      ms: Math.round(performance.now() - started),
    });
    return response;
  };
}

function errorResponse(error: unknown, requestId: string, name: string): Response {
  if (error instanceof z.ZodError) {
    error = new AppError("invalid_request", "The request is not valid.", { details: issues(error) });
  }
  if (error instanceof AppError) {
    return Response.json(
      { error: { code: error.code, message: error.message, details: error.options.details, requestId } },
      { status: error.status, headers: error.options.headers },
    );
  }
  logger.error({ requestId, route: name, err: safeError(error) }, "unhandled error");
  return Response.json(
    { error: { code: "internal", message: "Something went wrong on the server.", requestId } },
    { status: 500 },
  );
}

/** Drizzle puts query parameters, which may hold prompt text, in its messages. */
export function safeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const cause = error.cause as { code?: string; message?: string; constraint?: string } | undefined;
  const isQuery = error.message.startsWith("Failed query");
  return {
    type: error.name,
    message: isQuery ? "Failed query" : error.message,
    code: cause?.code ?? (error as { code?: string }).code,
    cause: cause?.message?.slice(0, 200),
    constraint: cause?.constraint,
    stack: isQuery ? undefined : error.stack,
  };
}

/** Paths and messages only. Zod issues can carry the rejected input. */
export function issues(error: z.ZodError, limit = 20): { path: string; message: string }[] {
  return error.issues.slice(0, limit).map((issue) => ({ path: issue.path.join("."), message: issue.message }));
}

/** Reads a JSON body and stops as soon as it passes the limit, whatever Content-Length claims. */
export async function readJson(request: Request, lease: BodyLease, maxBytes: number, maxValues = MAX_VALUES): Promise<unknown> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    throw new AppError("unsupported_media_type", "Send the body as application/json.");
  }
  const tooLarge = () => new AppError("payload_too_large", `The body is larger than ${maxBytes} bytes.`);
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge();
  if (!request.body) throw new AppError("invalid_request", "The body is empty.");

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) throw tooLarge();
      lease.hold(chunk.byteLength);
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    // The client went away, or compressed data was broken.
    throw new AppError("invalid_request", "The body could not be read to its end.");
  }
  const body = Buffer.concat(chunks);
  const values = countValues(body, maxValues);
  if (values > maxValues) throw new AppError("payload_too_large", `The body holds more than ${maxValues} values. Send smaller batches.`);
  await lease.startWork(size, countSeparators(body));
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new AppError("invalid_request", "The body is not valid JSON.");
  }
}
