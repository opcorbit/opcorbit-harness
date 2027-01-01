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
const PUBLIC_PEM_TAIL = `(?:public${' '}key|certificate)`;
const PUBLIC_PEM_BEGIN_RE = new RegExp(`^${PEM_DASH}begin [a-z0-9 ]{0,40}${PUBLIC_PEM_TAIL}${PEM_DASH}`, 'i');
const PUBLIC_PEM_END_RE = new RegExp(`^${PEM_DASH}end [a-z0-9 ]{0,40}${PUBLIC_PEM_TAIL}${PEM_DASH}`, 'i');
const PUBLIC_PEM_BODY_RE = /^(?:[A-Za-z0-9+/=\s]|\\[rn])+$/;

const URL_AUTHORITY_USERINFO_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s?#'"<>`(),;{}]+@)([^/\s?#'"<>`(),;{}]+)/gi;
const URL_QF_RE =
  /\b[a-z][a-z0-9+.-]{1,15}:\/\/(?:[^\s"'<>`()[\]]|\[REDACTED:[A-Z0-9_]+\]|\[[0-9a-fA-F:]+\])*[?#](?:[^\s"'<>`()[\]]|\[REDACTED:[A-Z0-9_]+\])+/gi;
const URL_STRONG_SENSITIVE_KEY_RE =
  /^(?:api[_-]?key|apikey|token|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|secret|client[_-]?secret|private[_-]?key|password|passwd|pwd|sig|signature|auth|x-amz-signature|x-amz-security-token|x-goog-signature)$/i;
const URL_BARE_KEY_RE = /^key$/i;

const HTTP_AUTH_RE = /\b(authorization['"]?\s*[:=]\s*['"]?(?:bearer|basic)\s+)([^\s'",;{}()]{4,})/gi;
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
const PROVIDER_KEY_PATTERN = [
  `${'sk'}[-_](?:(?:proj|ant|live|test)[-_])?(?:[\\r\\n]+|(?:\\\\r)?\\\\n)?[A-Za-z0-9_-]{16,}`,
  `${'gh'}[pousr]_[A-Za-z0-9]{20,}`,
  `${'github'}_pat_[A-Za-z0-9_]{22,}`,
  `${'AI'}za[0-9A-Za-z_-]{30,}`,
  `${'xox'}[baprs]-[0-9A-Za-z-]{10,}`,
  `${'AK'}IA[0-9A-Z]{16}`,
].join('|');
const PROVIDER_KEY_RE = new RegExp(`(?<![A-Za-z0-9_-])(?:${PROVIDER_KEY_PATTERN})(?![A-Za-z0-9_-])`, 'g');
const PROVIDER_KEY_TEST_RE = new RegExp(`^(?:${PROVIDER_KEY_PATTERN})$`);
const KNOWN_SECRET_PREFIX_RE = new RegExp(
  `^(?:${['sk[-_]', 'gh[pousr]_', 'github_pat_', `${'AI'}za`, `${'AK'}IA`, 'xox[baprs]-', 'eyJ'].join('|')})`,
);

const CRED_ASSIGN_RE =
  /(?<![A-Za-z0-9])([A-Za-z0-9]+(?:_[A-Za-z0-9]+)*_(?:token|secret|password|passwd|api_key|secret_key|access_key|private_key)|aws[_-]?secret[_-]?access[_-]?key|secret[_-]?access[_-]?key|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|token|secret)(['"]?\s*[:=]\s*)(?:"((?:\\[\s\S]|[^"\\\r\n])+)"|'((?:\\[\s\S]|[^'\\\r\n])+)'|(\[REDACTED:[A-Z0-9_]+\](?=$|[\s'",;{}()&#\u3000-\u303f\uff00-\uffef])|[^\s'",;{}()\u3000-\u303f\uff00-\uffef]{8,}))/gi;
const BARE_CRED_KEY_RE = /^(?:token|secret)$/i;
const BENIGN_CRED_VALUE_RE =
  /^(?:true|false|null|none|undefined|empty|disabled|enabled|optional|required|example|placeholder|redacted)$/i;
const BENIGN_PAREN_PLACEHOLDER_RE =
  /^\((?:unset|optional|required|none|null|empty|placeholder|redacted|example|disabled|enabled|not\s+set|see\s+[^)\r\n]{1,40})\)$/i;
const CJK_RE = /[\u4e00-\u9fff]/;
const PRINTABLE_ASCII_ONLY_RE = /^[\x21-\x7e]+$/;
const ASCII_CRED_SEGMENT_RE = /[\x21\x23-\x26\x2a\x2b\x2d-\x3a\x3c-\x7a\x7c\x7e]{8,}/g;
const ALPHA_WORD_OR_HYPHEN_RE = /^[A-Za-z][A-Za-z_-]*$/;
const UPPER_SNAKE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const CODE_CHAIN_REF_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;
const FUNC_CALL_IDENT_RE = /^[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][A-Za-z_$]*)*$/;
const NON_CODE_PAREN_NOTE_RE = /^\((?:[^(){}'"\r\n]*:[^(){}'"\r\n]*|[^()'"\r\n]*[\u4e00-\u9fff][^()'"\r\n]*)\)/;
const ENV_CODE_REF_RE = /^(?:process\.env|import\.meta\.env)\.[A-Za-z0-9_$.]+$/;
const BARE_URL_KEY_EXEMPT_RE = /^(?:[A-Za-z]+(?:-[A-Za-z]+)*|[a-z]+\d{4})$/;

const STANDALONE_ENTROPY_RE = /(?<![A-Za-z0-9_./:-])([A-Za-z0-9_-]{24,})(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])/g;

const EXEMPT_TOKEN_RES = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i,
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/,
  /^(?:[a-z]+|[A-Z][a-z]+)(?:[A-Z][a-z]+)+(?:[A-Z]?\d{1,4})?$/,
];

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function safeDecodeURIComponent(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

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

function isSensitiveBareKeyValue(rawVal: string): boolean {
  const val = safeDecodeURIComponent(rawVal);
  if (KNOWN_SECRET_PREFIX_RE.test(val)) return true;
  if (val.length < 16 || BARE_URL_KEY_EXEMPT_RE.test(val) || EXEMPT_TOKEN_RES.some((r) => r.test(val))) {
    return false;
  }
  const digits = val.match(/\d/g)?.length ?? 0;
  const classes =
    Number(/[a-z]/.test(val)) +
    Number(/[A-Z]/.test(val)) +
    Number(digits > 0) +
    Number(/[^A-Za-z0-9]/.test(val));
  return classes >= 3 && digits >= 3 && shannonEntropy(val) >= 4.2;
}

function hasStrongAsciiSecretSegment(val: string): boolean {
  const segments = val.match(ASCII_CRED_SEGMENT_RE);
  if (!segments) return false;
  for (const seg of segments) {
    if (
      REDACTED_RE.test(seg) ||
      BENIGN_CRED_VALUE_RE.test(seg) ||
      ENV_CODE_REF_RE.test(seg) ||
      CODE_CHAIN_REF_RE.test(seg) ||
      ALPHA_WORD_OR_HYPHEN_RE.test(seg) ||
      UPPER_SNAKE_RE.test(seg) ||
      /^https?:\/\//i.test(seg)
    ) {
      continue;
    }
    if (KNOWN_SECRET_PREFIX_RE.test(seg) || PROVIDER_KEY_TEST_RE.test(seg)) return true;
    if (/\d/.test(seg) && /[A-Za-z]/.test(seg)) return true;
    if (/[A-Za-z]/.test(seg) && /[^A-Za-z0-9]/.test(seg) && shannonEntropy(seg) >= 3.5) return true;
  }
  return false;
}

function isLikelyCodeFunctionCall(val: string, sourceText: string, valEndIdx: number): boolean {
  if (sourceText[valEndIdx] !== '(') return false;
  if (KNOWN_SECRET_PREFIX_RE.test(val) || !FUNC_CALL_IDENT_RE.test(val)) return false;
  return !NON_CODE_PAREN_NOTE_RE.test(sourceText.slice(valEndIdx, valEndIdx + 120));
}

function shouldRedactCredentialAssignment(
  keyName: string,
  val: string,
  isQuoted: boolean,
  sourceText: string,
  valEndIdx: number,
): boolean {
  if (
    val.length < 8 ||
    REDACTED_RE.test(val) ||
    BENIGN_CRED_VALUE_RE.test(val) ||
    BENIGN_PAREN_PLACEHOLDER_RE.test(val)
  ) {
    return false;
  }
  if (!/[\x21-\x7e]/.test(val)) return false;
  if (CJK_RE.test(val)) return hasStrongAsciiSecretSegment(val);
  if (
    !isQuoted &&
    (ENV_CODE_REF_RE.test(val) || val.includes('()') || isLikelyCodeFunctionCall(val, sourceText, valEndIdx))
  ) {
    return false;
  }

  if (!BARE_CRED_KEY_RE.test(keyName)) return true;

  if (!PRINTABLE_ASCII_ONLY_RE.test(val)) return hasStrongAsciiSecretSegment(val);
  if (val.startsWith('process.env.') || val.startsWith('import.meta.env.') || val.includes('()')) return false;
  if (!isQuoted && CODE_CHAIN_REF_RE.test(val)) return false;
  if (ALPHA_WORD_OR_HYPHEN_RE.test(val)) return false;
  if (KNOWN_SECRET_PREFIX_RE.test(val) || PROVIDER_KEY_TEST_RE.test(val)) return true;
  if (/\d/.test(val) && /[A-Za-z]/.test(val)) return true;
  return /[A-Za-z]/.test(val) && /[^A-Za-z0-9]/.test(val) && shannonEntropy(val) >= 3.5;
}

function findPublicPemRanges(text: string): Array<{ start: number; end: number }> {
  const lower = asciiLower(text);
  const ranges: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const pos = lower.indexOf(PEM_BEGIN_PREFIX, cursor);
    if (pos === -1) break;
    const head = PUBLIC_PEM_BEGIN_RE.exec(text.slice(pos, pos + 100));
    if (!head) {
      cursor = pos + PEM_BEGIN_PREFIX.length;
      continue;
    }
    const isCert = asciiLower(head[0]).includes('certificate');
    const headerEnd = pos + head[0].length;
    let endBlock = -1;
    for (let s = headerEnd; s < text.length; ) {
      const endIdx = lower.indexOf(PEM_END_PREFIX, s);
      if (endIdx === -1) break;
      const tail = PUBLIC_PEM_END_RE.exec(text.slice(endIdx, endIdx + 100));
      if (tail && asciiLower(tail[0]).includes(isCert ? 'certificate' : `public${' '}key`)) {
        const body = text.slice(headerEnd, endIdx);
        if (PUBLIC_PEM_BODY_RE.test(body)) endBlock = endIdx + tail[0].length;
        break;
      }
      s = endIdx + PEM_END_PREFIX.length;
    }
    if (endBlock !== -1) {
      ranges.push({ start: pos, end: endBlock });
      cursor = endBlock;
    } else {
      cursor = headerEnd;
    }
  }
  return ranges;
}

function redactPemBlocks(
  text: string,
  hit: (ruleId: SecretRuleId, start: number, end: number) => void,
): string {
  const lower = asciiLower(text);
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
    const rawKey = eq !== -1 ? seg.slice(0, eq) : '';
    const val = eq !== -1 ? seg.slice(eq + 1) : seg;
    if (!val || REDACTED_RE.test(val)) continue;
    const decodedKey = eq !== -1 ? safeDecodeURIComponent(rawKey) : '';
    const decodedVal = safeDecodeURIComponent(val);
    const sensitive =
      (eq !== -1 &&
        (URL_STRONG_SENSITIVE_KEY_RE.test(decodedKey) ||
          (URL_BARE_KEY_RE.test(decodedKey) && isSensitiveBareKeyValue(val)))) ||
      isHighEntropySecret(val, 4.2) ||
      isHighEntropySecret(decodedVal, 4.2);
    if (sensitive) {
      parts[i] = eq !== -1 ? `${rawKey}=[REDACTED:URL_SENSITIVE_PARAM]` : '[REDACTED:URL_SENSITIVE_PARAM]';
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
  text = text.replace(
    URL_AUTHORITY_USERINFO_RE,
    (full, scheme: string, userinfoWithAt: string, host: string, off: number) => {
      const userinfo = userinfoWithAt.slice(0, -1);
      if (!userinfo || REDACTED_RE.test(userinfo)) return full;
      const colonIdx = userinfo.indexOf(':');
      if (colonIdx !== -1) {
        const user = userinfo.slice(0, colonIdx);
        const pass = userinfo.slice(colonIdx + 1);
        if (!pass || REDACTED_RE.test(pass)) return full;
        const passStart = off + scheme.length + colonIdx + 1;
        hit('URL_EMBEDDED_CREDENTIAL', passStart, passStart + pass.length);
        return `${scheme}${user}:[REDACTED:URL_EMBEDDED_CREDENTIAL]@${host}`;
      }
      const isSingleToken =
        userinfo.length >= 8 &&
        (!/^[a-z][a-z._-]*$/.test(userinfo) || PROVIDER_KEY_TEST_RE.test(userinfo) || isHighEntropySecret(userinfo, 4.2));
      if (!isSingleToken) return full;
      const tokenStart = off + scheme.length;
      hit('URL_EMBEDDED_CREDENTIAL', tokenStart, tokenStart + userinfo.length);
      return `${scheme}[REDACTED:URL_EMBEDDED_CREDENTIAL]@${host}`;
    },
  );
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
    (
      full,
      keyName: string,
      sep: string,
      dqVal: string | undefined,
      sqVal: string | undefined,
      uVal: string | undefined,
      off: number,
      source: string,
    ) => {
      const val = dqVal ?? sqVal ?? uVal ?? '';
      const quote = dqVal !== undefined ? '"' : sqVal !== undefined ? "'" : '';
      const valStart = off + keyName.length + sep.length + quote.length;
      if (!shouldRedactCredentialAssignment(keyName, val, quote !== '', source, valStart + val.length)) return full;
      hit('CREDENTIAL_ASSIGNMENT', valStart, valStart + val.length);
      return `${keyName}${sep}${quote}[REDACTED:CREDENTIAL_ASSIGNMENT]${quote}`;
    },
  );
  const publicPemRanges = findPublicPemRanges(text);
  text = text.replace(STANDALONE_ENTROPY_RE, (tok, _c: string, off: number) => {
    if (publicPemRanges.some((r) => off >= r.start && off + tok.length <= r.end)) return tok;
    return isHighEntropySecret(tok, 4.5)
      ? (hit('HIGH_ENTROPY_TOKEN', off, off + tok.length), '[REDACTED:HIGH_ENTROPY_TOKEN]')
      : tok;
  });

  return { redactedText: text, changed: text !== input, totalRedactions, byRule, matches: [...summary.values()] };
}

export function scanSecrets(input: string): SecretScanResult {
  const { totalRedactions, byRule, matches } = redactSecrets(input);
  return { total: totalRedactions, hasSecrets: totalRedactions > 0, byRule, matches };
}
