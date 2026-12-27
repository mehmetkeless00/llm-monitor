import { expect, test } from "@playwright/test";
import { SETUP_TOKEN } from "../playwright.config";
import { DEMO, OWNER } from "./helpers";

test("the first person needs the setup token to create the workspace", async ({ page }) => {
  await page.goto("/setup");
  const fill = async (token: string) => {
    await page.getByLabel("Workspace name").fill(OWNER.workspace);
    await page.getByLabel("Your name").fill(OWNER.name);
    await page.getByLabel("Email").fill(OWNER.email);
    await page.getByLabel("Password").fill(OWNER.password);
    await page.getByLabel("Setup token").fill(token);
    await page.getByRole("button", { name: "Create workspace" }).click();
  };
  await fill("not-the-setup-token");
  await expect(page.getByRole("alert").filter({ hasText: /token/i })).toBeVisible();
  await fill(SETUP_TOKEN);
  await expect(page).toHaveURL(/\/overview$/);
  // Nothing was sent yet: instructions, not a dashboard full of zeros.
  await expect(page.getByRole("heading", { level: 1, name: "Send your first trace" })).toBeVisible();
  await page.context().storageState({ path: OWNER.file });

  await page.context().clearCookies();
  await page.goto("/setup");
  await expect(page).toHaveURL(/\/login$/);
});

test("the demo opens without an account", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "Explore the demo" }).click();
  await expect(page).toHaveURL(/\/overview$/);
  await expect(page.getByTestId("demo-banner")).toContainText("synthetic");
  await page.context().storageState({ path: DEMO.file });
});
