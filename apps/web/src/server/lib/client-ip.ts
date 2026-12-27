import "server-only";
import { env } from "./env";

/**
 * The client's address, or null when nothing trustworthy names it. Each proxy adds the
 * address it saw at the end, so the list is counted from there: whatever a client wrote
 * into the header itself stays in front and is ignored.
 */
export function forwardedIp(header: string | null): string | null {
  const { TRUST_PROXY, TRUST_PROXY_HOPS } = env();
  if (!TRUST_PROXY) return null;
  const list = (header ?? "").split(",").map((address) => address.trim()).filter(Boolean);
  return list.at(-TRUST_PROXY_HOPS)?.slice(0, 64) ?? null;
}
