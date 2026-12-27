// A REAL call to a model on your own machine through Ollama (https://ollama.com). It costs nothing.
//
//   ollama pull llama3.2:3b
//   pnpm --filter @llm-monitor/sdk build
//   LLM_MONITOR_API_KEY=llmm_... node packages/sdk-ts/examples/ollama.mjs
import { LLMMonitor } from "@llm-monitor/sdk";

const host = process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
const model = process.env.OLLAMA_MODEL ?? "llama3.2:3b";
const monitor = new LLMMonitor();
if (!monitor.enabled) console.log("LLM_MONITOR_API_KEY is not set, so nothing will be sent.");

const messages = [{ role: "user", content: "In one sentence: what is observability?" }];

try {
  await monitor.withTrace({ name: "ollama-example", tags: ["example"] }, (trace) =>
    trace.withSpan({ name: "chat", kind: "llm", provider: "ollama", model, input: messages }, async (span) => {
      const response = await fetch(`${host}/api/chat`, { method: "POST", body: JSON.stringify({ model, messages, stream: false }) });
      if (!response.ok) throw new Error(`Ollama answered with status ${response.status}. Is the model pulled?`);
      const result = await response.json();
      span.end({ output: result.message.content, inputTokens: result.prompt_eval_count, outputTokens: result.eval_count });
      console.log(result.message.content);
    }),
  );
} catch (error) {
  console.error(error.cause?.code === "ECONNREFUSED" ? `Ollama is not running at ${host}.` : error.message);
  process.exitCode = 1;
}
console.log((await monitor.shutdown()) ? "Sent." : "Not everything was sent.", monitor.stats);
