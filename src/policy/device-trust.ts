import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Sha256HexSchema } from '@contracts/identity';
import {
  DeviceTrustSessionSchema,
  DualDeviceReviewConflictSchema,
  type DeviceTrustSession,
  type DualDeviceReviewConflict,
} from '@contracts/devices-recovery';
import { parseTimestampMs, PolicyTimestampSchema } from './timestamps';

/**
 * Wave 2 Slot 4 — F06 Controlled Device Trust & F08 Concurrent Dual-Device Review/Revocation Policy
 * Covers:
 * - US-045 (F06): Controlled HTTPS device trust enrollment, independent per-device identity/token,
 *   explicit unbind -> immediate controlEpoch bump + screen-clear signal, and 100% rejection of
 *   post-unbind deep-links, cached receipts, notifications, search queries, and badge counts.
 * - US-044 (F08): Simultaneous Mac & iPhone review on same version (approve vs return) AND
 *   concurrent revocation vs approve race (both orders), plus evidence revision invalidating
 *   stale approval on Opp A while leaving Opp B intact.
 * - US-102 (F08): Phone cancel vs desktop reassign race (both orders), duplicate-click idempotency,
 *   in-flight old-executor check (no double-run), and late stale result quarantine.
 */

export class DeviceTrustPolicyError extends Error {
  readonly code: string;
  readonly httpStatus: 401 | 403 | 404 | 409 | 412 | 422;
  readonly clearClientCache: boolean;

  constructor(
    code: string,
    message: string,
    httpStatus: 401 | 403 | 404 | 409 | 412 | 422 = 422,
    clearClientCache = false,
  ) {
    super(message);
    this.name = 'DeviceTrustPolicyError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.clearClientCache = clearClientCache;
  }
}

export type DeviceAccessVector =
  | 'api_request'
  | 'deep_link'
  | 'cached_receipt'
  | 'notification_fetch'
  | 'badge_count'
  | 'search_query';

export interface EnrollTrustedDeviceInput {
  tenantId: string;
  actorId: string;
  sessionId: string;
  deviceId: string;
  deviceKind: DeviceTrustSession['deviceKind'];
  deviceLabel: string;
  originUrl: string;
  independentIdentityVerified: boolean;
  controlEpochAtBind?: number;
  now?: string;
}

export interface EnrollTrustedDeviceResult {
  session: DeviceTrustSession;
  /** Independent per-device secret token returned once at enrollment */
  deviceToken: string;
  tokenDigestSha256: string;
}

export interface DeviceRevocationAuditRecord {
  auditId: string;
  deviceTrustId: string;
  tenantId: string;
  targetActorId: string;
  targetDeviceId: string;
  revokedByActorId: string;
  revokedFromDeviceId: string | null;
  reason: string;
  controlEpochBefore: number;
  controlEpochAfter: number;
  screenClearSignalIssued: true;
  deepLinksRejected: true;
  revokedAt: string;
}

export interface UnbindDeviceResult {
  session: DeviceTrustSession;
  audit: DeviceRevocationAuditRecord;
  screenClearSignal: true;
  clientCacheCleared: true;
  newControlEpoch: number;
  otherTrustedDeviceIds: string[];
}

export type DeviceAccessVerificationResult =
  | {
      allowed: true;
      session: DeviceTrustSession;
      currentControlEpoch: number;
    }
  | {
      allowed: false;
      httpStatus: 401;
      code: 'UNAUTHENTICATED_CLEAR_SCREEN';
      reason: string;
      vector: DeviceAccessVector;
      clearClientCache: true;
      screenClearSignal: true;
      hideCountsAndPreviews: true;
      canSelfRecover: false;
    };

interface InternalDeviceRecord {
  session: DeviceTrustSession;
  tokenDigestSha256: string;
}

const DEVICE_DECISION_ACTIONS = ['approve', 'return_for_revision', 'revoke', 'cancel', 'reassign'] as const;
export type DualDeviceDecisionAction = (typeof DEVICE_DECISION_ACTIONS)[number];

export type VersionedResourceStatus =
  | 'pending_review'
  | 'approved'
  | 'returned_for_revision'
  | 'revoked_invalidated'
  | 'cancelled'
  | 'reassigned'
  | 'invalidated_by_evidence';

export interface CommittedDecisionRecord {
  decisionId: string;
  operationId: string;
  action: DualDeviceDecisionAction;
  actorId: string;
  deviceId: string;
  deviceTrustId: string | null;
  previousVersion: number;
  committedVersion: number;
  policyEpoch: number;
  controlEpoch: number;
  reason: string | null;
  effectiveExecutorId: string | null;
  inFlightOldExecutorAuditRequired: boolean;
  priorApprovalInvalidated: boolean;
  committedAt: string;
}

export interface LateStaleResultRecord {
  staleResultId: string;
  sourceDeviceId: string;
  sourceExecutorId: string;
  reportedForVersion: number;
  currentVersionAtArrival: number;
  payloadSummary: string;
  overwroteActiveDecision: false;
  receivedAt: string;
}

export interface VersionedDecisionResource {
  resourceType: DualDeviceReviewConflict['resourceType'];
  resourceId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  version: number;
  evidenceVersion: number;
  policyEpoch: number;
  controlEpoch: number;
  status: VersionedResourceStatus;
  effectiveExecutorId: string | null;
  dispatchCount: number;
  maxConcurrentDispatches: 1;
  activeDecision: CommittedDecisionRecord | null;
  decisionLog: CommittedDecisionRecord[];
  conflicts: DualDeviceReviewConflict[];
  lateStaleResults: LateStaleResultRecord[];
  updatedAt: string;
}

export interface SubmitDualDeviceDecisionInput {
  resourceType: DualDeviceReviewConflict['resourceType'];
  resourceId: string;
  tenantId: string;
  projectId: string;
  opportunityId?: string;
  action: DualDeviceDecisionAction;
  actorId: string;
  deviceId: string;
  deviceTrustId?: string;
  deviceToken?: string;
  operationId: string;
  idempotencyKey?: string | null;
  expectedIfMatchVersion: number;
  expectedPolicyEpoch?: number;
  expectedControlEpoch?: number;
  /** Initial controlEpoch when bootstrapping a brand-new resource (opportunity partition or tenant wildcard). */
  initialControlEpoch?: number;
  /** Attempt 4 Point 4 (Codex R4 N3): Authoritative effective partition controlEpoch aligned with route guard. */
  currentPartitionEpoch?: number;
  reason?: string;
  reassignToExecutorId?: string;
  now?: string;
}

export type SubmitDualDeviceDecisionResult =
  | {
      committed: true;
      replayed: boolean;
      httpStatus: 200;
      resource: VersionedDecisionResource;
      decision: CommittedDecisionRecord;
      priorApprovalInvalidated: boolean;
    }
  | {
      committed: false;
      replayed: false;
      httpStatus: 401;
      code: 'UNAUTHENTICATED_CLEAR_SCREEN';
      message: string;
      clearClientCache: true;
      screenClearSignal: true;
    }
  | {
      committed: false;
      replayed: false;
      httpStatus: 409 | 412;
      code:
        | 'PRECONDITION_VERSION_MISMATCH'
        | 'CONFLICT_PARAMS_OR_INVALIDATED'
        | 'CONTROL_EPOCH_STALE';
      message: string;
      conflict: DualDeviceReviewConflict | null;
      latestResource: VersionedDecisionResource;
      latestDecision: CommittedDecisionRecord | null;
      diffSummary: string;
      silentOverwritePrevented: true;
    };

// Match the runtime's 24-hour session lifetime.
const DEVICE_TRUST_TTL_MS = 24 * 60 * 60 * 1000;

