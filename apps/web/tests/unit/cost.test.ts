import { describe, expect, it } from "vitest";
import { calculateCost, fromUnits, selectPrice, toUnits, type Price } from "@/server/domain/cost";

const at = new Date("2026-06-15T00:00:00Z");
const price = (over: Partial<Price>): Price => ({
  id: Math.random().toString(),
  orgId: null,
  provider: "openai",
  model: "gpt-x",
  match: "exact",
  inputPerMtok: "1",
  cachedInputPerMtok: null,
  outputPerMtok: "2",
  effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  ...over,
});
const pick = (prices: Price[], model = "gpt-x", provider = "openai") => selectPrice(prices, { provider, model, at });

describe("selectPrice", () => {
  it("prefers the organization, even a prefix over an exact catalogue price", () => {
    const own = price({ orgId: "o", match: "prefix", model: "gpt" });
    expect(pick([price({}), own])).toBe(own);
  });
  it("prefers exact over prefix, then the longest prefix", () => {
    const exact = price({ model: "gpt-x-mini" });
    const short = price({ match: "prefix", model: "gpt" });
    const long = price({ match: "prefix", model: "gpt-x" });
    expect(pick([short, long, exact], "gpt-x-mini")).toBe(exact);
    expect(pick([long, short], "gpt-x-large")).toBe(long);
  });
  it("uses the latest price that had started, never a future one", () => {
    const old = price({});
    const current = price({ effectiveFrom: at });
    const future = price({ effectiveFrom: new Date(at.getTime() + 1) });
    expect(pick([future, old, current])).toBe(current);
    expect(pick([future])).toBeNull();
  });
  it("ignores case, and finds nothing for an unknown or missing model", () => {
    expect(pick([price({ provider: "OpenAI" })], "GPT-X", "OPENAI")).not.toBeNull();
    expect(pick([price({})], "other")).toBeNull();
    expect(pick([price({})], "gpt-x", "anthropic")).toBeNull();
    expect(selectPrice([price({})], { provider: null, model: "gpt-x", at })).toBeNull();
    expect(selectPrice([price({})], { provider: "openai", model: undefined, at })).toBeNull();
  });
});

describe("calculateCost", () => {
  it("is exact where floating point is not", () => {
    // 0.1 * 3 = 0.30000000000000004 in floating point.
    expect(calculateCost({ inputTokens: 3 }, price({ inputPerMtok: "0.1" }))).toBe("0.0000003000");
    expect(calculateCost({ inputTokens: 812, outputTokens: 164 }, price({ inputPerMtok: "0.15", outputPerMtok: "0.6" }))).toBe("0.0002202000");
  });
  it("prices cached input apart, falling back to the input price", () => {
    const usage = { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 0 };
    expect(calculateCost(usage, price({ inputPerMtok: "3", cachedInputPerMtok: "0.3" }))).toBe("0.0019200000");
    expect(calculateCost(usage, price({ inputPerMtok: "3" }))).toBe("0.0030000000");
    expect(calculateCost({ ...usage, cachedInputTokens: 5000 }, price({ inputPerMtok: "3", cachedInputPerMtok: "0.3" }))).toBe("0.0003000000");
  });
  it("treats free as a price and unknown usage as unknown", () => {
    expect(calculateCost({ inputTokens: 10 }, price({ inputPerMtok: "0", outputPerMtok: "0" }))).toBe("0.0000000000");
    expect(calculateCost({}, price({}))).toBeNull();
  });
  it("handles the largest counts and rounds half up", () => {
    const max = 2_147_483_647;
    expect(calculateCost({ inputTokens: max, outputTokens: max }, price({ inputPerMtok: "999.9999999999", outputPerMtok: "0" }))).toBe("2147483.6469997853");
    expect(calculateCost({ inputTokens: 1 }, price({ inputPerMtok: "0.00005" }))).toBe("0.0000000001");
    expect(calculateCost({ inputTokens: 1 }, price({ inputPerMtok: "0.000049" }))).toBe("0.0000000000");
  });
  it("reads decimals in every form and refuses the rest", () => {
    expect(fromUnits(toUnits("1e-7"))).toBe("0.0000001000");
    expect(fromUnits(toUnits(1.5e3))).toBe("1500.0000000000");
    for (const bad of ["-1", "abc", "", "NaN", "1e9999"]) expect(() => toUnits(bad)).toThrow();
  });
});
