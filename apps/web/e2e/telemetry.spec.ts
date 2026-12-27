import { execFileSync } from "node:child_process";
import path from "node:path";
import { LLMMonitor } from "@llm-monitor/sdk";
import { expect, test } from "@playwright/test";
import { createKey, createProject, figure, OWNER, watchProblems } from "./helpers";

test.use({ storageState: OWNER.file });
test.describe.configure({ mode: "serial" });

const PROJECT = "Checkout assistant";
let key = "";

test("a project and its API key are created in the interface", async ({ page }) => {
  await createProject(page, PROJECT);
  key = await createKey(page, PROJECT, "checkout service");
  expect(key).toMatch(/^llmm_/);
  // Shown once: neither the page nor its data contains the secret again.
  await page.reload();
  await expect(page.getByRole("region", { name: "API keys" })).toContainText("checkout service");
  expect(await page.content()).not.toContain(key);
});

test("telemetry of both SDKs becomes traces, nested spans and dashboard figures", async ({ page, baseURL }) => {
  const problems = watchProblems(page);
  const monitor = new LLMMonitor({ apiKey: key, baseUrl: baseURL });
  // gpt-4.1-mini costs $0.40 and $1.60 per million tokens: 10,000 in and 5,000 out are $0.012.
  await monitor.withTrace({ name: "answer-order-question", tags: ["e2e"] }, (trace) =>
    trace.withSpan({ name: "agent", kind: "agent", input: "Where is my order?" }, async (agent) => {
      await agent.withSpan({ name: "search orders", kind: "retrieval" }, async (search) => {
        const embed = search.startSpan({ name: "embed question", kind: "embedding", provider: "openai", model: "text-embedding-3-small" });
        embed.end({ inputTokens: 0 });
        // Steps that start in the same millisecond have no defined order.
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const call = agent.startSpan({ name: "write answer", kind: "llm", provider: "openai", model: "gpt-4.1-mini", input: "My key is sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD, mail jane@example.com" });
      call.end({ output: "It arrives tomorrow.", inputTokens: 10_000, outputTokens: 5_000 });
    }),
  );
  await monitor
    .withTrace({ name: "failing-order-question" }, (trace) =>
      trace.withSpan({ name: "write answer", kind: "llm", provider: "openai", model: "gpt-4.1-mini" }, async () => {
        throw new Error("The provider timed out");
      }),
    )
    .catch(() => {});
  expect(await monitor.shutdown()).toBe(true);

  execFileSync("python3", ["-c", `
from llm_monitor import LLMMonitor
monitor = LLMMonitor()
with monitor.start_trace("python-summary") as trace:
    with trace.start_span("summarize", kind="llm", provider="my-company", model="in-house-1") as span:
        span.end(output="Short.", input_tokens=100, output_tokens=20)
assert monitor.shutdown()
`], { env: { ...process.env, PYTHONPATH: path.join(import.meta.dirname, "../../../packages/sdk-python/src"), LLM_MONITOR_API_KEY: key, LLM_MONITOR_BASE_URL: baseURL! } });

  await page.goto("/traces");
  const table = page.getByRole("region", { name: "Traces" });
  await expect(table.getByRole("row")).toHaveCount(4);
  await expect(table.getByRole("row", { name: /python-summary/ })).toContainText("1 unpriced");
  await expect(table.getByRole("row", { name: /failing-order-question/ })).toContainText("Failed");

  // The dashboard is computed from exactly these rows: four model calls, one failed, one priced above zero.
  await page.goto("/overview");
  await expect(figure(page, "Total")).toContainText("4");
  await expect(figure(page, "Failed")).toContainText("1");
  await expect(figure(page, "Error rate")).toContainText("25%");
  await expect(figure(page, "Estimated cost")).toContainText("$0.012");
  await expect(figure(page, "Input tokens")).toContainText("10.1K");
  await expect(page.getByText("without a known price")).toBeVisible();

  await page.goto("/traces?q=answer-order");
  await page.getByRole("link", { name: "answer-order-question" }).click();
  const tree = page.getByRole("tree", { name: "Spans of this trace" });
  await expect(tree.getByRole("treeitem")).toHaveCount(4);
  const levels = await tree.getByRole("treeitem").evaluateAll((items) => items.map((item) => `${item.getAttribute("aria-level")} ${item.querySelector("[title]")?.getAttribute("title")}`));
  expect(levels).toEqual(["1 agent", "2 search orders", "3 embed question", "2 write answer"]);

  await tree.getByRole("treeitem", { name: /write answer/ }).click();
  const detail = page.getByRole("article", { name: "Span write answer" });
  await expect(detail).toContainText("$0.012");
  await expect(detail).toContainText("It arrives tomorrow.");
  await expect(detail).toContainText("2 values masked before storage");
  expect(await page.content()).not.toContain("jane@example.com");
  expect(await page.content()).not.toContain("sk-proj-abcdef");

  // Keyboard: left closes the agent, and its children leave the tree.
  await tree.getByRole("treeitem", { name: /^agent/ }).click();
  await page.keyboard.press("ArrowLeft");
  await expect(tree.getByRole("treeitem")).toHaveCount(1);
  expect(problems).toEqual([]);
});

test("a failed trace shows what went wrong", async ({ page }) => {
  await page.goto("/traces?status=error");
  await page.getByRole("link", { name: "failing-order-question" }).click();
  await expect(page.getByRole("article")).toContainText("The provider timed out");
});

test("an alert fires for the errors and can be acknowledged", async ({ page }) => {
  const { runWorker } = await import("./helpers");
  await page.goto("/alerts");
  await page.getByRole("button", { name: "Create alert rule" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Too many errors");
  await dialog.getByLabel("Project").selectOption({ label: PROJECT });
  await dialog.getByLabel("Alert when above").fill("10");
  await dialog.getByLabel("Only with at least this many calls").fill("2");
  await dialog.getByRole("button", { name: "Create rule" }).click();
  await expect(dialog).toBeHidden();
  runWorker();
  await page.reload();
  const firing = page.getByRole("region", { name: "Firing now" });
  await expect(firing).toContainText("Error rate is 25%");
  await firing.getByRole("button", { name: "Acknowledge Too many errors" }).click();
  await expect(firing).toContainText(OWNER.name);
});

test("a revoked key stops working at once", async ({ page, request }) => {
  const send = () => request.post("/api/v1/ingest", { headers: { authorization: `Bearer ${key}` }, data: { events: [{ id: crypto.randomUUID(), type: "trace", body: { id: "last-trace", name: "last trace", startedAt: new Date().toISOString() } }] } });
  expect(await (await send()).json()).toMatchObject({ accepted: 1 });
  await page.goto("/api-keys");
  await page.getByRole("button", { name: "Revoke checkout service" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Revoke key" }).click();
  // The page behind an open dialog is hidden from roles, so wait for the dialog first.
  await expect(page.getByRole("alertdialog")).toBeHidden();
  await expect(page.getByRole("button", { name: "Revoke checkout service" })).toHaveCount(0);
  expect((await send()).status()).toBe(401);
});
