import type { Json } from "@/server/db/schema";

/**
 * One text box for "text or JSON". Something that starts like an object or a list is read
 * as JSON, and a mistake in it is reported instead of being stored as text.
 */
export function readField(text: string): { value: Json } | { error: string } {
  const trimmed = text.trim();
  // A quoted text is JSON too: that is how text beginning with a bracket is written.
  if (!/^[[{]/.test(trimmed) && !/^"[\s\S]*"$/.test(trimmed)) return { value: text };
  try {
    return { value: JSON.parse(trimmed) as Json };
  } catch {
    if (trimmed.startsWith('"')) return { value: text };
    return { error: "This starts like JSON but is not valid JSON. Correct it, or put it in double quotes to store it as text." };
  }
}

/** The inverse. Text that would be read as JSON is shown in quotes. */
export const showField = (value: Json | null): string => {
  if (value === null) return "";
  if (typeof value !== "string") return JSON.stringify(value, null, 2);
  const read = readField(value);
  return "error" in read || read.value !== value ? JSON.stringify(value) : value;
};
