// Pure TypeScript PII and secret masking module. No node: imports.

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const VIRTUAL_KEY_RE = /sk-nrouter[^\s"'`()\]\}<>,;]*/g;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{2,}\b/g;
const GENERIC_SK_RE = /\bsk-[A-Za-z0-9_-]{10,}/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const HTTP_LINK_RE = /https?:\/\/\S*/gi;

// Known ISO-4217 currency codes so phone suffixes like EXT, PST, or USA never bypass masking.
const ISO_CURRENCIES = new Set([
  'AED', 'ARS', 'AUD', 'BDT', 'BGN', 'BHD', 'BRL', 'CAD', 'CHF', 'CLP',
  'CNY', 'COP', 'CZK', 'DKK', 'EGP', 'EUR', 'GBP', 'HKD', 'HUF', 'IDR',
  'ILS', 'INR', 'ISK', 'JPY', 'KES', 'KRW', 'KWD', 'MXN', 'MYR', 'NGN',
  'NOK', 'NZD', 'OMR', 'PEN', 'PHP', 'PKR', 'PLN', 'QAR', 'RON', 'RUB',
  'SAR', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'UAH', 'USD', 'VND', 'ZAR',
]);

// Matches candidate sequences of digits and phone punctuation bounded by non-word/currency chars or string edges.
const PHONE_CANDIDATE_RE = /(^|[^\w\p{Sc}])(\+?(?:(?:\(\d+[\s.-]*\))|\d+)[\d\s().-]*\d)(?=[^\w]|$)/gu;

/**
 * Mask PII (email addresses, virtual keys, secrets, and phone numbers) in text before sending to the gateway.
 * Email addresses -> `[email]`
 * Phone numbers (7+ digits with optional +, spaces, dots, dashes, parentheses) -> `[phone]`
 * Virtual keys -> `[virtual-key]`
 * Other API keys, Bearer tokens, JWTs, and PEM private keys -> `[secret]`
 * Does NOT touch ISO dates, versions like 1.2.3, prices, or short numbers such as "402" or "7731".
 */
export function maskPii(text: string): string {
  if (!text) {
    return text;
  }

  // 1. Mask PEM private keys first (multi-line blocks)
  let masked = text.replace(PEM_PRIVATE_KEY_RE, '[secret]');

  // 2. Mask email addresses so internal digits aren't mistaken for phone numbers
  masked = masked.replace(EMAIL_RE, '[email]');

  // 3. Mask nRouter virtual keys so code snippets don't trigger PreCall guardrails
  masked = masked.replace(VIRTUAL_KEY_RE, '[virtual-key]');

  // 4. Mask other credentials & tokens (Bearer, JWT, generic sk-*, AWS AKIA/ASIA, Google AIza)
  masked = masked.replace(BEARER_TOKEN_RE, '$1[secret]');
  masked = masked.replace(JWT_RE, '[secret]');
  masked = masked.replace(GENERIC_SK_RE, '[secret]');
  masked = masked.replace(AWS_KEY_RE, '[secret]');
  masked = masked.replace(GOOGLE_API_KEY_RE, '[secret]');

  // 5. Mask phone numbers
  // Links are found once, in order: looking back through the whole text before every digit group
  // made the scan cubic in the length of what a visitor types.
  const links = Array.from(masked.matchAll(HTTP_LINK_RE), (m) => ({ from: m.index, to: m.index + m[0].length }));
  let link = 0;
  masked = masked.replace(PHONE_CANDIDATE_RE, (match, prefix, candidate, offset, fullStr) => {
    // If preceded by an HTTP(S) URL, skip so path segments/IDs inside URLs are not mangled
    const start = offset + prefix.length;
    while (link < links.length && links[link]!.to < start) link++;
    if (link < links.length && links[link]!.from < start) {
      return match;
    }

    const digitsOnly = candidate.replace(/\D/g, '');
    // Phone numbers must have at least 7 digits and at most 15 digits (E.164 max length)
    if (digitsOnly.length < 7 || digitsOnly.length > 15) {
      return match;
    }

    // Do NOT touch valid anchored ISO/calendar dates (YYYY-MM-DD, YYYY/MM/DD, DD-MM-YYYY, MM-DD-YYYY)
    const ymdMatch = candidate.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);
    if (ymdMatch) {
      const month = Number(ymdMatch[2]);
      const day = Number(ymdMatch[3]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return match;
      }
    }
    const dmyMatch = candidate.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
    if (dmyMatch) {
      const first = Number(dmyMatch[1]);
      const second = Number(dmyMatch[2]);
      if (
        (first >= 1 && first <= 31 && second >= 1 && second <= 12) ||
        (first >= 1 && first <= 12 && second >= 1 && second <= 31)
      ) {
        return match;
      }
    }

    // Do NOT touch IP addresses or multi-part dot-separated numbers (192.168.1.1, 1.2.3.4)
    if (/^\d+(\.\d+){3,}$/.test(candidate)) {
      return match;
    }

    // Do NOT touch prices with currency symbol prefix (e.g. $1000000, €1000000, ₹1000000)
    if (/\p{Sc}$/u.test(fullStr.slice(0, start).trimEnd().slice(-2))) {
      return match;
    }

    // Do NOT touch plain numeric prices with explicit currency suffixes (e.g. 1000000 USD, 1000000 INR)
    if (!/[+()-]/.test(candidate)) {
      const afterMatch = fullStr.slice(offset + match.length);
      const currencyMatch = afterMatch.match(/^\s*([A-Z]{3}|dollars|cents)\b/);
      if (currencyMatch) {
        const unit = currencyMatch[1]!;
        if (unit === 'dollars' || unit === 'cents' || ISO_CURRENCIES.has(unit)) {
          return match;
        }
      }
    }

    return prefix + '[phone]';
  });

  return masked;
}

/**
 * Mask PII in message content.
 * string -> maskPii
 * array -> map parts, masking `text` on parts whose type is 'text' (leave other part types and fields untouched)
 * anything else -> unchanged
 */
export function maskMessageContent(content: unknown): unknown {
  if (typeof content === 'string') {
    return maskPii(content);
  }
  if (Array.isArray(content)) {
    return content.map(part => {
      if (
        part &&
        typeof part === 'object' &&
        'type' in part &&
        (part as { type: unknown }).type === 'text' &&
        'text' in part &&
        typeof (part as { text: unknown }).text === 'string'
      ) {
        return {
          ...part,
          text: maskPii((part as { text: string }).text)
        };
      }
      return part;
    });
  }
  return content;
}
