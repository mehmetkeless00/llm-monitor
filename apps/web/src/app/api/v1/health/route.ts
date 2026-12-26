import { NextResponse } from "next/server";
import { pool } from "@/server/db/client";
import { AppError } from "@/server/lib/errors";
import { route } from "@/server/lib/http";

export const dynamic = "force-dynamic";

export const GET = route("health", async () => {
  try {
    await pool().query("select 1");
  } catch {
    throw new AppError("unavailable", "The database does not answer.");
  }
  return NextResponse.json({ status: "ok" });
});
