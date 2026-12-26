/** Prices are USD per million tokens, as decimal strings straight from PostgreSQL. */
export type Price = {
  id: string;
  orgId: string | null;
  provider: string;
  model: string;
  match: "exact" | "prefix";
  inputPerMtok: string;
  cachedInputPerMtok: string | null;
  outputPerMtok: string;
  effectiveFrom: Date;
};

export type Usage = { inputTokens?: number | null; cachedInputTokens?: number | null; outputTokens?: number | null };

/** The columns are numeric(20,10), so all arithmetic happens in units of 1e-10 USD. */
const DECIMALS = 10;
const MILLION = 1_000_000n;

/** "0.15", "15" or "1e-7" to an integer count of 1e-10. Digits past the tenth decimal are rounded half up. */
export function toUnits(value: string | number): bigint {
  const match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d{1,3}))?$/i.exec(String(value));
  if (!match) throw new Error("Not a non-negative decimal number.");
  const fraction = match[2] ?? "";
  const digits = BigInt(match[1]! + fraction);
  const shift = DECIMALS - fraction.length + Number(match[3] ?? 0);
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (digits + divisor / 2n) / divisor;
}

export function fromUnits(units: bigint): string {
  const text = units.toString().padStart(DECIMALS + 1, "0");
  return `${text.slice(0, -DECIMALS)}.${text.slice(-DECIMALS)}`;
}

const key = (value: string) => value.trim().toLowerCase();

/**
 * Which price applies to a call. The organization's own price beats the catalogue,
 * then exact beats prefix, then the longest prefix, then the latest date that is
 * not after the call.
 */
export function selectPrice<P extends Price>(
  prices: readonly P[],
  call: { provider: string | null | undefined; model: string | null | undefined; at: Date },
): P | null {
  if (!call.provider || !call.model) return null;
  const provider = key(call.provider);
  const model = key(call.model);
  let best: P | null = null;
  for (const price of prices) {
    if (key(price.provider) !== provider || price.effectiveFrom > call.at) continue;
    const name = key(price.model);
    if (price.match === "exact" ? name !== model : !model.startsWith(name)) continue;
    if (!best || beats(price, best)) best = price;
  }
  return best;
}

function beats(a: Price, b: Price): boolean {
  if ((a.orgId === null) !== (b.orgId === null)) return a.orgId !== null;
  if (a.match !== b.match) return a.match === "exact";
  if (a.model.trim().length !== b.model.trim().length) return a.model.trim().length > b.model.trim().length;
  return a.effectiveFrom > b.effectiveFrom;
}

/** Exact cost in USD with ten decimals. NULL when no token count is known. */
export function calculateCost(
  usage: Usage,
  price: Pick<Price, "inputPerMtok" | "cachedInputPerMtok" | "outputPerMtok">,
): string | null {
  if (usage.inputTokens == null && usage.outputTokens == null) return null;
  const input = BigInt(usage.inputTokens ?? 0);
  const reported = BigInt(usage.cachedInputTokens ?? 0);
  // Cached tokens are part of the input. More than that is a client mistake; never bill it twice.
  const cached = reported > input ? input : reported;
  const inputPrice = toUnits(price.inputPerMtok);
  const total =
    (input - cached) * inputPrice +
    cached * (price.cachedInputPerMtok === null ? inputPrice : toUnits(price.cachedInputPerMtok)) +
    BigInt(usage.outputTokens ?? 0) * toUnits(price.outputPerMtok);
  return fromUnits((total + MILLION / 2n) / MILLION);
}
