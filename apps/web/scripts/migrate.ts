import path from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, db } from "../src/server/db/client";
import { syncCatalog } from "../src/server/services/pricing";

await migrate(db(), { migrationsFolder: path.join(import.meta.dirname, "../drizzle") });
// Without prices every call would be stored as unpriced until the worker runs.
const prices = await syncCatalog();
await closeDb();
console.log(`Migrations applied. Price catalogue ${prices.version}: ${prices.added} added, ${prices.unchanged} unchanged.`);
if (prices.conflicting) console.warn(`${prices.conflicting} catalogue prices differ from stored ones and were left alone. Give them a new effectiveFrom.`);
