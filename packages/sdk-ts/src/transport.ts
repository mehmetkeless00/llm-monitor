import type { Stats } from "./types.js";

export const VERSION = "0.1.0";

/** Values are JSON text already, so updating an event never writes its large fields again. */
export type Fields = Record<string, string>;
type Event = { id: string; type: "trace" | "span"; fields: Map<string, string>; metadata: Map<string, string>; bytes: number };
type Batch = { events: Event[]; body: string };

export interface TransportOptions {
  url: string;
  apiKey: string;
  flushIntervalMs: number;
  maxBatchSize: number;
  maxBatchBytes: number;
  maxQueueSize: number;
  maxQueueBytes: number;
  requestTimeoutMs: number;
  maxRetries: number;
  warn: (kind: string, message: string) => void;
}

const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 30_000;
const EVENT_OVERHEAD = 80;

const members = (map: Map<string, string>) => Array.from(map, ([key, json]) => `${JSON.stringify(key)}:${json}`).join(",");

function write({ id, type, fields, metadata }: Event): string {
  const all = metadata.size ? new Map(fields).set("metadata", `{${members(metadata)}}`) : fields;
  return `{"id":${JSON.stringify(id)},"type":"${type}","body":{${members(all)}}}`;
}

/** Only the class or code of an error: its message can quote headers, and with them the key. */
export function reason(error: unknown): string {
  const { name, code, cause } = (error ?? {}) as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const label = [cause?.code, code, name].find((value) => typeof value === "string" && /^\w{1,60}$/.test(value));
  return label === "AbortError" ? "timeout" : ((label as string | undefined) ?? "error");
}

/** Queue and sender. One request at a time, so updates to a span reach the server in order. */
export class Transport {
  readonly #options: TransportOptions;
  readonly #queue = new Map<string, Event>();
  #queuedBytes = 0;
  #inFlight = 0;
  #sent = 0;
  #dropped = 0;
  #rejected = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #sending: Promise<void> | undefined;
  readonly #waiters = new Set<() => void>();
  #closed = false;
  #wake: (() => void) | undefined;
  #abort: (() => void) | undefined;

  constructor(options: TransportOptions) {
    this.#options = options;
  }

