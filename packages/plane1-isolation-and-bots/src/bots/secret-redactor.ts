export type SecretRuleId =
  | 'PEM_PRIVATE_KEY'
  | 'URL_EMBEDDED_CREDENTIAL'
  | 'URL_SENSITIVE_PARAM'
  | 'HTTP_AUTHORIZATION'
  | 'JWT_TOKEN'
  | 'PROVIDER_API_KEY'
  | 'CREDENTIAL_ASSIGNMENT'
  | 'HIGH_ENTROPY_TOKEN';

export interface SecretMatchSummary {
  ruleId: SecretRuleId;
  count: number;
  positions: Array<{ start: number; end: number }>;
}

export interface SecretScanResult {
  total: number;
  hasSecrets: boolean;
  byRule: Partial<Record<SecretRuleId, number>>;
  matches: SecretMatchSummary[];
}

export interface SecretRedactionResult {
  redactedText: string;
  changed: boolean;
  totalRedactions: number;
  byRule: Partial<Record<SecretRuleId, number>>;
  matches: SecretMatchSummary[];
}

const REDACTED_RE = /^\[REDACTED:[A-Z0-9_]+\]$/;
const PEM_DASH = '-'.repeat(5);
const PEM_BEGIN_PREFIX = `${PEM_DASH}begin `;
const PEM_END_PREFIX = `${PEM_DASH}end `;
const PEM_TAIL = `(?:private${' '}key|pgp private${' '}key block)`;
const PEM_BEGIN_RE = new RegExp(`^${PEM_DASH}begin [a-z0-9 ]{0,40}${PEM_TAIL}${PEM_DASH}`, 'i');
const PEM_END_RE = new RegExp(`^${PEM_DASH}end [a-z0-9 ]{0,40}${PEM_TAIL}${PEM_DASH}`, 'i');

