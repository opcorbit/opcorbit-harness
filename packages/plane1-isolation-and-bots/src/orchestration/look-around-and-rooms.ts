import crypto from 'node:crypto';
import { DecisionCardError, type DecisionCardService } from '../decisions/service.js';
import type { DecisionCard } from '../decisions/types.js';

export type MessageTrustLevel = 'owner_verified' | 'internal_bot' | 'untrusted_external';
export type ToolRiskClass = 'read_only' | 'standard' | 'high_risk';

export type ToolPolicyDecision =
  | 'allow_read_only'
  | 'allow_standard'
  | 'allow_high_risk_approved'
  | 'deny_unknown_policy_input'
  | 'deny_untrusted_standard'
  | 'deny_untrusted_high_risk'
  | 'deny_missing_decision_card'
  | 'deny_invalid_decision_card'
  | 'deny_card_binding_mismatch'
  | 'deny_card_already_consumed'
  | 'deny_card_not_approved'
  | 'deny_card_approver_not_owner'
  | 'deny_card_revoked'
  | 'deny_card_missing_receipt'
  | 'deny_stale_policy_epoch'
  | 'deny_stale_control_epoch'
  | 'deny_card_risk_mismatch'
  | 'deny_card_double_confirm_incomplete';

export interface EvaluateToolPolicyInput {
  trustLevel: MessageTrustLevel;
  riskClass: ToolRiskClass;
  hasVerifiedHighRiskApproval?: boolean;
  decisionCardId?: string | null;
}

export interface ToolPolicyEvaluation {
  allowed: boolean;
  decision: ToolPolicyDecision;
  requiresOwnerApproval: boolean;
  effectiveTrustLevel: MessageTrustLevel | 'unknown';
  riskClass: ToolRiskClass | 'unknown';
  reason: string;
}

export type BotGroupRoomErrorCode =
  | 'INVALID_PATROL_CONFIG'
  | 'INVALID_ROOM_CONFIG'
  | 'DUPLICATE_ROOM'
  | 'ROOM_NOT_FOUND'
  | 'INVALID_SENDER'
  | 'INVALID_THREAD_ID'
  | 'SOURCE_MESSAGE_NOT_FOUND'
  | 'OWNER_REQUIRED_FOR_TAINT_CLEAR'
  | 'OWNER_REQUIRED_FOR_CARD_BINDING'
  | 'MEMBER_NOT_IN_ROOM'
  | 'INVALID_CARD_BINDING'
  | 'CARD_ALREADY_BOUND'
  | 'CARD_NOT_FOUND'
  | 'CARD_BOT_MISMATCH';

export class BotGroupRoomError extends Error {
  readonly code: BotGroupRoomErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: BotGroupRoomErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'BotGroupRoomError';
    this.code = code;
    this.details = details;
  }
}

export interface LookAroundProbeFindingInput {
  fingerprint: string;
  summary: string;
  suggestedRiskClass: ToolRiskClass;
  actionMode?: 'notify_only' | 'proposal_only' | 'auto_execute';
  metadata?: Record<string, unknown>;
}

export interface LookAroundProbeResult {
  triggered: boolean;
  findings?: readonly LookAroundProbeFindingInput[];
}

export interface LookAroundProbe {
  id: string;
  description: string;
  cooldownMs: number;
  run: (context: { now: Date; nowIso: string }) => LookAroundProbeResult;
}

export interface LookAroundFinding {
  probeId: string;
  fingerprint: string;
  summary: string;
  suggestedRiskClass: ToolRiskClass;
  actionMode: 'notify_only' | 'proposal_only';
  requiresOwnerApproval: boolean;
  detectedAt: string;
  metadata?: Record<string, unknown>;
}

export interface LookAroundProbeError {
  probeId: string;
  message: string;
}

export interface LookAroundPatrolOptions {
  now?: Date | string | number;
}

export interface LookAroundReport {
  executedAt: string;
  probesEvaluated: number;
  skippedByCooldownProbeIds: string[];
  findings: LookAroundFinding[];
  deduplicatedCount: number;
  probeErrors: LookAroundProbeError[];
}

export interface BotGroupRoomParticipant {
  id: string;
  role: 'owner' | 'member_bot';
  trustLevel: 'owner_verified' | 'internal_bot';
}

export interface CreateBotGroupRoomInput {
  id?: string;
  name: string;
  ownerIds: readonly string[];
  memberBotIds: readonly string[];
  maxExternalMentions?: number;
  now?: Date | string | number;
}

export interface BotGroupRoomSnapshot {
  id: string;
  name: string;
  ownerIds: string[];
  memberBotIds: string[];
  participants: BotGroupRoomParticipant[];
  taintedThreads: string[];
  maxExternalMentions: number;
  createdAt: string;
}

export interface AttachDecisionCardInput {
  boundBotId: string;
  boundToolName: string;
  now?: Date | string | number;
}

export interface BotGroupRoomCardBinding {
  cardId: string;
  roomId: string;
  boundBotId: string;
  boundToolName: string;
  attachedBy: string;
  attachedAt: string;
}

export interface BotGroupRoomToolRequest {
  toolName: string;
  riskClass: ToolRiskClass;
  decisionCardId?: string;
  targetBotId?: string;
}

export interface BotGroupRoomToolDecision {
  toolName: string;
  riskClass: ToolRiskClass | 'unknown';
  decisionCardId: string | null;
  targetBotId: string | null;
  evaluation: ToolPolicyEvaluation;
  consumedCard: boolean;
}

