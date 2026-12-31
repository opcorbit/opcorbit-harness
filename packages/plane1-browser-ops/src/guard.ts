/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import {
  type ActionRiskLevel,
  type BrowserOpsPolicyConfig,
  type ConsumedReceiptStore,
  type DnsLookupFn,
  type ElementSemantics,
  type HumanConfirmationReceipt,
  HumanConfirmationReceiptSchema,
  REDACTED_VALUE,
  type SensitiveFieldDescriptor,
} from './types.ts';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const ALWAYS_BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
]);

const IRREVERSIBLE_ZH_KEYWORDS = [
  '提交',
  '付款',
  '支付',
  '确认下单',
  '下单',
  '删除',
  '发布',
  '转账',
  '结账',
  '结算',
  '确认购买',
  '立即购买',
  '注销',
  '撤回',
  '授权',
];

const IRREVERSIBLE_EN_KEYWORDS = [
  'submit',
  'pay',
  'payment',
  'checkout',
  'purchase',
  'buy now',
  'place order',
  'delete',
  'remove',
  'publish',
  'confirm',
  'transfer',
  'authorize',
  'revoke',
];

const SENSITIVE_LONG_TERM_PATTERN =
  /password|passwd|pwd|passcode|secret|token|api[_ -]?key|cvv|cvc|smsotp|loginotp|authotp|verification[_ -]?code|verify[_ -]?code|security[_ -]?code|enter\s+code|cookie|set[_ -]?cookie|authorization|bearer|session[_ -]?id|csrf|xsrf|private[_ -]?key|access[_ -]?key|secret[_ -]?key|refresh[_ -]?token|auth[_ -]?code|totp|sms[_ -]?code|密码|口令|验证码|动态码|安全码|私钥|令牌/i;

const SENSITIVE_SHORT_TERM_PATTERN =
  /(?<![a-z])(?:otp|pin|jwt|mfa|sms)(?![a-z])/i;

const SENSITIVE_AUTOCOMPLETE_PATTERN =
  /(?:^|[\s-])(?:current-password|new-password|password|one-time-code|cc-[a-z-]+)(?:$|[\s])/i;

const SENSITIVE_URL_KEY_SOURCE =
  'token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|secret|password|passwd|pwd|code|otp|session|session[_-]?id|sid|auth|jwt|key|csrf|xsrf';
const SENSITIVE_URL_PARAM_KEY_PATTERN = new RegExp(`^(?:${SENSITIVE_URL_KEY_SOURCE})$`, 'i');

const KEYED_REDACTED_TAG_PATTERN = /^\[REDACTED:[0-9a-f]{16}\]$/;

