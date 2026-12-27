"use client";

import { CircleAlert } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { Json } from "@/server/db/schema";
import type { SpanDetail as Span } from "@/server/services/traces";
import { loadPayloadAction } from "@/server/actions/traces";
import { count, dateTime, duration, MISSING, plural, usd } from "@/lib/format";
import { KINDS } from "@/lib/span-kind";
import { Button } from "../ui/button";
import { CodeBlock } from "../ui/code";
import { CopyButton } from "../ui/copy-button";
import { Facts } from "../ui/definition";
import { Skeleton } from "../ui/panel";
import { RunStatus, Tag } from "../ui/status";
import { AddToDataset } from "./add-to-dataset";
import { Payload } from "./payload";

type Content = { input: Json; output: Json; redactions: number };

function costText(span: Span): React.ReactNode {
  if (span.costSource === "unpriced") {
    return (
      <>
        {MISSING} <span className="text-xs text-warn">no price for this model</span>
      </>
    );
  }
  if (span.costUsd === null) return MISSING;
  return (
    <>
      {usd(span.costUsd)} <span className="text-xs text-ink-2">{span.costSource === "provided" ? "sent by the client" : "from the price table"}</span>
    </>
  );
}

export function SpanDetail({
  projectId,
  span,
  datasets,
  canWrite,
  capturing,
}: {
  projectId: string;
  span: Span;
  datasets: { id: string; name: string }[];
  canWrite: boolean;
  /** Whether the project keeps inputs and outputs now. */
  capturing: boolean;
}) {
  const isCall = span.kind === "llm" || span.kind === "embedding";
  const facts: [string, React.ReactNode][] = [
    ["Duration", duration(span.latencyMs)],
    ["Started", dateTime(span.startedAt)],
  ];
  if (span.ttftMs !== null) facts.push(["Time to first token", duration(span.ttftMs)]);
  if (isCall) {
    facts.push(["Provider", span.provider ?? MISSING], ["Model", span.model ?? MISSING]);
    facts.push([
      "Input tokens",
      <>
        {count(span.inputTokens)} {span.cachedInputTokens ? <span className="text-xs text-ink-2">{count(span.cachedInputTokens)} cached</span> : null}
      </>,
    ]);
    facts.push(["Output tokens", count(span.outputTokens)], ["Cost", costText(span)]);
  }
  if (span.promptVersion) {
    facts.push([
      "Prompt",
      <Link key="prompt" href={`/prompts/${span.promptVersion.promptId}?v=${span.promptVersion.version}`} className="text-accent underline underline-offset-4">
        {span.promptVersion.promptName}, version {span.promptVersion.version}
      </Link>,
    ]);
  }
  const hasMetadata = Object.keys(span.metadata).length > 0;

  return (
    <article aria-label={`Span ${span.name}`} className="grid min-w-0 gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold break-words">{span.name}</h2>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-ink-2">
            {KINDS[span.kind].label}
            <RunStatus status={span.status} />
            <span className="inline-flex min-w-0 items-center font-mono text-xs">
              <span className="max-w-44 truncate" title={span.id}>
                {span.id}
              </span>
              <CopyButton text={span.id} label="Copy span id" />
            </span>
          </p>
        </div>
        {canWrite && (
          <AddToDataset key={span.id} projectId={projectId} spanId={span.id} datasets={datasets} disabledReason={span.payload === "none" ? "The input of this span was not stored" : undefined} />
        )}
      </header>

      {span.status === "error" && (
        <div className="rounded-md bg-danger-soft px-3 py-2.5 text-danger">
          <p className="flex items-center gap-1.5 font-medium">
            <CircleAlert aria-hidden className="size-4 shrink-0" />
            {span.errorType ?? "This span failed"}
          </p>
          {span.errorMessage ? (
            <div role="region" aria-label="Error message" tabIndex={0} className="mt-1 max-h-60 overflow-y-auto break-words whitespace-pre-wrap">
              {span.errorMessage}
            </div>
          ) : <p className="mt-1">No error message was sent.</p>}
        </div>
      )}

      <Facts items={facts} />
      <Content key={span.id} projectId={projectId} span={span} capturing={capturing} />
      {hasMetadata && (
        <section>
          <h3 className="mb-1.5 text-sm font-semibold">Metadata</h3>
          <CodeBlock code={JSON.stringify(span.metadata, null, 2)} label="Metadata" wrap />
        </section>
      )}
    </article>
  );
}

function Content({ projectId, span, capturing }: { projectId: string; span: Span; capturing: boolean }) {
  const [loaded, setLoaded] = useState<Content>();
  const [problem, setProblem] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const wanted = span.payload === "omitted";

  useEffect(() => {
    if (!wanted) return;
    let current = true;
    loadPayloadAction(projectId, span.id).then(
      (result) => {
        if (!current) return;
        if (result.ok) setLoaded(result.data);
        else setProblem(result.message);
      },
      () => current && setProblem("Could not reach the server."),
    );
    return () => {
      current = false;
    };
  }, [wanted, projectId, span.id, attempt]);

  if (span.payload === "none") {
    return <p className="text-ink-2">{capturing ? "No input or output was sent for this span." : "This project does not keep inputs and outputs."}</p>;
  }
  if (wanted && problem) {
    return (
      <div className="flex flex-wrap items-center gap-3" role="alert">
        <p className="text-danger">The input and output could not be loaded. {problem}</p>
        <Button
          size="sm"
          onClick={() => {
            setProblem(undefined);
            setAttempt(attempt + 1);
          }}
        >
          Try again
        </Button>
      </div>
    );
  }
  const content: Content | undefined = wanted ? loaded : span;
  if (!content) {
    return (
      <div role="status">
        <span className="sr-only">Loading input and output</span>
        <Skeleton className="h-40" />
      </div>
    );
  }
  return (
    <>
      {content.redactions > 0 && (
        <p>
          <Tag tone="warn">{plural(content.redactions, "value")} masked before storage</Tag>
        </p>
      )}
      {content.input !== null && <Payload title="Input" value={content.input} />}
      {content.output !== null ? <Payload title="Output" value={content.output} /> : span.status !== "error" && <p className="text-ink-2">No output was sent.</p>}
    </>
  );
}
