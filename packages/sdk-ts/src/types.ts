export type SpanKind = "llm" | "embedding" | "retrieval" | "tool" | "agent" | "chain" | "other";
export type Status = "ok" | "error";
/** A `Date`, milliseconds since 1970, or an ISO 8601 string with a zone. */
export type Time = Date | number | string;
export type Metadata = Record<string, unknown>;

export type RedactField = "input" | "output" | "metadata" | "error";

export interface LLMMonitorOptions {
  /** Project API key. Falls back to `LLM_MONITOR_API_KEY`. Without a key the client does nothing. */
  apiKey?: string;
  /** Address of the server. Falls back to `LLM_MONITOR_BASE_URL`, then `http://localhost:3100`. */
  baseUrl?: string;
  /** `false` turns the client off. Default `true`. */
  enabled?: boolean;
  /** `false` never sends `input` and `output`. Names, metadata and errors are still sent. Default `true`. */
  captureContent?: boolean;
  /**
   * Called with a copy of every input, output, metadata object and error message before it
   * is queued. Return what may be sent. If it throws, a placeholder is sent, never the original.
   */
  redact?: (value: unknown, field: RedactField) => unknown;
  /** Longest time an event waits before it is sent. Default 2000. */
  flushIntervalMs?: number;
  /** Events in one request, at most 500. Default 100. */
  maxBatchSize?: number;
  /** Bytes in one request. Keep it below the server's body limit of 4 MB. Default 3,000,000. */
  maxBatchBytes?: number;
  /** Events held in memory. The oldest are dropped past this. Default 10,000. */
  maxQueueSize?: number;
  /** Bytes held in memory. The oldest are dropped past this. Default 32,000,000. */
  maxQueueBytes?: number;
  /** Time limit of one request. Default 10,000. */
  requestTimeoutMs?: number;
  /** Tries after the first one, for network errors, 429 and 5xx. Default 8, about a minute and a half. */
  maxRetries?: number;
  /** Send what is left when the event loop runs empty, for up to 2 seconds. Default `true`. */
  flushOnExit?: boolean;
  /** Receives warnings. Each kind of problem is reported once. Default `console.warn`. */
  onWarning?: (message: string) => void;
}

export interface TraceOptions {
  name?: string;
  /** Letters, digits and `_ - . :`, at most 128. Generated when absent. */
  id?: string;
  userId?: string;
  sessionId?: string;
  tags?: string[];
  metadata?: Metadata;
  startedAt?: Time;
}

export interface TraceEnd {
  status?: Status;
  endedAt?: Time;
  metadata?: Metadata;
}

export interface Usage {
  /** All input tokens, including the cached ones. */
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  /** Only when you know the real cost. Otherwise the server works it out from its price table. */
  costUsd?: number;
  /** Time to the first token, in milliseconds. */
  ttftMs?: number;
}

export interface SpanOptions {
  name?: string;
  id?: string;
  kind?: SpanKind;
  provider?: string;
  model?: string;
  input?: unknown;
  metadata?: Metadata;
  /** `versionId` of a prompt from `getPrompt`. */
  promptVersionId?: string;
  startedAt?: Time;
}

export interface SpanEnd extends Usage {
  output?: unknown;
  /** Defaults to `error` after `recordError` or with `error`, otherwise `ok`. */
  status?: Status;
  error?: unknown;
  /** The model that really answered, when it differs from the one asked for. */
  model?: string;
  metadata?: Metadata;
  endedAt?: Time;
}

/** One finished model call. */
export interface Generation extends Omit<SpanOptions, "kind">, Omit<SpanEnd, "model"> {
  /** Used to work out the start when `startedAt` is absent. */
  latencyMs?: number;
  /** Default `llm`. */
  kind?: "llm" | "embedding";
}

export interface PromptMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Prompt {
  id: string;
  slug: string;
  name: string;
  version: number;
  /** Pass this as `promptVersionId` so calls are counted for this version. */
  versionId: string;
  status: string;
  messages: PromptMessage[];
  variables: string[];
}

export interface Stats {
  /** Waiting or being sent. */
  queued: number;
  /** Accepted by the server, or already known to it. */
  sent: number;
  /** Given up: queue full, retries used up, or refused as a whole. */
  dropped: number;
  /** Refused by the server as not valid. */
  rejected: number;
}