const URL_IN_TEXT_PATTERN =
  /\b(?:https?|wss?):\/\/(?:\[REDACTED(?::[0-9a-f]{16})?\]|\[[0-9a-fA-F:.]+\]|[^\s"'<>)\]])+/gi;
const BEARER_TOKEN_PATTERN =
  /\b(Bearer\s+)(\[REDACTED(?::[0-9a-f]{16})?\]|[A-Za-z0-9._~+/=-]{6,})/gi;
const AUTH_HEADER_SCHEME_PATTERN =
  /\b(Authorization\s*:\s*(?:Basic|Token|Bearer)\s+)(\[REDACTED(?::[0-9a-f]{16})?\]|[^\s,;'"}\]]+)/gi;
const JWT_TOKEN_PATTERN = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const SECRET_PREFIX_PATTERN =
  /\b(?:(?:sk|pk|rk)-(?:live|test|proj)?-?[A-Za-z0-9_-]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/g;
const SET_COOKIE_HEADER_PATTERN =
  /\b(Set-Cookie\s*:\s*[^=;\s,]+=)(?:\\"((?:[^"\\]|\\[^"])*)\\"|\\'((?:[^'\\]|\\[^'])*)\\'|"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\[REDACTED(?::[0-9a-f]{16})?\]|[^\s;,'"&]+))/gi;
const COOKIE_KV_PATTERN =
  /\b((?:session|sessionid|connect\.sid|jsessionid|phpsessid|csrf|csrf_token|xsrf|xsrf-token|auth_token|access_token|refresh_token|sid)=)(?:\\"((?:[^"\\]|\\[^"])*)\\"|\\'((?:[^'\\]|\\[^'])*)\\'|"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\[REDACTED(?::[0-9a-f]{16})?\]|[^\s;,'"&]+))/gi;

const JSON_SECRET_KEY =
  '(?:[a-z0-9_.-]{1,32}[_.-])?(?:password|passwd|pwd|passcode|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|otp|totp|cvv|cvc|pin|auth[_-]?code|sms[_-]?code|verify[_-]?code|verification[_-]?code|security[_-]?code|cookie|set[_-]?cookie|authorization|session[_-]?id|csrf|xsrf|jwt)';
const JSON_DOUBLE_QUOTED_KV_PATTERN = new RegExp(
  `("${JSON_SECRET_KEY}"\\s*:\\s*)"((?:\\\\.|[^"\\\\])*)"`,
  'gi',
);
const JSON_SINGLE_QUOTED_KV_PATTERN = new RegExp(
  `('${JSON_SECRET_KEY}'\\s*:\\s*)'((?:\\\\.|[^'\\\\])*)'`,
  'gi',
);
const JSON_NUMERIC_SECRET_KV_PATTERN =
  /(["'](?:[a-z0-9_.-]{1,32}[_.-])?(?:otp|totp|cvv|cvc|pin|passcode|auth[_-]?code|sms[_-]?code|verify[_-]?code|verification[_-]?code|security[_-]?code)["']\s*:\s*)\d{3,12}\b/gi;
const JSON_NUMERIC_CODE_KV_PATTERN = /(["']code["']\s*:\s*)\d{4,12}\b/gi;

const INLINE_SECRET_KEY =
  '(?:[a-zA-Z0-9_.-]{1,32}[_-])?(?:password|passwd|pwd|passcode|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|otp|totp|session[_-]?id|csrf|xsrf|jwt|验证码|口令|密码|令牌|动态码|私钥)';
const INLINE_SECRET_KV_PATTERN = new RegExp(
  `(?<![a-zA-Z0-9_])(${INLINE_SECRET_KEY}\\s*[:=：]\\s*)(?:\\\\"((?:[^"\\\\]|\\\\[^"])*)\\\\"|\\\\'((?:[^'\\\\]|\\\\[^'])*)\\\\'|"((?:\\\\.|[^"\\\\])*)"|'((?:\\\\.|[^'\\\\])*)'|(\\[REDACTED(?::[0-9a-f]{16})?\\]|[^\\s,;'"}\\]&]+))`,
  'gi',
);
const NATURAL_OTP_PATTERN =
  /((?:验证码|动态码|口令|安全码|\botp|\bone-time\s+code|\bverification\s+code)\s*(?:是|为|is)\s*)(?:\[REDACTED\]|\d{4,8}\b)/gi;

function computeKeyedRedactedTag(confirmationSecret: string, preimage: string): string {
  const tag = crypto
    .createHmac('sha256', confirmationSecret)
    .update(preimage, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `[REDACTED:${tag}]`;
}

function decodeUriComponentSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function replaceKeyedValue(
  rawVal: string,
  preimagePrefix: string,
  confirmationSecret?: string,
): string {
  if (KEYED_REDACTED_TAG_PATTERN.test(rawVal)) return rawVal;
  if (rawVal === REDACTED_VALUE) return REDACTED_VALUE;
  if (confirmationSecret === undefined) return REDACTED_VALUE;
  return computeKeyedRedactedTag(confirmationSecret, `${preimagePrefix}:${rawVal}`);
}

function isSensitiveUrlParamKey(key: string): boolean {
  const trimmed = key.trim();
  return Boolean(trimmed) && (SENSITIVE_URL_PARAM_KEY_PATTERN.test(trimmed) || isSensitiveAttributeName(trimmed));
}

function redactQueryString(query: string, confirmationSecret?: string): string {
  if (!query) return '';
  return query
    .split('&')
    .map((pair) => {
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) return pair;
      const rawKey = pair.slice(0, eqIdx);
      const decodedKey = decodeUriComponentSafe(rawKey.replace(/\+/g, ' '));
      const rawVal = pair.slice(eqIdx + 1);
      if (isSensitiveUrlParamKey(decodedKey)) {
        if (confirmationSecret === undefined) {
          return `${rawKey}=${REDACTED_VALUE}`;
        }
        const decodedVal = decodeUriComponentSafe(rawVal.replace(/\+/g, ' '));
        const tagged = KEYED_REDACTED_TAG_PATTERN.test(decodedVal)
          ? decodedVal
          : computeKeyedRedactedTag(confirmationSecret, `${decodedKey}=${decodedVal}`);
        return `${rawKey}=${tagged}`;
      }
      const innerQ = rawVal.indexOf('?');
      if (innerQ !== -1) {
        return `${rawKey}=${rawVal.slice(0, innerQ)}?${redactQueryString(rawVal.slice(innerQ + 1), confirmationSecret)}`;
      }
      return pair;
    })
    .join('&');
}

function redactHashFragment(hash: string, confirmationSecret?: string): string {
  if (!hash || hash === '#') return hash;
  const body = hash.slice(1);
  const qIdx = body.indexOf('?');
  const eqIdx = body.indexOf('=');
  if (qIdx !== -1 && (eqIdx === -1 || qIdx < eqIdx)) {
    return `#${body.slice(0, qIdx)}?${redactQueryString(body.slice(qIdx + 1), confirmationSecret)}`;
  }
  return eqIdx !== -1 ? `#${redactQueryString(body, confirmationSecret)}` : hash;
}

function redactFallbackUrl(rawUrl: string, confirmationSecret?: string): string {
  const scrubbed = rawUrl.replace(
    /^((?:[a-z][a-z0-9+.-]*:)?\/\/)([^/?#\s@]+)@/i,
    (_m, schemePrefix: string, rawUserInfo: string) => {
      if (confirmationSecret === undefined) {
        return `${schemePrefix}${REDACTED_VALUE}@`;
      }
      const decoded = decodeUriComponentSafe(rawUserInfo);
      const tagged = KEYED_REDACTED_TAG_PATTERN.test(decoded)
        ? decoded
        : computeKeyedRedactedTag(confirmationSecret, `userinfo:${decoded}`);
      return `${schemePrefix}${tagged}@`;
    },
  );
  const hashIdx = scrubbed.indexOf('#');
  const beforeHash = hashIdx === -1 ? scrubbed : scrubbed.slice(0, hashIdx);
  const hashPart =
    hashIdx === -1 ? '' : redactHashFragment(scrubbed.slice(hashIdx), confirmationSecret);
  const qIdx = beforeHash.indexOf('?');
  if (qIdx === -1) {
    return `${beforeHash}${hashPart}`;
  }
  return `${beforeHash.slice(0, qIdx)}?${redactQueryString(beforeHash.slice(qIdx + 1), confirmationSecret)}${hashPart}`;
}

function replaceQuotedOrRawKv(
  _match: string,
  prefix: string,
  edq?: string,
  esq?: string,
  dq?: string,
  sq?: string,
): string {
  if (edq !== undefined) return `${prefix}\\"${REDACTED_VALUE}\\"`;
  if (esq !== undefined) return `${prefix}\\'${REDACTED_VALUE}\\'`;
  if (dq !== undefined) return `${prefix}"${REDACTED_VALUE}"`;
  if (sq !== undefined) return `${prefix}'${REDACTED_VALUE}'`;
  return `${prefix}${REDACTED_VALUE}`;
}

function makeKeyedKvReplacer(confirmationSecret?: string) {
  return (
    _match: string,
    prefix: string,
    edq?: string,
    esq?: string,
    dq?: string,
    sq?: string,
    raw?: string,
  ): string => {
    const keyPreimage = `selector:${prefix.trim().toLowerCase()}`;
    if (edq !== undefined) {
      return `${prefix}\\"${replaceKeyedValue(edq, keyPreimage, confirmationSecret)}\\"`;
    }
    if (esq !== undefined) {
      return `${prefix}\\'${replaceKeyedValue(esq, keyPreimage, confirmationSecret)}\\'`;
    }
    if (dq !== undefined) {
      return `${prefix}"${replaceKeyedValue(dq, keyPreimage, confirmationSecret)}"`;
    }
    if (sq !== undefined) {
      return `${prefix}'${replaceKeyedValue(sq, keyPreimage, confirmationSecret)}'`;
    }
    return `${prefix}${replaceKeyedValue(raw ?? '', keyPreimage, confirmationSecret)}`;
  };
}

function redactUrlWithKey(rawUrl: string, confirmationSecret?: string): string {
  if (!rawUrl || rawUrl === 'about:blank') return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return redactFallbackUrl(rawUrl, confirmationSecret);
  }
  const hasUserInfo = parsed.username.length > 0 || parsed.password.length > 0;
  const rawQuery = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
  const redactedQuery = rawQuery ? `?${redactQueryString(rawQuery, confirmationSecret)}` : '';
  const redactedHash = redactHashFragment(parsed.hash, confirmationSecret);
  if (!hasUserInfo && redactedQuery === parsed.search && redactedHash === parsed.hash) {
    return rawUrl;
  }
  let userInfoPrefix = '';
  if (hasUserInfo) {
    if (confirmationSecret === undefined) {
      userInfoPrefix = `${REDACTED_VALUE}@`;
    } else {
      const decodedUser = decodeUriComponentSafe(parsed.username);
      const decodedPass = decodeUriComponentSafe(parsed.password);
      const combined = parsed.password.length > 0 ? `${decodedUser}:${decodedPass}` : decodedUser;
      const tagged = KEYED_REDACTED_TAG_PATTERN.test(combined)
        ? combined
        : computeKeyedRedactedTag(confirmationSecret, `userinfo:${combined}`);
      userInfoPrefix = `${tagged}@`;
    }
  }
  const authority = parsed.host ? `//${userInfoPrefix}${parsed.host}` : '';
  return `${parsed.protocol}${authority}${parsed.pathname}${redactedQuery}${redactedHash}`;
}

export function isSensitiveAttributeName(attrName: string): boolean {
  if (!attrName) return false;
  const normalized = attrName
    .trim()
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return SENSITIVE_LONG_TERM_PATTERN.test(normalized) || SENSITIVE_SHORT_TERM_PATTERN.test(normalized);
}

export function isSensitiveFieldDescriptor(desc: SensitiveFieldDescriptor): boolean {
  if ((desc.type?.trim().toLowerCase() ?? '') === 'password') return true;
  const autocomplete = desc.autocomplete?.trim().toLowerCase() ?? '';
  if (autocomplete && SENSITIVE_AUTOCOMPLETE_PATTERN.test(autocomplete)) return true;

  for (const field of [desc.name, desc.id, desc.ariaLabel, desc.placeholder, desc.associatedLabel, desc.selector]) {
    if (field && isSensitiveAttributeName(field)) return true;
  }
  if (desc.attributes) {
    for (const [attrName, attrValue] of Object.entries(desc.attributes)) {
      const lowerName = attrName.trim().toLowerCase();
      if (
        isSensitiveAttributeName(lowerName) ||
        (lowerName === 'type' && attrValue.trim().toLowerCase() === 'password') ||
        (lowerName === 'autocomplete' && SENSITIVE_AUTOCOMPLETE_PATTERN.test(attrValue.trim().toLowerCase()))
      ) {
        return true;
      }
    }
  }
  return false;
}

export function redactSensitiveUrl(rawUrl: string): string {
  return redactUrlWithKey(rawUrl);
}

export function redactSensitiveText(text: string, extraSecrets?: readonly string[]): string {
  if (!text) return text;
  let out = text;
  if (extraSecrets && extraSecrets.length > 0) {
    const uniqueSecrets = [...new Set(extraSecrets.filter((s) => s.length >= 4))].sort(
      (a, b) => b.length - a.length,
    );
    if (uniqueSecrets.length > 0) {
      const extraPattern = new RegExp(
        `\\[REDACTED(?::[0-9a-f]{16})?\\]|${uniqueSecrets.map(escapeRegExp).join('|')}`,
        'g',
      );
      out = out.replace(extraPattern, REDACTED_VALUE);
    }
  }
  out = out.replace(URL_IN_TEXT_PATTERN, (match) => {
    const trailing = match.match(/[,;.]+$/)?.[0] ?? '';
    const core = trailing ? match.slice(0, -trailing.length) : match;
    return `${redactSensitiveUrl(core)}${trailing}`;
  });
  return out
    .replace(AUTH_HEADER_SCHEME_PATTERN, `$1${REDACTED_VALUE}`)
    .replace(BEARER_TOKEN_PATTERN, `$1${REDACTED_VALUE}`)
    .replace(JWT_TOKEN_PATTERN, REDACTED_VALUE)
    .replace(SECRET_PREFIX_PATTERN, REDACTED_VALUE)
    .replace(SET_COOKIE_HEADER_PATTERN, replaceQuotedOrRawKv)
    .replace(COOKIE_KV_PATTERN, replaceQuotedOrRawKv)
    .replace(JSON_DOUBLE_QUOTED_KV_PATTERN, `$1"${REDACTED_VALUE}"`)
    .replace(JSON_SINGLE_QUOTED_KV_PATTERN, `$1'${REDACTED_VALUE}'`)
    .replace(JSON_NUMERIC_SECRET_KV_PATTERN, `$1${REDACTED_VALUE}`)
    .replace(JSON_NUMERIC_CODE_KV_PATTERN, `$1${REDACTED_VALUE}`)
    .replace(INLINE_SECRET_KV_PATTERN, replaceQuotedOrRawKv)
    .replace(NATURAL_OTP_PATTERN, `$1${REDACTED_VALUE}`);
}

export interface UrlPolicyDecision {
  allowed: boolean;
  normalizedUrl: string | null;
  hostname: string | null;
  isLocalhost: boolean;
  reason: string;
}

export interface ActionGuardEvaluation {
  decision: 'allow' | 'needs_human_confirmation' | 'invalid_receipt';
  reason: string;
  matchedSignals: string[];
  confirmedByReceiptId: string | null;
}

export interface ReceiptSignablePayload {
  receiptId: string;
  sessionId: string;
  action: 'openUrl' | 'click' | 'fill' | 'type';
  targetUrl: string;
  selector?: string;
  inputSha256?: string;
  approvedBy: string;
  issuedAt: string;
  expiresAt: string;
}

export function computeInputValueSha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export interface CaptchaPageProbeInput {
  url: string;
  title: string;
  bodyTextSnippet: string;
  iframeSrcs: string[];
  matchedDomSelectors: string[];
}

export interface CaptchaDetectionResult {
  detected: boolean;
  indicators: string[];
}

export function normalizeUrlForConfirmation(
  rawUrl: string,
  confirmationSecret?: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return redactFallbackUrl(rawUrl, confirmationSecret).trim();
  }

  let authority = parsed.host;
  const hasUserInfo = parsed.username.length > 0 || parsed.password.length > 0;
  if (hasUserInfo) {
    const decodedUser = decodeUriComponentSafe(parsed.username);
    const decodedPass = decodeUriComponentSafe(parsed.password);
    const combined = parsed.password.length > 0 ? `${decodedUser}:${decodedPass}` : decodedUser;
    const redactedUserInfo =
      confirmationSecret !== undefined
        ? KEYED_REDACTED_TAG_PATTERN.test(combined)
          ? combined
          : computeKeyedRedactedTag(confirmationSecret, `userinfo:${combined}`)
        : REDACTED_VALUE;
    authority = `${redactedUserInfo}@${parsed.host}`;
  }

  // Preserve full normalized query parameters (canonical sorted order) with keyed HMAC tags
  // for sensitive values to prevent both plaintext leakage and cross-query receipt replay.
  const canonicalEntries: Array<[string, string, boolean]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (isSensitiveUrlParamKey(k)) {
      if (confirmationSecret !== undefined) {
        const tagged = KEYED_REDACTED_TAG_PATTERN.test(v)
          ? v
          : computeKeyedRedactedTag(confirmationSecret, `${k}=${v}`);
        canonicalEntries.push([k, tagged, true]);
      } else {
        canonicalEntries.push([k, REDACTED_VALUE, true]);
      }
    } else if (v.includes('?')) {
      const innerQ = v.indexOf('?');
      const redactedInner = `${v.slice(0, innerQ)}?${redactQueryString(v.slice(innerQ + 1), confirmationSecret)}`;
      canonicalEntries.push([k, redactedInner, false]);
    } else {
      canonicalEntries.push([k, v, false]);
    }
  }
  canonicalEntries.sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv));

  const canonicalQuery =
    canonicalEntries.length > 0
      ? `?${canonicalEntries
          .map(([k, v, isLiteralRedacted]) =>
            isLiteralRedacted
              ? `${new URLSearchParams([[k, '']]).toString()}${v}`
              : new URLSearchParams([[k, v]]).toString(),
          )
          .join('&')}`
      : '';

  // Drop plain anchor fragments (e.g. #frag) for backward compatibility, while binding
  // parameterized SPA hash fragments (e.g. #access_token=... or #/checkout?code=...) with keyed tags.
  const canonicalHash =
    parsed.hash.includes('=') ? redactHashFragment(parsed.hash, confirmationSecret) : '';

  return `${parsed.protocol}//${authority}${parsed.pathname}${canonicalQuery}${canonicalHash}`;
}

export function normalizeSelectorForConfirmation(
  selector: string,
  confirmationSecret?: string,
  extraSecrets?: readonly string[],
): string {
  if (!selector) return selector;
  const keyedKv = makeKeyedKvReplacer(confirmationSecret);
  let out = selector
    .replace(URL_IN_TEXT_PATTERN, (match) => {
      const trailing = match.match(/[,;.]+$/)?.[0] ?? '';
      const core = trailing ? match.slice(0, -trailing.length) : match;
      return `${redactUrlWithKey(core, confirmationSecret)}${trailing}`;
    })
    .replace(
      AUTH_HEADER_SCHEME_PATTERN,
      (_m, prefix: string, val: string) =>
        `${prefix}${replaceKeyedValue(val, 'selector:auth', confirmationSecret)}`,
    )
    .replace(
      BEARER_TOKEN_PATTERN,
      (_m, prefix: string, val: string) =>
        `${prefix}${replaceKeyedValue(val, 'selector:bearer', confirmationSecret)}`,
    )
    .replace(JWT_TOKEN_PATTERN, (match) =>
      replaceKeyedValue(match, 'selector:jwt', confirmationSecret),
    )
    .replace(SECRET_PREFIX_PATTERN, (match) =>
      replaceKeyedValue(match, 'selector:secret-prefix', confirmationSecret),
    )
    .replace(SET_COOKIE_HEADER_PATTERN, keyedKv)
    .replace(COOKIE_KV_PATTERN, keyedKv)
    .replace(
      JSON_DOUBLE_QUOTED_KV_PATTERN,
      (_m, prefix: string, val: string) =>
        `${prefix}"${replaceKeyedValue(val, `selector:${prefix.trim().toLowerCase()}`, confirmationSecret)}"`,
    )
    .replace(
      JSON_SINGLE_QUOTED_KV_PATTERN,
      (_m, prefix: string, val: string) =>
        `${prefix}'${replaceKeyedValue(val, `selector:${prefix.trim().toLowerCase()}`, confirmationSecret)}'`,
    )
    .replace(INLINE_SECRET_KV_PATTERN, keyedKv);

  if (extraSecrets && extraSecrets.length > 0) {
    const uniqueSecrets = [...new Set(extraSecrets.filter((s) => s.length >= 4))].sort(
      (a, b) => b.length - a.length,
    );
    if (uniqueSecrets.length > 0) {
      const extraPattern = new RegExp(
        `\\[REDACTED(?::[0-9a-f]{16})?\\]|${uniqueSecrets.map(escapeRegExp).join('|')}`,
        'g',
      );
      out = out.replace(extraPattern, (match) => {
        if (KEYED_REDACTED_TAG_PATTERN.test(match) || match === REDACTED_VALUE) {
          return match;
        }
        return replaceKeyedValue(match, 'selector:secret', confirmationSecret);
      });
    }
  }
  return out;
}

export class InMemoryConsumedReceiptStore implements ConsumedReceiptStore {
  private readonly consumed = new Map<string, string>();

  has(receiptId: string): boolean {
    return this.consumed.has(receiptId);
  }

  consume(receiptId: string, consumedAt: string = new Date().toISOString()): void {
    if (!this.consumed.has(receiptId)) {
      this.consumed.set(receiptId, consumedAt);
    }
  }
}

interface PersistedReceiptFile {
  readonly schemaVersion: 1;
  readonly consumed: Record<string, string>;
}

/**
 * Crash-safe atomic file-backed store for single-use `humanConfirmationReceipt` IDs.
 * Ensures consumed receipts cannot be replayed across process restarts.
 */
export class FileBackedConsumedReceiptStore implements ConsumedReceiptStore {
  private readonly filePath: string;
  private readonly cache = new Map<string, string>();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.loadSync();
  }

  private loadSync(): void {
    if (!fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return;
    const parsed = JSON.parse(raw) as PersistedReceiptFile;
    if (parsed && parsed.consumed && typeof parsed.consumed === 'object') {
      for (const [id, ts] of Object.entries(parsed.consumed)) {
        if (typeof id === 'string' && typeof ts === 'string') {
          this.cache.set(id, ts);
        }
      }
    }
  }

  private flushAtomicSync(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload: PersistedReceiptFile = {
      schemaVersion: 1,
      consumed: Object.fromEntries(this.cache.entries()),
    };
    const serialized = JSON.stringify(payload, null, 2);
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, this.filePath);
  }

  has(receiptId: string): boolean {
    return this.cache.has(receiptId);
  }

  consume(receiptId: string, consumedAt: string = new Date().toISOString()): void {
    if (this.cache.has(receiptId)) return;
    this.cache.set(receiptId, consumedAt);
    this.flushAtomicSync();
  }
}

function buildReceiptSigningString(
  payload: ReceiptSignablePayload,
  confirmationSecret?: string,
): string {
  const fields = [
    payload.receiptId,
    payload.sessionId,
    payload.action,
    normalizeUrlForConfirmation(payload.targetUrl, confirmationSecret),
    payload.selector !== undefined
      ? normalizeSelectorForConfirmation(payload.selector, confirmationSecret)
      : '',
    payload.approvedBy,
    payload.issuedAt,
    payload.expiresAt,
  ];
  if (payload.inputSha256 !== undefined) {
    fields.push(`inputSha256:${payload.inputSha256}`);
  }
  return fields.join('\n');
}

export function issueHumanConfirmationReceipt(
  secret: string,
  payload: Omit<ReceiptSignablePayload, 'receiptId' | 'issuedAt' | 'expiresAt'> & {
    receiptId?: string;
    issuedAt?: string;
    expiresAt?: string;
    ttlMs?: number;
  },
): HumanConfirmationReceipt {
  if (!secret || secret.length < 16) {
    throw new Error('confirmationSecret must be at least 16 characters long');
  }
  const now = Date.now();
  const ttlMs = payload.ttlMs ?? 5 * 60 * 1000;
  const fullPayload: ReceiptSignablePayload = {
    receiptId: payload.receiptId ?? `rcpt_${crypto.randomUUID().replace(/-/g, '')}`,
    sessionId: payload.sessionId,
    action: payload.action,
    targetUrl: normalizeUrlForConfirmation(payload.targetUrl, secret),
    selector:
      payload.selector !== undefined
        ? normalizeSelectorForConfirmation(payload.selector, secret)
        : undefined,
    ...(payload.inputSha256 !== undefined ? { inputSha256: payload.inputSha256 } : {}),
    approvedBy: payload.approvedBy,
    issuedAt: payload.issuedAt ?? new Date(now).toISOString(),
    expiresAt: payload.expiresAt ?? new Date(now + ttlMs).toISOString(),
  };
  const signature = crypto
    .createHmac('sha256', secret)
    .update(buildReceiptSigningString(fullPayload, secret))
    .digest('hex');

  return {
    ...fullPayload,
    signature,
  };
}

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function extractMappedIpv4FromIpv6(hostname: string): [number, number, number, number] | null {
  const lower = hostname.toLowerCase();
  if (!lower.startsWith('::ffff:')) {
    return null;
  }
  const rest = lower.slice('::ffff:'.length);
  const dotted = parseIpv4Octets(rest);
  if (dotted) {
    return dotted;
  }
  const hexGroups = rest.split(':');
  if (hexGroups.length === 2 && /^[0-9a-f]{1,4}$/.test(hexGroups[0]!) && /^[0-9a-f]{1,4}$/.test(hexGroups[1]!)) {
    const hi = Number.parseInt(hexGroups[0]!, 16);
    const lo = Number.parseInt(hexGroups[1]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

function isLinkLocalOrCloudMetadataIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c, d] = octets;
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 100 && b === 100 && c === 100 && d === 200) {
    return true;
  }
  return false;
}

function isPrivateOrRestrictedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isLocalhostHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  return await dns.lookup(hostname, { all: true });
};

