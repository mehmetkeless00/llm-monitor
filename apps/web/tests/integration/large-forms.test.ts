import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/app/[name]/route";
import { createSession } from "@/server/auth/sessions";
import { closeDb } from "@/server/db/client";
import { createDataset, getDataset } from "@/server/services/datasets";
import { addUser, createTenant } from "./helpers";

// Next.js gives cookies only inside its own server. The sessions in them are real.
const jar = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (jar.token ? { value: jar.token } : undefined) }), headers: async () => new Headers() }));

let t: Awaited<ReturnType<typeof createTenant>>;
let datasetId: string;
beforeAll(async () => {
  t = await createTenant();
  datasetId = (await createDataset(t.ctx, t.project.id, { name: "d" })).id;
});
beforeEach(() => signIn(t.ctx));
afterAll(closeDb);

async function signIn({ userId, orgId }: { userId: string; orgId: string }) {
  jar.token = (await createSession(userId, orgId)).token;
}

async function send(name: string, body: unknown, headers: Record<string, string> = {}) {
  const request = new Request(`http://app.test/api/app/${name}`, {
    method: "POST",
    headers: { host: "app.test", origin: "http://app.test", "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await POST(request, { params: Promise.resolve({ name }) });
  return { status: response.status, body: await response.json() };
}
const items = (count: number) => JSON.stringify(Array.from({ length: count }, (_, i) => ({ input: `q${i}`, recordedOutput: "a" })));

it("saves the large forms of a signed-in member", async () => {
  expect(await send("dataset-import", [datasetId, items(2)])).toEqual({ status: 200, body: { ok: true, data: { added: 2 } } });
  expect((await send("dataset-item-save", [datasetId, null, { input: "q" }])).body.ok).toBe(true);
  expect((await getDataset(t.ctx, datasetId, {})).total).toBe(3);
  const run = { datasetId, target: { source: "submitted" }, evaluators: [{ type: "length", params: { min: 1 } }], answers: '["a","b",null]' };
  expect((await send("evaluation-create", [run])).body).toMatchObject({ ok: true, data: { id: expect.any(String) } });
  const messages = [{ role: "user", content: "\u6f22".repeat(100_000) }];
  const prompt = await send("prompt-create", [t.project.id, { name: "p", messages }]);
  expect(prompt.body).toMatchObject({ ok: true });
  // The first version is still a draft, so the service refuses or accepts, but never fails.
  expect((await send("prompt-version-create", [prompt.body.data.id, { messages }])).status).toBe(200);
});

it("refuses strangers before the body is read", async () => {
  for (const token of [undefined, "made-up"]) {
    jar.token = token;
    expect((await send("dataset-import", "not even JSON")).body.error.code).toBe("unauthenticated");
  }
});

it("refuses other sites and unknown forms", async () => {
  for (const origin of ["https://evil.test", "null", ""]) expect((await send("dataset-import", [datasetId, items(1)], { origin })).status).toBe(403);
  for (const name of ["nothing", "constructor", "__proto__"]) expect((await send(name, [])).status).toBe(404);
  expect((await send("dataset-import", {})).status).toBe(400);
  for (const body of [[], [null], ["a"], [{ answers: 5 }]]) for (const name of ["evaluation-create", "dataset-import", "dataset-item-save", "prompt-create"]) {
    expect(await send(name, body), name).toMatchObject({ status: 200, body: { ok: false } });
  }
  // The first of several proxies names the address that the browser used.
  expect((await send("dataset-import", [datasetId, "["], { host: "app:3100", "x-forwarded-host": "app.test, inner" })).status).toBe(200);
});

it("limits size and number of values", async () => {
  expect((await send("dataset-import", ["x".repeat(9_000_001)])).status).toBe(413);
  expect((await send("evaluation-create", `[${"{},".repeat(60_000)}{}]`)).status).toBe(413);
  expect((await send("dataset-import", [datasetId, items(1), Array.from({ length: 50 }, () => ({}))])).status).toBe(413);
  // The same inside the text of a field.
  expect((await send("dataset-import", [datasetId, `[${"{},".repeat(210_000)}{}]`])).body).toMatchObject({ ok: false, message: expect.stringContaining("values") });
  const run = { datasetId, target: { source: "submitted" }, evaluators: [], answers: `[${"{},".repeat(60_000)}{}]` };
  expect((await send("evaluation-create", [run])).body).toMatchObject({ ok: false, message: "The answers have too many values." });
});

it("a body that ends early is the client's problem, not an error of the server", async () => {
  const body = new ReadableStream({ start: (stream) => (stream.enqueue(new TextEncoder().encode("[")), stream.error(new Error("aborted"))) });
  const request = new Request("http://app.test/api/app/dataset-import", { method: "POST", headers: { host: "app.test", origin: "http://app.test", "content-type": "application/json" }, body, duplex: "half" } as RequestInit);
  expect((await POST(request, { params: Promise.resolve({ name: "dataset-import" }) })).status).toBe(400);
});

it("another workspace's records are not found, and a viewer cannot write", async () => {
  const before = (await getDataset(t.ctx, datasetId, {})).total;
  const stranger = await createTenant();
  await signIn(stranger.ctx);
  const messages = [{ role: "user", content: "a" }];
  const attempts: [string, unknown[]][] = [
    ["dataset-import", [datasetId, items(1)]],
    ["dataset-item-save", [datasetId, null, { input: "q" }]],
    ["evaluation-create", [{ datasetId, target: { source: "recorded" }, evaluators: [{ type: "length", params: { min: 1 } }] }]],
    ["prompt-create", [t.project.id, { name: randomUUID(), messages }]],
    ["prompt-version-create", [randomUUID(), { messages }]],
    ["prompt-draft-update", [randomUUID(), { messages }]],
  ];
  for (const [name, args] of attempts) expect((await send(name, args)).body, name).toMatchObject({ ok: false, message: expect.stringMatching(/not found/i) });
  await signIn(await addUser(t.org.id, t.org.name, "viewer"));
  expect((await send("dataset-import", [datasetId, items(1)])).body.ok).toBe(false);
  expect((await getDataset(t.ctx, datasetId, {})).total).toBe(before);
});
