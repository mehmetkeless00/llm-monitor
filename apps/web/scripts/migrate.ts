import path from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, db } from "../src/server/db/client";

await migrate(db(), { migrationsFolder: path.join(import.meta.dirname, "../drizzle") });
await closeDb();
console.log("Migrations applied.");
