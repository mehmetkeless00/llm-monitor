import { describe, expect, it } from "vitest";
import { fromStored, toStored, windowLabel } from "@/lib/alert-units";
import { asChat } from "@/lib/chat";
import { duration, plural, usd } from "@/lib/format";
import { readField, showField } from "@/lib/json-field";
import { promptParts } from "@/lib/placeholders";
import { withParams } from "@/lib/range";
import { timeTicks, toWaterfall } from "@/lib/waterfall";
import { buildSpanTree } from "@/server/domain/span-tree";

describe("text or JSON in one box", () => {
  it.each(["plain", "", " spaced ", "12", "true", '"quoted"', "[x", "{", '{"a":1}', "[1,2]", 'say "hi"'])("text %j survives being shown and read again", (value) => {
    expect(readField(showField(value))).toEqual({ value });
  });
  it("keeps objects and lists, and reports broken JSON", () => {
    for (const value of [{ a: [1, null] }, [1, "2"]]) expect(readField(showField(value))).toEqual({ value });
    expect(readField('{"a":')).toHaveProperty("error");
  });
});

describe("chat messages", () => {
  it("reads lists and { messages }, and keeps what is not text", () => {
    expect(asChat([{ role: "user", content: "hi" }])).toEqual([{ role: "user", text: "hi", extra: null }]);
    const image = { type: "image", url: "x" };
    expect(asChat({ messages: [{ role: "user", content: [{ type: "text", text: "see" }, image] }] })).toEqual([{ role: "user", text: "see", extra: { content: [image] } }]);
    expect(asChat([{ role: "assistant", content: null, tool_calls: [1] }])).toEqual([{ role: "assistant", text: "", extra: { tool_calls: [1] } }]);
  });
  it("leaves anything else to the JSON view", () => {
    for (const value of ["hi", [], [{ role: "user" }, "x"], { messages: [{ role: "user", content: "a" }], other: 1 }, null]) expect(asChat(value)).toBeNull();
  });
});

it("splits prompt text at variables without losing a character", () => {
  const text = "Hi {{ name }}, {{a.b-c}} {{ 1x }} {{}}";
  const parts = promptParts(text);
  expect(parts.map((part) => part.text).join("")).toBe(text);
  expect(parts.filter((part) => part.variable).map((part) => part.text)).toEqual(["{{ name }}", "{{a.b-c}}"]);
});

it("changes only the named parameters of an address", () => {
  const params = { project: "p", status: "error", tag: ["a", "b"], empty: undefined };
  expect(withParams("/traces", params, { status: undefined, page: "2" })).toBe("/traces?project=p&tag=a&tag=b&page=2");
  expect(withParams("/traces", {}, {})).toBe("/traces");
});

it("shows alert limits in readable units and stores them exactly", () => {
  expect(toStored(7, 0.01)).toBe(0.07);
  expect(fromStored(0.07, 0.01)).toBe(7);
  expect([windowLabel(60), windowLabel(180), windowLabel(7)]).toEqual(["1 hour", "3 hours", "7 minutes"]);
});

it("formats durations, small amounts and plurals", () => {
  expect([duration(1_800_000), duration(90_000), usd(0.05), plural(1, "item"), plural(1200, "item")]).toEqual(["30 min", "1 min 30 s", "$0.050", "1 item", "1,200 items"]);
});

describe("waterfall", () => {
  const at = (ms: number) => new Date(1_000_000 + ms);
  const span = (id: string, parentSpanId: string | null, from: number, to: number | null) => ({
    id, parentSpanId, name: id, model: null, kind: "other" as const, status: to === null ? ("running" as const) : ("ok" as const), startedAt: at(from), endedAt: to === null ? null : at(to), latencyMs: to === null ? null : to - from,
  });
  it("puts parents before children, with times from the first span", () => {
    const { rows, totalMs } = toWaterfall(buildSpanTree([span("b", "a", 200, 300), span("a", null, 100, 600), span("c", "missing", 650, null)]));
    expect(rows.map(({ id, depth, startMs, durationMs, orphan }) => [id, depth, startMs, durationMs, orphan])).toEqual([["a", 0, 0, 500, false], ["b", 1, 100, 100, false], ["c", 0, 550, null, true]]);
    expect(totalMs).toBe(550);
  });
  it("uses round ticks inside the total", () => {
    expect(timeTicks(4900)).toEqual([0, 2000, 4000]);
    expect(timeTicks(0)).toEqual([0]);
  });
});
