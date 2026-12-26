export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://llm_monitor@127.0.0.1:5545/llm_monitor_test";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AUTH_SECRET = "test-secret-test-secret-test-secret-test";
process.env.APP_URL = "http://localhost:3100";
process.env.LOG_LEVEL = "silent";
process.env.DATABASE_POOL_MAX = "5";
process.env.DEMO_MODE = "true";