export class BrowserActionGuard {
  private readonly allowLocalhost: boolean;
  private readonly allowedDomains: string[];
  private readonly allowedPrivateIps: Set<string>;
  private readonly confirmationSecret: string;
  private readonly extraKeywords: string[];
  private readonly consumedReceiptStore: ConsumedReceiptStore;
  private readonly dnsLookup: DnsLookupFn;

  constructor(config: BrowserOpsPolicyConfig = {}) {
    this.allowLocalhost = config.allowLocalhost ?? true;
    this.allowedDomains = (config.allowedDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean);
    this.allowedPrivateIps = new Set(
      (config.allowedPrivateIps ?? []).map((ip) => ip.trim().toLowerCase()).filter(Boolean),
    );
    this.confirmationSecret =
      config.confirmationSecret ?? crypto.randomBytes(32).toString('hex');
    this.extraKeywords = (config.extraIrreversibleKeywords ?? []).map((k) => k.trim()).filter(Boolean);
    this.consumedReceiptStore =
      config.consumedReceiptStore ?? new InMemoryConsumedReceiptStore();
    this.dnsLookup = config.dnsLookup ?? defaultDnsLookup;
  }

  private evaluateResolvedIpAddress(hostname: string, address: string): string | null {
    const normalizedIp = address.trim().toLowerCase();
    const ipv4 = parseIpv4Octets(normalizedIp) ?? extractMappedIpv4FromIpv6(normalizedIp);
    if (ipv4) {
      if (isLinkLocalOrCloudMetadataIpv4(ipv4)) {
        return `DNS rebinding blocked: "${hostname}" resolved to link-local/metadata IP "${address}"`;
      }
      if (isPrivateOrRestrictedIpv4(ipv4)) {
        if (ipv4[0] === 127) {
          return `DNS rebinding blocked: external domain "${hostname}" resolved to loopback IP "${address}"`;
        }
        if (!this.allowedPrivateIps.has(normalizedIp)) {
          return `DNS rebinding blocked: "${hostname}" resolved to private/restricted IP "${address}"`;
        }
      }
      return null;
    }

    if (normalizedIp.includes(':')) {
      if (
        normalizedIp === '::1' ||
        normalizedIp === '::' ||
        normalizedIp.startsWith('fe8') ||
        normalizedIp.startsWith('fe9') ||
        normalizedIp.startsWith('fea') ||
        normalizedIp.startsWith('feb') ||
        normalizedIp.startsWith('fc') ||
        normalizedIp.startsWith('fd')
      ) {
        return `DNS rebinding blocked: "${hostname}" resolved to loopback/private/link-local IPv6 "${address}"`;
      }
    }

    return null;
  }

