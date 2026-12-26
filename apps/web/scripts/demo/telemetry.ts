/**
 * Synthetic telemetry for the demo workspace. Nothing here came from a real
 * model: texts, token counts and timings are generated from a fixed seed. The
 * events use the public ingestion format and go through the real pipeline.
 */

export type DemoEvent = { id: string; type: "trace" | "span"; body: Record<string, unknown> };
type Rng = () => number;

/** mulberry32: small, fast and repeatable. Not for anything secret. */
export function rng(seed: number): Rng {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: Rng, items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
const between = (r: Rng, low: number, high: number) => Math.round(low + r() * (high - low));
/** Latency has a long right tail; a uniform distribution would make P99 meaningless. */
const skewed = (r: Rng, median: number, spread = 0.45) =>
  Math.round(median * Math.exp(spread * Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r())));

export type DemoModel = { provider: string; model: string; msPerToken: number; ttft: number };
export type DemoModels = { small: DemoModel; large: DemoModel; alt: DemoModel; altSmall: DemoModel; local: DemoModel; embedding: DemoModel };

type SpanInput = {
  name: string;
  kind: string;
  parent?: string;
  ms: number;
  gap?: number;
  body?: Record<string, unknown>;
};

class TraceBuilder {
  readonly events: DemoEvent[] = [];
  private spans = 0;
  private failures = 0;
  constructor(
    readonly r: Rng,
    readonly id: string,
    readonly start: number,
    readonly incident: boolean,
  ) {}
  /** Milliseconds since the trace started. */
  cursor = 0;

  private emit(type: "trace" | "span", id: string, body: Record<string, unknown>) {
    this.events.push({ id: `demo-${type}-${id}`, type, body: { id, ...body } });
  }
  private iso = (offset: number) => new Date(this.start + offset).toISOString();

  /** A finished step. Moves the cursor to its end. */
  step({ name, kind, parent, ms, gap = 4, body = {} }: SpanInput): string {
    const id = `${this.id}-${++this.spans}`;
    const from = this.cursor + gap;
    this.cursor = from + ms;
    this.emit("span", id, {
      traceId: this.id, parentSpanId: parent, name, kind, status: "ok",
      startedAt: this.iso(from), endedAt: this.iso(this.cursor), ...body,
    });
    return id;
  }

  /** A step that contains others: reserves an id now and is closed after its children. */
  group(name: string, kind: string, parent: string | undefined, children: (id: string) => void, body: Record<string, unknown> = {}) {
    const id = `${this.id}-${++this.spans}`;
    const from = this.cursor;
    const failuresBefore = this.failures;
    children(id);
    this.cursor += 3;
    this.emit("span", id, {
      traceId: this.id, parentSpanId: parent, name, kind, status: this.failures > failuresBefore ? "error" : "ok",
      startedAt: this.iso(from), endedAt: this.iso(this.cursor), ...body,
    });
  }

  /** One model call. Returns false when the simulated provider failed. */
  llm(name: string, m: DemoModel, o: { parent?: string; input: unknown; output: string; inTokens: number; outTokens: number; cached?: number; promptVersionId?: string; errorRate?: number }): boolean {
    const { r } = this;
    const broken = r() < (o.errorRate ?? 0.012) + (this.incident ? 0.35 : 0);
    const slow = this.incident ? 2.2 : 1;
    if (broken) {
      this.failures++;
      const error = pick(r, this.incident
        ? [{ type: "OverloadedError", message: "The model is overloaded. Try again later." }]
        : [
            { type: "RateLimitError", message: "Rate limit reached for requests per minute." },
            { type: "TimeoutError", message: "The request timed out after 30 seconds." },
            { type: "ContextLengthError", message: "The prompt is longer than the context window." },
          ]);
      this.step({
        name, kind: "llm", parent: o.parent, ms: error.type === "TimeoutError" ? 30_000 : skewed(r, 420),
        body: { status: "error", provider: m.provider, model: m.model, input: o.input, error, inputTokens: 0, outputTokens: 0, promptVersionId: o.promptVersionId, metadata: { synthetic: true } },
      });
      return false;
    }
    const ttft = skewed(r, m.ttft * slow, 0.35);
    this.step({
      name, kind: "llm", parent: o.parent, ms: ttft + skewed(r, o.outTokens * m.msPerToken * slow, 0.25),
      body: {
        provider: m.provider, model: m.model, ttftMs: ttft, input: o.input, output: o.output,
        inputTokens: o.inTokens, cachedInputTokens: o.cached, outputTokens: o.outTokens,
        promptVersionId: o.promptVersionId, metadata: { synthetic: true, temperature: 0.2 },
      },
    });
    return true;
  }

