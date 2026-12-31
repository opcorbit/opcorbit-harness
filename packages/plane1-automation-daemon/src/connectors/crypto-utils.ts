import crypto from 'node:crypto';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const WECOM_KEY_RE = /^[A-Za-z0-9+/]{43}$/;
const assertOwnKeysSafe = (o: object): void => { for (const k of Object.getOwnPropertyNames(o)) if (FORBIDDEN_KEYS.has(k)) throw new Error(`Forbidden key: ${k}`); };

export const sha256Hex = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
export const parseInboundTimestampMs = (raw: string): number | null => typeof raw !== 'string' ? null : /^\d{10}$/.test(raw) ? Number(raw) * 1000 : /^\d{13}$/.test(raw) ? Number(raw) : null;
export function timingSafeEqualFixedHex(expectedHex: string, actualHex: string, len: 40 | 64): boolean {
  const re = len === 40 ? /^[0-9a-f]{40}$/i : len === 64 ? /^[0-9a-f]{64}$/i : null;
  return Boolean(re && typeof expectedHex === 'string' && typeof actualHex === 'string' && re.test(expectedHex) && re.test(actualHex) && crypto.timingSafeEqual(Buffer.from(expectedHex.toLowerCase(), 'hex'), Buffer.from(actualHex.toLowerCase(), 'hex')));
}
export function timingSafeEqualUtf8(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8'), bufB = Buffer.from(b, 'utf8');
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(bufA).digest(), crypto.createHash('sha256').update(bufB).digest()) && bufA.length === bufB.length;
}
export function assertSafeObject(val: unknown, seen: WeakSet<object> = new WeakSet()): void {
  if (val === null || typeof val !== 'object' || seen.has(val)) return;
  seen.add(val); assertOwnKeysSafe(val);
  for (const child of Array.isArray(val) ? val : Object.values(val as Record<string, unknown>)) assertSafeObject(child, seen);
}
export const safeJsonParse = (raw: string): unknown => { const parsed: unknown = JSON.parse(raw); assertSafeObject(parsed); return parsed; };
export function canonicalizeJsonValue(val: unknown, stack: WeakSet<object> = new WeakSet()): string {
  if (val === null) return 'null';
  if (typeof val === 'boolean' || typeof val === 'string') return JSON.stringify(val);
  if (typeof val === 'number') { if (!Number.isFinite(val)) throw new Error('Non-finite number'); return Object.is(val, -0) ? '0' : JSON.stringify(val); }
  if (typeof val !== 'object' || stack.has(val)) throw new Error('Unsupported or cyclic value');
  assertOwnKeysSafe(val); stack.add(val);
  try {
    if (Array.isArray(val)) return `[${val.map((x) => canonicalizeJsonValue(x, stack)).join(',')}]`;
    const rec = val as Record<string, unknown>;
    return `{${Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((k) => `${JSON.stringify(k)}:${canonicalizeJsonValue(rec[k], stack)}`).join(',')}}`;
  } finally { stack.delete(val); }
}
export function deepCloneAndFreeze<T>(val: T, stack: WeakSet<object> = new WeakSet()): T {
  if (val === null || typeof val !== 'object') return val;
  if (stack.has(val)) throw new Error('Cyclic object');
  assertOwnKeysSafe(val); stack.add(val);
  try {
    if (Array.isArray(val)) return Object.freeze(val.map((x) => deepCloneAndFreeze(x, stack))) as unknown as T;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>)) out[k] = deepCloneAndFreeze((val as Record<string, unknown>)[k], stack);
    return Object.freeze(out) as T;
  } finally { stack.delete(val); }
}
function decodeStrictCipherBase64(b64: string): Buffer {
  if (typeof b64 !== 'string' || !b64 || !B64_RE.test(b64)) throw new Error('Invalid base64');
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64') !== b64 || buf.length < 32 || buf.length % 16 !== 0) throw new Error('Invalid cipher length');
  return buf;
}
export function decryptFeishuAes256Cbc(encryptKey: string, base64Cipher: string): string {
  if (!encryptKey) throw new Error('Missing encryptKey');
  const buf = decodeStrictCipherBase64(base64Cipher), key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
  const d = crypto.createDecipheriv('aes-256-cbc', key, buf.subarray(0, 16));
  return UTF8_DECODER.decode(Buffer.concat([d.update(buf.subarray(16)), d.final()]));
}
export function decryptWeComAes256Cbc(encodingAesKey: string, receiveId: string, base64Cipher: string): string {
  if (typeof encodingAesKey !== 'string' || !WECOM_KEY_RE.test(encodingAesKey)) throw new Error('Invalid encodingAesKey');
  const aesKey = Buffer.from(`${encodingAesKey}=`, 'base64'), buf = decodeStrictCipherBase64(base64Cipher);
  if (aesKey.length !== 32) throw new Error('Invalid AES key');
  const d = crypto.createDecipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16)); d.setAutoPadding(false);
  const plain = Buffer.concat([d.update(buf), d.final()]), pad = plain[plain.length - 1] ?? 0;
  if (pad < 1 || pad > 32 || pad > plain.length) throw new Error('Invalid PKCS#7 padding');
  let diff = 0; for (let i = plain.length - pad; i < plain.length; i++) diff |= (plain[i] ?? 0) ^ pad;
  if (diff !== 0) throw new Error('Invalid PKCS#7 padding');
  const body = plain.subarray(0, plain.length - pad); if (body.length < 20) throw new Error('WeCom payload too short');
  const msgLen = body.readUInt32BE(16);
  if (20 + msgLen > body.length || !timingSafeEqualUtf8(receiveId, UTF8_DECODER.decode(body.subarray(20 + msgLen)))) throw new Error('WeCom frame invalid');
  return UTF8_DECODER.decode(body.subarray(20, 20 + msgLen));
}
export function extractXmlTag(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(xml); if (!m || m[1] === undefined) return null;
  const cd = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(m[1]);
  return cd ? (cd[1] !== undefined && !cd[1].includes(']]>') ? cd[1] : null) : m[1].includes('<') || m[1].includes('>') ? null : m[1].trim();
}
export function extractWeComEncryptField(rawBody: string): string | null {
  const s = typeof rawBody === 'string' ? rawBody.trim() : ''; if (!s) return null;
  if (s.startsWith('{')) { try { const o = safeJsonParse(s), e = o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>).encrypt : null; return typeof e === 'string' && e.trim() ? e.trim() : null; } catch { return null; } }
  return (s.match(/<Encrypt\b/gi) ?? []).length === 1 && (s.match(/<\/Encrypt>/gi) ?? []).length === 1 ? (extractXmlTag(s, 'Encrypt')?.trim() || null) : null;
}
