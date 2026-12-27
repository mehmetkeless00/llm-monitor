import type { SpanKind } from "@/server/domain/telemetry";

/** Colour says what kind of work a span did; the word is always printed as well. */
export const KINDS: Record<SpanKind, { label: string; color: string }> = {
  llm: { label: "Model call", color: "var(--s1)" },
  embedding: { label: "Embedding", color: "var(--s3)" },
  retrieval: { label: "Retrieval", color: "var(--s6)" },
  tool: { label: "Tool", color: "var(--s2)" },
  agent: { label: "Agent", color: "var(--s-other)" },
  chain: { label: "Chain", color: "var(--s-other)" },
  other: { label: "Other", color: "var(--s-other)" },
};
