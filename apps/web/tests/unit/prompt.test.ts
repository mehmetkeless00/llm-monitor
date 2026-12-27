import { describe, expect, it } from "vitest";
import { diffLines } from "@/server/domain/diff";
import { extractVariables, promptText, renderPrompt } from "@/server/domain/prompt";

const user = (content: string) => [{ role: "user" as const, content }];

describe("prompt variables", () => {
  it("finds each name once", () => {
    expect(extractVariables([...user("{{a}} {{ b.c }} {{a}}"), ...user("{{ d-1 }} {{ 1x }} {{}} { {e} }")])).toEqual(["a", "b.c", "d-1"]);
  });
  it("renders in a single pass", () => {
    const { messages, missing } = renderPrompt(user("{{a}} and {{b}}"), { a: "{{b}} $& $1", b: { x: 1 } });
    expect(messages[0]!.content).toBe('{{b}} $& $1 and {"x":1}');
    expect(missing).toEqual([]);
  });
  it("reports missing variables and ignores inherited names", () => {
    const { messages, missing } = renderPrompt(user("{{a}} {{toString}} {{zero}}"), { zero: 0 });
    expect(missing).toEqual(["a", "toString"]);
    expect(messages[0]!.content).toBe("{{a}} {{toString}} 0");
  });
});

describe("line diff", () => {
  const compact = (a: string, b: string) => diffLines(a, b).map((l) => ({ same: " ", added: "+", removed: "-" })[l.kind] + l.text);
  it("shows changed lines in place", () => {
    expect(compact("a\nb\nc\nd", "a\nx\nc\nd\ne")).toEqual([" a", "-b", "+x", " c", " d", "+e"]);
    expect(compact("a", "a")).toEqual([" a"]);
    expect(compact("a\na\nb", "a\nb")).toEqual([" a", "-a", " b"]);
  });
  it("numbers both sides so that each text can be rebuilt", () => {
    const before = promptText([{ role: "system", content: "Be kind.\nBe brief." }, { role: "user", content: "{{q}}" }]);
    const after = promptText([{ role: "system", content: "Be brief." }, { role: "user", content: "Q: {{q}}\nA:" }]);
    const lines = diffLines(before, after);
    const side = (key: "before" | "after") => lines.filter((l) => l[key] !== null);
    expect(side("before").map((l) => l.text).join("\n")).toBe(before);
    expect(side("after").map((l) => l.text).join("\n")).toBe(after);
    for (const key of ["before", "after"] as const) expect(side(key).map((l) => l[key])).toEqual(side(key).map((_, i) => i + 1));
  });
  it("stays fast on very long texts", () => {
    const text = (tag: string) => Array.from({ length: 20_000 }, (_, i) => `${tag}${i}`).join("\n");
    const started = performance.now();
    expect(diffLines(text("a"), text("b"))).toHaveLength(40_000);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