export interface BotGroupRoomMentionDelivery {
  botId: string;
  effectiveTrustLevel: MessageTrustLevel;
  threadId: string;
  messageId: string;
}

export interface BotGroupRoomMessageInput {
  roomId: string;
  senderId: string;
  content: string;
  threadId?: string;
  forwardedFromMessageId?: string;
  requestedTools?: readonly BotGroupRoomToolRequest[];
  now?: Date | string | number;
}

export interface ForwardRoomMessageOptions {
  targetThreadId?: string;
  prefix?: string;
  requestedTools?: readonly BotGroupRoomToolRequest[];
  now?: Date | string | number;
}

export interface AuthorizeHighRiskToolInput {
  roomId: string;
  actorId: string;
  toolName: string;
  decisionCardId?: string;
  targetBotId?: string;
  threadId?: string;
}

export interface BotGroupRoomMessage {
  id: string;
  roomId: string;
  threadId: string;
  senderId: string;
  senderTrustLevel: MessageTrustLevel;
  effectiveTrustLevel: MessageTrustLevel;
  taintedByThread: boolean;
  forwardedFromMessageId: string | null;
  content: string;
  createdAt: string;
}

export interface BotGroupRoomMessageResult {
  message: BotGroupRoomMessage;
  routedBotIds: string[];
  deliveries: BotGroupRoomMentionDelivery[];
  blockedBroadcastMentions: string[];
  throttledMentions: string[];
  ignoredMentions: string[];
  toolDecisions: BotGroupRoomToolDecision[];
}

export interface BotGroupRoomServiceOptions {
  toolRiskRegistry?: Readonly<Record<string, ToolRiskClass>>;
}

export interface BotGroupRoomApprovalSummary {
  roomId: string;
  totalAttached: number;
  pendingVerifyCount: number;
  approvedValidCount: number;
  consumedCount: number;
  staleOrRevokedCount: number;
  rejectedCount: number;
  requiresDoubleConfirmCount: number;
}

interface InternalRoomState {
  id: string;
  name: string;
  ownerIds: Set<string>;
  memberBotIds: Set<string>;
  memberLookupLower: Map<string, string>;
  taintedThreads: Set<string>;
  maxExternalMentions: number;
  createdAt: string;
  messages: BotGroupRoomMessage[];
}

export const DEFAULT_TOOL_RISK_REGISTRY: Readonly<Record<string, ToolRiskClass>> = Object.freeze({
  read_file: 'read_only',
  search_memory: 'read_only',
  search_sessions: 'read_only',
  list_status: 'read_only',
  get_status: 'read_only',
  inspect_log: 'read_only',
  inspect_logs: 'read_only',
  edit_draft: 'standard',
  write_note: 'standard',
  create_task: 'standard',
  post_summary: 'standard',
  update_draft: 'standard',
});

const VALID_TRUST_LEVELS = new Set<string>(['owner_verified', 'internal_bot', 'untrusted_external']);
const VALID_RISK_CLASSES = new Set<string>(['read_only', 'standard', 'high_risk']);
const RISK_RANK: Record<ToolRiskClass, number> = { read_only: 0, standard: 1, high_risk: 2 };
const BROADCAST_ALIASES = new Set<string>(['all', 'everyone', 'here', 'channel', 'room']);
const MENTION_RE =
  /(?<![A-Za-z0-9._%+-])@([A-Za-z][A-Za-z0-9_-]{0,63})(?![A-Za-z0-9_-]|[.．][\p{L}\p{N}]|。(?:(?:(?:[a-z0-9-]{1,63}|[\u4e00-\u9fff]{1,20})[.．]){1,4}(?:xn--[a-z0-9]{2,59}|(?!(?:md|json|tsx?|jsx?|[mc]js|ya?ml|toml|txt|log|csv|sql|s?css|html?|xml|svg|png|jpe?g|pdf|sh|py|rb|java|kt|swift|cpp|lock|env|conf|cfg|ini|rs|go)(?![\p{L}\p{N}_-]))[a-z]{2,24}|(?:中国|中國|香港|台湾|台灣|澳门|澳門|新加坡|网络|網絡|集团|集團|企业|企業|组织|組織|公司|机构|機構|商店|商城|网店|网址|网站|在线))(?![\p{L}\p{N}_-])|(?:[a-z0-9-]{1,63}。){1,4}(?:com|org|net|edu|gov|io|co|cn|ai|dev|app|me|uk|jp|de|fr|sg|hk|tw|us|ca|au|eu|in|kr|ru|nl|ch|se|br|mx|es|it|pl|info|biz|xyz|top|cc|online|shop|cloud|tech|site|store|blog|pro|icu|vip|club|work|link|live|world|space|fun|run|gg|tv|fm|so|to|page|news|media|email|studio|design|agency|digital|network|systems|solutions|services|software|xn--[a-z0-9]{2,59})(?![\p{L}\p{N}_-])|(?!(?:请|帮|麻烦|看|查|改|发|给|找|让|问|说|写|跑|修|合|测|确认|同步|更新|重启|核查))(?:(?:[a-z0-9-]{1,63}|[\u4e00-\u9fff][\u4e00-\u9fff0-9-]{0,19})。){1,3}(?:中国|中國|香港|台湾|台灣|澳门|澳門|新加坡|网络|網絡|集团|集團|企业|企業|组织|組織|公司|机构|機構|商店|商城|网店|网址|网站|在线)(?![\p{L}\p{N}_-])))/giu;

