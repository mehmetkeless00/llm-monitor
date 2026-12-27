import "server-only";
import { z } from "zod";

const optional = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);
const flag = (fallback: boolean) =>
  z
    .enum(["true", "false", ""])
    .optional()
    .transform((value) => (value ? value === "true" : fallback));

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_URL: z.url().default("http://localhost:3100"),
  AUTH_SECRET: z.string().min(32, "AUTH_SECRET must be at least 32 characters. Generate one: openssl rand -hex 32"),
  DEMO_MODE: flag(false),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  TRUST_PROXY: flag(false),
  /** Proxies between the internet and the app. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(1).max(10).default(1),
  INGEST_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  INGEST_EVENTS_PER_MINUTE: z.coerce.number().int().min(500).default(60_000),
  INGEST_MAX_BODY_BYTES: z.coerce.number().int().min(1024).max(32 * 1024 * 1024).default(4 * 1024 * 1024),
  OLLAMA_BASE_URL: optional,
  OPENAI_API_KEY: optional,
  OPENAI_BASE_URL: optional,
  ANTHROPIC_API_KEY: optional,
  GEMINI_API_KEY: optional,
  SETUP_TOKEN: optional.refine((value) => !value || value.length >= 16, "SETUP_TOKEN must be at least 16 characters."),
});

export type Env = z.infer<typeof schema>;
let cached: Env | undefined;

/** Read on first use, not at import, so `next build` needs no secrets. */
export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid environment:\n  ${problems.join("\n  ")}`);
  }
  return (cached = parsed.data);
}
