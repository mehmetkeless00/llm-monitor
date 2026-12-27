export type ProviderId = "ollama" | "openai" | "openai_compatible" | "anthropic" | "google";
export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type CompletionRequest = {
  model: string;
  messages: ChatMessage[];
  /** A wish. Anthropic's current API refuses it, so that adapter leaves it out. */
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
};
export type Completion = {
  text: string;
  /** Includes cached input tokens, like `spans.input_tokens`. NULL when the provider did not say. */
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  /** The model that answered, as named by the provider. */
  model: string;
};

export interface LlmProvider {
  /** Also the `provider` value used to look up a price. */
  readonly id: ProviderId;
  readonly label: string;
  /** Runs on the operator's hardware and costs nothing per call. */
  readonly local: boolean;
  complete(request: CompletionRequest): Promise<Completion>;
}

export type ProviderErrorKind = "auth" | "not_found" | "bad_request" | "rate_limited" | "timeout" | "cancelled" | "unavailable" | "refused" | "invalid_response";

/** The message is stored and shown, so it holds no key, prompt or response text. */
export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
