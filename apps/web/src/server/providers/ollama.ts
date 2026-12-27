import "server-only";
import { z } from "zod";
import { DEFAULT_MAX_TOKENS, joinUrl, postJson, requireText, tokens } from "./http";
import { ProviderError, type LlmProvider } from "./types";

const LABEL = "Ollama";
const answer = z.object({
  model: z.string(),
  message: z.object({ content: z.string() }),
  done_reason: z.string().nullish(),
  prompt_eval_count: tokens,
  eval_count: tokens,
});
const details = z.object({ remote_host: z.string().nullish(), remote_model: z.string().nullish() });

/** https://docs.ollama.com/api/chat */
export function createOllama(options: { baseUrl: string; timeoutMs?: number; localOnly?: boolean }): LlmProvider {
  const { baseUrl, timeoutMs, localOnly } = options;
  return {
    id: "ollama",
    label: LABEL,
    local: true,
    async complete({ model, messages, temperature, maxTokens = DEFAULT_MAX_TOKENS, signal }) {
      if (localOnly) await requireLocalModel(baseUrl, model, signal);
      const { data, latencyMs } = await postJson({
        label: LABEL,
        url: joinUrl(baseUrl, "/api/chat"),
        body: { model, messages, stream: false, options: { num_predict: maxTokens, ...(temperature !== undefined && { temperature }) } },
        schema: answer,
        signal,
        timeoutMs,
      });
      return {
        text: requireText(LABEL, data.message.content, data.done_reason === "length"),
        inputTokens: data.prompt_eval_count ?? null,
        outputTokens: data.eval_count ?? null,
        latencyMs,
        model: data.model,
      };
    },
  };
}

/**
 * Ollama can also forward a model to its paid cloud. The name usually ends in
 * "cloud", but a copy can have any name, so the server is asked where it runs.
 */
async function requireLocalModel(baseUrl: string, model: string, signal?: AbortSignal): Promise<void> {
  const refuse = () => new ProviderError("bad_request", "The demo can only use models that run on this machine.");
  if (/cloud$/i.test(model.trim())) throw refuse();
  const { data } = await postJson({ label: LABEL, url: joinUrl(baseUrl, "/api/show"), body: { model }, schema: details, signal, timeoutMs: 10_000 });
  if (data.remote_host || data.remote_model) throw refuse();
}
