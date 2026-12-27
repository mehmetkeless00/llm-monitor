import Link from "next/link";
import { buttonStyles } from "./ui/button";
import { CodeTabs, type Snippet } from "./ui/code";

/** Shown until the first trace arrives: what to do, instead of empty charts. */
export function Onboarding({ snippets, canManage, hasKey }: { snippets: Snippet[]; canManage: boolean; hasKey: boolean }) {
  const steps = [
    {
      title: "Create an API key",
      body: canManage ? (
        <>
          <p className="text-ink-2">{hasKey ? "This workspace already has a working key. You can only see a key once, when it is created." : "A key belongs to one project and one environment."}</p>
          <Link href="/api-keys" className={buttonStyles({ variant: hasKey ? "secondary" : "primary", className: "mt-3" })}>
            {hasKey ? "Open API keys" : "Create an API key"}
          </Link>
        </>
      ) : (
        <p className="text-ink-2">Ask an owner or admin of this workspace for a key. Your role cannot create one.</p>
      ),
    },
    {
      title: "Send a trace",
      body: (
        <>
          <p className="mb-3 text-ink-2">Set the key as LLM_MONITOR_API_KEY, then run the cURL example, or use an SDK in your application. The documentation explains how to install the SDKs.</p>
          <CodeTabs snippets={snippets} label="Send a trace" />
        </>
      ),
    },
    { title: "Look at it", body: <p className="text-ink-2">This page shows your numbers as soon as the first model call arrives. Reload it after sending one.</p> },
  ];
  return (
    <ol className="max-w-3xl">
      {steps.map((step, i) => (
        <li key={step.title} className="grid grid-cols-[2rem_minmax(0,1fr)] border-l-0 pb-8">
          <span aria-hidden className="num font-semibold text-ink-2">
            {i + 1}.
          </span>
          <div className="min-w-0">
            <h2 className="font-semibold">{step.title}</h2>
            <div className="mt-1">{step.body}</div>
          </div>
        </li>
      ))}
    </ol>
  );
}
