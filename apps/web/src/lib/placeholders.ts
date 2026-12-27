export type PromptPart = { text: string; variable: boolean };

/** Splits prompt text at `{{ name }}`, by the rule the server uses to find variables. */
export function promptParts(text: string): PromptPart[] {
  const parts: PromptPart[] = [];
  let last = 0;
  for (const match of text.matchAll(/\{\{\s*[A-Za-z_][\w.-]{0,99}\s*\}\}/g)) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index), variable: false });
    parts.push({ text: match[0], variable: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), variable: false });
  return parts;
}
