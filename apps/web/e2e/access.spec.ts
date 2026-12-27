import { expect, test } from "@playwright/test";
import { DEMO, linksOn, OWNER } from "./helpers";

const signIn = async (page: import("@playwright/test").Page, email: string, password: string) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
};

test("pages need a session, and a wrong password gives none", async ({ page }) => {
  for (const path of ["/overview", "/traces", "/api-keys", "/settings", "/evaluations/new"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/login/);
  }
  await signIn(page, OWNER.email, "not the password at all");
  await expect(page.getByRole("alert").filter({ hasText: /./ })).toBeVisible();
  await page.goto("/overview");
  await expect(page).toHaveURL(/\/login/);
});

test("signing out ends the session on the server too", async ({ page, context }) => {
  await signIn(page, OWNER.email, OWNER.password);
  await expect(page).toHaveURL(/\/overview$/);
  const cookies = await context.cookies();
  const session = cookies.find((cookie) => cookie.name.includes("session"))!;
  expect(session).toMatchObject({ httpOnly: true, sameSite: "Lax" });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/(login)?$/);
  await context.addCookies([session]);
  await page.goto("/overview");
  await expect(page).toHaveURL(/\/login/);
});

test("one workspace cannot open anything of another", async ({ browser }) => {
  const [demo, owner] = await Promise.all([browser.newContext({ storageState: DEMO.file }), browser.newContext({ storageState: OWNER.file })]);
  const [theirs, mine] = [await demo.newPage(), await owner.newPage()];
  const found = [];
  for (const list of ["/projects", "/traces", "/prompts", "/datasets", "/evaluations"]) found.push((await linksOn(theirs, list)).find((href) => /^\/[a-z]+\/[0-9a-f-]{36}/.test(href)));
  expect(found.every(Boolean)).toBe(true);
  for (const path of [...(found as string[]), "/projects/not-an-id", "/prompts/not-an-id", "/evaluations/not-an-id", "/datasets/not-an-id"]) {
    const response = await mine.goto(path);
    expect(response!.status(), path).toBe(404);
    await expect(mine.getByRole("heading", { name: /not found/i }), path).toBeVisible();
  }
  const project = found[0]!.split("/")[2];
  await mine.goto(`/overview?project=${project}`);
  await expect(mine.getByText("Demo workspace")).toHaveCount(0);
  await Promise.all([demo.close(), owner.close()]);
});

test("a viewer can look but not change, and never sees API keys", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: OWNER.file });
  const page = await owner.newPage();
  await page.goto("/settings");
  // Members are on the settings page or behind a tab of it.
  const tab = page.getByRole("link", { name: /^Members/ });
  if (await tab.count()) await tab.click();
  await page.getByRole("button", { name: "Add member" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Vera Viewer");
  await dialog.getByLabel("Email").fill("viewer@example.test");
  await dialog.getByLabel("Role").selectOption("viewer");
  await dialog.getByLabel("First password").fill("a long viewer password");
  await dialog.getByRole("button", { name: "Add member" }).click();
  await expect(dialog).toBeHidden();
  await owner.close();

  const context = await browser.newContext();
  const viewer = await context.newPage();
  await signIn(viewer, "viewer@example.test", "a long viewer password");
  await expect(viewer).toHaveURL(/\/overview$/);
  await viewer.goto("/api-keys");
  await expect(viewer.getByText("Your role cannot see API keys")).toBeVisible();
  await viewer.goto("/projects");
  await expect(viewer.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(viewer.getByRole("button", { name: "Create project" })).toHaveCount(0);
  await viewer.goto("/alerts");
  await expect(viewer.getByRole("button", { name: "Create alert rule" })).toHaveCount(0);
  await context.close();
});

test("security headers are set and scripts need the nonce", async ({ request }) => {
  const headers = (await request.get("/login")).headers();
  expect(headers["content-security-policy"]).toMatch(/script-src [^;]*'nonce-/);
  expect(headers["content-security-policy"]).not.toMatch(/script-src [^;]*'unsafe-(inline|eval)'/);
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-powered-by"]).toBeUndefined();
});

test("large form bodies are refused before they are read", async ({ playwright, baseURL }) => {
  const anonymous = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  const post = (path: string, size: number, headers: Record<string, string>) => anonymous.post(path, { data: "x".repeat(size), headers }).then((response) => response.status());
  const action = { "next-action": "0".repeat(42), "content-type": "text/plain;charset=UTF-8" };
  const form = { "content-type": "multipart/form-data; boundary=x" };
  for (const path of ["/", "/login", "/traces", "/no-such-page"]) for (const headers of [action, form]) expect(await post(path, 20_000, headers), path).toBe(413);
  // Next.js would answer these with a page too, and read the body for it.
  for (const path of ["/_next/static/x", "/favicon.ico"]) for (const headers of [action, form]) expect(await post(path, 20_000, headers), path).toBe(404);
  for (const headers of [action, form]) expect(await post("/api/unknown", 20_000, headers)).toBe(415);
  await anonymous.dispose();
});
