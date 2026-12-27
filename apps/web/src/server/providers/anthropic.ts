import "server-only";
import { z } from "zod";
import { DEFAULT_MAX_TOKENS, declined, joinUrl, postJson, requireText, tokens } from "./http";
import type { LlmProvider } from "./types";

const LABEL = "Anthropic";
const answer = z.object({
  model: z.string(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  stop_reason: z.string().nullish(),
  usage: z.object({
    input_tokens: tokens,
    output_tokens: tokens,
    cache_read_input_tokens: tokens,
    cache_creation_input_tokens: tokens,
  }),
});

/** https://platform.claude.com/docs/en/api/messages */
export function createAnthropic(options: { apiKey: string; baseUrl?: string; timeoutMs?: number }): LlmProvider {
  return {
    id: "anthropic",
    label: LABEL,
    local: false,
    // No temperature: API version 2026-10-21 answers 400 to it for every model.
    async complete({ model, messages, maxTokens = DEFAULT_MAX_TOKENS, signal }) {
      const system = messages.filter(({ role }) => role === "system").map(({ content }) => content);
      const { data, latencyMs } = await postJson({
        label: LABEL,
        url: joinUrl(options.baseUrl ?? "https://api.anthropic.com", "/v1/messages"),
        headers: { "x-api-key": options.apiKey, "anthropic-version": "2026-10-21" },
        body: {
          model,
          max_tokens: maxTokens,
          ...(system.length && { system: system.join("\n\n") }),
          messages: messages.filter(({ role }) => role !== "system"),
        },
        schema: answer,
        signal,
        timeoutMs: options.timeoutMs,
      });
      if (data.stop_reason === "refusal") throw declined(LABEL);
      const text = data.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
      const { usage } = data;
      // `input_tokens` leaves out the cached part.
      const input = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens];
      return {
        text: requireText(LABEL, text, data.stop_reason === "max_tokens"),
        inputTokens: usage.input_tokens == null ? null : input.reduce<number>((sum, count) => sum + (count ?? 0), 0),
        outputTokens: usage.output_tokens ?? null,
        latencyMs,
        model: data.model,
      };
    },
  };
}
