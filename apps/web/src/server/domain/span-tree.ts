export type SpanNode<S> = {
  span: S;
  depth: number;
  children: SpanNode<S>[];
  /** The span names a parent that is not in this trace (not arrived, or never sent). */
  orphan: boolean;
};

type TreeSpan = { id: string; parentSpanId: string | null; startedAt: Date };

/**
 * Nests spans under their parents, ordered by start time. Every span appears exactly
 * once: one with a missing parent becomes a root, and a cycle is cut at its earliest
 * span.
 */
export function buildSpanTree<S extends TreeSpan>(spans: readonly S[]): SpanNode<S>[] {
  const ordered = [...spans].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || (a.id < b.id ? -1 : 1));
  const nodes = new Map<string, SpanNode<S>>();
  for (const span of ordered) nodes.set(span.id, { span, depth: 0, children: [], orphan: false });

  const roots: SpanNode<S>[] = [];
  for (const node of nodes.values()) {
    const parentId = node.span.parentSpanId;
    const parent = parentId === null || parentId === node.span.id ? undefined : nodes.get(parentId);
    if (parent) parent.children.push(node);
    else {
      node.orphan = parentId !== null && parentId !== node.span.id;
      roots.push(node);
    }
  }

  // Iterative, because a chain can be deeper than the call stack.
  const seen = new Set<SpanNode<S>>();
  const visit = (root: SpanNode<S>) => {
    const stack = [root];
    seen.add(root);
    while (stack.length) {
      const node = stack.pop()!;
      node.children = node.children.filter((child) => !seen.has(child));
      for (const child of node.children) {
        seen.add(child);
        child.depth = node.depth + 1;
        stack.push(child);
      }
    }
  };
  roots.forEach(visit);
  // Whatever is left belongs to a cycle or hangs below one.
  for (const node of nodes.values()) {
    if (seen.has(node)) continue;
    const start = cycleStart(node, nodes);
    roots.push(start);
    visit(start);
  }
  return roots.sort((a, b) => a.span.startedAt.getTime() - b.span.startedAt.getTime());
}

/** Walks up into the cycle and returns its earliest member, so nothing below it is separated. */
function cycleStart<S extends TreeSpan>(node: SpanNode<S>, nodes: Map<string, SpanNode<S>>): SpanNode<S> {
  const path = new Set<SpanNode<S>>();
  let current = node;
  while (!path.has(current)) {
    path.add(current);
    current = nodes.get(current.span.parentSpanId!)!;
  }
  let earliest = current;
  for (let next = nodes.get(current.span.parentSpanId!)!; next !== current; next = nodes.get(next.span.parentSpanId!)!) {
    if (next.span.startedAt < earliest.span.startedAt) earliest = next;
  }
  return earliest;
}
