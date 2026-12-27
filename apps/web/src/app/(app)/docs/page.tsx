import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { CodeBlock, CodeTabs, type Snippet } from "@/components/ui/code";
import { Table, Td, Th } from "@/components/ui/table";
import { install, promptSnippets, startSnippets } from "@/lib/snippets";
import { requireUser } from "@/server/auth/current";
import { env } from "@/server/lib/env";

export const metadata: Metadata = { title: "Documentation" };

const SECTIONS = [
  ["start", "Send the first trace"],
  ["sdks", "SDKs"],
  ["http", "HTTP"],
  ["otlp", "OpenTelemetry"],
  ["prompts", "Prompts"],
  ["evaluations", "Evaluations"],
  ["metrics", "How metrics are calculated"],
  ["privacy", "Privacy and masking"],
] as const;

const C = ({ children }: { children: React.ReactNode }) => <code className="font-mono text-[0.85em] [overflow-wrap:anywhere]">{children}</code>;
const A = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <Link href={href} className="text-accent underline underline-offset-4">
    {children}
  </Link>
);
function Section({ id, children }: { id: (typeof SECTIONS)[number][0]; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid min-w-0 grid-cols-1 gap-3 [&_ul]:grid [&_ul]:list-disc [&_ul]:gap-1.5 [&_ul]:pl-5">
      <h2 id={id} className="scroll-mt-6 text-lg font-semibold tracking-tight">
        {SECTIONS.find(([key]) => key === id)![1]}
      </h2>
      {children}
    </section>
  );
}
const H3 = ({ children }: { children: React.ReactNode }) => <h3 className="mt-2 font-semibold">{children}</h3>;

const steps: Snippet[] = [
  {
    id: "ts", label: "TypeScript",
    code: `const trace = monitor.startTrace({ name: "answer-question", sessionId, tags: ["beta"], metadata: { plan: "pro" } });

const search = trace.startSpan({ name: "search", kind: "retrieval", input: question });
search.startSpan({ name: "embed", kind: "embedding" }).end(); // Nested
search.end({ output: documents });

// A call that is already over
trace.recordGeneration({ provider, model, input, output, latencyMs, inputTokens, outputTokens });
trace.end();`,
  },
  {
    id: "py", label: "Python",
    code: `trace = monitor.start_trace("answer-question", session_id=session, tags=["beta"], metadata={"plan": "pro"})

search = trace.start_span("search", kind="retrieval", input=question)
search.start_span("embed", kind="embedding").end()  # Nested
search.end(output=documents)

# A call that is already over
trace.record_generation(provider=provider, model=model, input=messages, output=text,
                        latency_ms=820, input_tokens=812, output_tokens=164)
trace.end()`,
  },
];
const mask: Snippet[] = [
  {
    id: "ts", label: "TypeScript",
    code: `new LLMMonitor({ captureContent: false }); // Never sends inputs and outputs

new LLMMonitor({
  // field: input, output, metadata or error
  redact: (value, field) => (typeof value === "string" ? value.replaceAll(/\\d{16}/g, "[card]") : value),
});`,
  },
  {
    id: "py", label: "Python",
    code: `LLMMonitor(capture_content=False)  # Never sends inputs and outputs

def redact(value, field):  # field: input, output, metadata or error
    return re.sub(r"\\d{16}", "[card]", value) if isinstance(value, str) else value

LLMMonitor(redact=redact)`,
  },
];
const TOKENS = [
  ["OpenAI", "The reported input or prompt tokens", "The reported cached tokens"],
  ["Anthropic", "input_tokens + cache_read_input_tokens + cache_creation_input_tokens", "cache_read_input_tokens"],
  ["Ollama", "prompt_eval_count", "Leave out"],
];
const STATUSES = [
  ["400, 401, 403, 404, 409, 415", "The request or the key is wrong", "No"],
  ["413", "The batch is too large", "No, send smaller batches"],
  ["429", "Too many requests or events", "Yes, after Retry-After seconds"],
  ["500, 503", "Problem on the server", "Yes, waiting longer each time"],
];
const METRICS: [string, React.ReactNode][] = [
  ["Model call", <>A span of kind <C>llm</C> or <C>embedding</C>. Every number about requests, latency, tokens and cost counts model calls, not traces.</>],
  ["Error rate", "Failed calls divided by failed and successful calls. Running calls are left out."],
  ["Latency", "From start to end of a call, failed ones included. P95 is the time that 95% of finished calls stay under; it is interpolated between calls, so with few calls it says little."],
  ["Input tokens", "The whole input, cached tokens included. Nothing is estimated: a call that reports no tokens has none here."],
  ["Estimated cost", <>Tokens times the price that was valid when the call started, or the cost that was sent with it. If no price is known the cost is unknown, shown as a dash or as “unpriced”, and it is missing from sums. Prices are in <A href="/settings?section=prices">Settings</A>.</>],
  ["Active models", "Different pairs of provider and model that were called."],
  ["Changes", "Compared with the period of the same length just before."],
  ["Days and months", "In UTC."],
];

