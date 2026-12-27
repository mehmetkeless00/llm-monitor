import { currentUser } from "@/server/auth/current";
import { AppError } from "@/server/lib/errors";
import { rateLimit } from "@/server/lib/rate-limit";
import { getDataset, MAX_DATASET_ITEMS } from "@/server/services/datasets";

const PAGE = 200;

/** A file that "Import JSON" can read again. */
export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return new Response("Sign in first.", { status: 401 });
  try {
    // A whole dataset in memory each time.
    await rateLimit(`dataset-export:${user.userId}`, 20, 60);
    const { id } = await params;
    const first = await getDataset(user, id, { limit: PAGE });
    const items = [...first.items];
    while (items.length < Math.min(first.total, MAX_DATASET_ITEMS)) {
      const page = await getDataset(user, id, { limit: PAGE, offset: items.length });
      if (!page.items.length) break;
      items.push(...page.items);
    }
    const body = { name: first.dataset.name, description: first.dataset.description, items: items.map(({ input, expected, recordedOutput, metadata }) => ({ input, expected, recordedOutput, metadata })) };
    const file = first.dataset.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "dataset";
    return new Response(JSON.stringify(body, null, 2), {
      headers: { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="${file}.json"`, "cache-control": "no-store" },
    });
  } catch (error) {
    if (error instanceof AppError) return new Response(error.message, { status: error.status });
    throw error;
  }
}
