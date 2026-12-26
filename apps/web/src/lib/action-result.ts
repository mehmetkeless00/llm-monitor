/** What a server action returns. Expected failures are values, not exceptions. */
export type ActionResult<T = undefined> =
  | { ok: true; data: T }
  | { ok: false; message: string; fields?: Record<string, string> };
