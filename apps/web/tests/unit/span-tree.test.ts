import { describe, expect, it } from "vitest";
import { buildSpanTree, type SpanNode } from "@/server/domain/span-tree";

type S = { id: string; parentSpanId: string | null; startedAt: Date };
const span = (id: string, parentSpanId: string | null, second = 0): S => ({ id, parentSpanId, startedAt: new Date(second * 1000) });
const shape = (nodes: SpanNode<S>[]): string => nodes.map((n) => n.span.id + (n.children.length ? `(${shape(n.children)})` : "")).join(" ");

describe("buildSpanTree", () => {
  it("nests by parent and orders by start", () => {
    const tree = buildSpanTree([span("c", "a", 3), span("b", "a", 2), span("d", "b", 4), span("a", null, 1)]);
    expect(shape(tree)).toBe("a(b(d) c)");
    expect(tree[0]!.children[0]!.children[0]!.depth).toBe(2);
  });
  it("shows a span with a missing parent as a marked root", () => {
    const tree = buildSpanTree([span("a", null, 1), span("b", "gone", 2)]);
    expect(shape(tree)).toBe("a b");
    expect(tree.map((n) => n.orphan)).toEqual([false, true]);
  });
  it("keeps every span of cycles, self-parents and what hangs below them", () => {
    expect(shape(buildSpanTree([span("a", "a")]))).toBe("a");
    expect(shape(buildSpanTree([span("tail", "b", 0), span("a", "c", 2), span("b", "a", 1), span("c", "b", 3), span("root", null, 5)]))).toBe("b(tail c(a)) root");
  });
  it("handles a very deep chain and no spans", () => {
    const spans = Array.from({ length: 20_000 }, (_, i) => span(`s${i}`, i ? `s${i - 1}` : null, i));
    let node = buildSpanTree(spans)[0]!;
    while (node.children.length) node = node.children[0]!;
    expect(node.depth).toBe(19_999);
    expect(buildSpanTree([])).toEqual([]);
  });
});
