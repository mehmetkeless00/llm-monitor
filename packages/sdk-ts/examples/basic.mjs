// One trace with one model call. The model's answer is SIMULATED: nothing is sent to a provider.
//
//   pnpm --filter @llm-monitor/sdk build
//   LLM_MONITOR_API_KEY=llmm_... node packages/sdk-ts/examples/basic.mjs
import { LLMMonitor } from "@llm-monitor/sdk";

const monitor = new LLMMonitor();
if (!monitor.enabled) console.log("LLM_MONITOR_API_KEY is not set, so nothing will be sent.");

const messages = [{ role: "user", content: "What is a span?" }];

await monitor.withTrace({ name: "basic-example", tags: ["example", "simulated"], metadata: { simulated: true } }, async (trace) => {
  await trace.withSpan({ name: "answer", kind: "llm", provider: "simulated", model: "simulated-model", input: messages }, async (span) => {
    await new Promise((resolve) => setTimeout(resolve, 150)); // Your provider call goes here.
    span.end({ output: "One timed step inside a trace. (simulated)", inputTokens: 12, outputTokens: 9 });
  });
});

console.log((await monitor.shutdown()) ? "Sent." : "Not everything was sent.", monitor.stats);
