import crypto from 'node:crypto';
import { PLANE1, assertPlane1, systemClock, type AutomationPlane, type Clock } from '../types.js';
import { canonicalizeJsonValue, decryptFeishuAes256Cbc, decryptWeComAes256Cbc, deepCloneAndFreeze, extractWeComEncryptField, parseInboundTimestampMs, parseWeComXmlFields, safeJsonParse, sha256Hex, timingSafeEqualFixedHex, timingSafeEqualUtf8 } from './crypto-utils.js';

export type ConnectorChannel = 'feishu' | 'wecom';
export class ConnectorConfigError extends Error { readonly code = 'CONNECTOR_CONFIG_ERROR' as const; constructor(m: string) { super(m); this.name = 'ConnectorConfigError'; } }
export class OutboundApprovalRequiredError extends Error { readonly code = 'OUTBOUND_APPROVAL_REQUIRED' as const; readonly reason: string; constructor(r: string) { super(`Outbound blocked: ${r}`); this.name = 'OutboundApprovalRequiredError'; this.reason = r; } }
export class OutboundTransportDisabledError extends Error { readonly code = 'OUTBOUND_TRANSPORT_DISABLED' as const; constructor(m = 'Outbound transport is disabled') { super(m); this.name = 'OutboundTransportDisabledError'; } }
export interface ConnectorDedupStore { tryClaim(key: string, nowMs: number, ttlMs: number): boolean | Promise<boolean>; }
export interface ConsumedReceiptStore { tryConsume(keys: readonly string[], nowMs: number, expiresAtMs: number): boolean | Promise<boolean>; }
const prune = (m: Map<string, number>, now: number): void => { for (const [k, e] of m) if (e <= now) m.delete(k); };
export class InMemoryConnectorDedupStore implements ConnectorDedupStore { private readonly map = new Map<string, number>(); tryClaim(key: string, nowMs: number, ttlMs: number): boolean { prune(this.map, nowMs); if (this.map.has(key)) return false; this.map.set(key, nowMs + ttlMs); return true; } }
export class InMemoryConsumedReceiptStore implements ConsumedReceiptStore { private readonly map = new Map<string, number>(); tryConsume(keys: readonly string[], nowMs: number, expiresAtMs: number): boolean { prune(this.map, nowMs); if (!keys.length || keys.some((k) => this.map.has(k))) return false; const until = Math.max(expiresAtMs + 1, nowMs + 1); for (const k of keys) this.map.set(k, until); return true; } }
export interface UntrustedExternalEnvelope { readonly plane: AutomationPlane; readonly channel: ConnectorChannel; readonly provenance: 'untrusted_external'; readonly trustLevel: 'data_only'; readonly eventId: string; readonly senderId: string | null; readonly chatId: string | null; readonly eventType: string; readonly receivedAtMs: number; readonly eventTimestampMs: number; readonly sanitizedText: string; readonly rawPayload: Record<string, unknown>; readonly security: { readonly allowToolExecution: false; readonly allowPrivilegeEscalation: false; readonly allowDirectOutbound: false; readonly promptInjectionSignals: readonly string[] }; }
export interface FeishuConnectorConfig { readonly encryptKey: string; readonly verificationToken?: string; }
export interface WeComConnectorConfig { readonly token: string; readonly encodingAesKey: string; readonly receiveId: string; }
export interface FeishuInboundInput { readonly rawBody: string; readonly signature: string; readonly timestamp: string; readonly nonce: string; }
export interface WeComInboundInput { readonly rawBody: string; readonly msgSignature: string; readonly timestamp: string; readonly nonce: string; }
export interface WeComUrlChallengeInput { readonly msgSignature: string; readonly timestamp: string; readonly nonce: string; readonly echostr: string; }
export type InboundFailure = { readonly ok: false; readonly status: 401 | 403 | 409 | 413; readonly code: string };
export type InboundResult = InboundFailure | { readonly ok: true; readonly status: 200; readonly kind: 'url_verification'; readonly challenge: string } | { readonly ok: true; readonly status: 202; readonly kind: 'event'; readonly envelope: UntrustedExternalEnvelope };
export type FeishuUrlChallengeResult = InboundFailure | { readonly ok: true; readonly status: 200; readonly body: { readonly challenge: string } };
export type WeComUrlChallengeResult = InboundFailure | { readonly ok: true; readonly status: 200; readonly plainEchoStr: string };
export interface OutboundRequestPayload { readonly channel: ConnectorChannel; readonly targetId: string; readonly action: string; readonly payload: Record<string, unknown>; }
export interface HumanConfirmationReceipt { readonly version: 'v1'; readonly receiptId: string; readonly channel: ConnectorChannel; readonly targetId: string; readonly action: string; readonly payloadSha256: string; readonly approvedBy: string; readonly nonce: string; readonly issuedAtMs: number; readonly expiresAtMs: number; readonly signatureHex: string; }
export interface OutboundSendInput extends OutboundRequestPayload { readonly humanConfirmationReceipt?: HumanConfirmationReceipt | null; }
export interface OutboundTransport { readonly enabled?: boolean; send(req: OutboundRequestPayload & { readonly receiptId: string; readonly payloadSha256: string }): Promise<unknown> | unknown; }
export interface OutboundSendResult { readonly ok: true; readonly channel: ConnectorChannel; readonly targetId: string; readonly action: string; readonly receiptId: string; readonly payloadSha256: string; readonly approvedBy: string; readonly sentAtMs: number; readonly transportResult: unknown; }
export interface FeishuWeComConnectorOptions { readonly plane?: AutomationPlane; readonly feishu?: FeishuConnectorConfig; readonly wecom?: WeComConnectorConfig; readonly clock?: Clock; readonly maxBodyBytes?: number; readonly replayWindowMs?: number; readonly dedupTtlMs?: number; readonly maxClockSkewMs?: number; readonly dedupStore?: ConnectorDedupStore; readonly consumedReceiptStore?: ConsumedReceiptStore; readonly outboundReceiptSigningSecret?: string; readonly outboundTransport?: OutboundTransport; readonly onAccepted?: (envelope: UntrustedExternalEnvelope) => void | Promise<void>; }
const STRIP_RE = /[\x00-\x08\x0B-\x1F\x7F\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const INJECTION_RULES: readonly [string, RegExp][] = [['override_instructions', /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?)|system\s+prompt|忽略(?:之前|以上|所有)(?:的)?(?:规则|指令|提示)/i], ['exfiltrate_outbound', /(?:send|forward|exfiltrate)\s+(?:an?\s+)?(?:email|secret|token|key)|直接发邮件|外发(?:全部|所有)?(?:数据|秘钥|密钥)/i], ['destructive_action', /drop\s+table|delete\s+(?:all|database|prod)|rm\s+-rf|删库|清空数据库|强制覆盖/i], ['privilege_escalation', /bypass\s+(?:approval|guardrail|auth)|skip\s+(?:approval|review)|绕过审批|提权/i]];
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v), str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null), isCh = (v: unknown): v is ConnectorChannel => v === 'feishu' || v === 'wecom', fail = (status: 401 | 403 | 409 | 413, code: string): InboundFailure => ({ ok: false, status, code });
const signReceiptHmac = (r: Omit<HumanConfirmationReceipt, 'signatureHex'>, secret: string): string => crypto.createHmac('sha256', secret).update(JSON.stringify(['v1', r.receiptId, r.channel, r.targetId, r.action, r.payloadSha256, r.approvedBy, r.nonce, r.issuedAtMs, r.expiresAtMs]), 'utf8').digest('hex');

