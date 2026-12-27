import "server-only";
import { createHmac, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { env } from "./env";
import { AppError } from "./errors";

/** Keyed hash for values that are already random: session tokens and API keys. */
export function hashToken(token: string): string {
  return createHmac("sha256", env().AUTH_SECRET).update(token).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const key = randomBytes(32);
  const digest = (value: string) => createHmac("sha256", key).update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

// OWASP's scrypt baseline of 128 MB (N=2^17) is heavy for small hosts. This uses
// their listed equivalent: N=2^15, r=8, p=3, about 32 MB per hash.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const KEY_LENGTH = 32;

// scrypt runs on the thread pool that file access and DNS lookups use as well. Two at a
// time leave room for those, and a flood of sign-ins is refused instead of queued up.
const MAX_RUNNING = 2;
const MAX_WAITING = 20;
let running = 0;
const waiting: (() => void)[] = [];

async function derive(password: string, salt: Buffer, cost: ScryptOptions): Promise<Buffer> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) {
      throw new AppError("unavailable", "The server is busy. Try again in a moment.", { headers: { "retry-after": "2" } });
    }
    // The one that finishes hands its place over, so `running` stays as it is.
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    return await new Promise((resolve, reject) =>
      scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, { ...cost, maxmem: 64 * 1024 * 1024 }, (error, key) =>
        error ? reject(error) : resolve(key),
      ),
    );
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64"), key.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, expected] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !expected) return false;
  const key = await derive(password, Buffer.from(salt, "base64"), { N: Number(n), r: Number(r), p: Number(p) });
  const target = Buffer.from(expected, "base64");
  return key.length === target.length && timingSafeEqual(key, target);
}

let decoy: Promise<string> | undefined;
/** Spends the same time as a real check, so a missing account is not faster. */
export async function verifyAgainstNothing(password: string): Promise<false> {
  await verifyPassword(password, await (decoy ??= hashPassword(randomToken())));
  return false;
}
