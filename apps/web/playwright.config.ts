import { defineConfig, devices } from "@playwright/test";

const databaseUrl = process.env.E2E_DATABASE_URL ?? "postgres://llm_monitor@127.0.0.1:5545/llm_monitor_e2e";
const port = 3101;
export const SETUP_TOKEN = "e2e-setup-token-0123456789";

/** Tests run against the production build, with a database of their own that is erased first. */
export default defineConfig({
  testDir: "e2e",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  // One browser at a time: development happens on 8 GB of RAM.
  workers: process.env.CI ? 2 : 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    // For a machine that has another Chromium build than the one this version of Playwright downloads.
    launchOptions: { executablePath: process.env.E2E_CHROMIUM || undefined },
    baseURL: `http://localhost:${port}`, trace: "retain-on-failure", screenshot: "only-on-failure",
  },
  projects: [
    { name: "setup", testMatch: "setup.spec.ts" },
    { name: "desktop", testIgnore: ["setup.spec.ts", "mobile.spec.ts"], dependencies: ["setup"], use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", testMatch: "mobile.spec.ts", dependencies: ["setup"], use: { ...devices["Pixel 7"], viewport: { width: 360, height: 740 } } },
  ],
  webServer: {
    command: "node e2e/server.mjs",
    url: `http://localhost:${port}/api/v1/health`,
    timeout: 180_000,
    reuseExistingServer: false,
    stdout: "ignore",
    stderr: "pipe",
    env: {
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: "e2e-secret-e2e-secret-e2e-secret-e2e-secret",
      APP_URL: `http://localhost:${port}`,
      PORT: String(port),
      LISTEN_HOST: "localhost",
      DEMO_MODE: "true",
      SETUP_TOKEN,
      LOG_LEVEL: "warn",
      NODE_ENV: "production",
    },
  },
});
