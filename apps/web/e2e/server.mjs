// Starts the built app the way the Docker image does: erase the test database,
// migrate, seed the demo workspace, then run the standalone server and one worker.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const root = path.join(import.meta.dirname, "..");
const server = path.join(root, ".next/standalone/apps/web");
if (!existsSync(path.join(server, "server.js"))) {
  console.error("No production build found. Run `pnpm --filter web build` first.");
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!new URL(url).pathname.endsWith("_e2e")) throw new Error("E2E tests erase their database. Its name must end in _e2e.");
const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
await client.end();

cpSync(path.join(root, ".next/static"), path.join(server, ".next/static"), { recursive: true });
const run = (file) => execFileSync(process.execPath, [file], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
run("scripts/build.mjs");
run("dist/migrate.mjs");
run("dist/seed.mjs");

const children = [spawn(process.execPath, [path.join(server, "server.js")], { stdio: "inherit" }), spawn(process.execPath, ["dist/worker.mjs"], { cwd: root, stdio: "inherit" })];
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => children.forEach((child) => child.kill(signal)));
children[0].on("exit", (code) => {
  children[1].kill();
  process.exit(code ?? 0);
});
