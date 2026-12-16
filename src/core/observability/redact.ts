/**
 * Redaction at the log boundary: no secret ever reaches a sink.
 *
 * 1. Known secret values (tokens read from settings) are registered with `registerSecret`
 *    and replaced wherever they appear.
 * 2. Field names that look sensitive (token, password, authorization, cookie, secret, apikey)
 *    are masked whatever their value.
 * 3. `Bearer xxx` / `Basic xxx` inside any text is masked.
 */

export const MASK = '«redacted»';
const SENSITIVE_KEY = /(token|password|passwd|secret|authorization|cookie|api[_-]?key)/i;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const MIN_SECRET_LENGTH = 6;

const secrets = new Set<string>();

export const registerSecret = (value: string | undefined | null): void => {
  if (value && value.length >= MIN_SECRET_LENGTH) secrets.add(value);
};

export const redactText = (text: string): string => {
  if (!text) return text;
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (out.includes(secret)) out = out.split(secret).join(MASK);
  }
  return out.replace(AUTH_SCHEME, (_m, scheme: string) => `${scheme} ${MASK}`);
};

export const redact = (value: unknown, key = '', depth = 0): unknown => {
  if (depth > 8) return '…';
  if (key && SENSITIVE_KEY.test(key) && value !== null && value !== undefined && value !== '' && value !== false) return MASK;
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, '', depth + 1));
  if (value instanceof Error) return redactText(`${value.name}: ${value.message}`);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, k, depth + 1);
    return out;
  }
  return value;
};
