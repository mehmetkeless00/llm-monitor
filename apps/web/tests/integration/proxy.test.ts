import { NextRequest } from "next/server";
import { afterAll, expect, it } from "vitest";
import { proxy } from "@/proxy";
import { createSession } from "@/server/auth/sessions";
import { closeDb } from "@/server/db/client";
import { createTenant } from "./helpers";

afterAll(closeDb);

/** `length: null` sends the body in pieces, as Next.js does when it forwards an action to itself. */
async function post(size: number, { length = String(size) as string | null, path = "/overview", token = "" } = {}) {
  const pieces = new ReadableStream({
    pull(stream) {
      if (size <= 0) return stream.close();
      stream.enqueue(new Uint8Array(Math.min(size, 10_000)));
      size -= 10_000;
    },
  });
  const headers = { "next-action": "0".repeat(42), "content-type": "text/plain", ...(length === null ? {} : { "content-length": length }), ...(token ? { cookie: `llm_monitor_session=${token}` } : {}) };
  const request = new NextRequest(`http://app.test${path}`, { method: "POST", headers, body: pieces, duplex: "half" } as ConstructorParameters<typeof NextRequest>[1]);
  return (await proxy(request)).status;
}

it("strangers send small forms only, with or without a length", async () => {
  for (const length of [undefined, null]) {
    expect(await post(16_000, { length })).toBe(200);
    expect(await post(16_001, { length })).toBe(413);
    expect(await post(16_001, { length, token: "made-up" })).toBe(413);
    expect(await post(9_000_000, { length })).toBe(413);
  }
  for (const length of ["+5", "", "1e1", "abc", "-1"]) expect([200, 413]).toContain(await post(5, { length }));
  expect(await post(5, { length: "abc" })).toBe(413);
});

it("members send larger ones, but not without end", async () => {
  const { ctx } = await createTenant();
  const { token } = await createSession(ctx.userId, ctx.orgId);
  for (const length of [undefined, null]) {
    expect(await post(100_000, { length, token })).toBe(200);
    expect(await post(131_073, { length, token })).toBe(413);
  }
  for (let i = 2; i < 30; i++) expect(await post(20_000, { token })).toBe(200);
  expect(await post(20_000, { token })).toBe(429);
  expect(await post(1_000, { token })).toBe(200);
});

it("actions have no business at addresses that are not pages", async () => {
  expect(await post(5, { path: "/api/unknown" })).toBe(415);
  for (const path of ["/_next/static/x", "/favicon.ico"]) expect(await post(5, { path })).toBe(404);
});
