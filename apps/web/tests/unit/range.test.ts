import { describe, expect, it } from "vitest";
import { readFilter } from "@/lib/range";
import { seriesColors } from "@/lib/series-color";

const now = new Date("2026-03-10T12:00:00Z");

describe("readFilter", () => {
  it("defaults to the last seven days", () => {
    expect(readFilter({}, now)).toMatchObject({ range: "7d", from: new Date("2026-03-03T12:00:00Z"), to: now });
  });
  it("includes the whole last day of a custom range", () => {
    expect(readFilter({ from: "2026-03-01", to: "2026-03-01" }, now)).toMatchObject({
      range: "custom", from: new Date("2026-03-01T00:00:00Z"), to: new Date("2026-03-02T00:00:00Z"),
    });
  });
  it.each([
    [{ range: "nonsense" }], [{ from: "2026-13-40", to: "x" }], [{ from: "2026-03-05", to: "2026-03-01" }], [{ from: "2020-01-01", to: "2026-01-01" }],
  ])("falls back to the default for %j", (params) => {
    expect(readFilter(params, now).range).toBe("7d");
  });
  it("takes the first of repeated values", () => {
    expect(readFilter({ model: ["a", "b"] }, now).model).toBe("a");
  });
});

describe("seriesColors", () => {
  it("keeps an entity's colour whatever the order it is asked in", () => {
    const a = seriesColors(["b", "a", "c"]);
    const b = seriesColors(["c", "b", "a"]);
    expect(a("b")).toBe(b("b"));
    expect(seriesColors([..."abcdefgh"])("h")).toBe("var(--s-other)");
  });
});
