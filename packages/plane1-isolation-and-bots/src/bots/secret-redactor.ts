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

const CJK_PUNCT_CHARS = '\\u3000-\\u3002\\u3008-\\u3011\\u3014-\\u3015\\uff01\\uff08\\uff09\\uff0c\\uff0e\\uff1a\\uff1b\\uff1f\\u2018\\u2019\\u201c\\u201d';
const CRED_ASSIGN_RE = new RegExp(
  `(?<![A-Za-z0-9])([A-Za-z0-9]+(?:_[A-Za-z0-9]+)*_(?:token|secret|password|passwd|api_key|secret_key|access_key|private_key)|aws[_-]?secret[_-]?access[_-]?key|secret[_-]?access[_-]?key|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|token|secret)(['"]?\\s*[:=]\\s*)(?:"((?:\\\\[\\s\\S]|[^"\\\\\\r\\n])+)"|'((?:\\\\[\\s\\S]|[^'\\\\\\r\\n])+)'|【([^】\\r\\n]+)】|「([^」\\r\\n]+)」|（([^）\\r\\n]+)）|《([^》\\r\\n]+)》|(\\[REDACTED:[A-Z0-9_]+\\](?=$|[\\s'",;{}()&#${CJK_PUNCT_CHARS}\\u4e00-\\u9fff])|[^\\s'",;{}()${CJK_PUNCT_CHARS}]{8,}))`,
  'gi',
);
const TRAILING_HANZI_RE = /^([^\u4e00-\u9fff]{8,})([\u4e00-\u9fff]+)([.`*]*)$/;
const BARE_CRED_KEY_RE = /^(?:token|secret)$/i;
const BENIGN_CRED_VALUE_RE =
  /^(?:true|false|null|none|undefined|empty|disabled|enabled|optional|required|example|placeholder|redacted)$/i;
const BENIGN_DOC_REF_WORDS =
  '(?:README(?:\\.md)?|docs?|documentation|wiki|vault|1Password|env|\\.env|config|above|below|link|url|notes?|section|guide)';
const BENIGN_PAREN_PLACEHOLDER_RE = new RegExp(
  `^\\((?:unset|optional|required|none|null|empty|placeholder|redacted|example|disabled|enabled|not\\s+set|see\\s+${BENIGN_DOC_REF_WORDS})\\)$`,
  'i',
);
const BENIGN_INNER_PLACEHOLDER_RE = new RegExp(`^(?:unset|not\\s+set|see\\s+${BENIGN_DOC_REF_WORDS})$`, 'i');
const CJK_RE = /[\u4e00-\u9fff]/;
const FULLWIDTH_ALNUM_RE = /[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/g;
const CJK_SEG_SPLIT_RE = /[\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef\u2018-\u201f\u2026]+/;
const PRINTABLE_ASCII_ONLY_RE = /^[\x21-\x7e]+$/;
const ALPHA_WORD_OR_HYPHEN_RE = /^[A-Za-z][A-Za-z_-]*$/;
const UPPER_SNAKE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const CODE_CHAIN_REF_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;
const FUNC_CALL_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const CODE_FUNC_VERB_RE =
  /^(?:get|fetch|load|read|create|build|derive|compute|generate|resolve|parse|decrypt|encrypt|hash|make|find|lookup|select|extract|obtain|acquire|pbkdf2|argon2|sha\d+|hmac|scrypt|bcrypt)(?:[A-Z0-9_]|$)/;
const CRYPTO_FUNC_PREFIX_RE = /^(?:pbkdf2|argon2|sha\d+|hmac|scrypt|bcrypt)(?:[A-Z0-9_]|$)/;
const PAREN_EMPTY_OR_BLOCK_COMMENT_RE = /^\(\s*(?:\/\*[^*\r\n]*\*\/\s*)?\)/;
const EXPLICIT_ROTATE_EXPIRY_NOTE_RE = /\b(?:expir\w*|rotat\w*|do\s+not\s+share|don'?t\s+share)\b|过期|请轮换|勿泄/i;
const CRED_PAREN_ANNOTATION_RE =
  /^(?:prod|production|staging|stage|dev|development|test|testing|temp|temporary|old|new|legacy|backup|primary|secondary|readonly|read-only|expir\w*|rotat\w*|valid\b|note\b|todo\b|deprecated|do\s+not\s+share|don'?t\s+share|临时|生产|测试|旧|备用|过期|请轮换|勿泄|注意)(?:[\s:=-].*)?$/i;
const TECH_PATH_RE =
  /^(?:(?:\/|\.{1,2}\/)(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+|(?:docs|src|app|apps|packages|config|configs|etc|var|opt|tmp|home|usr|scripts|tests|db|work|lib|bin)\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+|(?:[a-z0-9_-]+\/)+[a-z0-9_.-]+\.(?:env|ts|tsx|js|mjs|cjs|json|ya?ml|toml|md|txt|conf|cfg|ini|pem|key|crt|sql|sh|py))$/i;
const TECH_REF_RE = /^(?:item|issue|pr|bug|cve|rfc|eip|adr|rc|sprint|phase|step|task|ticket)[#:-](?:\d{1,6}|\d{4}-\d{4,7})$/i;
const TECH_TERM_RE =
  /^(?:oauth2(?:\.\d+)?|openid\d*|tls1\.[0-3]|ssl\d(?:\.\d)?|http[23]|https|grpc|aes-(?:128|192|256)(?:-(?:gcm|cbc|ctr|ccm|ecb))?|chacha20(?:-poly1305)?|hmac-sha(?:1|224|256|384|512)|sha(?:1|224|256|384|512)|blake2[bs]?|blake3|argon2(?:id?|d)?|scrypt|bcrypt|pbkdf2|ed25519|x25519|curve25519|secp256[kr]1|rsa(?:2048|3072|4096)|ecdsa|base64(?:url)?|base32|utf-?(?:8|16|32)|iso\d{4,5}(?:-\d+)?|soc2|pci-?dss|gdpr|hipaa|fips\d{3}(?:-\d+)?|nist\d*|windows\d{1,2}|macos\d{1,2}|ubuntu\d{2}(?:\.\d{2})?|debian\d{1,2}|linux\d*|centos\d*|alpine\d*|node\d{1,2}|python\d(?:\.\d{1,2})?|postgres(?:ql)?\d{1,2}|mysql\d(?:\.\d)?|redis\d(?:\.\d)?|sqlite\d|gpt-[345][a-z0-9.-]*|claude-[a-z0-9.-]+|gemini-[a-z0-9.-]+|llama-?[234][a-z0-9.-]*|qwen[0-9.-]*|deepseek-[a-z0-9.-]+|grok-[0-9.-]+|o[134]-(?:mini|preview|pro))$/i;
const ENV_CODE_REF_RE = /^(?:process\.env|import\.meta\.env)\.[A-Za-z0-9_$.]+$/;
const ENV_ACCESSOR_REF_RE = /^(?:process\.env|import\.meta\.env|os\.environ|os\.getenv)\.[A-Za-z_][A-Za-z0-9_]*$/;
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

function normalizeFullWidthAlnum(value: string): string {
  return value.replace(FULLWIDTH_ALNUM_RE, (ch) => ch.normalize('NFKC'));
}

function extractSameLineParenInner(sourceText: string, valEndIdx: number): string | null {
  if (sourceText[valEndIdx] !== '(') return null;
  const maxEnd = Math.min(sourceText.length, valEndIdx + 240);
  let depth = 0;
  let quote: string | null = null;
  for (let i = valEndIdx; i < maxEnd; i++) {
    const ch = sourceText[i]!;
    if (ch === '\r' || ch === '\n') return null;
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (
      ch === "'" &&
      i > valEndIdx &&
      /[A-Za-z]/.test(sourceText[i - 1]!) &&
      i + 1 < maxEnd &&
      /[A-Za-z]/.test(sourceText[i + 1]!)
    ) {
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return sourceText.slice(valEndIdx + 1, i).trim();
    }
  }
  return null;
}

function sameLineAfterParen(sourceText: string, valEndIdx: number): string {
  const eolIdx = sourceText.indexOf('\n', valEndIdx);
  return (eolIdx === -1 ? sourceText.slice(valEndIdx + 1) : sourceText.slice(valEndIdx + 1, eolIdx)).slice(0, 240).trim();
}

function isBenignTechPath(seg: string): boolean {
  if (!TECH_PATH_RE.test(seg)) return false;
  const parts = seg.split('/').filter(Boolean);
  for (const part of parts) {
    if (/[a-z]/.test(part) && /[A-Z]/.test(part) && /\d/.test(part)) return false;
  }
  const tail = parts[parts.length - 1] ?? '';
  const hasExt = /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(tail);
  if (!hasExt) {
    if (/\d{4,}/.test(tail)) return false;
    const digits = tail.match(/\d/g)?.length ?? 0;
    const classes =
      Number(/[a-z]/.test(tail)) + Number(/[A-Z]/.test(tail)) + Number(digits > 0) + Number(/[^A-Za-z0-9]/.test(tail));
    if (classes >= 3 && shannonEntropy(tail) >= 3.2) return false;
  }
  return true;
}

function hasStrongAsciiSecretSegment(val: string, keyName: string, isQuoted: boolean): boolean {
  const normalized = normalizeFullWidthAlnum(val);
  const segments = normalized.split(CJK_SEG_SPLIT_RE);
  for (const seg of segments) {
    if (seg.length < 8 || !/[\x21-\x7e]/.test(seg)) continue;
    // Priority 1: known provider secret prefixes always win over any exemption
    if (KNOWN_SECRET_PREFIX_RE.test(seg) || PROVIDER_KEY_TEST_RE.test(seg)) return true;
    // Priority 2: clean technical-doc & code exemptions
    if (
      REDACTED_RE.test(seg) ||
      BENIGN_CRED_VALUE_RE.test(seg) ||
      BENIGN_PAREN_PLACEHOLDER_RE.test(seg) ||
      ENV_CODE_REF_RE.test(seg) ||
      UPPER_SNAKE_RE.test(seg) ||
      /^https?:\/\//i.test(seg) ||
      (!isQuoted && CODE_CHAIN_REF_RE.test(seg) && !/\d/.test(seg)) ||
      isBenignTechPath(seg) ||
      TECH_REF_RE.test(seg) ||
      TECH_TERM_RE.test(seg)
    ) {
      continue;
    }
    // Priority 3: strong credential classification
    const digits = seg.match(/\d/g)?.length ?? 0;
    const hasLower = /[a-z]/.test(seg);
    const hasUpper = /[A-Z]/.test(seg);
    const hasSymbol = /[^A-Za-z0-9]/.test(seg);
    const classes = Number(hasLower) + Number(hasUpper) + Number(digits > 0) + Number(hasSymbol);
    if (classes >= 3) return true;
    if (digits >= 2 && (hasLower || hasUpper) && shannonEntropy(seg) >= 2.8) return true;
    if (isQuoted && !BARE_CRED_KEY_RE.test(keyName) && seg.length >= 10 && hasLower && hasUpper && /^[A-Za-z]+$/.test(seg)) {
      return true;
    }
    if (isQuoted && (hasLower || hasUpper) && hasSymbol && shannonEntropy(seg) >= 3.5) return true;
  }
  return false;
}

function isLikelyCodeFunctionCall(val: string, sourceText: string, matchStartIdx: number, valEndIdx: number): boolean {
  if (sourceText[valEndIdx] !== '(') return false;
  if (val !== normalizeFullWidthAlnum(val)) return false;
  if (KNOWN_SECRET_PREFIX_RE.test(val) || PROVIDER_KEY_TEST_RE.test(val) || !FUNC_CALL_IDENT_RE.test(val)) return false;

  const lineStart = sourceText.lastIndexOf('\n', matchStartIdx - 1) + 1;
  const isCodeDeclLine = /(?:^|[;\s])(?:const|let|var|return|await|export)\s+$/.test(
    sourceText.slice(lineStart, matchStartIdx),
  );
  const tail = sourceText.slice(valEndIdx, valEndIdx + 240);
  if (PAREN_EMPTY_OR_BLOCK_COMMENT_RE.test(tail)) return true;

  const inner = extractSameLineParenInner(sourceText, valEndIdx);
  const parenText = inner ?? sameLineAfterParen(sourceText, valEndIdx);
  const hasExplicitNote = EXPLICIT_ROTATE_EXPIRY_NOTE_RE.test(parenText);
  const hasCredAnnotation = CRED_PAREN_ANNOTATION_RE.test(parenText);
  const hasUnquotedCjk = CJK_RE.test(parenText) && !/['"`]/.test(parenText);
  const lastSeg = val.includes('.') ? val.slice(val.lastIndexOf('.') + 1) : val;

  if (val.includes('.')) {
    if (CODE_FUNC_VERB_RE.test(lastSeg) && (!/\d/.test(lastSeg) || isCodeDeclLine) && !hasExplicitNote) {
      return true;
    }
  } else if (CODE_FUNC_VERB_RE.test(val)) {
    if (hasExplicitNote) return false;
    if (/\d/.test(val)) {
      return (isCodeDeclLine || CRYPTO_FUNC_PREFIX_RE.test(val)) && !hasCredAnnotation && !hasUnquotedCjk;
    }
    return true;
  }

  if (/\d/.test(val)) return false;
  if (hasCredAnnotation || hasExplicitNote) return false;
  if (inner === null) return false;

  if (!isCodeDeclLine) {
    if (hasUnquotedCjk) return false;
    if (inner.includes(':') && !/[?{'"`[]|::/.test(inner)) return false;
  }
  return true;
}

function shouldRedactCredentialAssignment(
  keyName: string,
  val: string,
  isQuoted: boolean,
  isCjkBracket: boolean,
  sourceText: string,
  matchStartIdx: number,
  valEndIdx: number,
  hasTrailingHanzi = false,
): boolean {
  const normVal = normalizeFullWidthAlnum(val);
  if (
    normVal.length < 8 ||
    REDACTED_RE.test(normVal) ||
    BENIGN_CRED_VALUE_RE.test(normVal) ||
    BENIGN_PAREN_PLACEHOLDER_RE.test(normVal) ||
    (isCjkBracket && BENIGN_INNER_PLACEHOLDER_RE.test(normVal))
  ) {
    return false;
  }
  if (!/[\x21-\x7e]/.test(normVal)) return false;
  if (CJK_RE.test(val)) return hasStrongAsciiSecretSegment(val, keyName, isQuoted);
  if (
    !isQuoted &&
    (ENV_CODE_REF_RE.test(normVal) ||
      normVal.includes('()') ||
      isLikelyCodeFunctionCall(val, sourceText, matchStartIdx, valEndIdx))
  ) {
    return false;
  }
  if (
    hasTrailingHanzi &&
    !KNOWN_SECRET_PREFIX_RE.test(normVal) &&
    !PROVIDER_KEY_TEST_RE.test(normVal) &&
    (ENV_ACCESSOR_REF_RE.test(normVal) || isBenignTechPath(normVal) || TECH_TERM_RE.test(normVal))
  ) {
    return false;
  }

  if (!BARE_CRED_KEY_RE.test(keyName)) return true;

  if (!PRINTABLE_ASCII_ONLY_RE.test(normVal)) {
    if (/\s/.test(normVal)) {
      return normVal.split(/\s+/).some((tok) => KNOWN_SECRET_PREFIX_RE.test(tok) || PROVIDER_KEY_TEST_RE.test(tok));
    }
    return hasStrongAsciiSecretSegment(val, keyName, isQuoted);
  }
  if (normVal.startsWith('process.env.') || normVal.startsWith('import.meta.env.') || normVal.includes('()')) return false;
  if (
    !isQuoted &&
    CODE_CHAIN_REF_RE.test(normVal) &&
    (ENV_ACCESSOR_REF_RE.test(normVal) ||
      !normVal
        .split('.')
        .some((seg) => (/[a-z]/.test(seg) && /[A-Z]/.test(seg) && /\d/.test(seg)) || /\d{4,}/.test(seg)))
  ) {
    return false;
  }
  if (ALPHA_WORD_OR_HYPHEN_RE.test(normVal)) {
    if (
      hasTrailingHanzi &&
      /^[A-Za-z]+$/.test(normVal) &&
      normVal.length >= 10 &&
      /[a-z]/.test(normVal) &&
      /[A-Z]/.test(normVal)
    ) {
      return true;
    }
    if (!isQuoted && sourceText[valEndIdx] === '(') {
      const parenText = extractSameLineParenInner(sourceText, valEndIdx) ?? sameLineAfterParen(sourceText, valEndIdx);
      if (
        (CRED_PAREN_ANNOTATION_RE.test(parenText) || EXPLICIT_ROTATE_EXPIRY_NOTE_RE.test(parenText)) &&
        normVal.length >= 10 &&
        /[a-z]/.test(normVal) &&
        /[A-Z]/.test(normVal)
      ) {
        return true;
      }
    }
    return false;
  }
  if (KNOWN_SECRET_PREFIX_RE.test(normVal) || PROVIDER_KEY_TEST_RE.test(normVal)) return true;
  if (/\d/.test(normVal) && /[A-Za-z]/.test(normVal)) return true;
  return /[A-Za-z]/.test(normVal) && /[^A-Za-z0-9]/.test(normVal) && shannonEntropy(normVal) >= 3.5;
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
      b1Val: string | undefined,
      b2Val: string | undefined,
      b3Val: string | undefined,
      b4Val: string | undefined,
      uVal: string | undefined,
      off: number,
      source: string,
    ) => {
      const rawVal = dqVal ?? sqVal ?? b1Val ?? b2Val ?? b3Val ?? b4Val ?? uVal ?? '';
      const [openWrap, closeWrap] =
        dqVal !== undefined
          ? ['"', '"']
          : sqVal !== undefined
            ? ["'", "'"]
            : b1Val !== undefined
              ? ['【', '】']
              : b2Val !== undefined
                ? ['「', '」']
                : b3Val !== undefined
                  ? ['（', '）']
                  : b4Val !== undefined
                    ? ['《', '》']
                    : ['', ''];
      const isCjkBracket = b1Val !== undefined || b2Val !== undefined || b3Val !== undefined || b4Val !== undefined;
      const trailingMatch = openWrap === '' ? TRAILING_HANZI_RE.exec(rawVal) : null;
      const val = trailingMatch?.[1] ?? rawVal;
      const hanzi = trailingMatch?.[2] ?? '';
      const suffixPunctuation = trailingMatch?.[3] ?? '';
      const valStart = off + keyName.length + sep.length + openWrap.length;
      if (
        !shouldRedactCredentialAssignment(
          keyName,
          val,
          openWrap !== '',
          isCjkBracket,
          source,
          off,
          valStart + val.length,
          hanzi !== '',
        )
      ) {
        return full;
      }
      hit('CREDENTIAL_ASSIGNMENT', valStart, valStart + val.length);
      return `${keyName}${sep}${openWrap}[REDACTED:CREDENTIAL_ASSIGNMENT]${closeWrap}${hanzi}${suffixPunctuation}`;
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
