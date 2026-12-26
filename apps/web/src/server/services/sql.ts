import "server-only";
import { sql, type SQL } from "drizzle-orm";

// Raw queries skip Drizzle's column mapping: numeric, bigint and timestamp values
// arrive as strings. These convert them once, at the edge of a service.

type Raw = string | number | null | undefined;

export const num = (value: Raw): number => Number(value ?? 0);
export const numOrNull = (value: Raw): number | null => (value === null || value === undefined ? null : Number(value));
export const date = (value: string | Date): Date => (value instanceof Date ? value : new Date(value));
export const dateOrNull = (value: string | Date | null): Date | null => (value === null ? null : date(value));

/** Passes a JavaScript array as one array parameter. A bare array would become a list of parameters. */
export const uuids = (values: readonly string[]): SQL => sql`${sql.param(values)}::uuid[]`;
export const texts = (values: readonly string[]): SQL => sql`${sql.param(values)}::text[]`;

/** Escapes the wildcards of LIKE, so a search for "50%" finds that text. */
export const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, "\\$&")}%`;

export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
