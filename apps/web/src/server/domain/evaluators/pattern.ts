import { RE2JS } from "re2js";
import { countProgram, once } from "./time-limit";

const FLAGS: Record<string, number> = { i: RE2JS.CASE_INSENSITIVE, m: RE2JS.MULTILINE, s: RE2JS.DOTALL };

/** RE2 cannot backtrack, so a pattern from a user is safe to run, but it can be large. */
export function compilePattern(pattern: string, flags = ""): RE2JS {
  return once(`pattern:${flags}:${pattern}`, () => {
    const compiled = RE2JS.compile(RE2JS.translateRegExp(pattern), [...flags].reduce((sum, letter) => sum | FLAGS[letter]!, 0));
    countProgram(compiled.programSize());
    return compiled;
  });
}
