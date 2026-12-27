import { currentUser } from "@/server/auth/current";
import { AppError } from "@/server/lib/errors";
import { rateLimit } from "@/server/lib/rate-limit";
import { exportDataset } from "@/server/services/datasets";

/** A file that "Import JSON" can read again. */
export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return new Response("Sign in first.", { status: 401 });
  try {
    // A whole dataset in memory each time.
    await rateLimit(`dataset-export:${user.userId}`, 20, 60);
    const { name, json } = await exportDataset(user, (await params).id);
    const file = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "dataset";
    return new Response(json, {
      headers: { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="${file}.json"`, "cache-control": "no-store" },
    });
  } catch (error) {
    if (error instanceof AppError) return new Response(error.message, { status: error.status });
    throw error;
  }
}
