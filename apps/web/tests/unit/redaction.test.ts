import { describe, expect, it } from "vitest";
import { isSensitiveKey, redact, redactString } from "@/server/domain/redaction";

// Joined at run time, so secret scanners do not report this file.
const fake = (...parts: string[]) => parts.join("");
const B64 = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

describe("redactString", () => {
  it.each([
    ["api_key", fake("sk-", "proj-", B64)],
    ["api_key", fake("sk-", "ant-api03-", B64)],
    ["api_key", fake("AIza", "SyA1234567890abcdefghijklmnopqrstuv")],
    ["api_key", fake("llmm_", B64)],
    ["aws_key", fake("AKIA", "IOSFODNN7EXAMPLE")],
    ["token", fake("ghp_", B64)],
    ["token", fake("github_pat_", B64)],
    ["token", fake("xoxb-", "123456789012-abcdefGHIJ")],
    ["token", fake("sk_live_", B64)],
    ["jwt", fake("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0In0", ".c2lnbmF0dXJlLWhlcmU")],
    ["email", "jane.doe+test@mail.example.co.uk"],
    ["card", "4111 1111 1111 1111"],
    ["card", "4111111111111111"],
    ["card", "3782 822463 10005"],
    ["iban", "TR33 0006 1005 1978 6457 8413 26"],
    ["iban", "DE89370400440532013000"],
    ["phone", "+90 532 123 45 67"],
    ["phone", "+14155552671"],
  ])("masks %s: %s", (type, secret) => {
    expect(redactString(`before ${secret} after`)).toEqual({ value: `before [REDACTED:${type}] after`, count: 1 });
    expect(redactString(secret).value).toBe(`[REDACTED:${type}]`);
  });

  it("masks headers, assignments, URLs and private keys, and keeps the words around them", () => {
    expect(redactString(`Authorization: Bearer ${B64}`).value).toBe("Authorization: Bearer [REDACTED:token]");
    expect(redactString("postgres://app:p@ss:w0rd@db.example.com/x").value).toBe("postgres://[REDACTED:credentials]@db.example.com/x");
    expect(redactString("DB_PASSWORD=hunter2 PORT=5432").value).toBe("DB_PASSWORD=[REDACTED:secret] PORT=5432");
    expect(redactString('{"api_key":"abcdef123"}').value).toBe('{"api_key":"[REDACTED:secret]"}');
    expect(redactString('{\\"password\\":\\"hunter2\\"}').value).toBe('{\\"password\\":\\"[REDACTED:secret]\\"}');
    expect(redactString("https://x.io/cb?code=abcdefgh1234&n=1").value).toBe("https://x.io/cb?code=[REDACTED:secret]&n=1");
    const pem = `-----BEGIN RSA PRIVATE KEY-----\nMIIE${B64}\n`;
    expect(redactString(`x ${pem}-----END RSA PRIVATE KEY----- y`).value).toBe("x [REDACTED:private_key] y");
    expect(redactString(`x ${pem}`).value).toBe("x [REDACTED:private_key]");
  });

  it.each([
    "Used 1234567890 tokens in 1711111111111 ms",
    "2026-12-27T10:00:00.000+03:00",
    "id 4539148803436468 (fails the checksum)",
    "7f3c9a52-4111-4111-8111-111111111111",
    "0.4111111111111111",
    "sk-learn-based-classifier-pipeline",
    "version 1.2.3, order 12345678, +1500000 users",
    "max_tokens: 4096, prompt_tokens=812",
    "basic understanding of bearer authentication",
    "trace-0af7651916cd43dd8448eb211c80319c",
    "@decorator and a@b",
    "AB12 not an account 1234 5678",
  ])("leaves %s", (text) => {
    expect(redactString(text)).toEqual({ value: text, count: 0 });
  });

  it("is stable when run again", () => {
    const once = redactString(`password=hunter2 Bearer ${B64} a@b.com https://u:pass@h.io`).value;
    expect(redactString(once)).toEqual({ value: once, count: 0 });
  });

  it("stays linear on hostile input", () => {
    const n = 200_000;
    const hostile = ["a", "a.", "sk-", "eyJ", "http://a:", "+1 ", "4111 ", "password", "-----BEGIN PRIVATE KEY", "AB12", "Bearer ", "a@a.", "?key="];
    const started = performance.now();
    for (const seed of hostile) redactString(seed.repeat(Math.ceil(n / seed.length)));
    // Quadratic behaviour would take minutes.
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("redact", () => {
  it("walks nested values, masks by key name and counts", () => {
    const { value, count } = redact({
      user: { email: "a@example.com", password: "x", pin: 1 },
      headers: [{ "X-Api-Key": "abc", accept: "json" }],
      clientSecret: { nested: ["one", "two"] },
      note: "call +14155552671",
    });
    expect(value).toEqual({
      user: { email: "[REDACTED:email]", password: "[REDACTED:secret]", pin: 1 },
      headers: [{ "X-Api-Key": "[REDACTED:secret]", accept: "json" }],
      clientSecret: { nested: ["[REDACTED:secret]", "[REDACTED:secret]"] },
      note: "call [REDACTED:phone]",
    });
    expect(count).toBe(6);
  });

  it("keeps numbers, except a numeric password", () => {
    const usage = { max_tokens: 4096, token_count: 3, accessToken: 5, card: 4111111111111111, ok: true, none: null };
    expect(redact(usage)).toEqual({ value: usage, count: 0 });
    expect(redact({ password: 123456 })).toEqual({ value: { password: "[REDACTED:secret]" }, count: 1 });
  });

  it("tells credential keys from vocabulary", () => {
    for (const key of ["password", "userPassword", "token", "accessToken", "access_token", "API-KEY", "apiKey", "Authorization", "Set-Cookie", "client_secret", "AWSSecretAccessKey"]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    for (const key of ["max_tokens", "tokens", "token_count", "eos_token", "next_page_token", "secretary", "monkey", "keyboard", "author", "input_tokens"]) {
      expect(isSensitiveKey(key), key).toBe(false);
    }
  });

  it("survives deep nesting, colliding keys and __proto__", () => {
    let deep: unknown = "a@example.com";
    for (let i = 0; i < 5_000; i++) deep = [deep];
    expect(JSON.stringify(redact(deep as never).value)).toContain("[TRUNCATED:depth]");
    expect(redact({ "a@example.com": 1, "b@example.com": 2 }).value).toEqual({ "[REDACTED:email]": 1, "[REDACTED:email] (2)": 2 });
    expect(JSON.stringify(redact(JSON.parse('{"__proto__":{"password":"x"}}')).value)).toBe('{"__proto__":{"password":"[REDACTED:secret]"}}');
  });
});
