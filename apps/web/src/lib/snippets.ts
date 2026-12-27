import type { Snippet } from "@/components/ui/code";

// Every example in the interface comes from here, so they stay in step with the SDKs in packages/.

export const curl = (baseUrl: string) => `curl ${baseUrl}/api/v1/ingest \\
  -H "Authorization: Bearer $LLM_MONITOR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "events": [{
      "id": "'$(uuidgen)'",
      "type": "span",
      "body": {
        "id": "'$(uuidgen)'",
        "traceId": "'$(uuidgen)'",
        "kind": "llm",
        "name": "first-call",
        "provider": "openai",
        "model": "gpt-6-sol",
        "status": "ok",
        "inputTokens": 120,
        "outputTokens": 45,
        "input": [{ "role": "user", "content": "Hello" }],
        "output": "Hi! How can I help?"
      }
    }]
  }'`;

export const typescript = (baseUrl: string) => `import { LLMMonitor } from "@llm-monitor/sdk";

// Reads LLM_MONITOR_API_KEY. Without a key it does nothing.
const monitor = new LLMMonitor({ baseUrl: "${baseUrl}" });

await monitor.withTrace({ name: "answer-question", userId: "user-1" }, (trace) =>
  trace.withSpan(
    { name: "generate", kind: "llm", provider: "openai", model, input: messages },
    async (span) => {
      const reply = await callTheModel(messages);
      span.end({
        output: reply.text,
        inputTokens: reply.inputTokens,
        outputTokens: reply.outputTokens,
      });
      return reply.text;
    },
  ),
);

await monitor.shutdown(); // Before the process ends`;

export const python = (baseUrl: string) => `from llm_monitor import LLMMonitor

# Reads LLM_MONITOR_API_KEY. Without a key it does nothing.
monitor = LLMMonitor(base_url="${baseUrl}")

with monitor.start_trace("answer-question", user_id="user-1"):
    with monitor.start_span("generate", kind="llm", provider="openai", model=model, input=messages) as span:
        reply = call_the_model(messages)
        span.end(
            output=reply.text,
            input_tokens=reply.input_tokens,
            output_tokens=reply.output_tokens,
        )

monitor.shutdown()  # Before the process ends`;

export const startSnippets = (baseUrl: string): Snippet[] => [
  { id: "curl", label: "cURL", code: curl(baseUrl) },
  { id: "ts", label: "TypeScript", code: typescript(baseUrl) },
  { id: "py", label: "Python", code: python(baseUrl) },
];

export const install: Snippet[] = [
  { id: "ts", label: "TypeScript", code: "# In a checkout of LLM Monitor\npnpm --filter @llm-monitor/sdk build\n\n# In your application\nnpm install /path/to/llm-monitor/packages/sdk-ts" },
  { id: "py", label: "Python", code: "pip install /path/to/llm-monitor/packages/sdk-python" },
];

const identifier = /^[A-Za-z_]\w*$/;
const local = (name: string) => name.replace(/\W/g, "_");

export function promptSnippets(slug: string, variables: string[]): Snippet[] {
  const js = variables.map((name) => (identifier.test(name) ? name : `"${name}": ${local(name)}`)).join(", ");
  const py = variables.every((name) => identifier.test(name))
    ? variables.map((name) => `${name}=${name}`).join(", ")
    : `**{${variables.map((name) => `"${name}": ${local(name)}`).join(", ")}}`;
  return [
    {
      id: "ts",
      label: "TypeScript",
      code: `import { LLMMonitor, renderPrompt } from "@llm-monitor/sdk";

const monitor = new LLMMonitor();
const prompt = await monitor.getPrompt("${slug}");
if (prompt) {
  const messages = renderPrompt(prompt, {${js ? ` ${js} ` : ""}});
  const reply = await callTheModel(messages);
  monitor.recordGeneration({
    provider: "openai", model, input: messages, output: reply.text,
    inputTokens: reply.inputTokens, outputTokens: reply.outputTokens,
    promptVersionId: prompt.versionId,
  });
}`,
    },
    {
      id: "py",
      label: "Python",
      code: `from llm_monitor import LLMMonitor

monitor = LLMMonitor()
prompt = monitor.get_prompt("${slug}")
if prompt:
    messages = prompt.render(${py})
    reply = call_the_model(messages)
    monitor.record_generation(
        provider="openai", model=model, input=messages, output=reply.text,
        input_tokens=reply.input_tokens, output_tokens=reply.output_tokens,
        prompt_version_id=prompt.version_id,
    )`,
    },
  ];
}