const URL_CREDS_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/[^/\s:@?#'"<>]+:)([^/\s@?#'"<>]+)(@)/gi;
const URL_QF_RE =
  /\b[a-z][a-z0-9+.-]{1,15}:\/\/(?:[^\s"'<>`()[\]]|\[REDACTED:[A-Z0-9_]+\]|\[[0-9a-fA-F:]+\])*[?#](?:[^\s"'<>`()[\]]|\[REDACTED:[A-Z0-9_]+\])+/gi;
const URL_SENSITIVE_KEY_RE =
  /^(?:api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|client[_-]?secret|password|passwd|pwd|sig|signature|auth|key|x-amz-signature|x-amz-security-token|x-goog-signature)$/i;

const HTTP_AUTH_RE = /\b(authorization['"]?\s*[:=]\s*['"]?(?:bearer|basic)\s+)([^\s'",;{}()]{4,})/gi;
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
const PROVIDER_KEY_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(?:${[
    `${'sk'}[-_](?:(?:proj|ant|live|test)[-_])?(?:[\\r\\n]+|(?:\\\\r)?\\\\n)?[A-Za-z0-9_-]{16,}`,
    `${'gh'}[pousr]_[A-Za-z0-9]{20,}`,
    `${'github'}_pat_[A-Za-z0-9_]{22,}`,
    `${'AI'}za[0-9A-Za-z_-]{30,}`,
    `${'xox'}[baprs]-[0-9A-Za-z-]{10,}`,
    `${'AK'}IA[0-9A-Z]{16}`,
  ].join('|')})(?![A-Za-z0-9_-])`,
  'g',
);
const CRED_ASSIGN_RE =
  /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd)['"]?\s*[:=]\s*)(?:(['"])([^'"]{8,})\2|(\[REDACTED:[A-Z0-9_]+\](?=$|[\s'",;{}()&#])|[^\s'",;{}()&#]{8,}))/gi;
const STANDALONE_ENTROPY_RE = /(?<![A-Za-z0-9_./:-])([A-Za-z0-9_-]{24,})(?![A-Za-z0-9_./:-])/g;

const EXEMPT_TOKEN_RES = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i,
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/,
  /^(?:[a-z]+|[A-Z][a-z]+)(?:[A-Z][a-z]+)+(?:[A-Z]?\d{1,4})?$/,
];

function shannonEntropy(value: string): number {
  const freq = new Map<string, number>();
  for (const ch of value) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of freq.values()) {
    const p = c / value.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function isHighEntropySecret(token: string, minEntropy: number): boolean {
  if (token.length < 24 || REDACTED_RE.test(token) || EXEMPT_TOKEN_RES.some((r) => r.test(token))) return false;
  const digits = token.match(/\d/g)?.length ?? 0;
  const classes =
    Number(/[a-z]/.test(token)) +
    Number(/[A-Z]/.test(token)) +
    Number(digits > 0) +
    Number(/[^A-Za-z0-9]/.test(token));
  return classes >= 3 && digits >= 3 && shannonEntropy(token) >= minEntropy;
}

function redactPemBlocks(
  text: string,
  hit: (ruleId: SecretRuleId, start: number, end: number) => void,
): string {
  const lower = text.toLowerCase();
  let cursor = 0;
  let copyFrom = 0;
  let out = '';

  while (cursor < text.length) {
    const pos = lower.indexOf(PEM_BEGIN_PREFIX, cursor);
    if (pos === -1) break;
    const head = PEM_BEGIN_RE.exec(text.slice(pos, pos + 100));
    if (!head) {
      cursor = pos + PEM_BEGIN_PREFIX.length;
      continue;
    }
    const headerEnd = pos + head[0].length;
    let quotes = 0;
    for (let i = text.lastIndexOf('\n', pos - 1) + 1; i < pos; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '"') quotes++;
    }
    let bound = text.length;
    if (quotes % 2 === 1) {
      for (let i = headerEnd; i < text.length; i++) {
        if (text[i] === '\\') i++;
        else if (text[i] === '"') {
          bound = i;
          break;
        }
      }
    }

    let blockEnd = bound;
    for (let s = headerEnd; s < bound; ) {
      const endIdx = lower.indexOf(PEM_END_PREFIX, s);
      if (endIdx === -1 || endIdx >= bound) break;
      const tail = PEM_END_RE.exec(text.slice(endIdx, endIdx + 100));
      if (tail && endIdx + tail[0].length <= bound) {
        blockEnd = endIdx + tail[0].length;
        break;
      }
      s = endIdx + PEM_END_PREFIX.length;
    }

    out += `${text.slice(copyFrom, pos)}[REDACTED:PEM_PRIVATE_KEY]`;
    hit('PEM_PRIVATE_KEY', pos, blockEnd);
    copyFrom = cursor = blockEnd;
  }
  return copyFrom === 0 ? text : out + text.slice(copyFrom);
}

function redactUrlParams(
  url: string,
  urlOffset: number,
  hit: (ruleId: SecretRuleId, start: number, end: number) => void,
): string {
  const splitIdx = url.search(/[?#]/);
  if (splitIdx === -1) return url;
  const parts = url.slice(splitIdx).split(/([?#&])/);
  let rel = splitIdx;
  let changed = false;

  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i] ?? '';
    const start = urlOffset + rel;
    rel += seg.length;
    if (!seg || seg === '?' || seg === '#' || seg === '&') continue;
    const eq = seg.indexOf('=');
    const key = eq !== -1 ? seg.slice(0, eq) : '';
    const val = eq !== -1 ? seg.slice(eq + 1) : seg;
    if (!val || REDACTED_RE.test(val)) continue;
    if ((eq !== -1 && URL_SENSITIVE_KEY_RE.test(key)) || isHighEntropySecret(val, 4.2)) {
      parts[i] = eq !== -1 ? `${key}=[REDACTED:URL_SENSITIVE_PARAM]` : '[REDACTED:URL_SENSITIVE_PARAM]';
      hit('URL_SENSITIVE_PARAM', eq !== -1 ? start + eq + 1 : start, start + seg.length);
      changed = true;
    }
  }
  return changed ? url.slice(0, splitIdx) + parts.join('') : url;
}

export function redactSecrets(input: string): SecretRedactionResult {
  const summary = new Map<SecretRuleId, SecretMatchSummary>();
  const byRule: Partial<Record<SecretRuleId, number>> = {};
  let totalRedactions = 0;

  const hit = (ruleId: SecretRuleId, start: number, end: number): void => {
    totalRedactions++;
    byRule[ruleId] = (byRule[ruleId] ?? 0) + 1;
    const entry = summary.get(ruleId) ?? { ruleId, count: 0, positions: [] };
    entry.count++;
    entry.positions.push({ start, end });
    summary.set(ruleId, entry);
  };

  let text = redactPemBlocks(input, hit);
  text = text.replace(URL_CREDS_RE, (full, p: string, pass: string, at: string, off: number) => {
    if (REDACTED_RE.test(pass)) return full;
    hit('URL_EMBEDDED_CREDENTIAL', off + p.length, off + p.length + pass.length);
    return `${p}[REDACTED:URL_EMBEDDED_CREDENTIAL]${at}`;
  });
  text = text.replace(URL_QF_RE, (url, off: number) => redactUrlParams(url, off, hit));
  text = text.replace(HTTP_AUTH_RE, (full, p: string, val: string, off: number) => {
    if (REDACTED_RE.test(val)) return full;
    hit('HTTP_AUTHORIZATION', off + p.length, off + p.length + val.length);
    return `${p}[REDACTED:HTTP_AUTHORIZATION]`;
  });
  text = text.replace(JWT_RE, (tok, off: number) => (hit('JWT_TOKEN', off, off + tok.length), '[REDACTED:JWT_TOKEN]'));
  text = text.replace(
    PROVIDER_KEY_RE,
    (tok, off: number) => (hit('PROVIDER_API_KEY', off, off + tok.length), '[REDACTED:PROVIDER_API_KEY]'),
  );
  text = text.replace(
    CRED_ASSIGN_RE,
    (full, p: string, q: string | undefined, qVal: string | undefined, uVal: string | undefined, off: number) => {
      const val = qVal ?? uVal ?? '';
      if (!val || REDACTED_RE.test(val)) return full;
      const valStart = off + p.length + (q ? 1 : 0);
      hit('CREDENTIAL_ASSIGNMENT', valStart, valStart + val.length);
      return q ? `${p}${q}[REDACTED:CREDENTIAL_ASSIGNMENT]${q}` : `${p}[REDACTED:CREDENTIAL_ASSIGNMENT]`;
    },
  );
  text = text.replace(STANDALONE_ENTROPY_RE, (tok, _c: string, off: number) =>
    isHighEntropySecret(tok, 4.5) ? (hit('HIGH_ENTROPY_TOKEN', off, off + tok.length), '[REDACTED:HIGH_ENTROPY_TOKEN]') : tok,
  );

  return { redactedText: text, changed: text !== input, totalRedactions, byRule, matches: [...summary.values()] };
}

export function scanSecrets(input: string): SecretScanResult {
  const { totalRedactions, byRule, matches } = redactSecrets(input);
  return { total: totalRedactions, hasSecrets: totalRedactions > 0, byRule, matches };
}
