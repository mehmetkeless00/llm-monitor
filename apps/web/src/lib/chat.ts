import type { Json } from "@/server/db/schema";

export type ChatMessage = { role: string; text: string; extra: Json | null };

const isObject = (value: unknown): value is Record<string, Json> => typeof value === "object" && value !== null && !Array.isArray(value);

function partText(part: Json): string | null {
  if (typeof part === "string") return part;
  if (isObject(part) && typeof part.text === "string") return part.text;
  return null;
}

/**
 * Reads the usual chat shapes: a list of `{ role, content }`, or an object with `messages`.
 * Returns null when any part would be lost, so the caller shows JSON instead.
 */
export function asChat(value: Json): ChatMessage[] | null {
  const list = Array.isArray(value) ? value : isObject(value) && Object.keys(value).length === 1 && Array.isArray(value.messages) ? value.messages : null;
  if (!list?.length) return null;
  const messages: ChatMessage[] = [];
  for (const item of list) {
    if (!isObject(item) || typeof item.role !== "string") return null;
    const { role, content = null, ...rest } = item;
    let text = "";
    const extra: Record<string, Json> = { ...rest };
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      const texts = content.map(partText);
      text = texts.filter((part) => part !== null).join("\n");
      // Images, tool calls and the like stay visible as JSON below the text.
      const others = content.filter((_, i) => texts[i] === null);
      if (others.length) extra.content = others;
    } else if (content !== null) extra.content = content;
    messages.push({ role, text, extra: Object.keys(extra).length ? extra : null });
  }
  return messages;
}
