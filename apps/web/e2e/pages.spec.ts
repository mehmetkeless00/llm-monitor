import { expect, test } from "@playwright/test";
import { allPages, DEMO, expectAccessible, watchProblems } from "./helpers";

test.use({ storageState: DEMO.file });

for (const theme of ["light", "dark"] as const) {
  test(`every page is accessible and free of errors, ${theme}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    const problems = watchProblems(page);
    for (const path of await allPages(page)) {
      await test.step(path, async () => {
        const response = await page.goto(path);
        expect(response?.status(), path).toBe(200);
        await expect(page.locator("main h1"), path).toHaveCount(1);
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${theme}\\b`));
        await expectAccessible(page);
      });
    }
    expect(problems).toEqual([]);
  });
}

test("public pages are accessible", async ({ browser }) => {
  for (const colorScheme of ["light", "dark"] as const) {
    const context = await browser.newContext({ colorScheme, reducedMotion: "reduce" });
    const page = await context.newPage();
    const problems = watchProblems(page);
    for (const path of ["/", "/login"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expectAccessible(page);
    }
    expect(problems).toEqual([]);
    await context.close();
  }
});

test("the command palette opens with the keyboard and finds traces", async ({ page }) => {
  await page.goto("/overview");
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("prompts");
  await page.getByRole("option", { name: "Prompts", exact: true }).click();
  await expect(page).toHaveURL(/\/prompts$/);
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("nothing-has-this-name");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/traces\?q=nothing-has-this-name/);
  await expect(page.getByText("No traces match")).toBeVisible();
});

test("the trace list pages forward and back", async ({ page }) => {
  const names = async (n: number) => {
    await expect(page.getByRole("navigation", { name: "Pages of traces" })).toContainText(`Page ${n}`);
    return page.locator("tbody tr a").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  };
  for (const sort of ["time", "cost"]) {
    await page.goto(`/traces?range=30d&sort=${sort}`);
    const pages = [await names(1)];
    for (const n of [2, 3]) {
      await page.getByRole("link", { name: "Next page" }).click();
      pages.push(await names(n));
    }
    expect(new Set(pages.flat()).size).toBe(pages.flat().length);
    for (const n of [2, 1]) {
      await page.getByRole("link", { name: "Previous page" }).click();
      expect(await names(n)).toEqual(pages[n - 1]);
    }
    await expect(page.getByRole("link", { name: "Previous page" })).toHaveCount(0);
  }
});

test("filters stay in the address and change the figures", async ({ page }) => {
  await page.goto("/overview?range=30d");
  const total = page.locator("dl > div").filter({ hasText: /^Total/ }).locator("dd").first();
  const before = await total.innerText();
  await page.getByLabel("Project").selectOption({ index: 1 });
  await expect(page).toHaveURL(/project=/);
  await expect(total).not.toHaveText(before);
  await page.reload();
  await expect(page.getByLabel("Project")).not.toHaveValue("");
});
