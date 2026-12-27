import type { LargeForms } from "@/server/large-forms";

/** Largest text of one form field. The form checks first, so the message is clear. */
export const MAX_UPLOAD_BYTES = 4_000_000;
/** Quotes and line breaks grow when a text is put into JSON. */
export const MAX_FORM_BYTES = 9_000_000;

export const tooLarge = (text: string) => new Blob([text]).size > MAX_UPLOAD_BYTES;
export const TOO_LARGE = "This is too large. Send at most 4 MB at a time.";

/** Like calling a Server Action, for forms that can be larger than those may be. */
export async function sendLargeForm<Name extends keyof LargeForms>(name: Name, ...args: Parameters<LargeForms[Name]>): Promise<Awaited<ReturnType<LargeForms[Name]>>> {
  const response = await fetch(`/api/app/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
  const body = await response.json().catch(() => null);
  if (response.ok && body) return body;
  // A proxy in front can refuse a body with a page of its own.
  return { ok: false, message: body?.error?.message ?? "The server refused this form. It may be too large." } as Awaited<ReturnType<LargeForms[Name]>>;
}
