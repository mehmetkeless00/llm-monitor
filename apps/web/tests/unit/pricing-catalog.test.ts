import { describe, expect, it } from "vitest";
import catalog from "../../config/pricing.json";

describe("price catalogue", () => {
  it("has one price per model and date, each with an official source", () => {
    const hosts: Record<string, string> = { openai: "developers.openai.com", anthropic: "platform.claude.com", google: "aistudio.google.com" };
    const keys = catalog.prices.map(({ provider, model, match, effectiveFrom }) => `${provider}/${model}/${match}/${effectiveFrom}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const price of catalog.prices) {
      expect(new URL(price.source).host, price.model).toBe(hosts[price.provider]);
      expect(price.effectiveFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(price.input, price.model).toBeGreaterThan(0);
      expect(price.cachedInput ?? 0, price.model).toBeLessThanOrEqual(price.input);
    }
  });
});
