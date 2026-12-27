import { NextResponse, type NextRequest } from "next/server";
import { sessionCookie } from "./server/auth/cookie-names";
import { readSession } from "./server/auth/sessions";
import { rateLimit } from "./server/lib/rate-limit";

/** Enough for signing in and setup. */
const MAX_ANONYMOUS_BYTES = 16_000;
/** Same as `serverActions.bodySizeLimit`. Larger forms go through `/api/app`. */
const MAX_ACTION_BYTES = 128 * 1024;
const refuse = (status: number, text: string) => new NextResponse(text, { status, headers: { "cache-control": "no-store" } });

/**
 * Next.js turns the body of a Server Action into objects before our code runs, on any
 * path and also for strangers, and a few megabytes can become hundreds. So the size is
 * checked here, before anything is decoded.
 */
async function refuseBody(request: NextRequest): Promise<NextResponse | null> {
  if (request.method === "GET" || request.method === "HEAD") return null;
  // Only reached with the marks of an action, see `matcher`. No action lives there.
  const { pathname } = request.nextUrl;
  if (pathname.startsWith("/api/")) return NextResponse.json({ error: { code: "unsupported_media_type", message: "Send the body as application/json." } }, { status: 415, headers: { "cache-control": "no-store" } });
  if (/^\/_next\/|\.(ico|svg)$/.test(pathname)) return refuse(404, "Not found");
  const length = request.headers.get("content-length");
  const size = length === null ? await countBytes(request) : Number(length);
  if (size <= MAX_ANONYMOUS_BYTES) return null;
  // Also when the length is not a number.
  if (!(size <= MAX_ACTION_BYTES)) return refuse(413, "The body is too large.");
  const token = request.cookies.get(sessionCookie())?.value;
  const user = token ? await readSession(token) : null;
  if (!user) return refuse(413, "The body is too large.");
  try {
    await rateLimit(`large-action:${user.userId}`, 30, 60);
    return null;
  } catch {
    return refuse(429, "Too many large forms. Try again in a minute.");
  }
}

/**
 * The size of a body without Content-Length. Next.js sends those to itself, when an action
 * belongs to another page. It reads and keeps no more than `proxyClientMaxBodySize`.
 */
async function countBytes(request: NextRequest): Promise<number> {
  let size = 0;
  if (request.body) for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) if ((size += chunk.byteLength) > MAX_ACTION_BYTES) break;
  return size;
}

/** Security headers for pages. Next.js reads the nonce from the request's CSP header. */
export async function proxy(request: NextRequest) {
  const refused = await refuseBody(request);
  if (refused) return refused;
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const dev = process.env.NODE_ENV === "development";
  const https = process.env.APP_URL?.startsWith("https://");
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    // Charts and Radix position elements with style attributes.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${dev ? " ws:" : ""}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(https ? ["upgrade-insecure-requests"] : []),
  ].join("; ");

  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", csp);
  if (https) response.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  return response;
}

export const config = {
  matcher: [
    { source: "/((?!api/|_next/static|_next/image|favicon.ico|icon.svg).*)" },
    // Next.js answers unknown addresses with a page, and pages accept actions.
    { source: "/:path*", has: [{ type: "header", key: "next-action" }] },
    { source: "/:path*", has: [{ type: "header", key: "content-type", value: "(?:multipart/form-data|application/x-www-form-urlencoded).*" }] },
  ],
};
