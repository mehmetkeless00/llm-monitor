// Bundles the worker, migration and seed scripts into dist/, so a production
// image needs neither TypeScript nor node_modules to run them.
import { build } from "esbuild";

await build({
  entryPoints: { worker: "src/worker/main.ts", migrate: "scripts/migrate.ts", seed: "scripts/seed.ts" },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  conditions: ["react-server"],
  // pg loads this only when asked for the native driver.
  external: ["pg-native"],
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  logLevel: "warning",
});