  /**
   * Full URL policy validation including live `dns.lookup(..., { all: true })`
   * anti-DNS-rebinding verification for non-IP-literal allowlisted domains.
   */
  async validateUrlWithDns(rawUrl: string): Promise<UrlPolicyDecision> {
    const staticDecision = this.validateUrl(rawUrl);
    if (!staticDecision.allowed || !staticDecision.hostname) {
      return staticDecision;
    }

    const hostname = staticDecision.hostname;
    // Skip DNS lookup for literal localhost / IPv4 / IPv6 addresses already checked statically
    if (
      staticDecision.isLocalhost ||
      parseIpv4Octets(hostname) !== null ||
      hostname.includes(':')
    ) {
      return staticDecision;
    }

    let records: readonly { address: string; family: number }[];
    try {
      records = await this.dnsLookup(hostname);
    } catch (err) {
      return {
        allowed: false,
        normalizedUrl: staticDecision.normalizedUrl,
        hostname,
        isLocalhost: false,
        reason: `DNS resolution failed for "${hostname}" (fail-closed): ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }

    if (!Array.isArray(records) || records.length === 0) {
      return {
        allowed: false,
        normalizedUrl: staticDecision.normalizedUrl,
        hostname,
        isLocalhost: false,
        reason: `DNS lookup returned zero addresses for "${hostname}" (fail-closed)`,
      };
    }

    for (const rec of records) {
      const violation = this.evaluateResolvedIpAddress(hostname, rec.address);
      if (violation) {
        return {
          allowed: false,
          normalizedUrl: staticDecision.normalizedUrl,
          hostname,
          isLocalhost: false,
          reason: violation,
        };
      }
    }

    return staticDecision;
  }

  validateUrl(rawUrl: string): UrlPolicyDecision {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      return {
        allowed: false,
        normalizedUrl: null,
        hostname: null,
        isLocalhost: false,
        reason: 'URL must not be empty',
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        allowed: false,
        normalizedUrl: null,
        hostname: null,
        isLocalhost: false,
        reason: `Malformed URL: ${trimmed}`,
      };
    }

    const protocol = parsed.protocol.toLowerCase();
    if (!ALLOWED_PROTOCOLS.has(protocol)) {
      return {
        allowed: false,
        normalizedUrl: parsed.toString(),
        hostname: null,
        isLocalhost: false,
        reason: `Protocol "${protocol}" is forbidden by browser URL policy`,
      };
    }

    const rawHost = parsed.hostname.toLowerCase();
    const hostname = rawHost.startsWith('[') && rawHost.endsWith(']')
      ? rawHost.slice(1, -1).replace(/\.$/, '')
      : rawHost.replace(/\.$/, '');

    if (!hostname) {
      return {
        allowed: false,
        normalizedUrl: parsed.toString(),
        hostname: null,
        isLocalhost: false,
        reason: 'URL hostname is empty',
      };
    }

    if (ALWAYS_BLOCKED_METADATA_HOSTS.has(hostname)) {
      return {
        allowed: false,
        normalizedUrl: parsed.toString(),
        hostname,
        isLocalhost: false,
        reason: `Cloud metadata host "${hostname}" is unconditionally blocked`,
      };
    }

    const ipv4 = parseIpv4Octets(hostname) ?? extractMappedIpv4FromIpv6(hostname);
    if (ipv4) {
      if (isLinkLocalOrCloudMetadataIpv4(ipv4)) {
        return {
          allowed: false,
          normalizedUrl: parsed.toString(),
          hostname,
          isLocalhost: false,
          reason: `Link-local / cloud metadata address "${hostname}" is unconditionally blocked`,
        };
      }

      if (hostname === '127.0.0.1') {
        if (this.allowLocalhost) {
          return {
            allowed: true,
            normalizedUrl: parsed.toString(),
            hostname,
            isLocalhost: true,
            reason: 'Allowed localhost loopback endpoint',
          };
        }
        return {
          allowed: false,
          normalizedUrl: parsed.toString(),
          hostname,
          isLocalhost: true,
          reason: 'Localhost access is disabled by policy',
        };
      }

      if (isPrivateOrRestrictedIpv4(ipv4)) {
        if (this.allowedPrivateIps.has(hostname)) {
          return {
            allowed: true,
            normalizedUrl: parsed.toString(),
            hostname,
            isLocalhost: false,
            reason: 'Explicitly allowlisted private IP address',
          };
        }
        return {
          allowed: false,
          normalizedUrl: parsed.toString(),
          hostname,
          isLocalhost: false,
          reason: `Private or restricted IP range "${hostname}" is blocked by default`,
        };
      }

      if (this.matchesAllowedDomain(hostname)) {
        return {
          allowed: true,
          normalizedUrl: parsed.toString(),
          hostname,
          isLocalhost: false,
          reason: 'Explicitly allowlisted public IP address',
        };
      }

      return {
        allowed: false,
        normalizedUrl: parsed.toString(),
        hostname,
        isLocalhost: false,
        reason: `Host "${hostname}" is not in allowedDomains`,
      };
    }

    // IPv6 checks
    if (hostname.includes(':')) {
      if (hostname === '::1') {
        if (this.allowLocalhost) {
          return {
            allowed: true,
            normalizedUrl: parsed.toString(),
            hostname,
            isLocalhost: true,
            reason: 'Allowed IPv6 loopback endpoint',
          };
        }
        return {
          allowed: false,
          normalizedUrl: parsed.toString(),
          hostname,
          isLocalhost: true,
          reason: 'Localhost access is disabled by policy',
        };
      }

      const lowerV6 = hostname.toLowerCase();
      if (
        lowerV6 === '::' ||
        lowerV6.startsWith('fe8') ||
        lowerV6.startsWith('fe9') ||
        lowerV6.startsWith('fea') ||
        lowerV6.startsWith('feb') ||
        lowerV6.startsWith('fc') ||
        lowerV6.startsWith('fd')
      ) {
        return {
          allowed: false,
          normalizedUrl: parsed.toString(),
          hostname,
          isLocalhost: false,
          reason: `Private or link-local IPv6 address "${hostname}" is blocked`,
        };
      }
    }

    if (hostname === 'localhost') {
      if (this.allowLocalhost) {
        return {
          allowed: true,
          normalizedUrl: parsed.toString(),
          hostname,
          isLocalhost: true,
          reason: 'Allowed localhost endpoint',
        };
      }
      return {
        allowed: false,
        normalizedUrl: parsed.toString(),
        hostname,
        isLocalhost: true,
        reason: 'Localhost access is disabled by policy',
      };
    }

    if (this.matchesAllowedDomain(hostname)) {
      return {
        allowed: true,
        normalizedUrl: parsed.toString(),
        hostname,
        isLocalhost: false,
        reason: `Host "${hostname}" matched allowedDomains`,
      };
    }

    return {
      allowed: false,
      normalizedUrl: parsed.toString(),
      hostname,
      isLocalhost: false,
      reason: `External domain "${hostname}" is not in allowedDomains`,
    };
  }

  private matchesAllowedDomain(hostname: string): boolean {
    for (const rule of this.allowedDomains) {
      if (rule.startsWith('.')) {
        const bare = rule.slice(1);
        if (hostname === bare || hostname.endsWith(rule)) {
          return true;
        }
      } else if (hostname === rule) {
        return true;
      }
    }
    return false;
  }

  isExternalDomainUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      const rawHost = parsed.hostname.toLowerCase();
      const hostname = rawHost.startsWith('[') && rawHost.endsWith(']')
        ? rawHost.slice(1, -1).replace(/\.$/, '')
        : rawHost.replace(/\.$/, '');
      return !isLocalhostHostname(hostname);
    } catch {
      return true;
    }
  }

  detectIrreversibleSignals(params: {
    targetUrl: string;
    selector: string;
    element: ElementSemantics;
    requireHumanConfirm?: boolean;
    risk?: ActionRiskLevel;
  }): string[] {
    const signals: string[] = [];

    if (params.requireHumanConfirm) {
      signals.push('explicit:requireHumanConfirm');
    }
    if (params.risk === 'irreversible') {
      signals.push('explicit:risk=irreversible');
    }

    const isExternal = this.isExternalDomainUrl(params.targetUrl);
    if (!isExternal) {
      return signals;
    }

    const tag = params.element.tagName.toLowerCase();
    const elType = params.element.type?.toLowerCase() ?? null;
    if (tag === 'button' && (elType === 'submit' || (elType === null && params.element.inForm))) {
      signals.push('external_domain:form_submit_button');
    } else if (tag === 'input' && elType === 'submit') {
      signals.push('external_domain:input_submit');
    } else if (/type\s*=\s*['"]?submit['"]?/i.test(params.selector)) {
      signals.push('external_domain:selector_submit');
    }

    const semanticCorpus = [
      params.element.accessibleName,
      params.element.textSnippet,
      params.selector,
    ]
      .filter(Boolean)
      .join(' ');

    for (const zh of IRREVERSIBLE_ZH_KEYWORDS) {
      if (semanticCorpus.includes(zh)) {
        signals.push(`external_domain:keyword:${zh}`);
      }
    }

    for (const en of IRREVERSIBLE_EN_KEYWORDS) {
      const pattern = new RegExp(`\\b${escapeRegExp(en)}\\b`, 'i');
      if (pattern.test(semanticCorpus)) {
        signals.push(`external_domain:keyword:${en}`);
      }
    }

    for (const extra of this.extraKeywords) {
      if (semanticCorpus.toLowerCase().includes(extra.toLowerCase())) {
        signals.push(`external_domain:extra_keyword:${extra}`);
      }
    }

    return signals;
  }

  evaluateAction(params: {
    sessionId: string;
    action: 'openUrl' | 'click' | 'fill' | 'type';
    targetUrl: string;
    selector: string;
    element: ElementSemantics;
    inputValue?: string;
    requireHumanConfirm?: boolean;
    risk?: ActionRiskLevel;
    humanConfirmationReceipt?: HumanConfirmationReceipt;
    extraSecrets?: readonly string[];
  }): ActionGuardEvaluation {
    const signals = this.detectIrreversibleSignals({
      targetUrl: params.targetUrl,
      selector: params.selector,
      element: params.element,
      requireHumanConfirm: params.requireHumanConfirm,
      risk: params.risk,
    });

    if (signals.length === 0) {
      return {
        decision: 'allow',
        reason: 'Action permitted without human confirmation',
        matchedSignals: [],
        confirmedByReceiptId: null,
      };
    }

    if (!params.humanConfirmationReceipt) {
      return {
        decision: 'needs_human_confirmation',
        reason: `Irreversible or externally consequential action requires server-signed humanConfirmationReceipt (${signals.join(', ')})`,
        matchedSignals: signals,
        confirmedByReceiptId: null,
      };
    }

    const expectedInputSha256 =
      (params.action === 'fill' || params.action === 'type') &&
      params.inputValue !== undefined
        ? computeInputValueSha256(params.inputValue)
        : undefined;

    const verification = this.verifyAndConsumeReceipt(params.humanConfirmationReceipt, {
      sessionId: params.sessionId,
      action: params.action,
      targetUrl: params.targetUrl,
      selector: params.selector,
      inputSha256: expectedInputSha256,
      extraSecrets: params.extraSecrets,
    });

    if (!verification.valid) {
      return {
        decision: 'invalid_receipt',
        reason: verification.reason,
        matchedSignals: signals,
        confirmedByReceiptId: null,
      };
    }

    return {
      decision: 'allow',
      reason: 'Action authorized by valid humanConfirmationReceipt',
      matchedSignals: signals,
      confirmedByReceiptId: params.humanConfirmationReceipt.receiptId,
    };
  }

  formatConfirmationTargetUrl(rawUrl: string): string {
    return normalizeUrlForConfirmation(rawUrl, this.confirmationSecret);
  }

  formatConfirmationSelector(selector: string, extraSecrets?: readonly string[]): string {
    return normalizeSelectorForConfirmation(selector, this.confirmationSecret, extraSecrets);
  }

  verifyAndConsumeReceipt(
    receipt: HumanConfirmationReceipt,
    expected: {
      sessionId: string;
      action: 'openUrl' | 'click' | 'fill' | 'type';
      targetUrl: string;
      selector?: string;
      inputSha256?: string;
      extraSecrets?: readonly string[];
    },
  ): { valid: boolean; reason: string } {
    const parsed = HumanConfirmationReceiptSchema.safeParse(receipt);
    if (!parsed.success) {
      return { valid: false, reason: 'humanConfirmationReceipt failed schema validation' };
    }

    if (this.consumedReceiptStore.has(receipt.receiptId)) {
      return { valid: false, reason: 'humanConfirmationReceipt has already been consumed' };
    }

    if (receipt.sessionId !== expected.sessionId) {
      return { valid: false, reason: 'humanConfirmationReceipt sessionId mismatch' };
    }

    if (receipt.action !== expected.action) {
      return { valid: false, reason: 'humanConfirmationReceipt action mismatch' };
    }

    const expectedUrl = normalizeUrlForConfirmation(expected.targetUrl, this.confirmationSecret);
    const receiptUrl = normalizeUrlForConfirmation(receipt.targetUrl, this.confirmationSecret);
    if (receiptUrl !== expectedUrl) {
      return { valid: false, reason: 'humanConfirmationReceipt targetUrl mismatch' };
    }

    const expectedSelector =
      expected.selector !== undefined
        ? normalizeSelectorForConfirmation(
            expected.selector,
            this.confirmationSecret,
            expected.extraSecrets,
          )
        : '';
    const receiptSelector =
      receipt.selector !== undefined
        ? normalizeSelectorForConfirmation(
            receipt.selector,
            this.confirmationSecret,
            expected.extraSecrets,
          )
        : '';
    if (receiptSelector !== expectedSelector) {
      return { valid: false, reason: 'humanConfirmationReceipt selector mismatch' };
    }

    if (
      expected.inputSha256 !== undefined &&
      receipt.inputSha256 !== expected.inputSha256
    ) {
      return {
        valid: false,
        reason: 'humanConfirmationReceipt inputSha256 mismatch (input value differs from confirmed payload)',
      };
    }

    const nowMs = Date.now();
    const issuedMs = Date.parse(receipt.issuedAt);
    const expiresMs = Date.parse(receipt.expiresAt);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
      return { valid: false, reason: 'humanConfirmationReceipt timestamp window is invalid' };
    }
    if (nowMs > expiresMs) {
      return { valid: false, reason: 'humanConfirmationReceipt is expired' };
    }

    const expectedSignature = crypto
      .createHmac('sha256', this.confirmationSecret)
      .update(
        buildReceiptSigningString(
          {
            receiptId: receipt.receiptId,
            sessionId: receipt.sessionId,
            action: receipt.action,
            targetUrl: receipt.targetUrl,
            selector: receipt.selector,
            ...(receipt.inputSha256 !== undefined
              ? { inputSha256: receipt.inputSha256 }
              : {}),
            approvedBy: receipt.approvedBy,
            issuedAt: receipt.issuedAt,
            expiresAt: receipt.expiresAt,
          },
          this.confirmationSecret,
        ),
      )
      .digest('hex');

    const actualBuf = Buffer.from(receipt.signature, 'hex');
    const expectedBuf = Buffer.from(expectedSignature, 'hex');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return { valid: false, reason: 'humanConfirmationReceipt HMAC signature verification failed' };
    }

    this.consumedReceiptStore.consume(receipt.receiptId);
    return { valid: true, reason: 'ok' };
  }

  isSensitiveAttributeName(attrName: string): boolean {
    return isSensitiveAttributeName(attrName);
  }

  isSensitiveFieldDescriptor(desc: SensitiveFieldDescriptor): boolean {
    return isSensitiveFieldDescriptor(desc);
  }

  redactSensitiveUrl(rawUrl: string): string {
    return redactSensitiveUrl(rawUrl);
  }

  redactSensitiveText(text: string, extraSecrets?: readonly string[]): string {
    return redactSensitiveText(text, extraSecrets);
  }

  isSensitiveInput(params: {
    selector: string;
    element?: Partial<ElementSemantics>;
    explicitSensitive?: boolean;
  }): boolean {
    if (params.explicitSensitive || params.element?.isSensitiveInput) {
      return true;
    }
    return isSensitiveFieldDescriptor({
      tagName: params.element?.tagName,
      type: params.element?.type,
      ariaLabel: params.element?.accessibleName,
      selector: params.selector,
    });
  }

  redactValue(value: string, isSensitive: boolean): { value: string; redacted: boolean } {
    if (isSensitive) {
      return { value: REDACTED_VALUE, redacted: true };
    }
    return { value, redacted: false };
  }

  scrubSensitiveText(text: string, secretValues: string[]): string {
    let out = text;
    for (const secret of secretValues) {
      if (secret && secret.length >= 2) {
        out = out.split(secret).join(REDACTED_VALUE);
      }
    }
    return out;
  }

  detectCaptcha(probe: CaptchaPageProbeInput): CaptchaDetectionResult {
    const indicators: string[] = [];

    for (const domSel of probe.matchedDomSelectors) {
      indicators.push(`dom:${domSel}`);
    }

    for (const src of probe.iframeSrcs) {
      const lower = src.toLowerCase();
      if (
        lower.includes('recaptcha') ||
        lower.includes('hcaptcha') ||
        lower.includes('challenges.cloudflare.com') ||
        lower.includes('turnstile') ||
        lower.includes('geetest') ||
        lower.includes('tcaptcha') ||
        lower.includes('captcha')
      ) {
        indicators.push(`iframe:${redactSensitiveUrl(src).slice(0, 120)}`);
      }
    }

    const textCorpus = `${probe.title}\n${probe.bodyTextSnippet}`;
    const textPatterns: Array<[string, RegExp]> = [
      ['text:verify_human_en', /verify you are human|i am not a robot|human verification|security check.*captcha/i],
      ['text:cloudflare_challenge', /just a moment\.\.\.|checking your browser before accessing/i],
      ['text:captcha_zh', /请完成安全验证|人机验证|点击进行验证|滑动拼图完成验证|拖动滑块完成拼图|安全校验/],
    ];

    for (const [label, pattern] of textPatterns) {
      if (pattern.test(textCorpus)) {
        indicators.push(label);
      }
    }

    return {
      detected: indicators.length > 0,
      indicators,
    };
  }
}
