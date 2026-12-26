import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { TEST_DATABASE_URL } from "./env";

export default async function setup() {
  if (!new URL(TEST_DATABASE_URL).pathname.endsWith("_test")) {
    throw new Error("Integration tests erase their database. Its name must end in _test.");
  }
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  await client.query("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
  await migrate(drizzle(client), { migrationsFolder: path.join(import.meta.dirname, "../../drizzle") });
  await client.end();
}
