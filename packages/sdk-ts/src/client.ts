import { randomUUID } from "node:crypto";
import { cut, toJson } from "./json.js";
import { headers, reason, Transport, type Fields } from "./transport.js";
import type {
  Generation, LLMMonitorOptions, Metadata, Prompt, RedactField, SpanEnd, SpanOptions, Stats, Status, Time, TraceEnd, TraceOptions, Usage,
} from "./types.js";

/** The server keeps 256 KB of an input or output. Sending more would only cost bandwidth. */
const MAX_CONTENT_CHARS = 200_000;
const MAX_METADATA_CHARS = 30_000;
const MAX_ERROR_CHARS = 8_000;
const MAX_INT = 2_147_483_647;
const MAX_PROMPTS = 200;
const RETRY_PROMPT_MS = 10_000;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KINDS = ["llm", "embedding", "retrieval", "tool", "agent", "chain", "other"];

const environment = (name: string): string | undefined => (typeof process === "undefined" ? undefined : process.env[name]?.trim() || undefined);
const integer = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value), min), max) : fallback;

const isStatus = (value: unknown): value is Status => value === "ok" || value === "error";

function toDate(value: Time | undefined): Date | undefined {
  if (value === undefined || value === null) return undefined;
  const date = new Date(value);
  const ms = date.getTime();
  // Outside these years the server refuses the time, and with it the whole event.
  return ms >= 0 && ms < 253_402_300_800_000 ? date : undefined;
}

/** What traces and spans need from the client. Every method is safe to call at any time. */
interface Sink {
  guard<T>(action: () => T): T | undefined;
  id(wanted: string | undefined): string;
  text(value: unknown, max: number): string | undefined;
  clean(value: unknown, field: RedactField, max: number): string | undefined;
  metadata(value: Metadata | undefined): Fields;
  usage(usage: Usage): { [K in keyof Usage]: Usage[K] };
  error(error: unknown): { type?: string; message?: string };
  promptVersion(id: unknown): string | undefined;
  send(type: "trace" | "span", id: string, body: Record<string, unknown>, raw?: Record<string, string | undefined>, metadata?: Fields): void;
}

/** Wall-clock start plus a steady clock, so a clock correction cannot give a negative latency. */
class Clock {
  readonly start: Date;
  readonly #origin: number | undefined;

  constructor(startedAt: Time | undefined) {
    const given = toDate(startedAt);
    this.start = given ?? new Date();
    this.#origin = given ? undefined : performance.now();
  }

  end(endedAt: Time | undefined): Date {
    const given = toDate(endedAt);
    const ms = given?.getTime() ?? (this.#origin === undefined ? Date.now() : this.start.getTime() + performance.now() - this.#origin);
    return new Date(Math.max(ms, this.start.getTime()));
  }
}

abstract class Node {
  readonly id: string;
  /** @internal */
  protected readonly sink: Sink;
  protected readonly clock: Clock;
  protected failed = false;
  protected ended = false;

  protected constructor(sink: Sink, id: string | undefined, startedAt: Time | undefined) {
    this.sink = sink;
    this.id = sink.id(id);
    this.clock = new Clock(sink.guard(() => startedAt));
  }

  /** The trace this belongs to. */
  abstract readonly traceId: string;
  protected abstract readonly parentId: string | undefined;

  /** Starts a span inside this one. End it with `span.end()`. */
  startSpan(options: SpanOptions = {}): Span {
    return new Span(this.sink, this.traceId, this.parentId, options ?? {});
  }

  /** Records a model call that has already finished. */
  recordGeneration(generation: Generation): Span {
    return record(this.sink, this.traceId, this.parentId, generation ?? {});
  }

  /**
   * Runs `work` inside a new span and ends it. An error is recorded and thrown again unchanged.
   * The result is not recorded; call `span.end({ output })` in `work` for that.
   */
  async withSpan<T>(options: SpanOptions, work: (span: Span) => T | PromiseLike<T>): Promise<T> {
    return run(this.startSpan(options), work);
  }
}

async function run<N extends Trace | Span, T>(node: N, work: (node: N) => T | PromiseLike<T>): Promise<T> {
  try {
    const result = await work(node);
    node.end();
    return result;
  } catch (error) {
    node.recordError(error);
    node.end();
    throw error;
  }
}

export class Trace extends Node {
  /** Sent again with the end, so a trace stays readable if its first event was lost. */
  #identity: Record<string, unknown> = {};

