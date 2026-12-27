import type { SpanNode } from "@/server/domain/span-tree";
import type { RunStatus, SpanKind } from "@/server/domain/telemetry";

export type WaterfallRow = {
  id: string;
  parentId: string | null;
  depth: number;
  hasChildren: boolean;
  /** The parent it names is not in this trace. */
  orphan: boolean;
  name: string;
  model: string | null;
  kind: SpanKind;
  status: RunStatus;
  startMs: number;
  /** NULL while it runs, or when no end was sent. */
  durationMs: number | null;
};

type TimedSpan = {
  id: string;
  name: string;
  model: string | null;
  kind: SpanKind;
  status: RunStatus;
  startedAt: Date;
  endedAt: Date | null;
  latencyMs: number | null;
};

/** Flattens a span tree, parents before children, with times relative to the first span. */
export function toWaterfall(roots: SpanNode<TimedSpan>[]): { rows: WaterfallRow[]; totalMs: number } {
  const rows: WaterfallRow[] = [];
  const origin = roots.reduce((min, { span }) => Math.min(min, span.startedAt.getTime()), Infinity);
  // A stack, because a chain can be deeper than the call stack.
  const stack = roots.map((node) => ({ node, parentId: null as string | null })).reverse();
  let totalMs = 0;
  while (stack.length) {
    const { node, parentId } = stack.pop()!;
    const { span } = node;
    const startMs = Math.max(0, span.startedAt.getTime() - origin);
    const durationMs = span.latencyMs ?? (span.endedAt ? span.endedAt.getTime() - span.startedAt.getTime() : null);
    totalMs = Math.max(totalMs, startMs + (durationMs ?? 0));
    rows.push({
      id: span.id, parentId, depth: node.depth, hasChildren: node.children.length > 0, orphan: node.orphan,
      name: span.name, model: span.model, kind: span.kind, status: span.status, startMs, durationMs,
    });
    for (const child of [...node.children].reverse()) stack.push({ node: child, parentId: span.id });
  }
  return { rows, totalMs };
}

/** Round tick positions from 0 up to the total, about `target` of them. */
export function timeTicks(totalMs: number, target = 4): number[] {
  if (!(totalMs > 0)) return [0];
  const rough = totalMs / target;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((n) => n * power).find((candidate) => candidate >= rough) ?? rough;
  const ticks: number[] = [];
  for (let i = 0; i * step <= totalMs; i++) ticks.push(i * step);
  return ticks;
}
