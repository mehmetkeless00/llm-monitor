const MAX_DEPTH = 30;

/** Shortens at a word boundary when one is near, so the server's redaction does not see half a secret. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, max);
  const space = Math.max(kept.lastIndexOf(" "), kept.lastIndexOf("\n"));
  return `${max - space < 1024 && space > 0 ? kept.slice(0, space) : kept}…[TRUNCATED: ${text.length} characters originally]`;
}

/**
 * A plain JSON copy of any value. It never throws and stops after about `max` characters,
 * so neither a cycle nor a huge object can hurt the host application.
 */
export function toJson(value: unknown, max: number): unknown {
  let left = max;
  const path = new Set<object>();

  const walk = (node: unknown, depth: number): unknown => {
    try {
      switch (typeof node) {
        case "string": {
          const text = cut(node, Math.max(left, 0));
          left -= text.length + 2;
          return text;
        }
        case "number":
          left -= 8;
          return Number.isFinite(node) ? node : String(node);
        case "boolean":
          left -= 5;
          return node;
        case "bigint":
          return walk(node.toString(), depth);
        case "symbol":
          return walk(String(node), depth);
        case "function":
          return walk(`[function ${node.name || "anonymous"}]`, depth);
        case "undefined":
          return null;
      }
      if (node === null) return null;
      const object = node as object;
      if (path.has(object)) return "[circular]";
      if (depth >= MAX_DEPTH) return "[TRUNCATED:depth]";
      if (object instanceof Error) return walk({ name: object.name, message: object.message }, depth);
      if (ArrayBuffer.isView(object) || object instanceof ArrayBuffer) return `[binary: ${object.byteLength} bytes]`;
      path.add(object);
      try {
        const own = (object as { toJSON?: unknown }).toJSON;
        if (typeof own === "function") return walk(own.call(object), depth + 1);
        if (object instanceof Map) return walk(Object.fromEntries(object), depth + 1);
        if (Array.isArray(object) || object instanceof Set) {
          const items: unknown[] = [];
          for (const item of object) {
            if (left <= 0) {
              items.push("[TRUNCATED]");
              break;
            }
            left -= 1;
            items.push(walk(item, depth + 1));
          }
          return items;
        }
        const entries: [string, unknown][] = [];
        for (const key of Object.keys(object)) {
          if (left <= 0) {
            entries.push(["_truncated", true]);
            break;
          }
          let item: unknown;
          try {
            item = (object as Record<string, unknown>)[key];
          } catch {
            item = "[unreadable]";
          }
          if (item === undefined) continue;
          left -= key.length + 4;
          entries.push([key, walk(item, depth + 1)]);
        }
        // fromEntries defines own properties, so a "__proto__" key stays plain data.
        return Object.fromEntries(entries);
      } finally {
        path.delete(object);
      }
    } catch {
      return "[unreadable]";
    }
  };
  return walk(value, 0);
}