  finish(name: string, extra: Record<string, unknown> = {}): DemoEvent[] {
    this.emit("trace", this.id, {
      name, status: this.failures ? "error" : "ok", startedAt: this.iso(0), endedAt: this.iso(this.cursor + 2),
      userId: `demo-user-${between(this.r, 1, 40)}`, sessionId: `demo-session-${between(this.r, 1, 400)}`, ...extra,
      tags: ["demo", ...((extra.tags as string[] | undefined) ?? [])],
      metadata: { synthetic: true, ...((extra.metadata as object | undefined) ?? {}) },
    });
    return this.events;
  }
}

const QUESTIONS = [
  ["How long do I have to return an item?", "You can return an item within 30 days of delivery, as long as it is unused. Refunds arrive in 5 to 7 business days."],
  ["Does the warranty cover water damage?", "No. The standard warranty covers manufacturing defects only. Accidental water damage needs the extended plan."],
  ["Which plan includes single sign-on?", "Single sign-on is part of the Business and Enterprise plans."],
  ["Can I change my delivery address after ordering?", "Yes, until the parcel leaves the warehouse. Open the order and choose Edit address."],
  ["What is the maximum upload size?", "Files can be up to 2 GB on paid plans and 100 MB on the free plan."],
] as const;
const TICKETS = [
  ["My order says delivered but nothing arrived.", "delivery", "I am sorry about that. I opened a search with the carrier; you will hear from us within two working days."],
  ["I was charged twice this month.", "billing", "I can see two charges. The second one has been reversed and will show on your statement in 3 to 5 days."],
  ["The app logs me out every few minutes.", "technical", "That usually happens when cookies are blocked. Please allow cookies for our domain and sign in once more."],
  ["How do I cancel?", "account", "Open Settings, then Plan, and choose Cancel. You keep access until the end of the paid period."],
] as const;
const CODE_TASKS = [
  ["Add pagination to the orders endpoint", "Added `limit` and `cursor` parameters, a keyset query and two tests."],
  ["Fix the flaky date test", "The test used local time. It now uses a fixed UTC clock."],
  ["Explain what this regular expression does", "It matches an ISO date and captures year, month and day."],
  ["Rename `getCwd` to `getCurrentWorkingDirectory` everywhere", "Renamed 14 references in 6 files. The type check passes."],
] as const;
const TOPICS = ["heat pump subsidies in Europe", "battery recycling capacity", "the cost of rail freight", "drought-resistant wheat"] as const;
const DOCUMENTS = ["Quarterly supplier review", "Incident report: storage outage", "Meeting notes: roadmap", "Lease agreement, 14 pages"] as const;

export type Scenario = "rag" | "support" | "coding" | "agents" | "summaries";
export type ScenarioContext = { models: DemoModels; promptVersions: Record<string, string[]> };

