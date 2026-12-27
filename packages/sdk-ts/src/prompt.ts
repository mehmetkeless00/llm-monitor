import type { Prompt, PromptMessage } from "./types.js";

// The same rules as the server uses for evaluation runs.
const PLACEHOLDER = /\{\{\s*([A-Za-z_][\w.-]{0,99})\s*\}\}/g;

/** Fills in `{{ name }}` once: a value that contains a placeholder stays as it is. Missing variables stay visible. */
export function renderPrompt(prompt: Pick<Prompt, "messages">, variables: Record<string, unknown>): PromptMessage[] {
  return prompt.messages.map(({ role, content }) => ({
    role,
    content: content.replace(PLACEHOLDER, (placeholder, name: string) => {
      const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
      if (value === undefined || value === null) return placeholder;
      return typeof value === "string" ? value : (JSON.stringify(value) ?? placeholder);
    }),
  }));
}
