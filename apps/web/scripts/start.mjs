// Starts the production build the way the Docker image does. `next start` does not
// support the standalone output.
import { cpSync, existsSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const server = path.join(root, ".next/standalone/apps/web");
if (!existsSync(path.join(server, "server.js"))) {
  console.error("No production build found. Run `pnpm build` first.");
  process.exit(1);
}
const envFile = path.join(root, "../../.env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
process.env.PORT ||= "3100";
process.env.HOSTNAME = process.env.LISTEN_HOST || "127.0.0.1";
cpSync(path.join(root, ".next/static"), path.join(server, ".next/static"), { recursive: true });
await import(path.join(server, "server.js"));