function resolveClock(now: unknown, code: BotGroupRoomErrorCode): Date {
  if (now === undefined) return new Date();
  if (!(now instanceof Date) && typeof now !== 'string' && typeof now !== 'number') {
    throw new BotGroupRoomError(code, 'Clock timestamp must be a Date, string, or finite number.');
  }
  if (typeof now === 'number' && !Number.isFinite(now)) {
    throw new BotGroupRoomError(code, 'Clock timestamp must be a finite number.');
  }
  const parsed = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (Number.isNaN(parsed.getTime())) throw new BotGroupRoomError(code, 'Invalid clock timestamp.');
  return parsed;
}

function assertNonEmptyId(value: unknown, code: BotGroupRoomErrorCode, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new BotGroupRoomError(code, `${label} must be a non-empty string without NUL bytes.`);
  }
  return value.trim();
}

function normalizeThreadId(raw: unknown): string {
  return raw === undefined ? 'default' : assertNonEmptyId(raw, 'INVALID_THREAD_ID', 'threadId');
}

function extractMentionTokens(content: string): string[] {
  const tokens: string[] = [];
  MENTION_RE.lastIndex = 0;
  for (let m = MENTION_RE.exec(content); m !== null; m = MENTION_RE.exec(content)) {
    if (m[1]) tokens.push(m[1]);
  }
  return tokens;
}

function makePolicyResult(
  allowed: boolean,
  decision: ToolPolicyDecision,
  effectiveTrustLevel: MessageTrustLevel | 'unknown',
  riskClass: ToolRiskClass | 'unknown',
  reason: string,
): ToolPolicyEvaluation {
  return { allowed, decision, requiresOwnerApproval: !allowed, effectiveTrustLevel, riskClass, reason };
}

function hasCompleteDoubleConfirm(card: DecisionCard): boolean {
  return (
    card.requiresDoubleConfirm === true &&
    card.decidedAt !== null &&
    card.decidedBy !== null &&
    card.firstConfirmTokenSha256 !== null &&
    card.firstConfirmedAt !== null &&
    card.secondConfirmedAt !== null &&
    card.secondConfirmPhrase !== null &&
    card.secondConfirmPhrase.trim().length > 0 &&
    card.secondConfirmPhrase === card.expectedConfirmPhrase
  );
}

function maxToolRisk(a: ToolRiskClass, b: ToolRiskClass): ToolRiskClass {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

export function deriveServerToolRisk(
  toolName: string,
  registry?: ReadonlyMap<string, ToolRiskClass> | Readonly<Record<string, ToolRiskClass>>,
): ToolRiskClass {
  const exactKey = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!exactKey) return 'high_risk';

  if (registry instanceof Map) {
    const registered = registry.get(exactKey);
    return registered && VALID_RISK_CLASSES.has(registered) ? registered : 'high_risk';
  }

  const lookupSource = registry !== undefined ? registry : DEFAULT_TOOL_RISK_REGISTRY;
  if (lookupSource && typeof lookupSource === 'object') {
    for (const [k, v] of Object.entries(lookupSource)) {
      if (k.trim().toLowerCase() === exactKey && VALID_RISK_CLASSES.has(v)) return v;
    }
  }
  return 'high_risk';
}

export function evaluateToolExecutionPolicy(input: EvaluateToolPolicyInput): ToolPolicyEvaluation {
  const rawTrust = (input as unknown as Record<string, unknown> | null)?.trustLevel;
  const rawRisk = (input as unknown as Record<string, unknown> | null)?.riskClass;
  const trustValid = typeof rawTrust === 'string' && VALID_TRUST_LEVELS.has(rawTrust);
  const riskValid = typeof rawRisk === 'string' && VALID_RISK_CLASSES.has(rawRisk);

  if (!trustValid || !riskValid) {
    return makePolicyResult(
      false,
      'deny_unknown_policy_input',
      trustValid ? (rawTrust as MessageTrustLevel) : 'unknown',
      riskValid ? (rawRisk as ToolRiskClass) : 'unknown',
      'Unknown or invalid trustLevel or riskClass; fail-closed.',
    );
  }

  const trust = rawTrust as MessageTrustLevel;
  const risk = rawRisk as ToolRiskClass;

  if (trust === 'untrusted_external') {
    if (risk === 'read_only') return makePolicyResult(true, 'allow_read_only', trust, risk, 'Read-only tool permitted for untrusted_external with taint preserved.');
    if (risk === 'standard') return makePolicyResult(false, 'deny_untrusted_standard', trust, risk, 'Standard tools cannot auto-execute from untrusted_external context.');
    return makePolicyResult(false, 'deny_untrusted_high_risk', trust, risk, 'High-risk tools are unconditionally denied for untrusted_external context; proposal only.');
  }

  if (risk === 'read_only') return makePolicyResult(true, 'allow_read_only', trust, risk, 'Read-only tool permitted for verified room participant.');
  if (risk === 'standard') return makePolicyResult(true, 'allow_standard', trust, risk, 'Standard tool permitted for verified non-tainted room participant.');
  if (input.hasVerifiedHighRiskApproval === true) {
    return makePolicyResult(true, 'allow_high_risk_approved', trust, risk, 'High-risk tool authorized via verified doubly-confirmed decision card.');
  }
  const hasCardId = typeof input.decisionCardId === 'string' && input.decisionCardId.trim().length > 0;
  return makePolicyResult(
    false,
    hasCardId ? 'deny_invalid_decision_card' : 'deny_missing_decision_card',
    trust,
    risk,
    hasCardId ? 'Decision card has not passed live server-side verification.' : 'High-risk tool requires a bound, doubly-confirmed owner decision card.',
  );
}

