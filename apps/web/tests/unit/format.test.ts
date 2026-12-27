import { describe, expect, it } from "vitest";
import { compact, duration, MISSING, percent, usd, dateTime } from "@/lib/format";

describe("format", () => {
  it("names the year of a time only when it is another one", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    expect(dateTime("2026-01-03T10:00:00Z", now)).toBe("03 Jan 10:00:00 UTC");
    expect(dateTime("2025-01-03T10:00:00Z", now)).toBe("03 Jan 2025 10:00:00 UTC");
  });

  it("shows a missing value as a dash, not a zero", () => {
    for (const format of [compact, duration, percent, usd]) expect(format(null)).toBe(MISSING);
    expect(usd(0)).toBe("$0");
  });
  it("keeps small costs visible", () => {
    expect(usd(0.000042)).toBe("$0.000042");
    expect(usd(0.00000001)).toBe("<$0.000001");
    expect(usd(1234.5)).toBe("$1,234.50");
  });
  it("picks a readable unit", () => {
    expect(duration(842)).toBe("842 ms");
    expect(duration(1500)).toBe("1.50 s");
    expect(duration(125_000)).toBe("2 min 5 s");
    expect(percent(0.0341)).toBe("3.4%");
    expect(percent(0.0004)).toBe("<0.1%");
    expect(compact(12_900)).toBe("12.9K");
  });
});
