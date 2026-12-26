import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { env } from "../lib/env";
import type { AuthContext } from "./context";
import { deleteSession, readSession } from "./sessions";

const isHttps = () => env().APP_URL.startsWith("https://");
/** `__Host-` pins the cookie to this exact origin; browsers accept it on HTTPS only. */
const cookieName = () => (isHttps() ? "__Host-llm_monitor_session" : "llm_monitor_session");

export const currentUser = cache(async (): Promise<AuthContext | null> => {
  const token = (await cookies()).get(cookieName())?.value;
  return token ? readSession(token) : null;
});

/** For pages and server actions. Sends signed-out visitors to the login page. */
export async function requireUser(): Promise<AuthContext> {
  return (await currentUser()) ?? redirect("/login");
}

export async function startSession(session: { token: string; expiresAt: Date }): Promise<void> {
  (await cookies()).set(cookieName(), session.token, {
    httpOnly: true,
    secure: isHttps(),
    sameSite: "lax",
    path: "/",
    expires: session.expiresAt,
  });
}

export async function endSession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(cookieName())?.value;
  if (token) await deleteSession(token);
  jar.delete(cookieName());
}

export async function clientIp(): Promise<string | null> {
  if (!env().TRUST_PROXY) return null;
  return (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() || null;
}
