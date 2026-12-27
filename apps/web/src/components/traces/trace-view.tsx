"use client";

import { usePathname, useSearchParams } from "next/navigation";
import type { SpanDetail as Span } from "@/server/services/traces";
import type { WaterfallRow } from "@/lib/waterfall";
import { Panel } from "../ui/panel";
import { SpanDetail } from "./span-detail";
import { Waterfall } from "./waterfall";

export function TraceView({
  projectId,
  rows,
  totalMs,
  spans,
  fallback,
  note,
  ...detail
}: {
  projectId: string;
  rows: WaterfallRow[];
  totalMs: number;
  spans: Span[];
  /** Shown when the address names no span. */
  fallback: string;
  note?: string;
  datasets: { id: string; name: string }[];
  canWrite: boolean;
  capturing: boolean;
}) {
  const pathname = usePathname();
  const params = useSearchParams();
  const wanted = params.get("span");
  const span = spans.find((candidate) => candidate.id === wanted) ?? spans.find((candidate) => candidate.id === fallback)!;

  // The spans are already here, so only the address changes. No request.
  const select = (id: string) => {
    const next = new URLSearchParams(params);
    next.set("span", id);
    window.history.replaceState(null, "", `${pathname}?${next}`);
  };
  return (
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
      <Panel title="Spans" description={note} bodyClassName="px-0 pb-2 pt-2" className="xl:sticky xl:top-4 xl:max-h-[calc(100dvh-2rem)] xl:overflow-y-auto">
        <Waterfall rows={rows} totalMs={totalMs} selected={span.id} onSelect={select} label="Spans of this trace" />
      </Panel>
      <Panel>
        <SpanDetail projectId={projectId} span={span} {...detail} />
      </Panel>
    </div>
  );
}
