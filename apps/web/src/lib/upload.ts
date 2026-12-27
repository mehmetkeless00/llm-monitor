/** Largest text sent through a form. Next.js refuses larger requests before our code runs, so the form checks first. */
export const MAX_UPLOAD_BYTES = 4_000_000;

export const tooLarge = (text: string) => new Blob([text]).size > MAX_UPLOAD_BYTES;
export const TOO_LARGE = "This is too large. Send at most 4 MB at a time.";
