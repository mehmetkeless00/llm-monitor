import { execFileSync } from "node:child_process";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";

export const OWNER = { file: "e2e/.auth/owner.json", name: "Test Owner", email: "owner@example.test", password: "a long test password 1", workspace: "Test workspace" };
export const DEMO = { file: "e2e/.auth/demo.json" };

const root = path.join(import.meta.dirname, "..");
const databaseUrl = () => process.env.E2E_DATABASE_URL ?? "postgres://llm_monitor@127.0.0.1:5545/llm_monitor_e2e";

/** Runs every background job once, instead of waiting for the next minute. */
export const runWorker = () =>
  execFileSync(process.execPath, ["dist/worker.mjs", "--once"], {
    cwd: root,
    env: { ...process.env, NODE_ENV: "production", DATABASE_URL: databaseUrl(), AUTH_SECRET: "e2e-secret-e2e-secret-e2e-secret-e2e-secret", APP_URL: "http://localhost:3101", LOG_LEVEL: "warn" },
  });

/** Fails the test for anything the browser reports: script errors, refused scripts or styles, failed hydration. */
export function watchProblems(page: Page): string[] {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`${page.url()}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`${page.url()}: ${message.text()}`);
  });
  return problems;
}

export async function createProject(page: Page, name: string): Promise<string> {
  await page.goto("/projects");
  await page.getByRole("button", { name: "Create project" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  return new URL(page.url()).pathname.split("/").pop()!;
}

/** Creates a key in the interface and returns the secret, which is shown only there. */
export async function createKey(page: Page, project: string, name: string, environment = "production"): Promise<string> {
  await page.goto("/api-keys");
  await page.getByRole("button", { name: "Create API key" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Project").selectOption({ label: project });
  await dialog.getByLabel("Environment").selectOption({ label: environment });
  await dialog.getByRole("button", { name: "Create API key" }).click();
  const secret = await dialog.getByTestId("api-key-secret").inputValue();
  await dialog.getByRole("button", { name: "I have stored the key" }).click();
  await expect(dialog).toBeHidden();
  return secret;
}

/** The value shown under a label in the figures of a page. */
export const figure = (scope: Page | Locator, label: string) => scope.locator("dl > div").filter({ has: scope.locator("dt", { hasText: new RegExp(`^${label}`) }) }).locator("dd").first();

export async function expectAccessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map(({ id, nodes }) => `${id}: ${nodes.slice(0, 3).map((node) => `${node.target.join(" ")} (${node.failureSummary?.split("\n")[1]?.trim()})`).join(" | ")}`)).toEqual([]);
}

/** Where the links of a page lead, read after its content has replaced the skeleton. */
export async function linksOn(page: Page, path: string): Promise<string[]> {
  await page.goto(path);
  await expect(page.locator("main h1")).toBeVisible();
  return page.locator("main a").evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute("href") ?? ""));
}

/** Every page, with one real id for each kind of detail page. Works for any signed-in user that has data. */
export async function allPages(page: Page): Promise<string[]> {
  const first = async (list: string, pattern: RegExp) => {
    const links = await linksOn(page, list);
    const found = links.find((href) => pattern.test(href));
    if (!found) throw new Error(`No link like ${pattern} on ${list}`);
    return found;
  };
  const uuid = "[0-9a-f-]{36}";
  return [
    "/overview",
    "/traces",
    await first("/traces", new RegExp(`^/traces/${uuid}/`)),
    "/analytics",
    "/models",
    "/alerts",
    "/evaluations",
    "/evaluations/new",
    await first("/evaluations", new RegExp(`^/evaluations/${uuid}`)),
    "/datasets",
    await first("/datasets", new RegExp(`^/datasets/${uuid}`)),
    "/prompts",
    "/prompts/new",
    await first("/prompts", new RegExp(`^/prompts/${uuid}`)),
    "/projects",
    await first("/projects", new RegExp(`^/projects/${uuid}`)),
    "/api-keys",
    "/settings",
    "/docs",
  ];
}
