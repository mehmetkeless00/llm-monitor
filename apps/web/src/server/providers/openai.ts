import "server-only";
import { z } from "zod";
import { DEFAULT_MAX_TOKENS, declined, joinUrl, postJson, requireText, tokens } from "./http";
import type { LlmProvider } from "./types";

export const OPENAI_URL = "https://api.openai.com/v1";

const answer = z.object({
  model: z.string(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({ content: z.string().nullish(), refusal: z.string().nullish() }),
      }),
    )
    .min(1),
  usage: z.object({ prompt_tokens: tokens, completion_tokens: tokens }).nullish(),
});

/**
 * Chat Completions, for OpenAI and services that copy it. Another service gets its own
 * id, so its calls are never priced with OpenAI's list prices.
 * https://developers.openai.com/api/reference/resources/chat
 */
export function createOpenAi(options: { apiKey: string; baseUrl?: string; timeoutMs?: number }): LlmProvider {
  const baseUrl = options.baseUrl ?? OPENAI_URL;
  const official = new URL(baseUrl).host === new URL(OPENAI_URL).host;
  const label = official ? "OpenAI" : "OpenAI-compatible service";
  return {
    id: official ? "openai" : "openai_compatible",
    label,
    local: false,
    async complete({ model, messages, temperature, maxTokens = DEFAULT_MAX_TOKENS, signal }) {
      const { data, latencyMs } = await postJson({
        label,
        url: joinUrl(baseUrl, "/chat/completions"),
        headers: { authorization: `Bearer ${options.apiKey}` },
        body: {
          model,
          messages,
          // OpenAI's reasoning models refuse max_tokens; many compatible servers know nothing else.
          [official ? "max_completion_tokens" : "max_tokens"]: maxTokens,
          ...(temperature !== undefined && { temperature }),
        },
        schema: answer,
        signal,
        timeoutMs: options.timeoutMs,
      });
      const { message, finish_reason: finish } = data.choices[0]!;
      if (message.refusal || finish === "content_filter") throw declined(label);
      return {
        text: requireText(label, message.content ?? "", finish === "length"),
        inputTokens: data.usage?.prompt_tokens ?? null,
        outputTokens: data.usage?.completion_tokens ?? null,
        latencyMs,
        model: data.model,
      };
    },
  };
}
