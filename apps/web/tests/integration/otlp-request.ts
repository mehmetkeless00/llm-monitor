import { POST as otlpRoute } from "@/app/api/v1/otlp/v1/traces/route";
import { db } from "@/server/db/client";
import { apiKeys } from "@/server/db/schema";
import { hashToken, randomToken } from "@/server/lib/crypto";
import type { createTenant } from "./helpers";

/** Sends an OTLP export with a new key of the tenant. */
export async function otlp(body: object, tenant: Awaited<ReturnType<typeof createTenant>>) {
  const token = `llmm_${randomToken()}`;
  await db().insert(apiKeys).values({ projectId: tenant.project.id, environmentId: tenant.environment.id, name: "k", prefix: "llmm_", keyHash: hashToken(token) });
  return otlpRoute(
    new Request("http://localhost/api/v1/otlp/v1/traces", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
    undefined,
  );
}
export const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });
export const otlpSpan = (attributes: object[], spanId = "00000000000000aa") => ({
  traceId: "0af7651916cd43dd8448eb211c80319c", spanId, name: "call", startTimeUnixNano: "1767225600000000000", endTimeUnixNano: "1767225601000000000", attributes,
});
