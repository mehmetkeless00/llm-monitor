import { expect, test } from "@playwright/test";
import { allPages, DEMO } from "./helpers";

test.use({ storageState: DEMO.file });

test("no page scrolls sideways on a small phone", async ({ page }) => {
  test.setTimeout(120_000);
  const wide: string[] = [];
  for (const path of ["/", ...(await allPages(page))]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 0) wide.push(`${path}: ${over}px`);
  }
  expect(wide).toEqual([]);
});

test("navigation works from the menu", async ({ page }) => {
  await page.goto("/overview");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("dialog").getByRole("link", { name: "Model comparison" }).click();
  await expect(page).toHaveURL(/\/models$/);
  await expect(page.getByRole("dialog")).toBeHidden();
});