export class LookAroundMonitor {
  private readonly probes: LookAroundProbe[] = [];
  private readonly probeIds = new Set<string>();
  private readonly lastTriggeredByProbe = new Map<string, number>();
  private readonly fingerprintCooldownUntil = new Map<string, number>();

  registerProbe(probe: LookAroundProbe): void {
    if (!probe || typeof probe !== 'object') {
      throw new BotGroupRoomError('INVALID_PATROL_CONFIG', 'Probe definition must be an object.');
    }
    const id = assertNonEmptyId(probe.id, 'INVALID_PATROL_CONFIG', 'probe.id');
    const description = assertNonEmptyId(probe.description, 'INVALID_PATROL_CONFIG', 'probe.description');
    if (this.probeIds.has(id)) throw new BotGroupRoomError('INVALID_PATROL_CONFIG', `Duplicate patrol probe id: ${id}`);
    if (typeof probe.cooldownMs !== 'number' || !Number.isFinite(probe.cooldownMs) || probe.cooldownMs < 0) {
      throw new BotGroupRoomError('INVALID_PATROL_CONFIG', `Probe "${id}" cooldownMs must be a finite number >= 0.`);
    }
    if (typeof probe.run !== 'function') throw new BotGroupRoomError('INVALID_PATROL_CONFIG', `Probe "${id}" must provide a run function.`);
    this.probeIds.add(id);
    this.probes.push({ id, description, cooldownMs: probe.cooldownMs, run: probe.run });
  }