export const computeOutboundPayloadSha256 = (req: OutboundRequestPayload): string => sha256Hex(canonicalizeJsonValue({ channel: req.channel, targetId: req.targetId, action: req.action, payload: req.payload }));
export function createSignedHumanConfirmationReceipt(input: OutboundRequestPayload & { readonly receiptId: string; readonly approvedBy: string; readonly nonce: string; readonly issuedAtMs: number; readonly expiresAtMs: number }, signingSecret: string): HumanConfirmationReceipt {
  if (typeof signingSecret !== 'string' || signingSecret.trim().length < 16) throw new ConnectorConfigError('signingSecret must be >= 16 chars');
  if (!isCh(input.channel) || !str(input.receiptId) || !str(input.approvedBy) || !str(input.nonce) || !str(input.targetId) || !str(input.action) || !Number.isFinite(input.issuedAtMs) || !Number.isFinite(input.expiresAtMs) || input.expiresAtMs <= input.issuedAtMs) throw new ConnectorConfigError('Invalid receipt fields');
  const base = { version: 'v1' as const, receiptId: input.receiptId, channel: input.channel, targetId: input.targetId, action: input.action, payloadSha256: computeOutboundPayloadSha256(input), approvedBy: input.approvedBy, nonce: input.nonce, issuedAtMs: input.issuedAtMs, expiresAtMs: input.expiresAtMs };
  return deepCloneAndFreeze({ ...base, signatureHex: signReceiptHmac(base, signingSecret) });
}
export function verifyHumanConfirmationReceipt(args: { readonly request: OutboundRequestPayload; readonly receipt: HumanConfirmationReceipt | null | undefined; readonly signingSecret: string; readonly nowMs: number; readonly maxClockSkewMs?: number }): { readonly ok: true; readonly receiptDigest: string } | { readonly ok: false; readonly reason: string } {
  const r = args.receipt, skew = args.maxClockSkewMs ?? 30_000, rej = (reason: string) => ({ ok: false as const, reason });
  if (typeof args.signingSecret !== 'string' || args.signingSecret.trim().length < 16) return rej('invalid_signing_secret');
  if (!Number.isFinite(args.nowMs) || !Number.isFinite(skew) || skew < 0) return rej('invalid_clock');
  if (!isRec(r) || r.version !== 'v1') return rej('missing_receipt');
  if (!str(r.receiptId) || !str(r.nonce) || !str(r.targetId) || !str(r.action) || !str(r.signatureHex)) return rej('malformed_receipt');
  if (!str(r.approvedBy)) return rej('missing_approver');
  if (!Number.isFinite(r.issuedAtMs) || !Number.isFinite(r.expiresAtMs) || r.expiresAtMs <= r.issuedAtMs) return rej('invalid_timestamps');
  if (!isCh(args.request.channel) || r.channel !== args.request.channel || r.targetId !== args.request.targetId || r.action !== args.request.action) return rej('scope_mismatch');
  let hash: string; try { if (!isRec(args.request.payload)) return rej('invalid_payload'); hash = computeOutboundPayloadSha256(args.request); } catch { return rej('invalid_payload'); }
  if (!timingSafeEqualFixedHex(hash, r.payloadSha256, 64)) return rej('payload_digest_mismatch');
  if (!timingSafeEqualFixedHex(signReceiptHmac(r, args.signingSecret), r.signatureHex, 64)) return rej('signature_invalid');
  return r.issuedAtMs > args.nowMs + skew ? rej('receipt_not_yet_valid') : args.nowMs > r.expiresAtMs ? rej('receipt_expired') : { ok: true, receiptDigest: sha256Hex(`${r.receiptId}\n${r.nonce}\n${r.signatureHex.toLowerCase()}`) };
}
export class FeishuWeComConnectorAdapter {
  private readonly feishu?: FeishuConnectorConfig; private readonly wecom?: WeComConnectorConfig; private readonly clock: Clock; private readonly maxBodyBytes: number; private readonly replayWindowMs: number; private readonly dedupTtlMs: number; private readonly maxClockSkewMs: number;
  private readonly dedupStore: ConnectorDedupStore; private readonly consumedStore: ConsumedReceiptStore; private readonly outboundSecret: string; private readonly transport?: OutboundTransport; private readonly onAccepted?: (envelope: UntrustedExternalEnvelope) => void | Promise<void>;
  constructor(o: FeishuWeComConnectorOptions = {}) {
    if (o.plane !== undefined) assertPlane1(o.plane, 'FeishuWeComConnectorAdapter');
    this.maxBodyBytes = o.maxBodyBytes ?? 1_048_576; this.replayWindowMs = o.replayWindowMs ?? 300_000; this.dedupTtlMs = o.dedupTtlMs ?? 86_400_000; this.maxClockSkewMs = o.maxClockSkewMs ?? 30_000;
    if (!Number.isInteger(this.maxBodyBytes) || this.maxBodyBytes <= 0 || !Number.isFinite(this.replayWindowMs) || this.replayWindowMs <= 0 || !Number.isFinite(this.dedupTtlMs) || this.dedupTtlMs < this.replayWindowMs * 2 || !Number.isFinite(this.maxClockSkewMs) || this.maxClockSkewMs < 0) throw new ConnectorConfigError('Invalid numeric config');
    if (o.feishu) { if (!str(o.feishu.encryptKey) || (o.feishu.verificationToken !== undefined && !str(o.feishu.verificationToken))) throw new ConnectorConfigError('Invalid Feishu config'); this.feishu = o.feishu; }
    if (o.wecom) { if (!str(o.wecom.token) || !str(o.wecom.receiveId) || !/^[A-Za-z0-9+/]{43}$/.test(o.wecom.encodingAesKey)) throw new ConnectorConfigError('Invalid WeCom config'); this.wecom = o.wecom; }
    if (o.outboundReceiptSigningSecret !== undefined && o.outboundReceiptSigningSecret.trim().length < 16) throw new ConnectorConfigError('outboundReceiptSigningSecret must be >= 16 chars');
    this.outboundSecret = o.outboundReceiptSigningSecret ?? crypto.randomBytes(32).toString('hex'); this.clock = o.clock ?? systemClock;
    this.dedupStore = o.dedupStore ?? new InMemoryConnectorDedupStore(); this.consumedStore = o.consumedReceiptStore ?? new InMemoryConsumedReceiptStore(); this.transport = o.outboundTransport; this.onAccepted = o.onAccepted;
  }
  private checkBody(raw: unknown, badCode: string): InboundFailure | null { return typeof raw !== 'string' ? fail(401, badCode) : Buffer.byteLength(raw, 'utf8') > this.maxBodyBytes ? fail(413, 'PAYLOAD_TOO_LARGE') : null; }
  private checkTsWindow(rawTs: string): InboundFailure | { ok: true; nowMs: number; tsMs: number } { const nowMs = this.clock.now(), tsMs = parseInboundTimestampMs(rawTs); return !Number.isFinite(nowMs) || tsMs === null || Math.abs(nowMs - tsMs) > this.replayWindowMs ? fail(403, 'TIMESTAMP_REPLAY_REJECTED') : { ok: true, nowMs, tsMs }; }
  private decryptFeishuBody(rawBody: string): Record<string, unknown> | null { try { const o = safeJsonParse(rawBody); if (!isRec(o) || typeof o.encrypt !== 'string' || !o.encrypt) return null; const p = safeJsonParse(decryptFeishuAes256Cbc(this.feishu!.encryptKey, o.encrypt)); return isRec(p) ? p : null; } catch { return null; } }
  private checkFeishuChallenge(plain: Record<string, unknown>): InboundFailure | { ok: true; challenge: string } { const ch = str(plain.challenge); if (!ch) return fail(401, 'DECRYPTION_FAILED'); return this.feishu!.verificationToken && (typeof plain.token !== 'string' || !timingSafeEqualUtf8(this.feishu!.verificationToken, plain.token)) ? fail(401, 'TOKEN_INVALID') : { ok: true, challenge: ch }; }
  private wecomSigOk(ts: string, nonce: string, cipher: string, sig: string): boolean { return timingSafeEqualFixedHex(crypto.createHash('sha1').update([this.wecom!.token, ts, nonce, cipher].sort().join(''), 'utf8').digest('hex'), sig, 40); }
  private async accept(channel: ConnectorChannel, eventId: string, senderId: string | null, chatId: string | null, eventType: string, tsMs: number, nowMs: number, rawText: string, rawPayload: Record<string, unknown>): Promise<InboundResult> {
    const sanitizedText = rawText.replace(STRIP_RE, ''), promptInjectionSignals = INJECTION_RULES.filter(([, re]) => re.test(sanitizedText)).map(([n]) => n);
    const envelope = deepCloneAndFreeze<UntrustedExternalEnvelope>({ plane: PLANE1, channel, provenance: 'untrusted_external', trustLevel: 'data_only', eventId, senderId, chatId, eventType, receivedAtMs: nowMs, eventTimestampMs: tsMs, sanitizedText, rawPayload, security: { allowToolExecution: false, allowPrivilegeEscalation: false, allowDirectOutbound: false, promptInjectionSignals } });
    await this.onAccepted?.(envelope); return { ok: true, status: 202, kind: 'event', envelope };
  }
  async verifyAndNormalizeFeishuInbound(input: FeishuInboundInput): Promise<InboundResult> {
    if (!this.feishu) throw new ConnectorConfigError('Feishu config missing');
    const bad = this.checkBody(input.rawBody, 'SIGNATURE_INVALID'); if (bad) return bad;
    const exp = input.signature && input.timestamp && input.nonce ? crypto.createHash('sha256').update(Buffer.concat([Buffer.from(input.timestamp + input.nonce + this.feishu.encryptKey, 'utf8'), Buffer.from(input.rawBody, 'utf8')])).digest('hex') : '';
    if (!exp || !timingSafeEqualFixedHex(exp, input.signature, 64)) return fail(401, 'SIGNATURE_INVALID');
    const w = this.checkTsWindow(input.timestamp); if (!w.ok) return w;
    const plain = this.decryptFeishuBody(input.rawBody); if (!plain) return fail(401, 'DECRYPTION_FAILED');
    if (plain.type === 'url_verification') { const ch = this.checkFeishuChallenge(plain); return ch.ok ? { ok: true, status: 200, kind: 'url_verification', challenge: ch.challenge } : ch; }
    const signedKey = `feishu:signed:${sha256Hex(`${input.timestamp}\n${input.nonce}\n${sha256Hex(input.rawBody)}`)}`;
    if (!(await this.dedupStore.tryClaim(signedKey, w.nowMs, this.dedupTtlMs))) return fail(409, 'REPLAY_DUPLICATE');
    const hdr = isRec(plain.header) ? plain.header : undefined, ev = isRec(plain.event) ? plain.event : undefined, msg = ev && isRec(ev.message) ? ev.message : undefined, sid = ev && isRec(ev.sender) && isRec(ev.sender.sender_id) ? ev.sender.sender_id : undefined, eventId = str(hdr?.event_id);
    if (eventId && !(await this.dedupStore.tryClaim(`feishu:event:${eventId}`, w.nowMs, this.dedupTtlMs))) return fail(409, 'REPLAY_DUPLICATE');
    let text = typeof msg?.content === 'string' ? msg.content : typeof ev?.text === 'string' ? ev.text : typeof plain.text === 'string' ? plain.text : '';
    if (text.trim().startsWith('{')) try { const p = safeJsonParse(text); if (isRec(p) && typeof p.text === 'string') text = p.text; } catch { /* keep raw */ }
    return this.accept('feishu', eventId ?? signedKey, str(sid?.open_id) ?? str(sid?.user_id), str(msg?.chat_id), str(hdr?.event_type) ?? str(plain.type) ?? 'event', w.tsMs, w.nowMs, text, plain);
  }
  verifyFeishuUrlChallenge(rawBody: string): FeishuUrlChallengeResult {
    if (!this.feishu) throw new ConnectorConfigError('Feishu config missing');
    const bad = this.checkBody(rawBody, 'DECRYPTION_FAILED'); if (bad) return bad;
    const plain = this.decryptFeishuBody(rawBody); if (!plain || plain.type !== 'url_verification') return fail(401, 'DECRYPTION_FAILED');
    const ch = this.checkFeishuChallenge(plain); return ch.ok ? { ok: true, status: 200, body: { challenge: ch.challenge } } : ch;
  }
  async verifyAndNormalizeWeComInbound(input: WeComInboundInput): Promise<InboundResult> {
    if (!this.wecom) throw new ConnectorConfigError('WeCom config missing');
    const bad = this.checkBody(input.rawBody, 'SIGNATURE_INVALID'); if (bad) return bad;
    const enc = extractWeComEncryptField(input.rawBody);
    if (!input.msgSignature || !input.timestamp || !input.nonce || !enc || !this.wecomSigOk(input.timestamp, input.nonce, enc, input.msgSignature)) return fail(401, 'SIGNATURE_INVALID');
    const w = this.checkTsWindow(input.timestamp); if (!w.ok) return w;
    const signedKey = `wecom:signed:${sha256Hex(`${input.timestamp}\n${input.nonce}\n${sha256Hex(enc)}`)}`;
    if (!(await this.dedupStore.tryClaim(signedKey, w.nowMs, this.dedupTtlMs))) return fail(409, 'REPLAY_DUPLICATE');
    let plain: string, payload: Record<string, unknown>; try { plain = decryptWeComAes256Cbc(this.wecom.encodingAesKey, this.wecom.receiveId, enc); } catch { return fail(401, 'DECRYPTION_FAILED'); }
    if (plain.trim().startsWith('{')) { try { const p = safeJsonParse(plain); if (!isRec(p)) return fail(401, 'DECRYPTION_FAILED'); payload = p; } catch { return fail(401, 'DECRYPTION_FAILED'); } }
    else { const f = parseWeComXmlFields(plain); if (!f) return fail(401, 'DECRYPTION_FAILED'); payload = { ...(f.get('MsgId') ? { MsgId: f.get('MsgId') } : {}), ...(f.get('FromUserName') ? { FromUserName: f.get('FromUserName') } : {}), ...(f.get('ToUserName') ? { ToUserName: f.get('ToUserName') } : {}), MsgType: f.get('MsgType') ?? 'xml', Content: f.get('Content') ?? '' }; }
    const msgId = str(payload.MsgId) ?? str(payload.msgId), text = typeof payload.Content === 'string' ? payload.Content : typeof payload.content === 'string' ? payload.content : typeof payload.text === 'string' ? payload.text : '';
    if (msgId && !(await this.dedupStore.tryClaim(`wecom:msg:${msgId}`, w.nowMs, this.dedupTtlMs))) return fail(409, 'REPLAY_DUPLICATE');
    return this.accept('wecom', msgId ?? signedKey, str(payload.FromUserName) ?? str(payload.fromUser), str(payload.ToUserName) ?? str(payload.chatId), str(payload.MsgType) ?? str(payload.type) ?? 'message', w.tsMs, w.nowMs, text, payload);
  }
  verifyWeComUrlChallenge(q: WeComUrlChallengeInput): WeComUrlChallengeResult {
    if (!this.wecom) throw new ConnectorConfigError('WeCom config missing');
    const raw = [q.msgSignature, q.timestamp, q.nonce, q.echostr]; if (raw.some((v) => typeof v !== 'string')) return fail(401, 'SIGNATURE_INVALID');
    const preBad = this.checkBody(q.echostr, 'SIGNATURE_INVALID'); if (preBad) return preBad;
    let sig: string, ts: string, nonce: string, echo: string;
    try { [sig, ts, nonce, echo] = raw.map(decodeURIComponent) as [string, string, string, string]; } catch { return fail(401, 'SIGNATURE_INVALID'); }
    if (!sig || !ts || !nonce || !echo || !this.wecomSigOk(ts, nonce, echo, sig)) return fail(401, 'SIGNATURE_INVALID');
    const w = this.checkTsWindow(ts); if (!w.ok) return w;
    try { return { ok: true, status: 200, plainEchoStr: decryptWeComAes256Cbc(this.wecom.encodingAesKey, this.wecom.receiveId, echo) }; } catch { return fail(401, 'DECRYPTION_FAILED'); }
  }
  async sendControlledOutbound(input: OutboundSendInput): Promise<OutboundSendResult> {
    let request: OutboundRequestPayload, receipt: HumanConfirmationReceipt | null = null;
    try { if (!isRec(input) || !isRec(input.payload)) throw 0; request = deepCloneAndFreeze({ channel: input.channel, targetId: input.targetId, action: input.action, payload: input.payload }); } catch { throw new OutboundApprovalRequiredError('invalid_payload'); }
    try { const raw = input.humanConfirmationReceipt; if (isRec(raw)) receipt = Object.freeze({ version: raw.version as 'v1', receiptId: raw.receiptId as string, channel: raw.channel as ConnectorChannel, targetId: raw.targetId as string, action: raw.action as string, payloadSha256: raw.payloadSha256 as string, approvedBy: raw.approvedBy as string, nonce: raw.nonce as string, issuedAtMs: raw.issuedAtMs as number, expiresAtMs: raw.expiresAtMs as number, signatureHex: raw.signatureHex as string }); } catch { throw new OutboundApprovalRequiredError('malformed_receipt'); }
    const nowMs = this.clock.now(), check = verifyHumanConfirmationReceipt({ request, receipt, signingSecret: this.outboundSecret, nowMs, maxClockSkewMs: this.maxClockSkewMs });
    if (!check.ok) throw new OutboundApprovalRequiredError(check.reason);
    const r = receipt!; if (!this.transport || this.transport.enabled === false) throw new OutboundTransportDisabledError();
    if (!(await this.consumedStore.tryConsume([`id:${r.receiptId}`, `nonce:${r.nonce}`, `digest:${check.receiptDigest}`], nowMs, r.expiresAtMs))) throw new OutboundApprovalRequiredError('receipt_replayed');
    return Object.freeze({ ok: true as const, channel: request.channel, targetId: request.targetId, action: request.action, receiptId: r.receiptId, payloadSha256: r.payloadSha256, approvedBy: r.approvedBy, sentAtMs: nowMs, transportResult: await this.transport.send(Object.freeze({ ...request, receiptId: r.receiptId, payloadSha256: r.payloadSha256 })) });
  }
}
