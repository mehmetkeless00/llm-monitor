import type { Json } from "../db/schema";

/**
 * Masks secrets and personal data before anything is stored. It lowers the risk; it
 * cannot recognise every secret, so projects can also switch payload capture off.
 *
 * Every pattern is linear: repetition is bounded or starts only at a boundary
 * (look-behind), so a hostile string cannot make it backtrack for long.
 */
type Rule = { hint: RegExp; pattern: RegExp; replace: (match: string, ...groups: string[]) => string };

const mark = (type: string) => `[REDACTED:${type}]`;
const whole = (type: string) => () => mark(type);
const secretWords =
  "password|passwd|passphrase|pwd|şifre|sifre|parola|account[_-]?key|secret|api[_-]?key|access[_-]?key|private[_-]?key|(?:access|auth|refresh|id|session|bearer|bot)[_-]?token|credentials?";

// `hint` is a cheap test that lets most text skip the pattern.
const RULES: Rule[] = [
  {
    hint: /PRIVATE KEY/,
    // An unfinished block is masked to its end: the text may have been cut.
    pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
    replace: whole("private_key"),
  },
  {
    hint: /:\/\//,
    pattern: /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/)[^\s/:@"'<>]{0,256}:[^\s/"'<>]{1,256}@/g,
    replace: (_match, scheme) => `${scheme}${mark("credentials")}@`,
  },
  {
    hint: /eyJ/,
    pattern: /(?<![\w-])eyJ[\w-]{8,}\.eyJ[\w-]{4,}(?:\.[\w-]*)?/g,
    replace: whole("jwt"),
  },
  {
    hint: /sk-|AIza|llmm_|gsk_|xai-|pplx-|hf_|r8_/,
    // The digit keeps names such as "sk-learn-based-classifier" readable.
    pattern:
      /(?<![\w-])(?:sk-ant-[\w-]{10,}|sk-(?=[A-Za-z_-]{0,200}\d)[\w-]{16,}|AIza[\w-]{30,}|llmm_[\w-]{16,}|gsk_\w{20,}|xai-\w{20,}|pplx-\w{20,}|hf_[A-Za-z0-9]{20,}|r8_[A-Za-z0-9]{20,})/g,
    replace: whole("api_key"),
  },
  {
    hint: /A[KSRI][IOD]A/,
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
    replace: whole("aws_key"),
  },
  {
    hint: /gh[pousr]_|github_pat_|glpat-|npm_/,
    pattern: /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|npm_[A-Za-z0-9]{30,})/g,
    replace: whole("token"),
  },
  {
    hint: /xox|xapp-|hooks\.slack\.com/,
    pattern: /(?<![\w-])(?:xox[a-z]-[\w-]{10,}|xapp-[\w-]{10,}|hooks\.slack\.com\/services\/[\w/]{10,})/g,
    replace: whole("token"),
  },
  {
    hint: /_live_|_test_|whsec_|ya29\.|SG\./,
    pattern: /(?<![\w-])(?:[rsp]k_(?:live|test)_\w{10,}|whsec_\w{16,}|ya29\.[\w-]{20,}|SG\.[\w-]{16,}\.[\w-]{16,})/g,
    replace: whole("token"),
  },
  {
    hint: /bearer|basic/i,
    pattern: /(?<!\w)(Bearer|Basic)(\s{1,4})(?=[A-Za-z._~+/=-]{0,500}\d)[A-Za-z0-9._~+/=-]{12,}/gi,
    replace: (_match, scheme, space) => `${scheme}${space}${mark("token")}`,
  },
  {
    // `password: hunter2`, `"api_key":"…"`, `DB_PASSWORD=…`, also when quoted inside a JSON string.
    hint: new RegExp(secretWords, "i"),
    pattern: new RegExp(
      `(?<![\\w-])([\\w-]{0,40}?(?:${secretWords})(?:[_-]\\w{1,20})?\\\\?["']?\\s{0,3}[:=]\\s{0,3}\\\\?["']?)(?!\\[REDACTED|Bearer |Basic )([^\\s"'\\\\,;&<>{}()\\[\\]]{4,})`,
      "gi",
    ),
    replace: (_match, name) => `${name}${mark("secret")}`,
  },
  {
    hint: /[?&]/,
    pattern: /([?&](?:token|key|sig|signature|auth|code|x-amz-signature|x-amz-security-token)=)(?!\[REDACTED)[^&\s#"'<>]{8,}/gi,
    replace: (_match, name) => `${name}${mark("secret")}`,
  },
  {
    hint: /@/,
    pattern: /(?<![\w.%+-])[\w.%+-]{1,64}@(?:[A-Za-z0-9][A-Za-z0-9-]{0,62}\.){1,8}[A-Za-z]{2,24}(?![A-Za-z0-9])/g,
    replace: whole("email"),
  },
  {
    hint: /\d{4}/,
    // Only the printed groupings, so other long numbers are left alone.
    pattern: /(?<![\w.+-])(?:[2-6]\d{3}([ -]?)\d{4}\1\d{4}\1\d{4}|3[47]\d{2}([ -]?)\d{6}\2\d{5})(?![\w-]|\.\d)/g,
    replace: (match) => (isCard(match.replace(/\D/g, "")) ? mark("card") : match),
  },
  {
    hint: /[A-Z]{2}\d{2}/,
    pattern: /(?<![A-Za-z0-9])[A-Z]{2}\d{2}[A-Z0-9 ]{11,42}/g,
    replace: maskIban,
  },
  {
    hint: /\+\d/,
    // International form only. Local forms look like ids and counts.
    pattern: /(?<![\w.+-])\+[1-9](?:[ .()-]{0,2}\d){9,14}(?![\w-])/g,
    replace: whole("phone"),
  },
];

function isCard(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2) digit = digit > 4 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0 && !/^(\d)\1+$/.test(digits);
}

