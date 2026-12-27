import "server-only";
import { z } from "zod";
import { DEFAULT_MAX_TOKENS, declined, joinUrl, postJson, requireText, tokens } from "./http";
import type { LlmProvider } from "./types";

const LABEL = "Google Gemini";
const answer = z.object({
  modelVersion: z.string().nullish(),
  candidates: z
    .array(
      z.object({
        finishReason: z.string().nullish(),
        content: z.object({ parts: z.array(z.object({ text: z.string().nullish(), thought: z.boolean().nullish() })).nullish() }).nullish(),
      }),
    )
    .nullish(),
  promptFeedback: z.object({ blockReason: z.string().nullish() }).nullish(),
  usageMetadata: z.object({ promptTokenCount: tokens, candidatesTokenCount: tokens, thoughtsTokenCount: tokens }).nullish(),
});
const BLOCKED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"]);

/**
 * `generateContent`, not the newer Interactions API: that one stores every
 * request at Google unless told otherwise.
 * https://aistudio.google.com/docs/migrate-to-interactions
 */
export function createGemini(options: { apiKey: string; baseUrl?: string; timeoutMs?: number }): LlmProvider {
  return {
    id: "google",
    label: LABEL,
    local: false,
    async complete({ model, messages, temperature, maxTokens = DEFAULT_MAX_TOKENS, signal }) {
      const system = messages.filter(({ role }) => role === "system").map(({ content }) => ({ text: content }));
      const { data, latencyMs } = await postJson({
        label: LABEL,
        url: joinUrl(
          options.baseUrl ?? "https://generativelanguage.googleapis.com",
          `/v1beta/models/${encodeURIComponent(model.replace(/^models\//, ""))}:generateContent`,
        ),
        headers: { "x-goog-api-key": options.apiKey },
        body: {
          ...(system.length && { systemInstruction: { parts: system } }),
          contents: messages
            .filter(({ role }) => role !== "system")
            .map(({ role, content }) => ({ role: role === "assistant" ? "model" : "user", parts: [{ text: content }] })),
          generationConfig: { maxOutputTokens: maxTokens, ...(temperature !== undefined && { temperature }) },
        },
        schema: answer,
        signal,
        timeoutMs: options.timeoutMs,
      });
      const candidate = data.candidates?.[0];
      if (data.promptFeedback?.blockReason || BLOCKED.has(candidate?.finishReason ?? "")) throw declined(LABEL);
      const text = (candidate?.content?.parts ?? []).map((part) => (part.thought ? "" : (part.text ?? ""))).join("");
      const usage = data.usageMetadata;
      return {
        text: requireText(LABEL, text, candidate?.finishReason === "MAX_TOKENS"),
        inputTokens: usage?.promptTokenCount ?? null,
        // Thinking tokens are billed as output but counted apart.
        outputTokens: usage?.candidatesTokenCount == null ? null : usage.candidatesTokenCount + (usage.thoughtsTokenCount ?? 0),
        latencyMs,
        model: data.modelVersion ?? model,
      };
    },
  };
}
