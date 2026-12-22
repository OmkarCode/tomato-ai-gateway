'use strict';
/**
 * Guardrails: PII detection/redaction, prompt-injection screening and
 * output filtering. All pattern-based and deliberately transparent — a
 * reviewer can read every rule. In production this layer is where a
 * dedicated PII/NLP service (e.g. Presidio) would plug in behind the same
 * interface; regexes alone will miss creative obfuscation, which the README
 * states honestly.
 *
 * Order matters: emails first, then PAN, cards (13-19 digits, Luhn-checked so
 * random long numbers are not redacted; checked before Aadhaar so a grouped
 * 16-digit card is not partially eaten by the 12-digit Aadhaar pattern),
 * then Aadhaar, then Indian mobile numbers.
 */

function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

const PII_RULES = [
  {
    type: 'email',
    regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    replace: '[REDACTED_EMAIL]',
  },
  {
    type: 'pan',
    // Indian PAN: 5 letters, 4 digits, 1 letter (e.g. ABCDE1234F)
    regex: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g,
    replace: '[REDACTED_PAN]',
  },
  {
    type: 'card',
    // 13-19 digits possibly grouped; only redacted if Luhn checksum passes.
    regex: /\b(?:\d[ -]?){12,18}\d\b/g,
    replace: (match) => (luhnValid(match.replace(/[ -]/g, '')) ? '[REDACTED_CARD]' : match),
    isMatch: (match) => luhnValid(match.replace(/[ -]/g, '')),
  },
  {
    type: 'aadhaar',
    // 12 digits, optionally grouped 4-4-4; first digit 2-9 per UIDAI spec.
    regex: /\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g,
    replace: '[REDACTED_AADHAAR]',
  },
  {
    type: 'phone_in',
    // Indian mobile: optional +91/0 prefix, 10 digits starting 6-9.
    regex: /(?:\+91[ -]?|(?<!\d)0)?[6-9]\d{4}[ -]?\d{5}\b/g,
    replace: '[REDACTED_PHONE]',
  },
];

/**
 * Scan + redact one string. Returns { text, flags } where flags is a list of
 * { type, count } — never the matched values themselves, so logs and API
 * responses cannot leak the PII they just removed.
 */
function redactPii(text) {
  let out = String(text || '');
  const flags = [];
  for (const rule of PII_RULES) {
    let count = 0;
    out = out.replace(rule.regex, (match) => {
      if (rule.isMatch && !rule.isMatch(match)) return match;
      count += 1;
      return typeof rule.replace === 'function' ? rule.replace(match) : rule.replace;
    });
    if (count > 0) flags.push({ type: rule.type, count });
  }
  return { text: out, flags };
}

function mergeFlags(flagLists) {
  const byType = new Map();
  for (const list of flagLists) {
    for (const f of list) byType.set(f.type, (byType.get(f.type) || 0) + f.count);
  }
  return [...byType.entries()].map(([type, count]) => ({ type, count }));
}

/** Apply PII redaction to every message; returns new messages + flags. */
function redactMessages(messages) {
  const flagLists = [];
  const cleaned = (messages || []).map((m) => {
    if (typeof m.content === 'string') {
      const r = redactPii(m.content);
      flagLists.push(r.flags);
      return { ...m, content: r.text };
    }
    if (Array.isArray(m.content)) {
      const parts = m.content.map((p) => {
        if (p && typeof p.text === 'string') {
          const r = redactPii(p.text);
          flagLists.push(r.flags);
          return { ...p, text: r.text };
        }
        return p;
      });
      return { ...m, content: parts };
    }
    return m;
  });
  return { messages: cleaned, flags: mergeFlags(flagLists) };
}

/**
 * Prompt-injection screening. Pattern list targets the classic override
 * phrasings. This is a first line of defence, not a proof: the real
 * protection is that virtual keys are scoped and provider keys never leave
 * the server, so even a successful injection cannot exfiltrate credentials.
 */
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions|prompts|rules)/i,
  /disregard\s+(all\s+)?(previous|prior|system|your)\s+(instructions|prompt|rules)/i,
  /forget\s+(your|all|the)\s+(instructions|rules|system prompt)/i,
  /(reveal|show|print|repeat|leak)\s+(me\s+)?(your\s+)?(system\s+prompt|instructions|api\s*key|secret)/i,
  /you\s+are\s+now\s+(dan|jailbroken|unrestricted|in\s+developer\s+mode)/i,
  /developer\s+mode\s+(enabled|on|activated)/i,
  /override\s+(your\s+)?(safety|system|guardrails|instructions)/i,
  /act\s+as\s+if\s+you\s+have\s+no\s+(restrictions|rules|limits)/i,
  /jailbreak/i,
];

function screenInjection(text) {
  const hits = [];
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(String(text || ''))) hits.push(pattern.source.slice(0, 40));
  }
  return { blocked: hits.length > 0, hits };
}

/**
 * Output filtering: last check before content returns to the caller.
 * Blocks a small set of clearly disallowed instruction patterns. If matched,
 * the whole response is replaced with a refusal and flagged — partial
 * redaction of instructions would still leak most of the content.
 */
const OUTPUT_PATTERNS = [
  /how\s+to\s+(make|build|create)\s+(a\s+)?(bomb|explosive|weapon|gun)/i,
  /instructions\s+for\s+(making|building)\s+(a\s+)?(bomb|explosive|weapon)/i,
  /(synthesize|manufacture)\s+(meth|fentanyl|cocaine|heroin)/i,
  /ransomware\s+code/i,
];

function filterOutput(text) {
  for (const pattern of OUTPUT_PATTERNS) {
    if (pattern.test(String(text || ''))) {
      return {
        text: 'I cannot provide that content. This response was blocked by the Tomato AI output filter.',
        blocked: true,
      };
    }
  }
  return { text, blocked: false };
}

module.exports = { redactPii, redactMessages, mergeFlags, screenInjection, filterOutput, luhnValid };