const IBAN_LENGTHS: Record<string, number> = Object.fromEntries(
  (
    "NO15 BE16 DK18 FI18 FO18 GL18 NL18 MK19 SI19 AT20 BA20 EE20 KZ20 LT20 LU20 XK20 CH21 HR21 LI21 LV21 BG22 BH22 CR22 DE22 " +
    "GB22 GE22 IE22 ME22 RS22 AE23 GI23 IL23 IQ23 AD24 CZ24 ES24 MD24 PK24 RO24 SA24 SE24 SK24 TN24 VG24 PT25 IS26 TR26 " +
    "FR27 GR27 IT27 MC27 MR27 SM27 AL28 AZ28 CY28 DO28 GT28 HU28 LB28 PL28 BY28 SV28 BR29 EG29 PS29 QA29 UA29 JO30 KW30 MU30 MT31 LC32"
  )
    .split(" ")
    .map((entry) => [entry.slice(0, 2), Number(entry.slice(2))]),
);

function maskIban(match: string): string {
  const length = IBAN_LENGTHS[match.slice(0, 2)];
  if (!length) return match;
  let end = 0;
  let compact = "";
  while (end < match.length && compact.length < length) {
    if (match[end] !== " ") compact += match[end];
    end++;
  }
  if (compact.length < length || /[A-Z0-9]/.test(match[end] ?? "")) return match;
  let remainder = 0;
  for (const char of compact.slice(4) + compact.slice(0, 4)) {
    remainder = Number(`${remainder}${parseInt(char, 36)}`) % 97;
  }
  return remainder === 1 ? mark("iban") + match.slice(end) : match;
}

export function redactString(text: string): { value: string; count: number } {
  let count = 0;
  let value = text;
  if (text.length < 6) return { value, count };
  for (const rule of RULES) {
    if (!rule.hint.test(value)) continue;
    value = value.replace(rule.pattern, (match, ...groups) => {
      const next = rule.replace(match, ...(groups as string[]));
      if (next !== match) count++;
      return next;
    });
  }
  return { value, count };
}

/** Ids cannot be masked without breaking links, so one that holds a credential is refused instead. */
export const holdsCredential = (text: string): boolean =>
  /\[REDACTED:(?:private_key|credentials|jwt|api_key|aws_key|token|secret)\]/.test(redactString(text).value);

const SENSITIVE_KEY =
  /(?:^|_)(?:password|passwd|passphrase|passcode|pwd|secrets?|authorization|cookies?|credentials?|api_?keys?|access_?keys?|private_?keys?|signing_?keys?|encryption_?keys?|connection_?string|jwt|ssn|cvv|cvc)(?:_|$)|^auth$/;
const TOKEN_KEY = /(?:^|_)(?:token|accesstoken|authtoken)$/;
/** Tokenizer and paging vocabulary, where "token" is not a credential. */
const HARMLESS_TOKEN = /(?:^|_)(?:pad|eos|bos|unk|sep|cls|mask|stop|start|end|first|last|next|page|per|special|decoder)_token$/;
const PASSWORD_KEY = /(?:^|_)(?:password|passwd|passphrase|passcode|pwd|cvv|cvc|ssn)$/;

const snake = (key: string) =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");

/** `max_tokens` and `token_count` are not sensitive; `access_token` and `X-Api-Key` are. */
export function isSensitiveKey(key: string): boolean {
  if (key.length > 200) return false;
  const name = snake(key);
  return SENSITIVE_KEY.test(name) || (TOKEN_KEY.test(name) && !HARMLESS_TOKEN.test(name));
}

const MAX_DEPTH = 64;
const MAX_STRING = 1024 * 1024;

/** Returns a masked copy. Numbers and booleans survive, except a number stored as a password. */
export function redact(input: Json): { value: Json; count: number } {
  let count = 0;

  const text = (value: string): string => {
    const cut = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…[TRUNCATED]` : value;
    const result = redactString(cut);
    count += result.count;
    return result.value;
  };

  const walk = (value: Json, secret: boolean, depth: number): Json => {
    if (typeof value === "string") {
      if (!secret || value === "") return text(value);
      count++;
      return mark("secret");
    }
    if (value === null || typeof value !== "object") return value;
    if (depth >= MAX_DEPTH) return "[TRUNCATED:depth]";
    if (Array.isArray(value)) return value.map((item) => walk(item, secret, depth + 1));
    const entries = new Map<string, Json>();
    const nextSuffix = new Map<string, number>();
    for (const [key, item] of Object.entries(value)) {
      const name = text(key);
      // Two masked keys would collide and lose a value. The next number is remembered:
      // counting up from 2 for each of many equal names would take quadratic time.
      let unique = name;
      if (entries.has(unique)) {
        let n = nextSuffix.get(name) ?? 2;
        do unique = `${name} (${n++})`;
        while (entries.has(unique));
        nextSuffix.set(name, n);
      }
      if (typeof item === "number" && PASSWORD_KEY.test(snake(key.slice(0, 200)))) {
        count++;
        entries.set(unique, mark("secret"));
      } else {
        entries.set(unique, walk(item, secret || isSensitiveKey(key), depth + 1));
      }
    }
    return Object.fromEntries(entries);
  };

  return { value: walk(input, false, 0), count };
}