export default async function DocsPage() {
  await requireUser();
  const url = env().APP_URL;
  const table = (label: string, head: string[], rows: string[][]) => (
    <div className="rounded-lg border bg-surface">
      <Table label={label}>
        <thead>
          <tr>{head.map((name) => <Th key={name}>{name}</Th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row[0]}>{row.map((cell, i) => <Td key={i} className="min-w-36 align-top">{cell}</Td>)}</tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
  return (
    <>
      <PageHeader title="Documentation" description="How to send data, and what the numbers mean." />
      <div className="grid grid-cols-1 gap-x-10 gap-y-6 lg:grid-cols-[13rem_minmax(0,46rem)]">
        <nav aria-label="On this page" className="self-start lg:sticky lg:top-6">
          <ul className="grid gap-0.5 max-sm:grid-cols-2">
            {SECTIONS.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`} className="block rounded-sm py-1 text-ink-2 underline-offset-4 hover:text-ink hover:underline">
                  {label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="grid min-w-0 grid-cols-1 gap-12">
          <Section id="start">
            <p>
              Create a key under <A href="/api-keys">API keys</A>. A key belongs to one project and one environment, and everything sent with it is stored there. Keep it on a server: it can also read
              the prompts and datasets of the project.
            </p>
            <CodeTabs label="Send a trace" snippets={startSnippets(url)} />
            <p>
              The call then shows up in <A href="/traces">Traces</A>.
            </p>
          </Section>

          <Section id="sdks">
            <p>Both SDKs have no dependencies and the same behaviour. They are not on npm or PyPI yet; install them from the repository.</p>
            <CodeTabs label="Install" snippets={install} />
            <p>
              Set <C>LLM_MONITOR_API_KEY</C> and <C>LLM_MONITOR_BASE_URL={url}</C>, and create one client per process.
            </p>
            <H3>Several steps</H3>
            <p>
              A trace is one operation a user would recognise. A span is one step in it: <C>llm</C>, <C>embedding</C>, <C>retrieval</C>, <C>tool</C>, <C>agent</C>, <C>chain</C> or <C>other</C>.
            </p>
            <CodeTabs label="Record several steps" snippets={steps} />
            <H3>Tokens per provider</H3>
            <p>
              Use the provider names of the price list, such as <C>openai</C>, <C>anthropic</C> and <C>google</C>, and the model id as the provider spells it. Other names are stored too, but have no price until you add one.
            </p>
            {table("Tokens per provider", ["Provider", "Input tokens", "Cached input tokens"], TOKENS)}
            <H3>When something goes wrong</H3>
            <ul>
              <li>Recording never makes your code wait or fail. Loading a prompt does wait for the server.</li>
              <li>If the server is down, events wait in memory and are sent again. After about a minute and a half, or when the queue is full, they are dropped and counted in <C>stats</C>.</li>
              <li>Call <C>shutdown()</C> before the process ends, and <C>flush()</C> at the end of a serverless function.</li>
            </ul>
          </Section>

          <Section id="http">
            <p>
              Send 1 to 500 events to <C>POST /api/v1/ingest</C>, at most 4 MB by default. The first example on this page is a complete request.
            </p>
            <ul>
              <li>
                Every event has an <C>id</C>. Sent again within seven days, it is ignored, so a retry is safe.
              </li>
              <li>A trace or span can be sent in parts. Fields that are present replace the stored ones, and the order does not matter.</li>
              <li>
                The answer is <C>200</C> even if single events are wrong. They are listed under <C>rejected</C> with the reason.
              </li>
              <li>Inputs and outputs are cut at 256 KB each, with a visible mark.</li>
            </ul>
            {table("Error statuses", ["Status", "Meaning", "Send again?"], STATUSES)}
          </Section>

          <Section id="otlp">
            <p>Any OpenTelemetry exporter that can send JSON over HTTP works. Protobuf is not supported.</p>
            <CodeBlock
              label="OpenTelemetry settings"
              code={`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${url}/api/v1/otlp/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json\nOTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Bearer%20llmm_...`}
            />
            <p>
              Spans that follow the <C>gen_ai.*</C> conventions become model calls with tokens and cost. Other spans keep their place in the trace.
            </p>
          </Section>

          <Section id="prompts">
            <p>
              Applications load a <A href="/prompts">prompt</A> by its slug and get the published version. Send the version id back with the call, and the prompt page shows calls, errors and cost per version.
            </p>
            <CodeTabs label="Use a prompt" snippets={promptSnippets("support-answer", ["question"])} />
            <p>If the server cannot be reached, the SDK returns the last version it knows, or nothing. Keep a default in your code.</p>
          </Section>

          <Section id="evaluations">
            <p>
              An <A href="/evaluations">evaluation</A> scores one answer per item of a <A href="/datasets">dataset</A>. Scores go from 0 to 1. With several evaluators the score of an item is their weighted average, and
              the item passes when it reaches the pass mark. An item that cannot be scored, for example because it has no answer, is counted apart and does not lower the score.
            </p>
            <p>To score answers from a build pipeline, send them with an API key. No model is called.</p>
            <CodeBlock
              label="Evaluation request"
              code={`curl ${url}/api/v1/evaluations \\
  -H "Authorization: Bearer $LLM_MONITOR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "datasetId": "…",
    "name": "Release 1.4",
    "passThreshold": 0.7,
    "evaluators": [{ "type": "contains", "params": { "ignoreCase": true } }],
    "outputs": [{ "itemId": "…", "output": "…" }]
  }'`}
            />
            <p>
              <C>GET /api/v1/datasets/&#123;id&#125;</C> returns the items with their ids.
            </p>
          </Section>

          <Section id="metrics">
            <dl className="grid gap-3">
              {METRICS.map(([name, text]) => (
                <div key={name} className="grid gap-x-4 sm:grid-cols-[9rem_minmax(0,1fr)]">
                  <dt className="font-medium">{name}</dt>
                  <dd className="text-ink-2">{text}</dd>
                </div>
              ))}
            </dl>
          </Section>

          <Section id="privacy">
            <p>
              Unless a <A href="/projects">project</A> switches it off, the server masks known formats before it stores anything: API keys and tokens of common services, passwords next to their name, email addresses, card
              numbers, IBANs and international phone numbers.
            </p>
            <p>It cannot find everything. Among others, these are stored as they are:</p>
            <ul>
              <li>names of people, postal and IP addresses, national identity numbers</li>
              <li>phone numbers in local form</li>
              <li>secrets without a known format or label, or written inside a sentence</li>
              <li>prompts and dataset items that people enter here</li>
            </ul>
            <p>
              For sensitive data, do not store the text at all. Switch it off in the project, or better in the SDK, so that it never leaves your application. Names, tags, metadata and error messages are still sent.
            </p>
            <CodeTabs label="Keep text out" snippets={mask} />
            <p>
              A project can delete traces after a number of days. The worker does that once an hour. Dataset items copied from traces, evaluation results and backups are not covered.
            </p>
          </Section>
        </div>
      </div>
    </>
  );
}
