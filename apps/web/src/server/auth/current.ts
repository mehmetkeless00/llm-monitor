import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { forwardedIp } from "../lib/client-ip";
import { env } from "../lib/env";
import type { AuthContext } from "./context";
import { deleteSession, readSession } from "./sessions";

const isHttps = () => env().APP_URL.startsWith("https://");
/** `__Host-` pins the cookie to this exact origin; browsers accept it on HTTPS only. */
const cookieName = () => (isHttps() ? "__Host-llm_monitor_session" : "llm_monitor_session");
const deviceCookieName = () => (isHttps() ? "__Host-llm_monitor_device" : "llm_monitor_device");
const cookieOptions = () => ({ httpOnly: true, secure: isHttps(), sameSite: "lax", path: "/" }) as const;

export const currentUser = cache(async (): Promise<AuthContext | null> => {
  const token = (await cookies()).get(cookieName())?.value;
  return token ? readSession(token) : null;
});

/** For pages and server actions. Sends signed-out visitors to the login page. */
export async function requireUser(): Promise<AuthContext> {
  return (await currentUser()) ?? redirect("/login");
}

export async function startSession(session: { token: string; expiresAt: Date }): Promise<void> {
  const jar = await cookies();
  // Signing in again replaces the session of this browser instead of leaving it open.
  const old = jar.get(cookieName())?.value;
  if (old) await deleteSession(old);
  jar.set(cookieName(), session.token, { ...cookieOptions(), expires: session.expiresAt });
}

/** See `login`: gives this browser its own count of failed sign-ins. */
export const deviceToken = async () => (await cookies()).get(deviceCookieName())?.value ?? null;
export async function rememberDevice(device: string): Promise<void> {
  (await cookies()).set(deviceCookieName(), device, { ...cookieOptions(), maxAge: 365 * 86_400 });
}

export async function endSession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(cookieName())?.value;
  if (token) await deleteSession(token);
  // Browsers ignore a `__Host-` cookie without Secure, also when it is being deleted.
  jar.set(cookieName(), "", { ...cookieOptions(), maxAge: 0 });
}

export const clientIp = async () => forwardedIp((await headers()).get("x-forwarded-for"));
