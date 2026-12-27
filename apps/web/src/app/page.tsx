import Link from "next/link";
import { DemoButton } from "@/components/auth-forms";
import { Wordmark } from "@/components/brand";
import { SampleTrace } from "@/components/marketing/sample-trace";
import { buttonStyles } from "@/components/ui/button";
import { CodeBlock, CodeTabs } from "@/components/ui/code";
import { startSnippets } from "@/lib/snippets";
import { currentUser } from "@/server/auth/current";
import { env } from "@/server/lib/env";

const DOES = [
  ["Traces", "Nested steps of agents, retrieval and tools, with inputs, outputs, tokens, cost and errors."],
  ["Latency and errors", "P50, P95 and P99, error rate and volume, by project, model and environment."],
  ["Cost", "By day, model, provider and project, with budgets. A model without a known price is shown as unpriced, not as zero."],
  ["Evaluations", "Score answers against your own test cases with rules or, if you set one up, a judge model."],
  ["Prompts", "Versions that applications load by name, with the calls, errors and cost of each version."],
  ["Alerts", "Rules for error rate, latency, cost and tokens, checked every minute."],
] as const;

const DOES_NOT = [
  "It does not sit between you and the provider. Your calls go out as before.",
  "It does not send email or chat messages. Alerts are shown in the app.",
  "It does not find every secret. Known formats are masked; for sensitive projects, switch off storing text.",
  "It does not accept OpenTelemetry in Protobuf, only JSON over HTTP.",
  "The SDKs are not on npm or PyPI yet. You install them from the repository.",
];

const HOST = `pnpm install
cp .env.example .env   # then fill in AUTH_SECRET
pnpm db:up             # a private PostgreSQL
pnpm db:migrate
pnpm dev               # http://localhost:3100
pnpm worker            # alerts, retention, queued evaluations`;

export default async function LandingPage() {
  const user = await currentUser();
  const enter = user ? (
    <Link href="/overview" className={buttonStyles({ variant: "primary", size: "lg" })}>
      Open {user.orgName}
    </Link>
  ) : (
    <Link href="/login" className={buttonStyles({ variant: "primary", size: "lg" })}>
      Sign in
    </Link>
  );
  return (
    <div className="mx-auto w-full max-w-6xl px-5 sm:px-8">
      <header className="flex items-center justify-between py-5">
        <Wordmark />
        <Link href={user ? "/overview" : "/login"} className="rounded-sm text-ink-2 underline-offset-4 hover:text-ink hover:underline">
          {user ? "Overview" : "Sign in"}
        </Link>
      </header>
      <main>
        <section className="pt-12 pb-10 sm:pt-20">
          <h1 className="max-w-3xl text-4xl leading-[1.08] font-semibold tracking-tight text-balance sm:text-5xl">See which step made the answer slow, wrong or expensive</h1>
          <p className="mt-5 max-w-2xl text-lg text-ink-2">
            LLM Monitor records what your application does with language models: every call, every tool, what it took and what it cost. It is open source, for teams that want to keep that data on
            their own server.
          </p>
          <div className="mt-7 flex flex-wrap items-start gap-3">
            {enter}
            {!user && env().DEMO_MODE && <DemoButton size="lg" />}
          </div>
        </section>
        <SampleTrace />

        <section className="grid gap-x-12 gap-y-6 pt-20 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">Wrap the call you already make</h2>
            <p className="mt-3 text-ink-2">
              Events are queued in memory and sent in the background. If the server is down, your application goes on and the events are retried, then dropped. Without an API key the SDK does nothing, so
              tests need no setup.
            </p>
            <p className="mt-3 text-ink-2">No SDK for your language? Send JSON, or point an OpenTelemetry exporter at it.</p>
          </div>
          <CodeTabs label="Send a trace" snippets={[...startSnippets(env().APP_URL)].sort((a, b) => Number(a.id === "curl") - Number(b.id === "curl"))} />
        </section>

        <section className="grid gap-x-12 gap-y-12 pt-20 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">What it does</h2>
            <dl className="mt-5 grid gap-x-8 gap-y-5 sm:grid-cols-2">
              {DOES.map(([name, text]) => (
                <div key={name}>
                  <dt className="font-semibold">{name}</dt>
                  <dd className="mt-0.5 text-ink-2">{text}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">What it does not do</h2>
            <ul className="mt-5 grid gap-3 text-ink-2">
              {DOES_NOT.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          </div>
        </section>

        <section className="grid gap-x-12 gap-y-6 pt-20 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">Run it yourself</h2>
            <p className="mt-3 text-ink-2">One application, one small worker, one PostgreSQL database. Prompts and answers stay there. It calls a model provider only when you set one up for evaluations.</p>
            <p className="mt-3 text-ink-2">
              You need Node.js 22.12 or later, pnpm and PostgreSQL 15 or later. There is a Docker Compose file too.
            </p>
          </div>
          <CodeBlock label="Commands to run LLM Monitor" code={HOST} />
        </section>
      </main>
      <footer className="mt-20 flex flex-wrap items-center justify-between gap-3 border-t py-6 text-xs text-ink-2">
        <span>LLM Monitor 0.1, an early release</span>
        <span>MIT License</span>
      </footer>
    </div>
  );
}
