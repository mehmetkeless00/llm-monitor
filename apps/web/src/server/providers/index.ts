import "server-only";
import { env, type Env } from "../lib/env";
import { createAnthropic } from "./anthropic";
import { createGemini } from "./gemini";
import { createOllama } from "./ollama";
import { createOpenAi } from "./openai";
import type { LlmProvider, ProviderId } from "./types";

export { ProviderError } from "./types";
export type { ChatMessage, Completion, CompletionRequest, LlmProvider, ProviderErrorKind, ProviderId } from "./types";

type Config = Pick<Env, "OLLAMA_BASE_URL" | "OPENAI_API_KEY" | "OPENAI_BASE_URL" | "ANTHROPIC_API_KEY" | "GEMINI_API_KEY">;

/**
 * The providers this instance is configured for. In a demo organization only
 * Ollama, and only models on this machine: visitors must not spend money.
 */
export function availableProviders(ctx: { isDemo: boolean }, config: Config = env()): LlmProvider[] {
  const providers: LlmProvider[] = [];
  if (config.OLLAMA_BASE_URL) providers.push(createOllama({ baseUrl: config.OLLAMA_BASE_URL, localOnly: ctx.isDemo }));
  if (ctx.isDemo) return providers;
  // A local OpenAI-compatible server often needs no key, but fetch needs some value to send.
  if (config.OPENAI_API_KEY || config.OPENAI_BASE_URL) {
    providers.push(createOpenAi({ apiKey: config.OPENAI_API_KEY ?? "none", baseUrl: config.OPENAI_BASE_URL }));
  }
  if (config.ANTHROPIC_API_KEY) providers.push(createAnthropic({ apiKey: config.ANTHROPIC_API_KEY }));
  if (config.GEMINI_API_KEY) providers.push(createGemini({ apiKey: config.GEMINI_API_KEY }));
  return providers;
}

export type ProviderOption = { id: ProviderId; label: string; local: boolean };
/** For forms: which providers can be picked, without anything secret. */
export const providerOptions = (ctx: { isDemo: boolean }): ProviderOption[] =>
  availableProviders(ctx).map(({ id, label, local }) => ({ id, label, local }));
