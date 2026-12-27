import type { Json, PromptMessage } from "../db/schema";

/** `{{ name }}`: letters, digits, `_`, `.` and `-`, starting with a letter or `_`. Anything else is plain text. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][\w.-]{0,99})\s*\}\}/g;

export function extractVariables(messages: readonly PromptMessage[]): string[] {
  const names = new Set<string>();
  for (const { content } of messages) for (const match of content.matchAll(PLACEHOLDER)) names.add(match[1]!);
  return [...names];
}

/**
 * Fills in the placeholders in one pass. A value that itself contains
 * `{{ other }}` stays as it is, so user input cannot pull in other variables.
 * Missing variables are reported and left visible in the text.
 */
export function renderPrompt(
  messages: readonly PromptMessage[],
  variables: Readonly<Record<string, Json | undefined>>,
): { messages: PromptMessage[]; missing: string[] } {
  const missing = new Set<string>();
  const rendered = messages.map(({ role, content }) => ({
    role,
    content: content.replace(PLACEHOLDER, (placeholder, name: string) => {
      const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
      if (value === undefined || value === null) {
        missing.add(name);
        return placeholder;
      }
      return typeof value === "string" ? value : JSON.stringify(value);
    }),
  }));
  return { messages: rendered, missing: [...missing] };
}

/** One text per version, so two versions can be compared line by line. */
export const promptText = (messages: readonly PromptMessage[]): string =>
  messages.map(({ role, content }) => `[${role}]\n${content}`).join("\n\n");
