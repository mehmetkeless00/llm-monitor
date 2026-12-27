import "server-only";
import pino from "pino";

/** Never log payloads, metadata, keys or tokens. The redact list is a second net. */
export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  base: { service: "llm-monitor" },
  // `safeError` has already chosen what to log. pino's own serializer would replace the type.
  serializers: { err: (value: unknown) => value },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: ["*.password", "*.authorization", "*.cookie", "*.token", "*.apiKey", "*.input", "*.output", "*.metadata"],
    censor: "[redacted]",
  },
});
