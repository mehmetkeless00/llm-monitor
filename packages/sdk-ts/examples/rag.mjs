// Nested spans of a small RAG pipeline. Embeddings and answers are SIMULATED; only the search is real.
//
//   pnpm --filter @llm-monitor/sdk build
//   LLM_MONITOR_API_KEY=llmm_... node packages/sdk-ts/examples/rag.mjs
import { LLMMonitor } from "@llm-monitor/sdk";

const monitor = new LLMMonitor();
if (!monitor.enabled) console.log("LLM_MONITOR_API_KEY is not set, so nothing will be sent.");

const documents = [
  { id: "refunds", text: "Refunds are paid within 14 days." },
  { id: "shipping", text: "Shipping takes two to four days." },
  { id: "support", text: "Support answers on working days." },
];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const words = (text) => new Set(text.toLowerCase().match(/\w+/g));

async function answer(question) {
  return monitor.withTrace({ name: "rag-example", tags: ["example", "simulated"], metadata: { simulated: true } }, (trace) =>
    trace.withSpan({ name: "rag", kind: "chain", input: question }, async (rag) => {
      const found = await rag.withSpan({ name: "retrieve", kind: "retrieval", input: question }, async (retrieve) => {
        await retrieve.withSpan({ name: "embed", kind: "embedding", provider: "simulated", model: "simulated-embedding" }, async (embed) => {
          await pause(30);
          embed.recordUsage({ inputTokens: 8 });
        });
        const score = ({ text }) => [...words(text)].filter((word) => words(question).has(word)).length;
        const best = [...documents].sort((a, b) => score(b) - score(a)).slice(0, 1);
        retrieve.end({ output: best, metadata: { documents: best.length } });
        return best;
      });
      const text = await rag.withSpan({ name: "generate", kind: "llm", provider: "simulated", model: "simulated-model", input: { question, found } }, async (llm) => {
        await pause(200);
        const reply = `${found[0].text} (simulated)`;
        llm.end({ output: reply, inputTokens: 64, outputTokens: 11, ttftMs: 60 });
        return reply;
      });
      rag.end({ output: text });
      return text;
    }),
  );
}

console.log(await answer("When are refunds paid?"));
console.log((await monitor.shutdown()) ? "Sent." : "Not everything was sent.", monitor.stats);
