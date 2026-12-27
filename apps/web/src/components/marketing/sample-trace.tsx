"use client";

import { useState } from "react";
import { duration } from "@/lib/format";
import { KINDS } from "@/lib/span-kind";
import type { WaterfallRow } from "@/lib/waterfall";
import { Waterfall } from "../traces/waterfall";

type SampleSpan = Pick<WaterfallRow, "id" | "name" | "kind"> & {
  parentId?: string; depth: number; from: number; ms: number; model?: string; error?: string; facts?: [string, string][]; input: string; output?: string;
};

// Invented for this page, and labelled so. The names of the models are not real ones on purpose.
const SPANS: SampleSpan[] = [
  { id: "root", depth: 0, name: "answer-question", kind: "agent", from: 0, ms: 4900, facts: [["Tokens", "1,962 in, 171 out"]], input: "Where is my order?", output: "It left our warehouse this morning and should arrive on Thursday." },
  { id: "plan", parentId: "root", depth: 1, name: "plan-steps", kind: "llm", model: "small-model", from: 20, ms: 460, facts: [["Tokens", "318 in, 24 out"]], input: "Decide which steps answer the question.", output: "retrieve-articles, order-status" },
  { id: "retrieve", parentId: "root", depth: 1, name: "retrieve-articles", kind: "chain", from: 490, ms: 390, input: "order delivery status", output: "3 articles" },
  { id: "embed", parentId: "retrieve", depth: 2, name: "embed-question", kind: "embedding", model: "embedding-model", from: 500, ms: 90, facts: [["Tokens", "6 in"]], input: "order delivery status" },
  { id: "search", parentId: "retrieve", depth: 2, name: "vector-search", kind: "retrieval", from: 600, ms: 270, input: "top 3", output: "delivery-times, tracking, lost-parcels" },
  { id: "order", parentId: "root", depth: 1, name: "order-status", kind: "tool", from: 890, ms: 2000, error: "TimeoutError: no answer from the order service after 2,000 ms", input: '{ "order": "A-1042" }' },
  { id: "retry", parentId: "root", depth: 1, name: "order-status", kind: "tool", from: 2900, ms: 210, facts: [["Attempt", "2"]], input: '{ "order": "A-1042" }', output: '{ "status": "shipped", "arrives": "Thursday" }' },
  { id: "write", parentId: "root", depth: 1, name: "write-answer", kind: "llm", model: "large-model", from: 3130, ms: 1750, facts: [["Tokens", "1,638 in, 147 out"], ["First token", "380 ms"]], input: "Answer from the articles and the order status.", output: "It left our warehouse this morning and should arrive on Thursday." },
];

const ROWS: WaterfallRow[] = SPANS.map((span) => ({
  id: span.id, parentId: span.parentId ?? null, depth: span.depth, hasChildren: SPANS.some((child) => child.parentId === span.id), orphan: false,
  name: span.name, model: span.model ?? null, kind: span.kind, status: span.error ? "error" : "ok", startMs: span.from, durationMs: span.ms,
}));

/** The trace view of the product, on made-up data. */
export function SampleTrace() {
  const [selected, setSelected] = useState("order");
  const span = SPANS.find(({ id }) => id === selected)!;
  return (
    <figure className="overflow-hidden rounded-lg border bg-surface">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 border-b px-4 py-2.5">
        <span className="font-semibold">answer-question</span>
        <span className="text-xs text-ink-2">Sample data. Select a step to see what it did.</span>
      </figcaption>
      <div className="grid lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 py-3 lg:border-r">
          <Waterfall rows={ROWS} totalMs={4900} selected={selected} onSelect={setSelected} label="Steps of the sample trace" />
        </div>
        <section aria-label="Selected step" className="min-w-0 border-t p-4 lg:min-h-80 lg:border-t-0">
          <h2 className="font-semibold">{span.name}</h2>
          <p className="num text-xs text-ink-2">{[KINDS[span.kind].label, span.model, duration(span.ms)].filter(Boolean).join(", ")}</p>
          {span.error && <p className="mt-3 rounded-md bg-danger-soft px-3 py-2 text-danger">{span.error}</p>}
          <dl className="mt-3 grid gap-3">
            {[...(span.facts ?? []), ["Input", span.input] as const, ...(span.output ? [["Output", span.output] as const] : [])].map(([name, value]) => (
              <div key={name}>
                <dt className="text-xs text-ink-2">{name}</dt>
                <dd className="break-words">{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </figure>
  );
}
