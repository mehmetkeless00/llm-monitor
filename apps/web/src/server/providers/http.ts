import "server-only";
import { z } from "zod";
import { ProviderError, type ProviderErrorKind } from "./types";

/** Long enough for a small local model that must load first. */
export const TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_TOKENS = 4_096;

const kindOf = (status: number): ProviderErrorKind => {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "unavailable" : "bad_request";
};

/** `error.type` or `error.code`, when it looks like an identifier. Messages may quote the prompt or the key. */
function errorCode(body: unknown): string | null {
  const error = (body as { error?: { code?: unknown; type?: unknown; status?: unknown } } | null)?.error;
  for (const value of [error?.code, error?.type, error?.status]) {
    if (typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{1,59}$/.test(value)) return value;
  }
  return null;
}

/** One JSON request. Every failure becomes a ProviderError that is safe to show. */
export async function postJson<T>(options: {
  label: string;
  url: string;
  headers?: Record<string, string>;
  body: unknown;
  schema: z.ZodType<T>;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ data: T; latencyMs: number }> {
  const { label, signal, timeoutMs = TIMEOUT_MS } = options;
  const timeout = AbortSignal.timeout(timeoutMs);
  const started = performance.now();
  let status: number;
  let body: unknown;
  try {
    const response = await fetch(options.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify(options.body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      // A redirect would carry the key and the prompt to another host.
      redirect: "error",
    });
    status = response.status;
    const text = await response.text();
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  } catch {
    if (signal?.aborted) throw new ProviderError("cancelled", `The call to ${label} was cancelled.`);
    if (timeout.aborted) throw new ProviderError("timeout", `${label} did not answer within ${Math.round(timeoutMs / 1000)} seconds.`);
    throw new ProviderError("unavailable", `${label} could not be reached.`);
  }
  const latencyMs = Math.round(performance.now() - started);
  if (status < 200 || status > 299) {
    const code = errorCode(body);
    throw new ProviderError(kindOf(status), `${label} answered with status ${status}${code ? ` (${code})` : ""}.`, status);
  }
  const parsed = options.schema.safeParse(body);
  if (!parsed.success) throw new ProviderError("invalid_response", `${label} sent an answer in an unknown format.`, status);
  return { data: parsed.data, latencyMs };
}

/** An empty answer is not a bad answer. It is reported as a failure of the call. */
export function requireText(label: string, text: string, outOfTokens: boolean): string {
  if (text.trim()) return text;
  throw outOfTokens
    ? new ProviderError("invalid_response", `${label} used all output tokens before it wrote an answer.`)
    : new ProviderError("invalid_response", `${label} sent an empty answer.`);
}

export const declined = (label: string) => new ProviderError("refused", `${label} declined to answer.`);
export const tokens = z.number().int().min(0).nullish();
export const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, "")}${path}`;
