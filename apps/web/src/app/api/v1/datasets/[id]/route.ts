import { z } from "zod";
import { route } from "@/server/lib/http";
import { getDatasetForKey } from "@/server/services/datasets";
import { authenticateRequest } from "@/server/services/ingest";

const query = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const GET = route<{ params: Promise<{ id: string }> }>("datasets.get", async (request, { params }) => {
  const key = await authenticateRequest(request);
  const page = query.parse(Object.fromEntries(new URL(request.url).searchParams));
  const { dataset, items, total } = await getDatasetForKey(key, (await params).id, page);
  const rest = JSON.stringify({ id: dataset.id, name: dataset.name, description: dataset.description, total, ...page });
  return new Response(`${rest.slice(0, -1)},"items":${items}}`, { headers: { "content-type": "application/json" } });
});