function isDeviceRevoked(session: DeviceTrustSession): boolean {
  return session.trustStatus !== 'trusted' || session.unboundAt !== null || session.controlEpochAtRevoke !== null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function constantTimeDigestEquals(aHex: string, bHex: string): boolean {
  if (!Sha256HexSchema.safeParse(bHex).success) return false;
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function nowIso(now?: string): string {
  return now === undefined ? new Date().toISOString() : PolicyTimestampSchema.parse(now);
}

function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function isLoopbackOrigin(originUrl: string): boolean {
  try {
    const parsed = new URL(originUrl);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

export function assertF06OriginHttps(originUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(originUrl);
  } catch {
    throw new DeviceTrustPolicyError(
      'F06_INVALID_ORIGIN',
      `Invalid originUrl for controlled device trust: "${originUrl}"`,
      422,
    );
  }
  const loopback = isLoopbackOrigin(originUrl);
  if (!loopback && parsed.protocol !== 'https:') {
    throw new DeviceTrustPolicyError(
      'F06_HTTPS_REQUIRED',
      `F06 requires HTTPS for non-loopback controlled device trust origin "${originUrl}"`,
      403,
    );
  }
  if (loopback && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DeviceTrustPolicyError(
      'F06_INVALID_PROTOCOL',
      `Unsupported protocol "${parsed.protocol}" for controlled device trust`,
      422,
    );
  }
}

/**
 * Authoritative Policy Engine for F06 (Controlled Device Trust) & F08 (Concurrent Dual-Device Race).
 */
export class DeviceTrustPolicyService {
  private readonly devicesById = new Map<string, InternalDeviceRecord>();
  private readonly tenantControlEpochs = new Map<string, number>();
  private readonly revocationAudits: DeviceRevocationAuditRecord[] = [];
  private readonly resources = new Map<string, VersionedDecisionResource>();
  private readonly opReplayCache = new Map<
    string,
    { paramsHash: string; result: SubmitDualDeviceDecisionResult }
  >();

  constructor() {
    this.seedDefaultDemoResources();
  }

  private seedDefaultDemoResources(): void {
    const ts = '2026-12-28T00:00:00.000Z';
    this.ensureResource({
      resourceType: 'deliverable_draft',
      resourceId: 'drf_alpha_001',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      initialVersion: 2,
      evidenceVersion: 1,
      policyEpoch: 1,
      controlEpoch: 1,
      now: ts,
    });
    this.ensureResource({
      resourceType: 'deliverable_draft',
      resourceId: 'drf_beta_002',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_b',
      opportunityId: 'opp_beta_002',
      initialVersion: 1,
      evidenceVersion: 1,
      policyEpoch: 1,
      controlEpoch: 1,
      now: ts,
    });
    this.ensureResource({
      resourceType: 'work_item',
      resourceId: 'wi_alpha_001',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      initialVersion: 2,
      evidenceVersion: 1,
      policyEpoch: 1,
      controlEpoch: 1,
      effectiveExecutorId: 'exec_bot_old_a',
      now: ts,
    });
  }

  getControlEpoch(tenantId: string): number {
    return this.tenantControlEpochs.get(tenantId) ?? 1;
  }

  bumpControlEpoch(tenantId: string, minimumNext?: number): number {
    const current = this.getControlEpoch(tenantId);
    const next = Math.max(current + 1, minimumNext ?? current + 1);
    this.tenantControlEpochs.set(tenantId, next);
    return next;
  }

  getDeviceRecord(
    deviceTrustId: string,
  ): { session: DeviceTrustSession; tokenDigestSha256: string } | null {
    const rec = this.devicesById.get(deviceTrustId);
    if (!rec) return null;
    return {
      session: structuredClone(rec.session),
      tokenDigestSha256: rec.tokenDigestSha256,
    };
  }

  hydrateDevicesFromPersisted(
    rows: readonly {
      deviceTrustId: string;
      tenantId: string;
      actorId: string;
      sessionId: string;
      deviceId: string;
      deviceKind: 'mac_web' | 'iphone_safari' | 'desktop_tauri' | 'mobile_rn';
      deviceLabel: string;
      originUrl: string;
      trustStatus: 'trusted' | 'unbound_revoked';
      controlEpochAtBind: number;
      controlEpochAtRevoke: number | null;
      boundAt: string;
      unboundAt: string | null;
      tokenDigestSha256: string | null;
    }[],
  ): void {
    for (const row of rows) {
      const session = DeviceTrustSessionSchema.parse({
        deviceTrustId: row.deviceTrustId,
        tenantId: row.tenantId,
        actorId: row.actorId,
        sessionId: row.sessionId,
        deviceId: row.deviceId,
        deviceKind: row.deviceKind,
        deviceLabel: row.deviceLabel,
        originUrl: row.originUrl,
        httpsRequiredForNonLoopback: true,
        independentIdentityVerified: true,
        trustStatus: row.trustStatus,
        controlEpochAtBind: row.controlEpochAtBind,
        controlEpochAtRevoke: row.controlEpochAtRevoke,
        deepLinksRejectedAfterUnbind: true,
        clientCacheClearedOnUnbind: true,
        boundAt: PolicyTimestampSchema.parse(row.boundAt),
        unboundAt: row.unboundAt === null ? null : PolicyTimestampSchema.parse(row.unboundAt),
      });
      const existing = this.devicesById.get(row.deviceTrustId);
      if (existing && isDeviceRevoked(existing.session) && !isDeviceRevoked(session)) continue;
      this.devicesById.set(row.deviceTrustId, {
        session,
        tokenDigestSha256:
          row.tokenDigestSha256 ?? existing?.tokenDigestSha256 ?? '',
      });
      if (
        row.controlEpochAtRevoke !== null &&
        row.controlEpochAtRevoke > this.getControlEpoch(row.tenantId)
      ) {
        this.tenantControlEpochs.set(row.tenantId, row.controlEpochAtRevoke);
      }
    }
  }

  /**
   * Commit-Before-Publish: Computes device enrollment without mutating live maps.
   * Call `publishEnrolledDevice` strictly AFTER PG18 COMMIT succeeds.
   */
  stageEnrollDevice(input: EnrollTrustedDeviceInput): EnrollTrustedDeviceResult {
    assertF06OriginHttps(input.originUrl);

    if (input.independentIdentityVerified !== true) {
      throw new DeviceTrustPolicyError(
        'F06_INDEPENDENT_IDENTITY_REQUIRED',
        'Controlled device enrollment requires independent identity verification per device',
        403,
      );
    }

    for (const existing of this.devicesById.values()) {
      if (existing.session.sessionId === input.sessionId) {
        throw new DeviceTrustPolicyError(
          'F06_SESSION_ID_ALREADY_BOUND',
          'Cannot reuse an existing or previously revoked sessionId for device enrollment',
          409,
        );
      }
    }

    const ts = nowIso(input.now);
    const currentEpoch = Math.max(
      this.getControlEpoch(input.tenantId),
      input.controlEpochAtBind ?? 1,
    );

    const deviceTrustId = `devt_${input.deviceKind.replace(/_/g, '')}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const session = DeviceTrustSessionSchema.parse({
      deviceTrustId,
      tenantId: input.tenantId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      deviceId: input.deviceId,
      deviceKind: input.deviceKind,
      deviceLabel: input.deviceLabel,
      originUrl: input.originUrl,
      httpsRequiredForNonLoopback: true,
      independentIdentityVerified: true,
      trustStatus: 'trusted',
      controlEpochAtBind: currentEpoch,
      controlEpochAtRevoke: null,
      deepLinksRejectedAfterUnbind: true,
      clientCacheClearedOnUnbind: true,
      boundAt: ts,
      unboundAt: null,
    });

    const deviceToken = `dtok_${randomBytes(24).toString('hex')}`;
    const tokenDigestSha256 = sha256Hex(deviceToken);

    return {
      session,
      deviceToken,
      tokenDigestSha256,
    };
  }

  publishEnrolledDevice(staged: EnrollTrustedDeviceResult): void {
    const existing = this.devicesById.get(staged.session.deviceTrustId);
    if (existing && isDeviceRevoked(existing.session)) return;
    const existingEpoch = this.getControlEpoch(staged.session.tenantId);
    if (staged.session.controlEpochAtBind > existingEpoch) {
      this.tenantControlEpochs.set(
        staged.session.tenantId,
        staged.session.controlEpochAtBind,
      );
    }
    this.devicesById.set(staged.session.deviceTrustId, {
      session: structuredClone(staged.session),
      tokenDigestSha256: staged.tokenDigestSha256,
    });
  }

  /**
   * Commit-Before-Publish: Computes device unbind without mutating live maps or epoch.
   * Call `publishUnboundDevice` strictly AFTER PG18 COMMIT succeeds.
   */
  stageUnbindDevice(params: {
    deviceTrustId: string;
    tenantId: string;
    revokedByActorId: string;
    revokedByRole: string;
    revokedFromDeviceId?: string | null;
    reason?: string;
    minimumEpochAfter?: number;
    now?: string;
  }): UnbindDeviceResult & { tokenDigestSha256: string } {
    const rec = this.devicesById.get(params.deviceTrustId);
    if (!rec || rec.session.tenantId !== params.tenantId) {
      throw new DeviceTrustPolicyError(
        'DEVICE_TRUST_NOT_FOUND',
        'Trusted device not found',
        404,
      );
    }

    const isSelf = rec.session.actorId === params.revokedByActorId;
    const isAdmin =
      params.revokedByRole === 'sme_owner' ||
      params.revokedByRole === 'opportunity_approver';
    if (!isSelf && !isAdmin) {
      throw new DeviceTrustPolicyError(
        'FORBIDDEN_DEVICE_UNBIND',
        'Only the device owner or an authorized tenant approver may unbind this device',
        403,
      );
    }

    const ts = nowIso(params.now);
    const epochBefore = this.getControlEpoch(params.tenantId);
    const epochAfter = Math.max(
      epochBefore + 1,
      rec.session.controlEpochAtBind + 1,
      params.minimumEpochAfter ?? 0,
    );

    const updatedSession = DeviceTrustSessionSchema.parse({
      ...rec.session,
      trustStatus: 'unbound_revoked',
      controlEpochAtRevoke: epochAfter,
      unboundAt: ts,
    });

    const audit: DeviceRevocationAuditRecord = {
      auditId: makeId('daud'),
      deviceTrustId: updatedSession.deviceTrustId,
      tenantId: updatedSession.tenantId,
      targetActorId: updatedSession.actorId,
      targetDeviceId: updatedSession.deviceId,
      revokedByActorId: params.revokedByActorId,
      revokedFromDeviceId: params.revokedFromDeviceId ?? null,
      reason: params.reason ?? 'device_unbound_or_lost',
      controlEpochBefore: epochBefore,
      controlEpochAfter: epochAfter,
      screenClearSignalIssued: true,
      deepLinksRejected: true,
      revokedAt: ts,
    };

    const otherTrustedDeviceIds = Array.from(this.devicesById.values())
      .filter(
        (other) =>
          other.session.tenantId === params.tenantId &&
          other.session.actorId === updatedSession.actorId &&
          other.session.deviceTrustId !== updatedSession.deviceTrustId &&
          other.session.trustStatus === 'trusted',
      )
      .map((other) => other.session.deviceTrustId)
      .sort((a, b) => a.localeCompare(b));

    return {
      session: updatedSession,
      audit,
      screenClearSignal: true,
      clientCacheCleared: true,
      newControlEpoch: epochAfter,
      otherTrustedDeviceIds,
      tokenDigestSha256: rec.tokenDigestSha256,
    };
  }

  publishUnboundDevice(
    staged: UnbindDeviceResult & { tokenDigestSha256?: string },
  ): void {
    const existing = this.devicesById.get(staged.session.deviceTrustId);
    this.devicesById.set(staged.session.deviceTrustId, {
      session: structuredClone(staged.session),
      tokenDigestSha256:
        staged.tokenDigestSha256 ?? existing?.tokenDigestSha256 ?? '',
    });
    const current = this.getControlEpoch(staged.session.tenantId);
    if (staged.newControlEpoch > current) {
      this.tenantControlEpochs.set(
        staged.session.tenantId,
        staged.newControlEpoch,
      );
    }
    this.revocationAudits.push(structuredClone(staged.audit));
  }

  /**
   * Commit-Before-Publish: Evaluates a dual-device decision on an isolated staged
   * copy so live memory is NEVER mutated before PG18 COMMIT succeeds.
   */
  stageSubmitDualDeviceDecision(input: SubmitDualDeviceDecisionInput): {
    result: SubmitDualDeviceDecisionResult;
    nextResource: VersionedDecisionResource | null;
    nextReplayCache: Record<
      string,
      { paramsHash: string; result: SubmitDualDeviceDecisionResult }
    >;
    nextTenantEpoch: number;
  } {
    const shadow = new DeviceTrustPolicyService();
    shadow.resources.clear();
    shadow.devicesById.clear();
    shadow.tenantControlEpochs.clear();
    shadow.opReplayCache.clear();

    const curEpoch = this.getControlEpoch(input.tenantId);
    shadow.tenantControlEpochs.set(input.tenantId, curEpoch);

    const existingRes = this.getResource(
      input.tenantId,
      input.resourceType,
      input.resourceId,
    );
    if (existingRes) {
      shadow.resources.set(
        shadow.resourceKey(input.tenantId, input.resourceType, input.resourceId),
        structuredClone(existingRes),
      );
    }
    if (input.deviceTrustId) {
      const devRec = this.devicesById.get(input.deviceTrustId);
      if (devRec) {
        shadow.devicesById.set(input.deviceTrustId, structuredClone(devRec));
      }
    }
    const replayEntries = this.exportReplayCacheForResource(
      input.tenantId,
      input.resourceType,
      input.resourceId,
    );
    for (const [k, v] of Object.entries(replayEntries)) {
      shadow.opReplayCache.set(k, structuredClone(v));
    }

    const result = shadow.submitDualDeviceDecision(input);
    const nextResource = shadow.getResource(
      input.tenantId,
      input.resourceType,
      input.resourceId,
    );
    const nextReplayCache = shadow.exportReplayCacheForResource(
      input.tenantId,
      input.resourceType,
      input.resourceId,
    );
    return {
      result,
      nextResource,
      nextReplayCache,
      nextTenantEpoch: shadow.getControlEpoch(input.tenantId),
    };
  }

  publishDualDeviceDecision(
    tenantId: string,
    resourceType: DualDeviceReviewConflict['resourceType'],
    resourceId: string,
    staged: {
      nextResource: VersionedDecisionResource | null;
      nextReplayCache: Record<
        string,
        { paramsHash: string; result: SubmitDualDeviceDecisionResult }
      >;
      nextTenantEpoch: number;
    },
  ): void {
    if (staged.nextResource) {
      const key = this.resourceKey(tenantId, resourceType, resourceId);
      this.resources.set(key, structuredClone(staged.nextResource));
    }
    for (const [scopeKey, entry] of Object.entries(staged.nextReplayCache)) {
      this.opReplayCache.set(scopeKey, structuredClone(entry));
    }
    const existingEpoch = this.getControlEpoch(tenantId);
    if (staged.nextTenantEpoch > existingEpoch) {
      this.tenantControlEpochs.set(tenantId, staged.nextTenantEpoch);
    }
  }

  /**
   * F06 / US-045: Enroll a controlled trusted device with independent identity & per-device token.
   */
  enrollDevice(input: EnrollTrustedDeviceInput): EnrollTrustedDeviceResult {
    const staged = this.stageEnrollDevice(input);
    this.publishEnrolledDevice(staged);
    return {
      session: structuredClone(staged.session),
      deviceToken: staged.deviceToken,
      tokenDigestSha256: staged.tokenDigestSha256,
    };
  }

  /**
   * F06 / US-045: Explicitly unbind a device, immediately bumping controlEpoch,
   * issuing screen-clear signal, and leaving other trusted devices intact.
   */
  unbindDevice(params: {
    deviceTrustId: string;
    tenantId: string;
    revokedByActorId: string;
    revokedByRole: string;
    revokedFromDeviceId?: string | null;
    reason?: string;
    now?: string;
  }): UnbindDeviceResult {
    const rec = this.devicesById.get(params.deviceTrustId);
    if (!rec || rec.session.tenantId !== params.tenantId) {
      throw new DeviceTrustPolicyError(
        'DEVICE_TRUST_NOT_FOUND',
        'Trusted device not found',
        404,
      );
    }

    const isSelf = rec.session.actorId === params.revokedByActorId;
    const isAdmin =
      params.revokedByRole === 'sme_owner' ||
      params.revokedByRole === 'opportunity_approver';
    if (!isSelf && !isAdmin) {
      throw new DeviceTrustPolicyError(
        'FORBIDDEN_DEVICE_UNBIND',
        'Only the device owner or an authorized tenant approver may unbind this device',
        403,
      );
    }

    const ts = nowIso(params.now);
    const epochBefore = this.getControlEpoch(params.tenantId);
    const epochAfter = this.bumpControlEpoch(
      params.tenantId,
      Math.max(epochBefore + 1, rec.session.controlEpochAtBind + 1),
    );

    const updatedSession = DeviceTrustSessionSchema.parse({
      ...rec.session,
      trustStatus: 'unbound_revoked',
      controlEpochAtRevoke: epochAfter,
      unboundAt: ts,
    });

    rec.session = updatedSession;

    const audit: DeviceRevocationAuditRecord = {
      auditId: makeId('daud'),
      deviceTrustId: updatedSession.deviceTrustId,
      tenantId: updatedSession.tenantId,
      targetActorId: updatedSession.actorId,
      targetDeviceId: updatedSession.deviceId,
      revokedByActorId: params.revokedByActorId,
      revokedFromDeviceId: params.revokedFromDeviceId ?? null,
      reason: params.reason ?? 'device_unbound_or_lost',
      controlEpochBefore: epochBefore,
      controlEpochAfter: epochAfter,
      screenClearSignalIssued: true,
      deepLinksRejected: true,
      revokedAt: ts,
    };
    this.revocationAudits.push(audit);

    const otherTrustedDeviceIds = Array.from(this.devicesById.values())
      .filter(
        (other) =>
          other.session.tenantId === params.tenantId &&
          other.session.actorId === updatedSession.actorId &&
          other.session.deviceTrustId !== updatedSession.deviceTrustId &&
          other.session.trustStatus === 'trusted',
      )
      .map((other) => other.session.deviceTrustId)
      .sort((a, b) => a.localeCompare(b));

    return {
      session: structuredClone(updatedSession),
      audit,
      screenClearSignal: true,
      clientCacheCleared: true,
      newControlEpoch: epochAfter,
      otherTrustedDeviceIds,
    };
  }

  /**
   * F06 / US-045: Strictly verifies every device access vector:
   * - api_request, deep_link, cached_receipt, notification_fetch, badge_count, search_query
   * Any unbound/revoked device or invalid token is unconditionally rejected with 401 + screen-clear.
   */
  verifyDeviceAccess(params: {
    deviceTrustId: string;
    deviceToken: string;
    tenantId?: string;
    actorId?: string;
    deviceId?: string;
    vector: DeviceAccessVector;
    targetPath?: string;
    now?: string;
  }): DeviceAccessVerificationResult {
    const rec = this.devicesById.get(params.deviceTrustId);
    const deny = (reason: string): DeviceAccessVerificationResult => ({
      allowed: false,
      httpStatus: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      reason,
      vector: params.vector,
      clearClientCache: true,
      screenClearSignal: true,
      hideCountsAndPreviews: true,
      canSelfRecover: false,
    });

    if (!rec) {
      return deny('Unknown device trust session; screen and local cache must clear');
    }
    if (params.tenantId !== undefined && rec.session.tenantId !== params.tenantId) {
      return deny('Tenant mismatch for device trust session');
    }
    if (params.actorId !== undefined && rec.session.actorId !== params.actorId) {
      return deny('Actor mismatch for independent device identity');
    }
    if (params.deviceId !== undefined && rec.session.deviceId !== params.deviceId) {
      return deny('Device mismatch for independent device identity');
    }
    if (isDeviceRevoked(rec.session)) {
      return deny(
        `Device "${rec.session.deviceId}" was unbound at epoch ${rec.session.controlEpochAtRevoke}; ${params.vector} rejected and local cache must clear`,
      );
    }

    const nowMs = params.now === undefined ? Date.now() : parseTimestampMs(params.now);
    const boundMs = parseTimestampMs(rec.session.boundAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(boundMs) ||
      nowMs < boundMs || nowMs - boundMs >= DEVICE_TRUST_TTL_MS) {
      return deny('Device trust binding is expired or outside its validity window');
    }
    if (typeof params.deviceToken !== 'string' ||
      !constantTimeDigestEquals(sha256Hex(params.deviceToken), rec.tokenDigestSha256)) {
      return deny('Invalid independent device token');
    }

    return {
      allowed: true,
      session: structuredClone(rec.session),
      currentControlEpoch: this.getControlEpoch(rec.session.tenantId),
    };
  }

  /**
   * F06 / US-045: Unbound devices CANNOT self-restore permissions.
   */
  attemptSelfRestore(params: {
    deviceTrustId: string;
    deviceToken: string;
  }): never {
    const rec = this.devicesById.get(params.deviceTrustId);
    if (!rec || isDeviceRevoked(rec.session)) {
      throw new DeviceTrustPolicyError(
        'F06_SELF_RESTORE_FORBIDDEN',
        'Unbound device cannot self-restore trust; fresh pairing and independent re-authentication are required',
        401,
        true,
      );
    }
    throw new DeviceTrustPolicyError(
      'F06_SELF_RESTORE_NOT_APPLICABLE',
      'Device is already trusted; self-restore endpoint is not applicable',
      409,
    );
  }

  getDeviceSession(deviceTrustId: string): DeviceTrustSession | null {
    const rec = this.devicesById.get(deviceTrustId);
    return rec ? structuredClone(rec.session) : null;
  }

  listDevicesForActor(tenantId: string, actorId: string): DeviceTrustSession[] {
    return Array.from(this.devicesById.values())
      .filter(
        (r) =>
          r.session.tenantId === tenantId && r.session.actorId === actorId,
      )
      .map((r) => structuredClone(r.session))
      .sort((a, b) => a.boundAt.localeCompare(b.boundAt));
  }

  listRevocationAudits(tenantId: string): DeviceRevocationAuditRecord[] {
    return this.revocationAudits
      .filter((a) => a.tenantId === tenantId)
      .map((a) => structuredClone(a));
  }

  // ============================================================================
  // F08 / US-044 / US-102 — Concurrent Dual-Device Review & Revocation CAS Engine
  // ============================================================================

  private resourceKey(
    tenantId: string,
    resourceType: DualDeviceReviewConflict['resourceType'],
    resourceId: string,
  ): string {
    return `${tenantId}::${resourceType}::${resourceId}`;
  }

  ensureResource(params: {
    resourceType: DualDeviceReviewConflict['resourceType'];
    resourceId: string;
    tenantId: string;
    projectId: string;
    opportunityId?: string;
    initialVersion?: number;
    evidenceVersion?: number;
    policyEpoch?: number;
    controlEpoch?: number;
    effectiveExecutorId?: string | null;
    now?: string;
  }): VersionedDecisionResource {
    const key = this.resourceKey(
      params.tenantId,
      params.resourceType,
      params.resourceId,
    );
    const existing = this.resources.get(key);
    if (existing) {
      return structuredClone(existing);
    }
    const created: VersionedDecisionResource = {
      resourceType: params.resourceType,
      resourceId: params.resourceId,
      tenantId: params.tenantId,
      projectId: params.projectId,
      opportunityId: params.opportunityId ?? params.resourceId,
      version: params.initialVersion ?? 1,
      evidenceVersion: params.evidenceVersion ?? 1,
      policyEpoch: params.policyEpoch ?? 1,
      controlEpoch:
        params.controlEpoch ?? this.getControlEpoch(params.tenantId),
      status: 'pending_review',
      effectiveExecutorId: params.effectiveExecutorId ?? null,
      dispatchCount: 0,
      maxConcurrentDispatches: 1,
      activeDecision: null,
      decisionLog: [],
      conflicts: [],
      lateStaleResults: [],
      updatedAt: nowIso(params.now),
    };
    this.resources.set(key, created);
    return structuredClone(created);
  }

  getResource(
    tenantId: string,
    resourceType: DualDeviceReviewConflict['resourceType'],
    resourceId: string,
  ): VersionedDecisionResource | null {
    const res = this.resources.get(
      this.resourceKey(tenantId, resourceType, resourceId),
    );
    return res ? structuredClone(res) : null;
  }

  hydrateResourcesFromPersisted(
    resources: readonly VersionedDecisionResource[],
    replayCachesByKey?: ReadonlyMap<
      string,
      Record<
        string,
        { paramsHash: string; result: SubmitDualDeviceDecisionResult }
      >
    >,
  ): void {
    for (const res of resources) {
      const key = this.resourceKey(
        res.tenantId,
        res.resourceType,
        res.resourceId,
      );
      this.resources.set(key, structuredClone(res));
      // Attempt 5 Fix 4 (Grok R5 P2-5): NEVER raise tenant-wide controlEpoch from an
      // opportunity-scoped resource's controlEpoch — only tenant-scoped (`!res.opportunityId`) rows!
      if (!res.opportunityId) {
        const existingEpoch = this.getControlEpoch(res.tenantId);
        if (res.controlEpoch > existingEpoch) {
          this.tenantControlEpochs.set(res.tenantId, res.controlEpoch);
        }
      }
      const replayMap = replayCachesByKey?.get(key);
      if (replayMap) {
        for (const [scopeKey, entry] of Object.entries(replayMap)) {
          this.opReplayCache.set(scopeKey, structuredClone(entry));
        }
      }
    }
  }

  exportReplayCacheForResource(
    tenantId: string,
    resourceType: DualDeviceReviewConflict['resourceType'],
    resourceId: string,
  ): Record<
    string,
    { paramsHash: string; result: SubmitDualDeviceDecisionResult }
  > {
    const prefix = `${tenantId}::${resourceType}::${resourceId}::`;
    const out: Record<
      string,
      { paramsHash: string; result: SubmitDualDeviceDecisionResult }
    > = {};
    for (const [scopeKey, entry] of this.opReplayCache.entries()) {
      if (scopeKey.startsWith(prefix)) {
        out[scopeKey] = structuredClone(entry);
      }
    }
    return out;
  }

  captureResourceSnapshot(
    tenantId: string,
    resourceType: DualDeviceReviewConflict['resourceType'],
    resourceId: string,
  ): {
    resource: VersionedDecisionResource | null;
    replayCache: Record<
      string,
      { paramsHash: string; result: SubmitDualDeviceDecisionResult }
    >;
  } {
    const key = this.resourceKey(tenantId, resourceType, resourceId);
    const existing = this.resources.get(key);
    return {
      resource: existing ? structuredClone(existing) : null,
      replayCache: this.exportReplayCacheForResource(
        tenantId,
        resourceType,
        resourceId,
      ),
    };
  }

  restoreResourceSnapshot(
    tenantId: string,
    resourceType: DualDeviceReviewConflict['resourceType'],
    resourceId: string,
    snapshot: {
      resource: VersionedDecisionResource | null;
      replayCache: Record<
        string,
        { paramsHash: string; result: SubmitDualDeviceDecisionResult }
      >;
    },
  ): void {
    const key = this.resourceKey(tenantId, resourceType, resourceId);
    if (snapshot.resource) {
      this.resources.set(key, structuredClone(snapshot.resource));
    } else {
      this.resources.delete(key);
    }
    const prefix = `${tenantId}::${resourceType}::${resourceId}::`;
    for (const scopeKey of Array.from(this.opReplayCache.keys())) {
      if (scopeKey.startsWith(prefix)) {
        this.opReplayCache.delete(scopeKey);
      }
    }
    for (const [scopeKey, entry] of Object.entries(snapshot.replayCache)) {
      this.opReplayCache.set(scopeKey, structuredClone(entry));
    }
  }

  syncTenantControlEpoch(tenantId: string, epoch: number): void {
    const current = this.getControlEpoch(tenantId);
    if (epoch > current) {
      this.tenantControlEpochs.set(tenantId, epoch);
    }
  }

  /**
   * F08 / US-044 / US-102: Atomic compare-and-swap serialization for dual-device decisions.
   * - Verifies F06 device trust if `deviceTrustId` is provided (unbound -> 401 clear-screen).
   * - Deduplicates duplicate clicks by `operationId` / `idempotencyKey`.
   * - Enforces strict version + policyEpoch + controlEpoch CAS:
   *   - First valid writer wins and advances `version`.
   *   - Concurrent loser with stale `If-Match` receives `412 PRECONDITION_VERSION_MISMATCH`
   *     or `409 CONTROL_EPOCH_STALE` (if revoked first), with full `DualDeviceReviewConflict`
   *     receipt + latest decision diff and ZERO silent overwrite.
   *   - Revoke arriving AFTER an approve explicitly invalidates the prior approval (`revoked_invalidated`).
   *   - Cancel arriving BEFORE reassign leaves `dispatchCount=0`; reassign arriving BEFORE cancel
   *     requires old-executor in-flight audit (`inFlightOldExecutorAuditRequired: true`) and never double-runs.
   */
  submitDualDeviceDecision(
    input: SubmitDualDeviceDecisionInput,
  ): SubmitDualDeviceDecisionResult {
    if (!DEVICE_DECISION_ACTIONS.includes(input.action)) {
      throw new DeviceTrustPolicyError('INVALID_DEVICE_DECISION_ACTION', 'Unknown device decision action');
    }
    // 1. F06 device trust enforcement
    if (input.deviceTrustId) {
      const check = this.verifyDeviceAccess({
        deviceTrustId: input.deviceTrustId,
        deviceToken: input.deviceToken ?? '',
        tenantId: input.tenantId,
        actorId: input.actorId,
        deviceId: input.deviceId,
        vector: 'api_request',
        now: input.now,
      });
      if (!check.allowed) {
        return {
          committed: false,
          replayed: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: check.reason,
          clearClientCache: true,
          screenClearSignal: true,
        };
      }
    }

    const ts = nowIso(input.now);
    // 2. OperationId / Idempotency-Key deduplication (US-102 duplicate clicks)
    const opScopeKey = `${input.tenantId}::${input.resourceType}::${input.resourceId}::${input.idempotencyKey ?? input.operationId}`;
    const paramsHash = sha256Hex(
      JSON.stringify({
        action: input.action,
        actorId: input.actorId,
        deviceId: input.deviceId,
        expectedIfMatchVersion: input.expectedIfMatchVersion,
        reason: input.reason ?? null,
        reassignToExecutorId: input.reassignToExecutorId ?? null,
      }),
    );

    const existingReplay = this.opReplayCache.get(opScopeKey);
    if (existingReplay) {
      const res = this.getResource(
        input.tenantId,
        input.resourceType,
        input.resourceId,
      )!;
      if (existingReplay.paramsHash !== paramsHash) {
        return {
          committed: false,
          replayed: false,
          httpStatus: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message:
            'operationId / Idempotency-Key reused with different decision parameters',
          conflict: null,
          latestResource: res,
          latestDecision: res.activeDecision,
          diffSummary: '检测到相同 operationId 但参数变更，拒绝静默覆盖。',
          silentOverwritePrevented: true,
        };
      }
      if (existingReplay.result.committed) {
        // Attempt 4 Point 1 (Codex R4 A1) + Attempt 5 Fix 3 (Codex R5-1):
        // - Signed approval (`action === 'approve'`): NEVER replay if resource was cancelled,
        //   revoked, invalidated, returned, or epoch-advanced!
        // - Non-approval decision (`cancel` / `return_for_revision`): ALLOW 200 self-retry iff
        //   the live resource STILL matches this exact decision (decisionId, version, status)
        //   and was NOT invalidated or epoch-advanced!
        const cachedWasApproval =
          existingReplay.result.decision.action === 'approve';
        const invalidatedStatus =
          res.status === 'invalidated_by_evidence' ||
          res.status === 'revoked_invalidated';
        const epochStale =
          input.expectedControlEpoch !== undefined &&
          (res.controlEpoch > input.expectedControlEpoch ||
            (input.currentPartitionEpoch !== undefined &&
              input.currentPartitionEpoch > input.expectedControlEpoch));
        if (cachedWasApproval) {
          const approvalBlocked =
            invalidatedStatus ||
            res.status === 'cancelled' ||
            res.status === 'returned_for_revision' ||
            res.status !== 'approved' ||
            Boolean(res.activeDecision?.priorApprovalInvalidated);
          if (approvalBlocked || epochStale) {
            return {
              committed: false,
              replayed: false,
              httpStatus: 409,
              code: 'CONTROL_EPOCH_STALE',
              message: `目标 ${input.resourceId} 当前状态为 ${res.status}（controlEpoch=${res.controlEpoch}），禁止从 opReplayCache 重放旧审批结果`,
              conflict: null,
              latestResource: res,
              latestDecision: res.activeDecision,
              diffSummary: '目标已撤回/作废/取消，禁止重放旧批准回执。',
              silentOverwritePrevented: true,
            };
          }
        } else {
          const matchesExactDecision =
            res.activeDecision?.decisionId ===
              existingReplay.result.decision.decisionId &&
            res.version === existingReplay.result.resource.version &&
            res.status === existingReplay.result.resource.status;
          if (invalidatedStatus || epochStale || !matchesExactDecision) {
            return {
              committed: false,
              replayed: false,
              httpStatus: 409,
              code: 'CONTROL_EPOCH_STALE',
              message: `目标 ${input.resourceId} 当前状态为 ${res.status}（v${res.version}, controlEpoch=${res.controlEpoch}），禁止从 opReplayCache 重放已被取代的决议`,
              conflict: null,
              latestResource: res,
              latestDecision: res.activeDecision,
              diffSummary: '目标已推进或作废，禁止重放旧决议。',
              silentOverwritePrevented: true,
            };
          }
        }
        return {
          ...structuredClone(existingReplay.result),
          replayed: true,
        };
      }
      return structuredClone(existingReplay.result);
    }

    // 3. Load or initialize resource
    const key = this.resourceKey(
      input.tenantId,
      input.resourceType,
      input.resourceId,
    );
    let resource = this.resources.get(key);
    if (!resource) {
      this.ensureResource({
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        tenantId: input.tenantId,
        projectId: input.projectId,
        opportunityId: input.opportunityId ?? input.resourceId,
        initialVersion: Math.max(1, input.expectedIfMatchVersion),
        controlEpoch: input.initialControlEpoch,
        now: ts,
      });
      resource = this.resources.get(key)!;
    }

    // 4. Epoch & Revocation CAS check
    // Attempt 4 Point 4 (Codex R4 N3): Align domain check with route's effective partition epoch
    // so an unaffected opportunity is NEVER trapped in a dual-409 deadlock!
    const effectiveResourceControlEpoch = Math.max(
      resource.controlEpoch,
      input.currentPartitionEpoch ?? resource.controlEpoch,
    );
    const expectedPolicyStale =
      input.expectedPolicyEpoch !== undefined &&
      input.expectedPolicyEpoch !== resource.policyEpoch;
    const expectedControlStale =
      input.expectedControlEpoch !== undefined &&
      input.expectedControlEpoch !== effectiveResourceControlEpoch;

    // Special F08 rule: `revoke` is tighten-only and can supersede an already-approved
    // version if the caller targets the latest version OR explicitly revokes an active approval!
    const isPostApprovalRevoke =
      input.action === 'revoke' &&
      resource.status === 'approved' &&
      input.expectedIfMatchVersion === resource.version;

    // Detect stale version or stale epoch conflict
    if (
      !isPostApprovalRevoke &&
      (input.expectedIfMatchVersion !== resource.version ||
        expectedPolicyStale ||
        expectedControlStale)
    ) {
      const revokedFirst =
        resource.status === 'revoked_invalidated' ||
        resource.status === 'invalidated_by_evidence' ||
        expectedControlStale ||
        expectedPolicyStale;

      const loserHttpStatus: 409 | 412 = revokedFirst ? 409 : 412;
      const code = revokedFirst
        ? resource.status === 'revoked_invalidated' || expectedControlStale
          ? ('CONTROL_EPOCH_STALE' as const)
          : ('CONFLICT_PARAMS_OR_INVALIDATED' as const)
        : ('PRECONDITION_VERSION_MISMATCH' as const);

      const winnerDeviceId = resource.activeDecision?.deviceId ?? 'server_control_plane';
      let conflict: DualDeviceReviewConflict | null = null;
      if (
        winnerDeviceId !== input.deviceId &&
        resource.version > input.expectedIfMatchVersion
      ) {
        conflict = DualDeviceReviewConflictSchema.parse({
          resourceType: resource.resourceType,
          resourceId: resource.resourceId,
          tenantId: resource.tenantId,
          projectId: resource.projectId,
          winnerDeviceId,
          loserDeviceId: input.deviceId,
          expectedIfMatchVersion: input.expectedIfMatchVersion,
          committedNewVersion: resource.version,
          loserHttpStatus,
          silentOverwritePrevented: true,
          detectedAt: ts,
        });
        resource.conflicts.push(conflict);
      }

      const latestAction = resource.activeDecision?.action ?? resource.status;
      const diffSummary = revokedFirst
        ? `当前版本已升级至 v${resource.version}（controlEpoch=${resource.controlEpoch}, policyEpoch=${resource.policyEpoch}，状态=${resource.status}），原批准/旧版本请求已失效，禁止静默覆盖或重签。`
        : `设备 ${winnerDeviceId} 已先于 v${input.expectedIfMatchVersion} 提交「${latestAction}」（现版本 v${resource.version}，当前执行者=${resource.effectiveExecutorId ?? '无'}）；请先查看最新状态后再决定。`;

      const conflictResult: SubmitDualDeviceDecisionResult = {
        committed: false,
        replayed: false,
        httpStatus: loserHttpStatus,
        code,
        message: diffSummary,
        conflict,
        latestResource: structuredClone(resource),
        latestDecision: structuredClone(resource.activeDecision),
        diffSummary,
        silentOverwritePrevented: true,
      };
      this.opReplayCache.set(opScopeKey, {
        paramsHash,
        result: structuredClone(conflictResult),
      });
      return conflictResult;
    }

    // Cannot approve or reassign an already revoked / cancelled / invalidated resource without fresh revision
    if (
      (input.action === 'approve' || input.action === 'reassign') &&
      (resource.status === 'revoked_invalidated' ||
        resource.status === 'cancelled' ||
        resource.status === 'invalidated_by_evidence')
    ) {
      const conflictResult: SubmitDualDeviceDecisionResult = {
        committed: false,
        replayed: false,
        httpStatus: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: `Resource is already "${resource.status}"; "${input.action}" cannot proceed without fresh revision`,
        conflict: null,
        latestResource: structuredClone(resource),
        latestDecision: structuredClone(resource.activeDecision),
        diffSummary: `资源当前处于 ${resource.status}，已阻止 ${input.action} 启动。`,
        silentOverwritePrevented: true,
      };
      this.opReplayCache.set(opScopeKey, {
        paramsHash,
        result: structuredClone(conflictResult),
      });
      return conflictResult;
    }

    // 5. Commit atomic state transition
    const previousVersion = resource.version;
    const committedVersion = previousVersion + 1;
    let priorApprovalInvalidated = false;
    let inFlightOldExecutorAuditRequired = false;

    // Attempt 5 Fix 4 (Codex R5-2): Synchronize accepted resource's controlEpoch with the
    // validated effective partition epoch so resource/decision/serverReceipt/meta/PG all
    // report the exact same epoch (preventing immediate follow-up cancel 409!).
    if (effectiveResourceControlEpoch > resource.controlEpoch) {
      resource.controlEpoch = effectiveResourceControlEpoch;
    }

    if (input.action === 'approve') {
      resource.status = 'approved';
    } else if (input.action === 'return_for_revision') {
      resource.status = 'returned_for_revision';
    } else if (input.action === 'revoke') {
      priorApprovalInvalidated = resource.status === 'approved';
      resource.status = 'revoked_invalidated';
      resource.policyEpoch += 1;
      resource.controlEpoch = this.bumpControlEpoch(
        resource.tenantId,
        resource.controlEpoch + 1,
      );
      resource.effectiveExecutorId = null;
    } else if (input.action === 'cancel') {
      priorApprovalInvalidated = resource.status === 'approved';
      resource.status = 'cancelled';
      resource.effectiveExecutorId = null;
      // Cancel before reassign leaves dispatchCount = 0 (never launches reassign)
    } else if (input.action === 'reassign') {
      const hadPriorExecutor = resource.effectiveExecutorId !== null;
      inFlightOldExecutorAuditRequired = hadPriorExecutor;
      resource.status = 'reassigned';
      resource.effectiveExecutorId =
        input.reassignToExecutorId?.trim() || `exec_${input.actorId}`;
      // Strictly 1 active dispatch; old executor must be audited before any re-run
      resource.dispatchCount = 1;
    }

    resource.version = committedVersion;
    resource.updatedAt = ts;

    const decision: CommittedDecisionRecord = {
      decisionId: makeId('dec'),
      operationId: input.operationId,
      action: input.action,
      actorId: input.actorId,
      deviceId: input.deviceId,
      deviceTrustId: input.deviceTrustId ?? null,
      previousVersion,
      committedVersion,
      policyEpoch: resource.policyEpoch,
      controlEpoch: resource.controlEpoch,
      reason: input.reason ?? null,
      effectiveExecutorId: resource.effectiveExecutorId,
      inFlightOldExecutorAuditRequired,
      priorApprovalInvalidated,
      committedAt: ts,
    };

    resource.activeDecision = decision;
    resource.decisionLog.push(decision);

    const committedResult: SubmitDualDeviceDecisionResult = {
      committed: true,
      replayed: false,
      httpStatus: 200,
      resource: structuredClone(resource),
      decision: structuredClone(decision),
      priorApprovalInvalidated,
    };

    this.opReplayCache.set(opScopeKey, {
      paramsHash,
      result: structuredClone(committedResult),
    });

    return committedResult;
  }

  /**
   * F08 / US-044: Evidence revision invalidates stale approval on THIS resource (e.g. Opp A)
   * while strictly leaving other opportunities (e.g. Opp B) untouched!
   */
  invalidateResourceOnEvidenceRevision(params: {
    tenantId: string;
    resourceType: DualDeviceReviewConflict['resourceType'];
    resourceId: string;
    actorId: string;
    reason?: string;
    now?: string;
  }): VersionedDecisionResource {
    const key = this.resourceKey(
      params.tenantId,
      params.resourceType,
      params.resourceId,
    );
    const resource = this.resources.get(key);
    if (!resource) {
      throw new DeviceTrustPolicyError(
        'RESOURCE_NOT_FOUND',
        `Resource not found: ${params.resourceId}`,
        404,
      );
    }

    const ts = nowIso(params.now);
    const previousVersion = resource.version;
    const priorWasApproved = resource.status === 'approved';
    resource.evidenceVersion += 1;
    resource.policyEpoch += 1;
    resource.controlEpoch = this.bumpControlEpoch(
      resource.tenantId,
      resource.controlEpoch + 1,
    );
    resource.version = previousVersion + 1;
    resource.status = 'invalidated_by_evidence';
    resource.updatedAt = ts;

    const record: CommittedDecisionRecord = {
      decisionId: makeId('dec'),
      operationId: makeId('op_evrev'),
      action: 'revoke',
      actorId: params.actorId,
      deviceId: 'server_evidence_guard',
      deviceTrustId: null,
      previousVersion,
      committedVersion: resource.version,
      policyEpoch: resource.policyEpoch,
      controlEpoch: resource.controlEpoch,
      reason:
        params.reason ??
        `证据修订至 v${resource.evidenceVersion}，原批准自动失效`,
      effectiveExecutorId: null,
      inFlightOldExecutorAuditRequired: false,
      priorApprovalInvalidated: priorWasApproved,
      committedAt: ts,
    };

    resource.activeDecision = record;
    resource.decisionLog.push(record);
    return structuredClone(resource);
  }

  /**
   * Attempt 3 P0-A3 + Attempt 4 Point 4 (Codex R4 N3):
   * Stage evidence revision on a private cloned resource WITHOUT mutating live
   * `resources` or `tenantControlEpochs` until PG18 COMMIT succeeds!
   * When scoped to a specific `opportunityId`, bumps ONLY that opportunity partition's
   * epoch (never polluting `tenantControlEpochs` or unrelated opportunities!).
   */
  stageInvalidateResourceOnEvidenceRevision(params: {
    tenantId: string;
    resourceType: DualDeviceReviewConflict['resourceType'];
    resourceId: string;
    actorId: string;
    reason?: string;
    currentPartitionEpoch?: number;
    now?: string;
  }): {
    previousVersion: number;
    nextControlEpoch: number;
    targetOpportunityId: string | null;
    stagedResource: VersionedDecisionResource;
  } {
    const key = this.resourceKey(
      params.tenantId,
      params.resourceType,
      params.resourceId,
    );
    const live = this.resources.get(key);
    if (!live) {
      throw new DeviceTrustPolicyError(
        'RESOURCE_NOT_FOUND',
        `Resource not found: ${params.resourceId}`,
        404,
      );
    }

    const staged = structuredClone(live);
    const ts = nowIso(params.now);
    const previousVersion = staged.version;
    const priorWasApproved = staged.status === 'approved';
    const targetOpportunityId =
      staged.opportunityId && staged.opportunityId !== '*'
        ? staged.opportunityId
        : null;
    const baseEpoch =
      params.currentPartitionEpoch ??
      (targetOpportunityId
        ? staged.controlEpoch
        : Math.max(this.getControlEpoch(staged.tenantId), staged.controlEpoch));
    const nextControlEpoch = Math.max(baseEpoch, staged.controlEpoch) + 1;
    staged.evidenceVersion += 1;
    staged.policyEpoch += 1;
    staged.controlEpoch = nextControlEpoch;
    staged.version = previousVersion + 1;
    staged.status = 'invalidated_by_evidence';
    staged.updatedAt = ts;

    const record: CommittedDecisionRecord = {
      decisionId: makeId('dec'),
      operationId: makeId('op_evrev'),
      action: 'revoke',
      actorId: params.actorId,
      deviceId: 'server_evidence_guard',
      deviceTrustId: null,
      previousVersion,
      committedVersion: staged.version,
      policyEpoch: staged.policyEpoch,
      controlEpoch: staged.controlEpoch,
      reason:
        params.reason ??
        `证据修订至 v${staged.evidenceVersion}，原批准自动失效`,
      effectiveExecutorId: null,
      inFlightOldExecutorAuditRequired: false,
      priorApprovalInvalidated: priorWasApproved,
      committedAt: ts,
    };

    staged.activeDecision = record;
    staged.decisionLog.push(record);
    return {
      previousVersion,
      nextControlEpoch,
      targetOpportunityId,
      stagedResource: staged,
    };
  }

  publishEvidenceRevision(staged: {
    nextControlEpoch: number;
    targetOpportunityId?: string | null;
    stagedResource: VersionedDecisionResource;
  }): void {
    const res = staged.stagedResource;
    const key = this.resourceKey(res.tenantId, res.resourceType, res.resourceId);
    this.resources.set(key, structuredClone(res));
    // Attempt 4 Point 4 (Codex R4 N3): Only bump tenant-wide epoch when NOT scoped to a single opportunity!
    if (!staged.targetOpportunityId) {
      this.syncTenantControlEpoch(res.tenantId, staged.nextControlEpoch);
    }
  }

  /**
   * Attempt 4 Point 1 (Codex R4 A1): Cascade-invalidate matching live dual-device
   * resources after PG18 COMMIT of release revocation / draft invalidation.
   */
  cascadeInvalidateResources(params: {
    tenantId: string;
    releaseIds: readonly string[];
    draftIds: readonly string[];
    controlEpoch: number;
    updatedAt: string;
  }): void {
    const relSet = new Set(params.releaseIds);
    const drfSet = new Set(params.draftIds);
    for (const res of this.resources.values()) {
      if (res.tenantId !== params.tenantId) continue;
      const matches =
        (res.resourceType === 'release' && relSet.has(res.resourceId)) ||
        (res.resourceType === 'deliverable_draft' && drfSet.has(res.resourceId));
      if (!matches) continue;
      res.status = 'invalidated_by_evidence';
      res.controlEpoch = Math.max(res.controlEpoch, params.controlEpoch);
      res.updatedAt = params.updatedAt;
    }
  }

  /**
   * Attempt 3 P0-A3: Stage late stale result quarantine on a private cloned resource
   * WITHOUT mutating live `resources` until PG18 COMMIT succeeds!
   */
  stageRecordLateStaleResult(params: {
    tenantId: string;
    resourceType: DualDeviceReviewConflict['resourceType'];
    resourceId: string;
    sourceDeviceId: string;
    sourceExecutorId: string;
    reportedForVersion: number;
    payloadSummary: string;
    now?: string;
  }): {
    quarantined: true;
    overwroteActiveDecision: false;
    record: LateStaleResultRecord;
    stagedResource: VersionedDecisionResource;
  } {
    const key = this.resourceKey(
      params.tenantId,
      params.resourceType,
      params.resourceId,
    );
    const live = this.resources.get(key);
    if (!live) {
      throw new DeviceTrustPolicyError(
        'RESOURCE_NOT_FOUND',
        `Resource not found: ${params.resourceId}`,
        404,
      );
    }

    const staged = structuredClone(live);
    const ts = nowIso(params.now);
    const record: LateStaleResultRecord = {
      staleResultId: makeId('stale'),
      sourceDeviceId: params.sourceDeviceId,
      sourceExecutorId: params.sourceExecutorId,
      reportedForVersion: params.reportedForVersion,
      currentVersionAtArrival: staged.version,
      payloadSummary: params.payloadSummary,
      overwroteActiveDecision: false,
      receivedAt: ts,
    };
    staged.lateStaleResults.push(record);
    staged.updatedAt = ts;

    return {
      quarantined: true,
      overwroteActiveDecision: false,
      record,
      stagedResource: staged,
    };
  }

  publishLateStaleResult(staged: {
    stagedResource: VersionedDecisionResource;
  }): void {
    const res = staged.stagedResource;
    const key = this.resourceKey(res.tenantId, res.resourceType, res.resourceId);
    this.resources.set(key, structuredClone(res));
  }

  /**
   * US-102: Record a late-arriving stale execution result from an old version.
   * Stored strictly for audit inspection — NEVER overwrites the latest decision!
   */
  recordLateStaleResult(params: {
    tenantId: string;
    resourceType: DualDeviceReviewConflict['resourceType'];
    resourceId: string;
    sourceDeviceId: string;
    sourceExecutorId: string;
    reportedForVersion: number;
    payloadSummary: string;
    now?: string;
  }): {
    quarantined: true;
    overwroteActiveDecision: false;
    record: LateStaleResultRecord;
    resource: VersionedDecisionResource;
  } {
    const key = this.resourceKey(
      params.tenantId,
      params.resourceType,
      params.resourceId,
    );
    const resource = this.resources.get(key);
    if (!resource) {
      throw new DeviceTrustPolicyError(
        'RESOURCE_NOT_FOUND',
        `Resource not found: ${params.resourceId}`,
        404,
      );
    }

    const record: LateStaleResultRecord = {
      staleResultId: makeId('stale'),
      sourceDeviceId: params.sourceDeviceId,
      sourceExecutorId: params.sourceExecutorId,
      reportedForVersion: params.reportedForVersion,
      currentVersionAtArrival: resource.version,
      payloadSummary: params.payloadSummary,
      overwroteActiveDecision: false,
      receivedAt: nowIso(params.now),
    };
    resource.lateStaleResults.push(record);

    return {
      quarantined: true,
      overwroteActiveDecision: false,
      record,
      resource: structuredClone(resource),
    };
  }
}

declare global {
  var __opcorbitDeviceTrustService: DeviceTrustPolicyService | undefined;
}

export function getDeviceTrustService(): DeviceTrustPolicyService {
  if (!globalThis.__opcorbitDeviceTrustService) {
    globalThis.__opcorbitDeviceTrustService = new DeviceTrustPolicyService();
  }
  return globalThis.__opcorbitDeviceTrustService;
}

export function resetDeviceTrustService(): DeviceTrustPolicyService {
  globalThis.__opcorbitDeviceTrustService = new DeviceTrustPolicyService();
  return globalThis.__opcorbitDeviceTrustService;
}
