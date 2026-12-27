import { NextResponse } from "next/server";
import { env } from "@/server/lib/env";
import { readJson, route } from "@/server/lib/http";
import { rateLimit } from "@/server/lib/rate-limit";
import { submitEvaluation } from "@/server/services/evaluations";
import { authenticateRequest } from "@/server/services/ingest";

export const POST = route("evaluations.submit", async (request) => {
  const key = await authenticateRequest(request);
  // Scoring a dataset costs far more CPU than storing a batch.
  await rateLimit(`api:evaluate:${key.apiKeyId}`, 30, 60);
  const { run, results } = await submitEvaluation(key, await readJson(request, env().INGEST_MAX_BODY_BYTES));
  return NextResponse.json(
    {
      id: run.id,
      name: run.name,
      status: run.status,
      totalItems: run.totalItems,
      passedItems: run.passedItems,
      failedItems: run.failedItems,
      erroredItems: run.erroredItems,
      passRate: run.passRate,
      avgScore: run.avgScore,
      results: results.map(({ itemId, status, score, error, details }) => ({ itemId, status, score, error, details })),
    },
    { status: 201 },
  );
});
