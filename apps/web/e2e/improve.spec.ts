import { readFile } from "node:fs/promises";
import { LLMMonitor, renderPrompt } from "@llm-monitor/sdk";
import { expect, test } from "@playwright/test";
import { createKey, createProject, figure, OWNER } from "./helpers";

test.use({ storageState: OWNER.file });

const PROJECT = "Support bot";

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ storageState: OWNER.file });
  await createProject(page, PROJECT);
  await page.close();
});

test("a prompt is written, published, changed, compared and loaded by an application", async ({ page, baseURL }) => {
  const key = await createKey(page, PROJECT, "prompt reader");
  await page.goto("/prompts/new");
  await page.getByLabel("Project").selectOption({ label: PROJECT });
  await page.getByLabel("Name").fill("Support answer");
  await page.getByLabel("Text of message 1").fill("You answer questions about {{ product }}.");
  await page.getByLabel("Text of message 2").fill("{{ question }}");
  await page.getByRole("button", { name: "Create prompt" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Support answer" })).toBeVisible();

  const load = async () => {
    const prompt = await new LLMMonitor({ apiKey: key, baseUrl: baseURL }).getPrompt("support-answer");
    return prompt && { version: prompt.version, text: renderPrompt(prompt, { product: "bikes", question: "Is it blue?" })[0]!.content };
  };
  expect(await load()).toBeNull();

  const publish = async (version: number) => {
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Publish version" }).click();
    await expect(page.getByRole("link", { name: `Version ${version}` })).toContainText("Published");
  };
  await publish(1);
  expect(await load()).toEqual({ version: 1, text: "You answer questions about bikes." });

  await page.getByRole("button", { name: "New version from this" }).click();
  await page.getByLabel("Text of message 1").fill("You answer questions about {{ product }} in one sentence.");
  await page.getByLabel("What changed").fill("Shorter answers");
  // Leaving with unsaved text asks first, and staying keeps the text.
  const questions: string[] = [];
  page.once("dialog", (dialog) => {
    questions.push(dialog.message());
    void dialog.dismiss();
  });
  await page.getByRole("link", { name: /Version 1/ }).click();
  await expect(page.getByLabel("What changed")).toHaveValue("Shorter answers");
  expect(questions).toEqual(["Leave without saving? What you typed will be lost."]);
  await page.getByRole("button", { name: "Create draft" }).click();
  await expect(page.getByRole("link", { name: /Version 2/ })).toContainText("Draft");
  // A draft changes nothing for applications.
  expect((await load())?.version).toBe(1);

  await page.getByLabel(/Compare/).selectOption({ label: "Version 1" });
  await expect(page.getByRole("heading", { name: "Version 1 compared with version 2" })).toBeVisible();
  await expect(page.getByText("1 line added, 1 line removed")).toBeVisible();
  await page.getByRole("link", { name: /Version 2/ }).click();
  await publish(2);
  expect(await load()).toEqual({ version: 2, text: "You answer questions about bikes in one sentence." });
});

test("recorded answers are scored by a deterministic evaluation", async ({ page }) => {
  await page.goto("/datasets");
  await page.getByRole("button", { name: "Create dataset" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Project").selectOption({ label: PROJECT });
  await dialog.getByLabel("Name").fill("Capitals");
  await dialog.getByRole("button", { name: "Create dataset" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Capitals" })).toBeVisible();

  await page.getByRole("button", { name: "Import JSON" }).click();
  await dialog.getByLabel("JSON", { exact: true }).fill("[{ not json");
  await dialog.getByRole("button", { name: "Import items" }).click();
  await expect(dialog.getByLabel("JSON", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await dialog.getByLabel("JSON", { exact: true }).fill(JSON.stringify([
    { input: "Capital of France?", expected: "Paris", recordedOutput: "Paris" },
    { input: "Capital of Italy?", expected: "Rome", recordedOutput: "Rome" },
    { input: "Capital of Spain?", expected: "Madrid", recordedOutput: "Barcelona" },
    { input: "Capital of Peru?", expected: "Lima", recordedOutput: "Lima" },
  ]));
  await dialog.getByRole("button", { name: "Import items" }).click();
  await expect(dialog).toBeHidden();

  await page.goto("/evaluations/new");
  await page.getByLabel("Dataset").selectOption({ label: "Capitals" });
  await page.getByRole("button", { name: "Run evaluation" }).click();
  await expect(page.getByText("Add at least one evaluator.")).toBeVisible();
  await page.getByLabel("Add an evaluator").selectOption("exact_match");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("button", { name: "Run evaluation" }).click();

  await expect(page).toHaveURL(/\/evaluations\/[0-9a-f-]{36}$/);
  await expect(figure(page, "Passed")).toHaveText("75%");
  await expect(figure(page, "Items")).toHaveText("3 passed, 1 failed");
  await page.getByRole("link", { name: /^Failed/ }).click();
  await expect(page.getByRole("list", { name: "Results" }).getByText("Barcelona")).toBeVisible();
});

test("a large file of one long line is imported without freezing the page", async ({ page }) => {
  await page.goto("/datasets");
  await page.getByRole("button", { name: "Create dataset" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Project").selectOption({ label: PROJECT });
  await dialog.getByLabel("Name").fill("Long texts");
  await dialog.getByRole("button", { name: "Create dataset" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Long texts" })).toBeVisible();

  await page.getByRole("button", { name: "Import JSON" }).click();
  // The line breaks double in the request, which is then larger than a Server Action may be.
  const items = Array.from({ length: 38 }, (_, i) => ({ input: `${i} "\u015f"\n`.repeat(9_000) }));
  await dialog.getByLabel("File").setInputFiles({ name: "long.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(items)) });
  await expect(dialog.getByText(/only its beginning is shown/)).toBeVisible();
  await dialog.getByRole("button", { name: "Import items" }).click();
  await expect(page.getByText("38 items imported")).toBeVisible();

  // The list holds the start of each value only. The editor loads all of it.
  await page.getByRole("button", { name: "Edit item 2", exact: true }).click();
  await expect(dialog.getByLabel("Input")).toHaveValue(items[1]!.input);
  await dialog.getByLabel("Input").fill('{"question": "short"}');
  await dialog.getByRole("button", { name: "Save item" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("cell", { name: '{"question": "short"}' })).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Export JSON" }).click()]);
  const exported = JSON.parse(await readFile(await download.path(), "utf8")) as { items: { input: unknown }[] };
  expect(exported.items.map(({ input }) => input)).toEqual(items.map(({ input }, i) => (i === 1 ? { question: "short" } : input)));
});