  /** Events that need no more work. Events leave in order, so a flush can wait for this to reach a number. */
  get #handled(): number {
    return this.#sent + this.#dropped + this.#rejected;
  }

  #settle(): void {
    for (const check of this.#waiters) check();
  }

  get stats(): Stats {
    return { queued: this.#queue.size + this.#inFlight, sent: this.#sent, dropped: this.#dropped, rejected: this.#rejected };
  }

  /** Updates of a trace or span that still waits here become one event. */
  add(type: Event["type"], id: string, fields: Fields, metadata: Fields, eventId: () => string): void {
    if (this.#closed) return;
    const { maxQueueSize, maxQueueBytes, warn } = this.#options;
    const key = `${type}:${id}`;
    let event = this.#queue.get(key);
    if (!event) {
      event = { id: eventId(), type, fields: new Map(), metadata: new Map(), bytes: EVENT_OVERHEAD };
      this.#queue.set(key, event);
      this.#queuedBytes += event.bytes;
    }
    for (const [target, values] of [[event.fields, fields], [event.metadata, metadata]] as const) {
      for (const [name, json] of Object.entries(values)) {
        const size = (text: string | undefined) => (text === undefined ? 0 : Buffer.byteLength(text) + Buffer.byteLength(name) + 6);
        const change = size(json) - size(target.get(name));
        target.set(name, json);
        event.bytes += change;
        this.#queuedBytes += change;
      }
    }
    while (this.#queue.size > maxQueueSize || (this.#queuedBytes > maxQueueBytes && this.#queue.size > 1)) {
      const [oldest] = this.#queue.keys();
      this.#remove(oldest!);
      this.#dropped++;
      warn("overflow", "The queue is full, so the oldest events are dropped. Is the server reachable?");
    }
    this.#schedule();
  }

  #schedule(): void {
    if (this.#sending || this.#closed || !this.#queue.size) return;
    const { maxBatchSize, maxBatchBytes, flushIntervalMs } = this.#options;
    if (this.#waiters.size || this.#queue.size >= maxBatchSize || this.#queuedBytes >= maxBatchBytes) void this.#send();
    else this.#timer ??= setTimeout(() => void this.#send(), flushIntervalMs).unref();
  }

  /** Resolves to true when everything queued before the call was sent, or to false at the deadline. Never rejects. */
  flush(timeoutMs: number): Promise<boolean> {
    const { queued } = this.stats;
    if (!queued) return Promise.resolve(true);
    const target = this.#handled + queued;
    const dropped = this.#dropped;
    return new Promise((resolve) => {
      const finish = (complete: boolean) => {
        clearTimeout(timer);
        this.#waiters.delete(check);
        resolve(complete);
      };
      const check = () => { if (this.#handled >= target) finish(this.#dropped === dropped); };
      // Not unref'd: `await flush()` must settle even when nothing else keeps the process alive.
      const timer = setTimeout(finish, timeoutMs, false);
      this.#waiters.add(check);
      this.#wake?.();
      void this.#send();
    });
  }

  async close(timeoutMs: number): Promise<boolean> {
    const complete = await this.flush(timeoutMs);
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#dropped += this.#queue.size;
    this.#queue.clear();
    this.#queuedBytes = 0;
    this.#abort?.();
    this.#wake?.();
    // Quick: the request was just aborted. Afterwards the numbers in `stats` are final.
    await this.#sending;
    this.#settle();
    return complete;
  }

  /** Takes an event out of the queue. */
  #remove(key: string): Event {
    const event = this.#queue.get(key)!;
    this.#queue.delete(key);
    this.#queuedBytes -= event.bytes;
    return event;
  }

  #take(): Batch {
    const events: Event[] = [];
    const texts: string[] = [];
    let bytes = 0;
    for (const [key, { bytes: size }] of this.#queue) {
      if (events.length >= this.#options.maxBatchSize || (events.length && bytes + size > this.#options.maxBatchBytes)) break;
      const event = this.#remove(key);
      events.push(event);
      texts.push(write(event));
      bytes += size;
    }
    return { events, body: `{"events":[${texts.join(",")}]}` };
  }

  #send(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    return (this.#sending ??= (async () => {
      // Lets the caller finish its own work first.
      await new Promise<void>((resolve) => setImmediate(resolve));
      while (this.#queue.size && !this.#closed) {
        const batch = this.#take();
        this.#inFlight = batch.events.length;
        await this.#deliver(batch);
        this.#inFlight = 0;
        this.#settle();
      }
    })()
      .catch(() => {
        this.#dropped += this.#inFlight;
        this.#inFlight = 0;
        this.#options.warn("internal", "Sending failed unexpectedly.");
      })
      .finally(() => {
        this.#sending = undefined;
        this.#settle();
        // An event can arrive after the loop saw an empty queue and before this line.
        this.#schedule();
      }));
  }

  /** The body is written once, so every retry repeats the same event ids and the server can skip duplicates. */
  async #deliver(batch: Batch): Promise<void> {
    const { maxRetries, warn } = this.#options;
    const count = batch.events.length;
    for (let attempt = 0; ; attempt++) {
      let problem: string;
      let retryAfter: number | undefined;
      try {
        const response = await this.#post(batch.body);
        if (response.ok) return this.#count(response.text, count);
        problem = `status ${response.status}`;
        if (response.status === 413 && count > 1) {
          const middle = Math.ceil(count / 2);
          for (const events of [batch.events.slice(0, middle), batch.events.slice(middle)]) {
            await this.#deliver({ events, body: `{"events":[${events.map(write).join(",")}]}` });
          }
          return;
        }
        if (response.status !== 429 && response.status < 500) {
          this.#dropped += count;
          const hint = response.status === 401 ? " Check the API key." : "";
          return warn(`status-${response.status}`, `The server refused a batch with ${problem}; it is not sent again.${hint}`);
        }
        retryAfter = response.retryAfterMs;
      } catch (error) {
        problem = reason(error);
      }
      if (this.#closed || attempt >= maxRetries) {
        this.#dropped += count;
        return warn("undelivered", `Events could not be delivered and were dropped (${problem}).`);
      }
      warn("retry", `The server cannot be reached or is busy (${problem}). Retrying in the background.`);
      const backoff = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS) * (0.5 + Math.random() / 2);
      await this.#sleep(retryAfter ?? backoff, retryAfter === undefined);
      if (this.#closed) {
        this.#dropped += count;
        return;
      }
    }
  }

  /** A flush may cut a backoff short, but not a wait the server asked for. */
  #sleep(ms: number, canWake: boolean): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.#wake = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms).unref();
      this.#wake = () => { if (canWake || this.#closed) finish(); };
    });
  }

  async #post(body: string): Promise<{ ok: boolean; status: number; text: string; retryAfterMs: number | undefined }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#options.requestTimeoutMs);
    timer.unref();
    this.#abort = () => controller.abort();
    try {
      const response = await fetch(`${this.#options.url}/api/v1/ingest`, {
        method: "POST",
        headers: { ...headers(this.#options.apiKey), "content-type": "application/json" },
        body,
        signal: controller.signal,
        // A redirect means a wrong address. Following it would turn the POST into a GET.
        redirect: "manual",
      });
      const text = await response.text();
      return { ok: response.ok, status: response.status, text, retryAfterMs: parseRetryAfter(response.headers.get("retry-after")) };
    } finally {
      clearTimeout(timer);
      this.#abort = undefined;
    }
  }

  #count(text: string, count: number): void {
    let rejected: { issues?: { path?: unknown; message?: unknown }[] }[] = [];
    try {
      const list = (JSON.parse(text) as { rejected?: unknown } | null)?.rejected;
      if (Array.isArray(list)) rejected = list;
    } catch {
      // A 2xx without a readable body still means the batch arrived.
    }
    this.#rejected += rejected.length;
    this.#sent += Math.max(count - rejected.length, 0);
    if (rejected.length) {
      const issue = rejected[0]?.issues?.[0];
      this.#options.warn("rejected", `The server rejected an event. ${String(issue?.path ?? "")}: ${String(issue?.message ?? "").slice(0, 200)}`);
    }
  }
}

export const headers = (apiKey: string) => ({ authorization: `Bearer ${apiKey}`, "user-agent": `llm-monitor-js/${VERSION}` });

/** Seconds or a date, held between 0 and 5 minutes. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 300_000) : undefined;
}