export function buildTrace(scenario: Scenario, id: string, start: Date, r: Rng, ctx: ScenarioContext, incident: boolean): DemoEvent[] {
  const t = new TraceBuilder(r, id, start.getTime(), incident);
  const { models } = ctx;
  const promptVersionId = () => {
    const versions = ctx.promptVersions[scenario];
    return versions?.length ? versions[r() < 0.7 ? versions.length - 1 : 0] : undefined;
  };

  switch (scenario) {
    case "rag": {
      const [question, answer] = pick(r, QUESTIONS);
      const tokens = between(r, 8, 24);
      t.group("answer-question", "chain", undefined, (root) => {
        t.step({ name: "embed-query", kind: "embedding", parent: root, ms: skewed(r, 60), body: { provider: models.embedding.provider, model: models.embedding.model, inputTokens: tokens, input: question } });
        const found = between(r, 2, 8);
        t.step({ name: "vector-search", kind: "retrieval", parent: root, ms: skewed(r, 38), body: { input: { query: question, topK: 8 }, output: Array.from({ length: found }, (_, i) => ({ document: `help-center/${between(r, 100, 180)}`, score: Number((0.92 - i * 0.05).toFixed(2)) })) } });
        t.step({ name: "rerank", kind: "tool", parent: root, ms: skewed(r, 95), body: { output: { kept: Math.min(4, found) } } });
        const context = between(r, 1800, 4200);
        t.llm("generate-answer", r() < 0.75 ? models.small : models.alt, {
          parent: root, promptVersionId: promptVersionId(), inTokens: context, cached: r() < 0.4 ? 1024 : 0, outTokens: between(r, 60, 260),
          input: [{ role: "system", content: "Answer from the help-center passages. Say so when they do not contain the answer." }, { role: "user", content: question }],
          output: answer,
        });
      });
      return t.finish("rag-question", { tags: ["rag"] });
    }
    case "support": {
      const [message, topic, reply] = pick(r, TICKETS);
      t.group("handle-message", "chain", undefined, (root) => {
        const ok = t.llm("classify-topic", models.altSmall, { parent: root, inTokens: between(r, 180, 320), outTokens: 6, input: [{ role: "user", content: message }], output: topic });
        if (!ok) return;
        t.step({ name: "load-customer", kind: "tool", parent: root, ms: skewed(r, 70), body: { input: { customer: `demo-${between(r, 1000, 9999)}` }, output: { plan: pick(r, ["free", "plus", "business"]) } } });
        t.llm("write-reply", models.alt, {
          parent: root, promptVersionId: promptVersionId(), inTokens: between(r, 900, 2600), outTokens: between(r, 70, 240),
          input: [{ role: "system", content: "You are a support agent. Be brief and kind." }, { role: "user", content: message }], output: reply,
        });
      });
      return t.finish("support-reply", { tags: ["chat", topic] });
    }
    case "coding": {
      const [task, result] = pick(r, CODE_TASKS);
      t.group("coding-task", "agent", undefined, (root) => {
        const turns = between(r, 2, 6);
        let context = between(r, 4000, 9000);
        for (let turn = 1; turn <= turns; turn++) {
          const last = turn === turns;
          const ok = t.llm(`turn-${turn}`, models.large, {
            parent: root, inTokens: context, cached: turn > 1 ? Math.round(context * 0.7) : 0, outTokens: between(r, 120, 900),
            input: [{ role: "user", content: task }], output: last ? result : "I will read the related files first.", errorRate: 0.008,
          });
          if (!ok) return;
          if (!last) {
            const tool = pick(r, ["read_file", "search", "run_tests", "edit_file"]);
            const failed = tool === "run_tests" && r() < 0.3;
            t.step({ name: tool, kind: "tool", parent: root, ms: skewed(r, tool === "run_tests" ? 4200 : 45), body: failed ? { status: "error", error: { type: "TestFailure", message: "2 of 41 tests failed." } } : { output: { ok: true } } });
          }
          context += between(r, 700, 2400);
        }
      });
      return t.finish("coding-assistant", { tags: ["agent"] });
    }
    case "agents": {
      const topic = pick(r, TOPICS);
      t.group("research-team", "agent", undefined, (root) => {
        if (!t.llm("plan", models.large, { parent: root, inTokens: between(r, 500, 900), outTokens: between(r, 150, 320), input: [{ role: "user", content: `Write a short briefing on ${topic}.` }], output: "1. Collect recent figures. 2. Compare sources. 3. Write the briefing." })) return;
        for (const worker of ["researcher", "fact-checker"]) {
          t.group(worker, "agent", root, (agent) => {
            for (let i = 0; i < between(r, 1, 3); i++) {
              t.step({ name: "web-search", kind: "tool", parent: agent, ms: skewed(r, 640), body: { input: { query: `${topic} ${2024 + i}` }, output: { results: between(r, 3, 10) } } });
              t.llm("read-results", models.small, { parent: agent, inTokens: between(r, 2500, 7000), outTokens: between(r, 120, 420), input: [{ role: "user", content: `Summarise what the results say about ${topic}.` }], output: `Three of the sources agree on the overall trend for ${topic}.` });
            }
          });
        }
        t.llm("write-briefing", models.large, { parent: root, promptVersionId: promptVersionId(), inTokens: between(r, 3000, 6000), outTokens: between(r, 400, 900), input: [{ role: "user", content: `Combine the findings on ${topic}.` }], output: `Briefing on ${topic}: capacity is growing, while cost remains the main open question.` });
      });
      return t.finish("research-briefing", { tags: ["multi-agent"] });
    }
    case "summaries": {
      const title = pick(r, DOCUMENTS);
      t.group("summarise-document", "chain", undefined, (root) => {
        const chunks = between(r, 2, 5);
        for (let i = 1; i <= chunks; i++) {
          // The local model has no list price, which shows how unpriced calls are reported.
          const model = r() < 0.35 ? models.local : models.altSmall;
          if (!t.llm(`chunk-${i}`, model, { parent: root, inTokens: between(r, 2800, 3900), outTokens: between(r, 90, 200), input: [{ role: "user", content: `Summarise part ${i} of ${chunks} of “${title}”.` }], output: `Part ${i} covers the main decisions and who is responsible for them.` })) return;
        }
        t.llm("merge", models.small, { parent: root, promptVersionId: promptVersionId(), inTokens: between(r, 500, 1200), outTokens: between(r, 150, 350), input: [{ role: "user", content: `Merge the ${chunks} partial summaries of “${title}”.` }], output: `“${title}” in short: two decisions were made and three actions are still open.` });
      });
      return t.finish("document-summary", { tags: ["batch"] });
    }
  }
}