  runPatrol(options: LookAroundPatrolOptions = {}): LookAroundReport {
    const now = resolveClock(options.now, 'INVALID_PATROL_CONFIG');
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const skippedByCooldownProbeIds: string[] = [];
    const findings: LookAroundFinding[] = [];
    const probeErrors: LookAroundProbeError[] = [];
    const seenFingerprints = new Set<string>();
    let probesEvaluated = 0;
    let deduplicatedCount = 0;

    for (const probe of this.probes) {
      const lastProbeMs = this.lastTriggeredByProbe.get(probe.id);
      if (probe.cooldownMs > 0 && lastProbeMs !== undefined && nowMs - lastProbeMs < probe.cooldownMs) {
        skippedByCooldownProbeIds.push(probe.id);
        continue;
      }

      probesEvaluated++;
      let result: LookAroundProbeResult;
      try {
        result = probe.run({ now: new Date(nowMs), nowIso });
      } catch (err) {
        probeErrors.push({ probeId: probe.id, message: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (!result || result.triggered !== true) continue;

      this.lastTriggeredByProbe.set(probe.id, nowMs);

      for (const rawFinding of Array.isArray(result.findings) ? result.findings : []) {
        if (!rawFinding || typeof rawFinding !== 'object') continue;
        const fingerprint =
          typeof rawFinding.fingerprint === 'string' && rawFinding.fingerprint.trim().length > 0
            ? rawFinding.fingerprint.trim()
            : `${probe.id}:default`;

        const fpCooldownUntil = this.fingerprintCooldownUntil.get(fingerprint);
        if (seenFingerprints.has(fingerprint) || (fpCooldownUntil !== undefined && nowMs < fpCooldownUntil)) {
          deduplicatedCount++;
          continue;
        }

        const riskClass: ToolRiskClass =
          typeof rawFinding.suggestedRiskClass === 'string' && VALID_RISK_CLASSES.has(rawFinding.suggestedRiskClass)
            ? rawFinding.suggestedRiskClass
            : 'high_risk';

        // Read-only patrol invariant: zero auto-execution channel; high_risk always forced to proposal_only.
        const actionMode: 'notify_only' | 'proposal_only' =
          riskClass === 'high_risk'
            ? 'proposal_only'
            : riskClass === 'standard'
              ? rawFinding.actionMode === 'notify_only'
                ? 'notify_only'
                : 'proposal_only'
              : 'notify_only';

        seenFingerprints.add(fingerprint);
        if (probe.cooldownMs > 0) {
          const nextUntil = nowMs + probe.cooldownMs;
          this.fingerprintCooldownUntil.set(fingerprint, fpCooldownUntil !== undefined ? Math.max(fpCooldownUntil, nextUntil) : nextUntil);
        }
        findings.push({
          probeId: probe.id,
          fingerprint,
          summary: String(rawFinding.summary ?? ''),
          suggestedRiskClass: riskClass,
          actionMode,
          requiresOwnerApproval: riskClass === 'high_risk',
          detectedAt: nowIso,
          ...(rawFinding.metadata ? { metadata: { ...rawFinding.metadata } } : {}),
        });
      }
    }

    return { executedAt: nowIso, probesEvaluated, skippedByCooldownProbeIds, findings, deduplicatedCount, probeErrors };
  }
}

export class BotGroupRoomService {
  private readonly decisionService: DecisionCardService;
  private readonly toolRiskRegistry = new Map<string, ToolRiskClass>();
  private readonly rooms = new Map<string, InternalRoomState>();
  private readonly messagesById = new Map<string, BotGroupRoomMessage>();
  private readonly cardBindings = new Map<string, BotGroupRoomCardBinding>();
  private readonly consumedCardIds = new Set<string>();

  constructor(decisionService: DecisionCardService, options: BotGroupRoomServiceOptions = {}) {
    this.decisionService = decisionService;
    const initialRegistry = options.toolRiskRegistry !== undefined ? options.toolRiskRegistry : DEFAULT_TOOL_RISK_REGISTRY;
    for (const [toolName, riskClass] of Object.entries(initialRegistry)) {
      this.registerToolRisk(toolName, riskClass);
    }
  }

  registerToolRisk(toolName: string, riskClass: ToolRiskClass): void {
    const cleanName = assertNonEmptyId(toolName, 'INVALID_ROOM_CONFIG', 'toolName').toLowerCase();
    if (typeof riskClass !== 'string' || !VALID_RISK_CLASSES.has(riskClass)) {
      throw new BotGroupRoomError('INVALID_ROOM_CONFIG', `Invalid tool riskClass for "${cleanName}": ${String(riskClass)}`);
    }
    this.toolRiskRegistry.set(cleanName, riskClass);
  }

  createRoom(input: CreateBotGroupRoomInput): BotGroupRoomSnapshot {
    const id = input.id !== undefined ? assertNonEmptyId(input.id, 'INVALID_ROOM_CONFIG', 'room.id') : `room_${crypto.randomBytes(6).toString('hex')}`;
    if (this.rooms.has(id)) throw new BotGroupRoomError('DUPLICATE_ROOM', `Room already exists: ${id}`);
    const name = assertNonEmptyId(input.name, 'INVALID_ROOM_CONFIG', 'room.name');
    if (!Array.isArray(input.ownerIds) || input.ownerIds.length === 0) {
      throw new BotGroupRoomError('INVALID_ROOM_CONFIG', 'Room requires at least one verified ownerId.');
    }
    if (!Array.isArray(input.memberBotIds)) throw new BotGroupRoomError('INVALID_ROOM_CONFIG', 'memberBotIds must be an array.');

    const maxExternalMentions = input.maxExternalMentions ?? 1;
    if (!Number.isInteger(maxExternalMentions) || maxExternalMentions < 0) {
      throw new BotGroupRoomError('INVALID_ROOM_CONFIG', 'maxExternalMentions must be an integer >= 0.');
    }

    const ownerIds = new Set<string>();
    for (const rawOwner of input.ownerIds) ownerIds.add(assertNonEmptyId(rawOwner, 'INVALID_ROOM_CONFIG', 'ownerId'));

    const memberBotIds = new Set<string>();
    const memberLookupLower = new Map<string, string>();
    for (const rawBot of input.memberBotIds) {
      const botId = assertNonEmptyId(rawBot, 'INVALID_ROOM_CONFIG', 'memberBotId');
      const lower = botId.toLowerCase();
      if (ownerIds.has(botId)) throw new BotGroupRoomError('INVALID_ROOM_CONFIG', `Participant "${botId}" cannot be both owner and memberBot.`);
      if (BROADCAST_ALIASES.has(lower)) throw new BotGroupRoomError('INVALID_ROOM_CONFIG', `Reserved broadcast alias cannot be a botId: ${botId}`);
      if (memberLookupLower.has(lower) && memberLookupLower.get(lower) !== botId) {
        throw new BotGroupRoomError('INVALID_ROOM_CONFIG', `Case-insensitive duplicate memberBotId: ${botId}`);
      }
      memberBotIds.add(botId);
      memberLookupLower.set(lower, botId);
    }

    const room: InternalRoomState = {
      id,
      name,
      ownerIds,
      memberBotIds,
      memberLookupLower,
      taintedThreads: new Set<string>(),
      maxExternalMentions,
      createdAt: resolveClock(input.now, 'INVALID_ROOM_CONFIG').toISOString(),
      messages: [],
    };
    this.rooms.set(id, room);
    return this.snapshotRoom(room);
  }

  getRoom(roomId: string): BotGroupRoomSnapshot {
    return this.snapshotRoom(this.requireRoom(roomId));
  }

  clearThreadTaint(roomId: string, threadId: string, ownerActorId: string): { roomId: string; threadId: string; cleared: boolean } {
    const room = this.requireRoom(roomId);
    const actor = assertNonEmptyId(ownerActorId, 'OWNER_REQUIRED_FOR_TAINT_CLEAR', 'ownerActorId');
    if (!room.ownerIds.has(actor)) {
      throw new BotGroupRoomError('OWNER_REQUIRED_FOR_TAINT_CLEAR', `Actor "${actor}" is not a verified owner of room "${room.id}".`);
    }
    const normThread = normalizeThreadId(threadId);
    return { roomId: room.id, threadId: normThread, cleared: room.taintedThreads.delete(normThread) };
  }

  attachDecisionCard(roomId: string, actorId: string, cardId: string, binding: AttachDecisionCardInput): BotGroupRoomCardBinding {
    const room = this.requireRoom(roomId);
    const actor = assertNonEmptyId(actorId, 'OWNER_REQUIRED_FOR_CARD_BINDING', 'actorId');
    if (!room.ownerIds.has(actor)) {
      throw new BotGroupRoomError('OWNER_REQUIRED_FOR_CARD_BINDING', `Actor "${actor}" is not a verified owner of room "${room.id}".`);
    }

    const cleanCardId = assertNonEmptyId(cardId, 'INVALID_CARD_BINDING', 'cardId');
    const boundBotId = assertNonEmptyId(binding?.boundBotId, 'INVALID_CARD_BINDING', 'boundBotId');
    const boundToolName = assertNonEmptyId(binding?.boundToolName, 'INVALID_CARD_BINDING', 'boundToolName');
    if (!room.memberBotIds.has(boundBotId)) {
      throw new BotGroupRoomError('MEMBER_NOT_IN_ROOM', `Bot "${boundBotId}" is not a registered memberBot of room "${room.id}".`);
    }
    if (this.cardBindings.has(cleanCardId)) {
      throw new BotGroupRoomError('CARD_ALREADY_BOUND', `Decision card "${cleanCardId}" is already immutably bound.`);
    }

    let card: DecisionCard;
    try {
      card = this.decisionService.getCard(cleanCardId);
    } catch (err) {
      if (err instanceof DecisionCardError && err.code === 'CARD_NOT_FOUND') {
        throw new BotGroupRoomError('CARD_NOT_FOUND', `Decision card not found: ${cleanCardId}`);
      }
      throw err;
    }
    if (card.botId !== boundBotId) {
      throw new BotGroupRoomError('CARD_BOT_MISMATCH', `Decision card "${cleanCardId}" belongs to bot "${card.botId}", not "${boundBotId}".`);
    }

    const record: BotGroupRoomCardBinding = {
      cardId: cleanCardId,
      roomId: room.id,
      boundBotId,
      boundToolName,
      attachedBy: actor,
      attachedAt: resolveClock(binding.now, 'INVALID_CARD_BINDING').toISOString(),
    };
    this.cardBindings.set(cleanCardId, record);
    return { ...record };
  }

  authorizeHighRiskTool(input: AuthorizeHighRiskToolInput): BotGroupRoomToolDecision {
    const room = this.requireRoom(input.roomId);
    const actorId = assertNonEmptyId(input.actorId, 'INVALID_SENDER', 'actorId');
    const threadId = normalizeThreadId(input.threadId);
    const senderTrust = this.deriveSenderTrust(room, actorId);
    const effectiveTrust: MessageTrustLevel =
      senderTrust === 'internal_bot' && room.taintedThreads.has(threadId) ? 'untrusted_external' : senderTrust;
    return this.evaluateRoomToolRequest(room, actorId, effectiveTrust, {
      toolName: input.toolName,
      riskClass: 'high_risk',
      decisionCardId: input.decisionCardId,
      targetBotId: input.targetBotId,
    });
  }

  postMessage(input: BotGroupRoomMessageInput): BotGroupRoomMessageResult {
    const room = this.requireRoom(input.roomId);
    const senderId = assertNonEmptyId(input.senderId, 'INVALID_SENDER', 'senderId');
    const threadId = normalizeThreadId(input.threadId);
    const content = typeof input.content === 'string' ? input.content : '';
    const createdAt = resolveClock(input.now, 'INVALID_ROOM_CONFIG').toISOString();

    // Server-derived trust only: any client-injected trustLevel/bypassApproval/forceAllow fields are ignored.
    const senderTrustLevel = this.deriveSenderTrust(room, senderId);
    let effectiveTrustLevel: MessageTrustLevel = senderTrustLevel;
    let taintedByThread = false;
    let forwardedFromMessageId: string | null = null;

    if (senderTrustLevel === 'internal_bot' && room.taintedThreads.has(threadId)) {
      effectiveTrustLevel = 'untrusted_external';
      taintedByThread = true;
    }

    if (input.forwardedFromMessageId !== undefined) {
      const sourceId = assertNonEmptyId(input.forwardedFromMessageId, 'SOURCE_MESSAGE_NOT_FOUND', 'forwardedFromMessageId');
      const sourceMsg = this.messagesById.get(sourceId);
      if (!sourceMsg || sourceMsg.roomId !== room.id) {
        throw new BotGroupRoomError('SOURCE_MESSAGE_NOT_FOUND', `Source message "${sourceId}" not found in room "${room.id}".`);
      }
      forwardedFromMessageId = sourceMsg.id;
      if (sourceMsg.effectiveTrustLevel === 'untrusted_external') effectiveTrustLevel = 'untrusted_external';
    }

    if (effectiveTrustLevel === 'untrusted_external') room.taintedThreads.add(threadId);

    const message: BotGroupRoomMessage = {
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      roomId: room.id,
      threadId,
      senderId,
      senderTrustLevel,
      effectiveTrustLevel,
      taintedByThread,
      forwardedFromMessageId,
      content,
      createdAt,
    };
    room.messages.push(message);
    this.messagesById.set(message.id, message);

    const routing = this.routeMentions(room, message);
    const toolRequests = Array.isArray(input.requestedTools) ? input.requestedTools : [];
    const toolDecisions = toolRequests.map((req) => this.evaluateRoomToolRequest(room, senderId, effectiveTrustLevel, req));
    return { message: { ...message }, ...routing, toolDecisions };
  }

  forwardMessage(roomId: string, senderId: string, sourceMessageId: string, options: ForwardRoomMessageOptions = {}): BotGroupRoomMessageResult {
    const room = this.requireRoom(roomId);
    const cleanSourceId = assertNonEmptyId(sourceMessageId, 'SOURCE_MESSAGE_NOT_FOUND', 'sourceMessageId');
    const sourceMsg = this.messagesById.get(cleanSourceId);
    if (!sourceMsg || sourceMsg.roomId !== room.id) {
      throw new BotGroupRoomError('SOURCE_MESSAGE_NOT_FOUND', `Source message "${cleanSourceId}" not found in room "${room.id}".`);
    }
    return this.postMessage({
      roomId: room.id,
      senderId,
      content: options.prefix ? `${options.prefix}\n${sourceMsg.content}` : sourceMsg.content,
      threadId: options.targetThreadId ?? sourceMsg.threadId,
      forwardedFromMessageId: sourceMsg.id,
      requestedTools: options.requestedTools,
      now: options.now,
    });
  }

  getRoomApprovalSummary(roomId: string): BotGroupRoomApprovalSummary {
    const room = this.requireRoom(roomId);
    const currentPolicyEpoch = this.decisionService.getCurrentPolicyEpoch();
    const currentControlEpoch = this.decisionService.getCurrentControlEpoch();

    let totalAttached = 0;
    let pendingVerifyCount = 0;
    let approvedValidCount = 0;
    let consumedCount = 0;
    let staleOrRevokedCount = 0;
    let rejectedCount = 0;
    let requiresDoubleConfirmCount = 0;

    for (const binding of this.cardBindings.values()) {
      if (binding.roomId !== room.id) continue;
      totalAttached++;
      let card: DecisionCard;
      try {
        card = this.decisionService.getCard(binding.cardId);
      } catch (err) {
        if (err instanceof DecisionCardError && err.code === 'CARD_NOT_FOUND') {
          staleOrRevokedCount++;
          continue;
        }
        throw err;
      }

      if (card.requiresDoubleConfirm) requiresDoubleConfirmCount++;
      if (this.consumedCardIds.has(binding.cardId)) consumedCount++;
      else if (card.status === 'rejected') rejectedCount++;
      else if (
        card.status === 'revoked' ||
        card.revokedAt !== null ||
        card.policyEpoch !== currentPolicyEpoch ||
        card.controlEpoch !== currentControlEpoch ||
        card.botId !== binding.boundBotId
      ) {
        staleOrRevokedCount++;
      } else if (card.status === 'pending_verify' || card.status === 'read') pendingVerifyCount++;
      else if (card.status === 'approved_persisted') {
        const hasReceipt = card.serverReceiptId !== null && card.serverReceiptId.trim().length > 0;
        const approvedByOwner = card.decidedBy !== null && room.ownerIds.has(card.decidedBy);
        const needsDoubleConfirm = card.requiresDoubleConfirm || card.riskLevel === 'high_irreversible';
        const doubleConfirmOk = !needsDoubleConfirm || hasCompleteDoubleConfirm(card);
        if (hasReceipt && approvedByOwner && doubleConfirmOk) approvedValidCount++;
        else staleOrRevokedCount++;
      } else staleOrRevokedCount++;
    }

    return {
      roomId: room.id,
      totalAttached,
      pendingVerifyCount,
      approvedValidCount,
      consumedCount,
      staleOrRevokedCount,
      rejectedCount,
      requiresDoubleConfirmCount,
    };
  }

  private requireRoom(roomId: string): InternalRoomState {
    const cleanId = assertNonEmptyId(roomId, 'ROOM_NOT_FOUND', 'roomId');
    const room = this.rooms.get(cleanId);
    if (!room) throw new BotGroupRoomError('ROOM_NOT_FOUND', `Room not found: ${cleanId}`);
    return room;
  }

  private deriveSenderTrust(room: InternalRoomState, senderId: string): MessageTrustLevel {
    if (room.ownerIds.has(senderId)) return 'owner_verified';
    if (room.memberBotIds.has(senderId)) return 'internal_bot';
    return 'untrusted_external';
  }

  private snapshotRoom(room: InternalRoomState): BotGroupRoomSnapshot {
    const ownerIds = [...room.ownerIds];
    const memberBotIds = [...room.memberBotIds];
    const participants: BotGroupRoomParticipant[] = [
      ...ownerIds.map((id): BotGroupRoomParticipant => ({ id, role: 'owner', trustLevel: 'owner_verified' })),
      ...memberBotIds.map((id): BotGroupRoomParticipant => ({ id, role: 'member_bot', trustLevel: 'internal_bot' })),
    ];
    return {
      id: room.id,
      name: room.name,
      ownerIds,
      memberBotIds,
      participants,
      taintedThreads: [...room.taintedThreads],
      maxExternalMentions: room.maxExternalMentions,
      createdAt: room.createdAt,
    };
  }

  private routeMentions(room: InternalRoomState, message: BotGroupRoomMessage) {
    const routedBotIds: string[] = [];
    const deliveries: BotGroupRoomMentionDelivery[] = [];
    const blockedBroadcast = new Set<string>();
    const throttled = new Set<string>();
    const ignored = new Set<string>();
    const seenBots = new Set<string>();

    for (const rawToken of extractMentionTokens(message.content)) {
      const lower = rawToken.toLowerCase();
      if (BROADCAST_ALIASES.has(lower)) {
        blockedBroadcast.add(lower);
        continue;
      }
      const canonical = room.memberLookupLower.get(lower);
      if (!canonical) {
        ignored.add(rawToken);
        continue;
      }
      if (seenBots.has(canonical)) continue;
      seenBots.add(canonical);
      if (message.effectiveTrustLevel === 'untrusted_external' && routedBotIds.length >= room.maxExternalMentions) {
        throttled.add(canonical);
        continue;
      }
      routedBotIds.push(canonical);
      deliveries.push({ botId: canonical, effectiveTrustLevel: message.effectiveTrustLevel, threadId: message.threadId, messageId: message.id });
    }

    return {
      routedBotIds,
      deliveries,
      blockedBroadcastMentions: [...blockedBroadcast],
      throttledMentions: [...throttled],
      ignoredMentions: [...ignored],
    };
  }

  private evaluateRoomToolRequest(
    room: InternalRoomState,
    actorId: string,
    effectiveTrustLevel: MessageTrustLevel,
    req: BotGroupRoomToolRequest,
  ): BotGroupRoomToolDecision {
    const toolName = typeof req?.toolName === 'string' ? req.toolName.trim() : '';
    const rawRisk = (req as unknown as Record<string, unknown> | null)?.riskClass;
    const cardId = typeof req?.decisionCardId === 'string' && req.decisionCardId.trim().length > 0 ? req.decisionCardId.trim() : null;
    const targetBotId = typeof req?.targetBotId === 'string' && req.targetBotId.trim().length > 0 ? req.targetBotId.trim() : null;

    if (!toolName || typeof rawRisk !== 'string' || !VALID_RISK_CLASSES.has(rawRisk)) {
      return {
        toolName,
        riskClass: typeof rawRisk === 'string' && VALID_RISK_CLASSES.has(rawRisk) ? (rawRisk as ToolRiskClass) : 'unknown',
        decisionCardId: cardId,
        targetBotId,
        evaluation: makePolicyResult(false, 'deny_unknown_policy_input', effectiveTrustLevel, 'unknown', 'Invalid toolName or riskClass; fail-closed.'),
        consumedCard: false,
      };
    }

    const callerRiskClass = rawRisk as ToolRiskClass;
    const serverDerivedRisk = deriveServerToolRisk(toolName, this.toolRiskRegistry);
    const riskClass = maxToolRisk(serverDerivedRisk, callerRiskClass);

    if (riskClass !== 'high_risk' || effectiveTrustLevel === 'untrusted_external') {
      return {
        toolName,
        riskClass,
        decisionCardId: cardId,
        targetBotId,
        evaluation: evaluateToolExecutionPolicy({ trustLevel: effectiveTrustLevel, riskClass, hasVerifiedHighRiskApproval: false, decisionCardId: cardId }),
        consumedCard: false,
      };
    }

    const deny = (decision: ToolPolicyDecision, reason: string): BotGroupRoomToolDecision => ({
      toolName,
      riskClass,
      decisionCardId: cardId,
      targetBotId,
      evaluation: makePolicyResult(false, decision, effectiveTrustLevel, riskClass, reason),
      consumedCard: false,
    });

    if (!cardId) return deny('deny_missing_decision_card', 'High-risk tool requires a bound decisionCardId.');
    let expectedBotId: string;
    if (effectiveTrustLevel === 'internal_bot') {
      if (targetBotId !== null && targetBotId !== actorId) {
        return deny('deny_card_binding_mismatch', `Internal bot "${actorId}" cannot authorize high-risk tool for "${targetBotId}".`);
      }
      expectedBotId = actorId;
    } else {
      if (!targetBotId) return deny('deny_card_binding_mismatch', 'Owner high-risk execution must specify targetBotId matching card binding.');
      expectedBotId = targetBotId;
    }

    // Live server-side high-risk approval checks before consuming card globally
    const binding = this.cardBindings.get(cardId);
    if (!binding || binding.roomId !== room.id || binding.boundBotId !== expectedBotId || binding.boundToolName !== toolName) {
      return deny('deny_card_binding_mismatch', 'Decision card is not bound to this room, bot, and tool.');
    }
    if (this.consumedCardIds.has(cardId)) return deny('deny_card_already_consumed', `Decision card "${cardId}" has already been consumed.`);

    let card: DecisionCard;
    try {
      card = this.decisionService.getCard(cardId);
    } catch (err) {
      if (err instanceof DecisionCardError && err.code === 'CARD_NOT_FOUND') {
        return deny('deny_invalid_decision_card', `Decision card "${cardId}" does not exist.`);
      }
      throw err;
    }
    if (card.botId !== binding.boundBotId) return deny('deny_card_binding_mismatch', 'Live decision card botId does not match room binding.');
    if (card.status === 'revoked' || card.revokedAt !== null) return deny('deny_card_revoked', `Decision card "${cardId}" has been revoked.`);
    if (card.status !== 'approved_persisted') return deny('deny_card_not_approved', `Decision card "${cardId}" status is "${card.status}".`);
    if (card.serverReceiptId === null || card.serverReceiptId.trim().length === 0) return deny('deny_card_missing_receipt', `Decision card "${cardId}" lacks serverReceiptId.`);
    if (card.decidedBy === null || !room.ownerIds.has(card.decidedBy)) {
      return deny('deny_card_approver_not_owner', `Decision card "${cardId}" approver is not a verified owner of room "${room.id}".`);
    }
    if (card.policyEpoch !== this.decisionService.getCurrentPolicyEpoch()) return deny('deny_stale_policy_epoch', `Decision card policyEpoch (${card.policyEpoch}) is stale.`);
    if (card.controlEpoch !== this.decisionService.getCurrentControlEpoch()) return deny('deny_stale_control_epoch', `Decision card controlEpoch (${card.controlEpoch}) is stale.`);
    if (card.riskLevel !== 'high_irreversible') return deny('deny_card_risk_mismatch', `Decision card riskLevel "${card.riskLevel}" cannot unlock high_risk tools.`);
    if (!hasCompleteDoubleConfirm(card)) return deny('deny_card_double_confirm_incomplete', `Decision card "${cardId}" lacks completed double confirmation.`);

    const evaluation = evaluateToolExecutionPolicy({ trustLevel: effectiveTrustLevel, riskClass: 'high_risk', hasVerifiedHighRiskApproval: true, decisionCardId: cardId });
    if (!evaluation.allowed) return { toolName, riskClass, decisionCardId: cardId, targetBotId: expectedBotId, evaluation, consumedCard: false };

    this.consumedCardIds.add(cardId);
    return { toolName, riskClass, decisionCardId: cardId, targetBotId: expectedBotId, evaluation, consumedCard: true };
  }
}
