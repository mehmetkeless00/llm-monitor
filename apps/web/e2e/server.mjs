// Starts the built app the way the Docker image does: erase the test database,
// migrate, seed the demo workspace, then run the server and one worker.
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import pg from "pg";

const root = path.join(import.meta.dirname, "..");
const url = process.env.DATABASE_URL;
if (!new URL(url).pathname.endsWith("_e2e")) throw new Error("E2E tests erase their database. Its name must end in _e2e.");
const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
await client.end();

const run = (file) => execFileSync(process.execPath, [file], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
run("scripts/build.mjs");
run("dist/migrate.mjs");
run("dist/seed.mjs");

const children = [spawn(process.execPath, ["scripts/start.mjs"], { cwd: root, stdio: "inherit" }), spawn(process.execPath, ["dist/worker.mjs"], { cwd: root, stdio: "inherit" })];
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => children.forEach((child) => child.kill(signal)));
children[0].on("exit", (code) => {
  children[1].kill();
  process.exit(code ?? 0);
});