  /** @internal */
  constructor(sink: Sink, options: TraceOptions) {
    super(sink, sink.guard(() => options.id), sink.guard(() => options.startedAt));
    sink.guard(() => {
      const tags = Array.isArray(options.tags) ? options.tags.map((tag) => sink.text(tag, 100)).filter(Boolean).slice(0, 20) : undefined;
      this.#identity = {
        name: sink.text(options.name, 500),
        userId: sink.text(options.userId, 200),
        sessionId: sink.text(options.sessionId, 200),
        tags,
        startedAt: this.clock.start,
      };
      sink.send("trace", this.id, { ...this.#identity, status: "running" }, {}, sink.metadata(options.metadata));
    });
  }

  get traceId(): string {
    return this.id;
  }
  protected get parentId(): undefined {
    return undefined;
  }

  /** Adds keys to the metadata. Existing keys with other names stay. */
  setMetadata(metadata: Metadata): void {
    this.sink.guard(() => this.sink.send("trace", this.id, {}, {}, this.sink.metadata(metadata)));
  }

  /** Marks the trace as failed. A trace has no error field, so the error is kept in its metadata under `error`. */
  recordError(error: unknown): void {
    this.failed = true;
    this.sink.guard(() => this.sink.send("trace", this.id, this.ended ? { status: "error" } : {}, {}, this.sink.metadata({ error: this.sink.error(error) })));
  }

  /** Ends the trace. Only the first call counts. */
  end(options: TraceEnd = {}): void {
    if (this.ended) return;
    this.ended = true;
    this.sink.guard(() => {
      const { status, endedAt, metadata } = options ?? {};
      const body = { ...this.#identity, status: isStatus(status) ? status : this.failed ? "error" : "ok", endedAt: this.clock.end(endedAt) };
      this.sink.send("trace", this.id, body, {}, this.sink.metadata(metadata));
    });
  }
}

export class Span extends Node {
  readonly traceId: string;
  #usage: Usage = {};
  /** Sent again with the end, so a span stays readable if its first event was lost. */
  #identity: Record<string, unknown> = {};

  /** @internal */
  constructor(sink: Sink, traceId: string, parentSpanId: string | undefined, options: SpanOptions) {
    super(sink, sink.guard(() => options.id), sink.guard(() => options.startedAt));
    this.traceId = traceId;
    sink.guard(() => {
      this.#identity = {
        traceId,
        parentSpanId,
        kind: KINDS.includes(options.kind as string) ? options.kind : undefined,
        name: sink.text(options.name, 500) ?? sink.text(options.model, 200),
        provider: sink.text(options.provider, 100),
        model: sink.text(options.model, 200),
        startedAt: this.clock.start,
        promptVersionId: sink.promptVersion(options.promptVersionId),
      };
      this.#send({ ...this.#identity, status: "running" }, { input: options.input }, options.metadata);
    });
  }

  protected get parentId(): string {
    return this.id;
  }

  setMetadata(metadata: Metadata): void {
    this.sink.guard(() => this.#send({}, {}, metadata));
  }

  /** Token counts and cost. Fields that are absent stay as they were. */
  recordUsage(usage: Usage): void {
    this.sink.guard(() => this.#send(this.#addUsage(usage), {}));
  }

  /** Records the class and message of an error. The span then ends as failed. */
  recordError(error: unknown): void {
    this.failed = true;
    this.sink.guard(() => this.#send({ error: this.sink.error(error) }, {}));
  }

  /** Ends the span. Only the first call counts. */
  end(options: SpanEnd = {}): void {
    if (this.ended) return;
    this.ended = true;
    this.sink.guard(() => {
      const end = options ?? {};
      if (end.error !== undefined && end.error !== null) this.recordError(end.error);
      const status = isStatus(end.status) ? end.status : this.failed ? "error" : "ok";
      const model = this.sink.text(end.model, 200) ?? this.#identity.model;
      this.#send(
        { ...this.#identity, model, ...this.#addUsage(end), status, endedAt: this.clock.end(end.endedAt) },
        { output: end.output },
        end.metadata,
      );
    });
  }

  /** Checked together with what came before: the server refuses more cached tokens than input tokens. */
  #addUsage(usage: Usage): { [K in keyof Usage]: Usage[K] } {
    const known = Object.entries(usage ?? {}).filter(([, value]) => value !== undefined && value !== null);
    return (this.#usage = this.sink.usage({ ...this.#usage, ...Object.fromEntries(known) }));
  }

  #send(body: Record<string, unknown>, content: { input?: unknown; output?: unknown }, metadata?: Metadata): void {
    const { sink } = this;
    sink.send(
      "span",
      this.id,
      { traceId: this.traceId, ...body },
      { input: sink.clean(content.input, "input", MAX_CONTENT_CHARS), output: sink.clean(content.output, "output", MAX_CONTENT_CHARS) },
      sink.metadata(metadata),
    );
  }
}

/** When a finished call started and ended, from whichever of the three times are known. */
function period({ startedAt, endedAt, latencyMs }: Generation): { startedAt: Date; endedAt: Date } {
  const lasted = typeof latencyMs === "number" && latencyMs >= 0 ? latencyMs : 0;
  const start = toDate(startedAt);
  const end = toDate(endedAt) ?? (start && latencyMs !== undefined ? new Date(start.getTime() + lasted) : new Date());
  return { startedAt: start ?? new Date(end.getTime() - lasted), endedAt: end };
}

function record(sink: Sink, traceId: string, parentId: string | undefined, generation: Generation): Span {
  const known = sink.guard(() => ({ ...generation, kind: generation.kind ?? ("llm" as const), ...period(generation) }));
  const span = new Span(sink, traceId, parentId, known ?? {});
  span.end(known);
  return span;
}

/**
 * Sends traces to LLM Monitor. Its methods return at once and never throw because of
 * monitoring: problems are reported once through `onWarning`, without the API key.
 */
export class LLMMonitor {
  readonly #options: LLMMonitorOptions;
  readonly #apiKey: string = "";
  readonly #url: string = "";
  readonly #timeout: number;
  readonly #transport: Transport | undefined;
  readonly #warned = new Set<string>();
  readonly #prompts = new Map<string, { prompt: Prompt | null; until: number }>();
  readonly #sink: Sink;
  // Stops at the deadline: a request that hangs would keep the process alive until its own time limit.
  readonly #onExit = () => void this.flush(2_000).then((complete) => complete || this.shutdown(0));

  constructor(options: LLMMonitorOptions = {}) {
    const given: LLMMonitorOptions = { ...(options ?? {}) };
    this.#options = given;
    this.#timeout = integer(given.requestTimeoutMs, 10_000, 1, 300_000);
    this.#sink = this.#createSink();
    const apiKey = String(given.apiKey ?? environment("LLM_MONITOR_API_KEY") ?? "").trim();
    if (!apiKey || given.enabled === false) return;

    const address = String(given.baseUrl ?? environment("LLM_MONITOR_BASE_URL") ?? "http://localhost:3100");
    // An invalid header value would make fetch throw an error that quotes the key.
    if (!/^[\x21-\x7e]+$/.test(apiKey)) {
      this.#warn("key", "The API key has characters that are not valid. Nothing will be sent.");
      return;
    }
    if (!/^https?:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/.test(address)) {
      this.#warn("url", "baseUrl must be an http or https address. Nothing will be sent.");
      return;
    }
    // Names without a dot are this machine or a container network.
    if (/^http:\/\/(?!127\.|\[::1\]|[^.:/]+(?:[:/]|$))/.test(address)) {
      this.#warn("http", "The API key and all content travel unencrypted. Use an https address for baseUrl.");
    }
    this.#apiKey = apiKey;
    this.#url = address.replace(/\/+$/, "");
    this.#transport = new Transport({
      url: this.#url,
      apiKey,
      flushIntervalMs: integer(given.flushIntervalMs, 2_000, 0, 600_000),
      maxBatchSize: integer(given.maxBatchSize, 100, 1, 500),
      maxBatchBytes: integer(given.maxBatchBytes, 3_000_000, 1_000, 100_000_000),
      maxQueueSize: integer(given.maxQueueSize, 10_000, 1, 1_000_000),
      maxQueueBytes: integer(given.maxQueueBytes, 32_000_000, 1_000, 1_000_000_000),
      requestTimeoutMs: this.#timeout,
      maxRetries: integer(given.maxRetries, 8, 0, 100),
      warn: (kind, message) => this.#warn(kind, message),
    });
    if (given.flushOnExit !== false) process.once("beforeExit", this.#onExit);
  }

  /** `false` without a key, with `enabled: false`, or with an address that is not valid. */
  get enabled(): boolean {
    return this.#transport !== undefined;
  }

  get stats(): Stats {
    return this.#transport?.stats ?? { queued: 0, sent: 0, dropped: 0, rejected: 0 };
  }

  startTrace(options: TraceOptions = {}): Trace {
    return new Trace(this.#sink, options ?? {});
  }

  /** Runs `work` inside a new trace and ends it. An error is recorded and thrown again unchanged. */
  async withTrace<T>(options: TraceOptions, work: (trace: Trace) => T | PromiseLike<T>): Promise<T> {
    return run(this.startTrace(options), work);
  }

  /** Records a finished model call as a trace of its own. */
  recordGeneration(generation: Generation, trace: TraceOptions = {}): Span {
    const call: Generation = this.#sink.guard(() => ({ ...generation, ...period(generation ?? {}) })) ?? {};
    const holder = this.startTrace(this.#sink.guard(() => ({ name: call.name ?? call.model, startedAt: call.startedAt, ...trace })));
    const span = holder.recordGeneration(call);
    holder.end({ endedAt: call.endedAt, status: call.status ?? (call.error ? "error" : "ok") });
    return span;
  }

  /**
   * Sends what is queued. Resolves to `true` when all of it arrived, or to `false` if some
   * was dropped or the deadline passed; then sending goes on in the background. Never rejects.
   */
  async flush(timeoutMs = 5_000): Promise<boolean> {
    return this.#transport?.flush(integer(timeoutMs, 5_000, 0, 600_000)) ?? true;
  }

  /** Flushes, then stops for good. What is left at the deadline is dropped. Later calls do nothing. */
  async shutdown(timeoutMs = 5_000): Promise<boolean> {
    if (!this.#transport) return true;
    process.off("beforeExit", this.#onExit);
    return this.#transport.close(integer(timeoutMs, 5_000, 0, 600_000));
  }

  /**
   * The published version of a prompt, or a given version. Kept for `cacheTtlMs` (default one
   * minute). When the server cannot be reached the last known version is returned, or `null`.
   */
  async getPrompt(slug: string, { version, cacheTtlMs = 60_000 }: { version?: number; cacheTtlMs?: number } = {}): Promise<Prompt | null> {
    if (!this.#transport) return null;
    const key = `${version ?? ""}:${slug}`;
    const known = this.#prompts.get(key);
    if (known && known.until > Date.now()) return known.prompt;
    try {
      const query = version === undefined ? "" : `?version=${encodeURIComponent(version)}`;
      const response = await fetch(`${this.#url}/api/v1/prompts/${encodeURIComponent(slug)}${query}`, {
        headers: headers(this.#apiKey),
        signal: AbortSignal.timeout(this.#timeout),
        redirect: "manual",
        cache: "no-store",
      });
      if (!response.ok) await response.body?.cancel();
      if (response.status === 404) {
        this.#warn(`prompt-404:${key.slice(0, 200)}`, "A prompt was not found, or it has no published version.");
        return this.#remember(key, null, RETRY_PROMPT_MS);
      }
      if (!response.ok) throw Object.assign(new Error(), { code: `status_${response.status}` });
      return this.#remember(key, (await response.json()) as Prompt, cacheTtlMs);
    } catch (error) {
      this.#warn("prompt", `A prompt could not be loaded (${reason(error)}).${known?.prompt ? " Using the last known version." : ""}`);
      // Remembered for a moment too, so an unreachable server does not delay every call.
      return this.#remember(key, known?.prompt ?? null, RETRY_PROMPT_MS);
    }
  }

  #remember(key: string, prompt: Prompt | null, forMs: number): Prompt | null {
    this.#prompts.delete(key);
    if (this.#prompts.size >= MAX_PROMPTS) this.#prompts.delete(this.#prompts.keys().next().value!);
    this.#prompts.set(key, { prompt, until: Date.now() + forMs });
    return prompt;
  }

  #warn(kind: string, message: string): void {
    if (this.#warned.has(kind) || this.#warned.size > 100) return;
    this.#warned.add(kind);
    try {
      const { onWarning } = this.#options;
      if (onWarning) onWarning(message);
      else console.warn(`[llm-monitor] ${message}`);
    } catch {
      // A broken logger must not reach the host application either.
    }
  }

  #createSink(): Sink {
    const { captureContent = true, redact } = this.#options;
    const guard = <T>(action: () => T): T | undefined => {
      try {
        return action();
      } catch {
        this.#warn("internal", "Something could not be recorded.");
        return undefined;
      }
    };
    const copy = (value: unknown, field: RedactField, max: number): unknown => {
      const plain = toJson(value, max);
      if (!redact) return plain;
      try {
        const kept = redact(plain, field);
        if (typeof (kept as PromiseLike<unknown> | undefined)?.then === "function") throw new Error("asynchronous");
        return toJson(kept, max);
      } catch {
        this.#warn("redact", "The redact function failed or was asynchronous. A placeholder is sent instead.");
        return "[REDACTION FAILED]";
      }
    };
    const text = (value: unknown, max: number) => {
      if (value === undefined || value === null || value === "") return undefined;
      return (typeof value === "string" ? value : String(value)).slice(0, max);
    };

    return {
      guard,
      text,
      id: (wanted) => {
        if (typeof wanted === "string" && ID.test(wanted)) return wanted;
        if (wanted !== undefined && wanted !== null) {
          this.#warn("id", "An id was replaced: ids are 1 to 128 letters, digits, or _ - . :");
        }
        return randomUUID();
      },
      clean: (value, field, max) => {
        if (value === undefined || !this.#transport || !captureContent) return undefined;
        return JSON.stringify(copy(value, field, max));
      },
      metadata: (value) => {
        if (!value || typeof value !== "object" || !this.#transport) return {};
        const plain = copy(value, "metadata", MAX_METADATA_CHARS);
        const entries = plain && typeof plain === "object" && !Array.isArray(plain) ? Object.entries(plain) : [["redacted", plain] as const];
        return Object.fromEntries(entries.map(([key, item]) => [key, JSON.stringify(item)]));
      },
      usage: (usage) => {
        const { inputTokens, cachedInputTokens, outputTokens, costUsd, ttftMs } = usage ?? {};
        const number = (value: unknown, max: number) => (typeof value === "number" && value >= 0 && value <= max ? value : undefined);
        const count = (value: unknown) => (Number.isInteger(value) ? number(value, MAX_INT) : undefined);
        const input = count(inputTokens);
        let cached = count(cachedInputTokens);
        if (cached !== undefined && input !== undefined && cached > input) {
          this.#warn("cached", "cachedInputTokens was left out: inputTokens must include the cached tokens.");
          cached = undefined;
        }
        return { inputTokens: input, cachedInputTokens: cached, outputTokens: count(outputTokens), costUsd: number(costUsd, 1_000_000), ttftMs: number(ttftMs, MAX_INT) };
      },
      error: (error) => {
        const { name, message } = (typeof error === "object" && error !== null ? error : { message: error }) as { name?: unknown; message?: unknown };
        const kept = copy(message ?? error, "error", MAX_ERROR_CHARS);
        return { type: text(name, 200) ?? "Error", message: cut(typeof kept === "string" ? kept : JSON.stringify(kept), MAX_ERROR_CHARS) };
      },
      promptVersion: (id) => {
        if (id === undefined || id === null) return undefined;
        if (typeof id === "string" && GUID.test(id)) return id;
        this.#warn("prompt-version", "promptVersionId was left out: use the versionId of a prompt.");
        return undefined;
      },
      send: (type, id, body, raw = {}, metadata = {}) => {
        if (!this.#transport) return;
        const fields: Fields = { id: JSON.stringify(id) };
        for (const [name, value] of Object.entries(body)) if (value !== undefined) fields[name] = JSON.stringify(value);
        for (const [name, json] of Object.entries(raw)) if (json !== undefined) fields[name] = json;
        this.#transport.add(type, id, fields, metadata, randomUUID);
      },
    };
  }
}
