import { z } from 'zod';
import {
  ActorIdSchema,
  DeviceKindSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  SessionIdSchema,
  TenantIdSchema,
} from '@contracts/index';
import { defaultScopedCache, type ScopedCacheStore } from './scoped-cache';

/**
 * Role X2 · Cross-Device Continuity (`US-040..043`, `US-047`, `US-069`, `F02`, `F06`):
 * - Bidirectional Mac <-> iPhone session continuity pointer (`createContinuityHandoff`, `resumeOnTargetDevice`)
 * - Verifies authoritative server `version`, `policyEpoch`, and `controlEpoch` BEFORE restoring focus
 * - Viewing / resuming a conversation or task NEVER triggers an extra run or charge
 * - Preserves local uncommitted draft & model pre-selection without overwriting the other device
 * - Enforces US-047 host availability topology (client close vs sole host sleeping vs always-on service)
 *   with zero silent fallback to another cloud/model or duplicate dispatch
 * - Instant screen-clear + ScopedCacheStore wipe on identity switch or revocation
 */

export const ContinuityResourceKindSchema = z.enum([
  'conversation',
  'opportunity_03',
  'deliverable_04',
  'work_item',
]);

export type ContinuityResourceKind = z.infer<
  typeof ContinuityResourceKindSchema
>;

export const HostTopologyModeSchema = z.enum([
  'client_closed_host_online',
  'sole_host_sleeping',
  'always_on_service',
]);

export type HostTopologyMode = z.infer<typeof HostTopologyModeSchema>;

export const LocalUncommittedDraftSchema = z.object({
  deviceId: z.string().min(3).max(128),
  resourceId: z.string().min(3).max(128),
  draftText: z.string().max(32_000),
  pendingModelSelection: z.string().min(1).max(128).nullable(),
  updatedAt: IsoTimestampSchema,
});

export type LocalUncommittedDraft = z.infer<typeof LocalUncommittedDraftSchema>;

export const ContinuityHandoffPointerSchema = z.object({
  handoffId: z.string().min(8).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  actorId: ActorIdSchema,
  sourceSessionId: SessionIdSchema,
  sourceDeviceId: z.string().min(3).max(128),
  sourceDeviceKind: DeviceKindSchema,
  targetDeviceKind: DeviceKindSchema.optional(),
  resourceKind: ContinuityResourceKindSchema,
  resourceId: z.string().min(3).max(128),
  opportunityId: z.string().min(3).max(128),
  conversationId: z.string().min(3).max(128).nullable(),
  botId: z.string().min(3).max(128).nullable(),
  expectedVersion: z.number().int().nonnegative(),
  expectedPolicyEpoch: EpochSchema,
  expectedControlEpoch: EpochSchema,
  lastSeenSseSeq: z.number().int().nonnegative(),
  activeStage: z.enum(['chat', 'stage_03', 'stage_04', 'workboard']),
  createdAt: IsoTimestampSchema,
});

export type ContinuityHandoffPointer = z.infer<
  typeof ContinuityHandoffPointerSchema
>;

export const AuthoritativeServerStateSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  resourceId: z.string().min(3).max(128),
  version: z.number().int().nonnegative(),
  policyEpoch: EpochSchema,
  controlEpoch: EpochSchema,
  latestSseSeq: z.number().int().nonnegative(),
  actorStillAuthorized: z.boolean(),
  sessionRevoked: z.boolean(),
  deviceTrustRevoked: z.boolean(),
  committedMessageIds: z.array(z.string().min(1)),
  committedModelId: z.string().min(1).max(128).nullable(),
  committedUsageTotalCents: z.number().int().nonnegative(),
  usageCountedAt: IsoTimestampSchema,
  hostTopology: HostTopologyModeSchema.default('client_closed_host_online'),
  hostReachable: z.boolean().default(true),
  originalExecutorReachable: z.boolean().default(true),
  activeRunId: z.string().min(3).max(128).nullable().default(null),
  snapshotAt: IsoTimestampSchema,
});

export type AuthoritativeServerState = z.infer<
  typeof AuthoritativeServerStateSchema
>;

export interface CreateContinuityHandoffInput {
  handoffId?: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  sourceSessionId: string;
  sourceDeviceId: string;
  sourceDeviceKind: z.infer<typeof DeviceKindSchema>;
  targetDeviceKind?: z.infer<typeof DeviceKindSchema>;
  resourceKind: ContinuityResourceKind;
  resourceId: string;
  opportunityId: string;
  conversationId?: string | null;
  botId?: string | null;
  expectedVersion: number;
  expectedPolicyEpoch: number;
  expectedControlEpoch: number;
  lastSeenSseSeq?: number;
  activeStage?: 'chat' | 'stage_03' | 'stage_04' | 'workboard';
  now?: Date;
}

export interface ResumeOnTargetDeviceInput {
  pointer: ContinuityHandoffPointer;
  targetSessionId: string;
  targetDeviceId: string;
  targetDeviceKind: z.infer<typeof DeviceKindSchema>;
  targetActorId: string;
  targetTenantId: string;
  authoritativeState: AuthoritativeServerState;
  targetLocalDraft?: LocalUncommittedDraft | null;
  cacheStore?: ScopedCacheStore;
  onScreenClear?: (reason: string) => void;
}

export type ResumeOnTargetDeviceResult =
  | {
      status: 'resumed';
      focusRestored: true;
      requiresSnapshotRefresh: false;
      clearScreen: false;
      extraRunTriggered: false;
      extraChargeTriggered: false;
      silentFallbackAttempted: false;
      stalePageSubmitBlocked: false;
      authoritativeVersion: number;
      authoritativePolicyEpoch: number;
      authoritativeControlEpoch: number;
      targetDeviceId: string;
      targetDeviceKind: z.infer<typeof DeviceKindSchema>;
      preservedLocalDraft: LocalUncommittedDraft | null;
      committedMessageIds: string[];
      committedModelId: string | null;
      committedUsageTotalCents: number;
      usageCountedAt: string;
    }
  | {
      status: 'stale_requires_refresh';
      focusRestored: false;
      requiresSnapshotRefresh: true;
      clearScreen: false;
      extraRunTriggered: false;
      extraChargeTriggered: false;
      silentFallbackAttempted: false;
      stalePageSubmitBlocked: true;
      reasons: Array<
        'version_advanced' | 'policy_epoch_advanced' | 'sse_seq_lagging'
      >;
      pointerVersion: number;
      authoritativeVersion: number;
      pointerPolicyEpoch: number;
      authoritativePolicyEpoch: number;
      preservedLocalDraft: LocalUncommittedDraft | null;
    }
  | {
      status: 'host_unreachable_blocked';
      focusRestored: false;
      requiresSnapshotRefresh: true;
      clearScreen: false;
      extraRunTriggered: false;
      extraChargeTriggered: false;
      silentFallbackAttempted: false;
      stalePageSubmitBlocked: true;
      hostTopology: HostTopologyMode;
      reason: 'sole_host_sleeping' | 'original_executor_unreachable';
      message: string;
    }
  | {
      status: 'revoked_screen_cleared';
      focusRestored: false;
      requiresSnapshotRefresh: false;
      clearScreen: true;
      extraRunTriggered: false;
      extraChargeTriggered: false;
      silentFallbackAttempted: false;
      stalePageSubmitBlocked: true;
      revocationReason:
        | 'identity_switched'
        | 'tenant_switched'
        | 'session_revoked'
        | 'device_trust_revoked'
        | 'control_epoch_revoked'
        | 'actor_unauthorized';
    };

let handoffCounter = 0;

function generateHandoffId(): string {
  handoffCounter += 1;
  return `hnd_cont_${Date.now().toString(36)}_${handoffCounter.toString(36)}`;
}

/**
 * Creates a validated bidirectional Mac <-> iPhone continuity session pointer.
 * The pointer carries ONLY authoritative version/epoch coordinates — never
 * raw sensitive content or cached approvals — so resuming on the target device
 * must always verify against server authority first.
 */
export function createContinuityHandoff(
  input: CreateContinuityHandoffInput,
): ContinuityHandoffPointer {
  const now = input.now ?? new Date();
  return ContinuityHandoffPointerSchema.parse({
    handoffId: input.handoffId ?? generateHandoffId(),
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    sourceSessionId: input.sourceSessionId,
    sourceDeviceId: input.sourceDeviceId,
    sourceDeviceKind: input.sourceDeviceKind,
    targetDeviceKind: input.targetDeviceKind,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    opportunityId: input.opportunityId,
    conversationId: input.conversationId ?? null,
    botId: input.botId ?? null,
    expectedVersion: input.expectedVersion,
    expectedPolicyEpoch: input.expectedPolicyEpoch,
    expectedControlEpoch: input.expectedControlEpoch,
    lastSeenSseSeq: input.lastSeenSseSeq ?? 0,
    activeStage: input.activeStage ?? 'chat',
    createdAt: now.toISOString(),
  });
}

/**
 * Verifies authoritative server `version`, `policyEpoch`, `controlEpoch`,
 * authorization, and host reachability BEFORE restoring focus on the target
 * device (`US-040..043`, `US-047`, `US-069`).
 *
 * Guarantees:
 * - Zero extra runs or charges on view/resume (`extraRunTriggered: false`).
 * - Instant cache wipe + screen clear on identity switch, tenant switch,
 *   session revocation, device unbind, or controlEpoch tightening.
 * - Blocks stale-page submission when version or policyEpoch advanced.
 * - Preserves local draft & model pre-selection for the target device and
 *   handoff resource.
 * - Never silently falls back to cloud/other model when sole host sleeps.
 */
export function resumeOnTargetDevice(
  input: ResumeOnTargetDeviceInput,
): ResumeOnTargetDeviceResult {
  const pointer = ContinuityHandoffPointerSchema.parse(input.pointer);
  const server = AuthoritativeServerStateSchema.parse(input.authoritativeState);
  const cache = input.cacheStore ?? defaultScopedCache;

  const triggerRevocationClear = (
    revocationReason: Extract<
      ResumeOnTargetDeviceResult,
      { status: 'revoked_screen_cleared' }
    >['revocationReason'],
  ): ResumeOnTargetDeviceResult => {
    cache.clearAllOnRevocation();
    input.onScreenClear?.(revocationReason);
    return {
      status: 'revoked_screen_cleared',
      focusRestored: false,
      requiresSnapshotRefresh: false,
      clearScreen: true,
      extraRunTriggered: false,
      extraChargeTriggered: false,
      silentFallbackAttempted: false,
      stalePageSubmitBlocked: true,
      revocationReason,
    };
  };

  // 1. Identity / tenant boundary & revocation checks (highest priority, fail-closed)
  if (
    input.targetTenantId !== pointer.tenantId ||
    server.tenantId !== pointer.tenantId
  ) {
    return triggerRevocationClear('tenant_switched');
  }
  if (input.targetActorId !== pointer.actorId) {
    return triggerRevocationClear('identity_switched');
  }
  if (server.sessionRevoked) {
    return triggerRevocationClear('session_revoked');
  }
  if (server.deviceTrustRevoked) {
    return triggerRevocationClear('device_trust_revoked');
  }
  if (!server.actorStillAuthorized) {
    return triggerRevocationClear('actor_unauthorized');
  }
  if (server.controlEpoch > pointer.expectedControlEpoch) {
    return triggerRevocationClear('control_epoch_revoked');
  }

  // 2. Host topology reachability (US-047: never silently switch cloud/model)
  if (server.hostTopology === 'sole_host_sleeping' || !server.hostReachable) {
    return {
      status: 'host_unreachable_blocked',
      focusRestored: false,
      requiresSnapshotRefresh: true,
      clearScreen: false,
      extraRunTriggered: false,
      extraChargeTriggered: false,
      silentFallbackAttempted: false,
      stalePageSubmitBlocked: true,
      hostTopology: server.hostTopology,
      reason: 'sole_host_sleeping',
      message:
        '唯一主机休眠或服务不可达，已阻止提交且不会自动切换云端或模型；恢复后请先重读任务与回执。',
    };
  }
  if (
    server.hostTopology === 'always_on_service' &&
    !server.originalExecutorReachable
  ) {
    return {
      status: 'host_unreachable_blocked',
      focusRestored: false,
      requiresSnapshotRefresh: true,
      clearScreen: false,
      extraRunTriggered: false,
      extraChargeTriggered: false,
      silentFallbackAttempted: false,
      stalePageSubmitBlocked: true,
      hostTopology: server.hostTopology,
      reason: 'original_executor_unreachable',
      message:
        '常在线服务原执行器不可达，已阻止续跑且禁止静默更换模型或重复派发。',
    };
  }

  const localDraft = input.targetLocalDraft;
  const draftDeviceId = localDraft?.deviceId;
  const draftResourceId = localDraft?.resourceId;
  const preservedLocalDraft =
    localDraft &&
    draftDeviceId === input.targetDeviceId &&
    draftResourceId === pointer.resourceId
      ? LocalUncommittedDraftSchema.parse({
          deviceId: draftDeviceId,
          resourceId: draftResourceId,
          draftText: localDraft.draftText,
          pendingModelSelection: localDraft.pendingModelSelection,
          updatedAt: localDraft.updatedAt,
        })
      : null;

  // 3. Authoritative version / policyEpoch / SSE freshness check BEFORE focus restore
  const staleReasons: Array<
    'version_advanced' | 'policy_epoch_advanced' | 'sse_seq_lagging'
  > = [];
  if (server.version !== pointer.expectedVersion) {
    staleReasons.push('version_advanced');
  }
  if (server.policyEpoch > pointer.expectedPolicyEpoch) {
    staleReasons.push('policy_epoch_advanced');
  }
  if (server.latestSseSeq > pointer.lastSeenSseSeq && pointer.lastSeenSseSeq > 0) {
    staleReasons.push('sse_seq_lagging');
  }

  if (staleReasons.length > 0) {
    return {
      status: 'stale_requires_refresh',
      focusRestored: false,
      requiresSnapshotRefresh: true,
      clearScreen: false,
      extraRunTriggered: false,
      extraChargeTriggered: false,
      silentFallbackAttempted: false,
      stalePageSubmitBlocked: true,
      reasons: staleReasons,
      pointerVersion: pointer.expectedVersion,
      authoritativeVersion: server.version,
      pointerPolicyEpoch: pointer.expectedPolicyEpoch,
      authoritativePolicyEpoch: server.policyEpoch,
      preservedLocalDraft,
    };
  }

  // 4. Write validated authoritative summary into tenant/opportunity-scoped cache
  cache.set(
    { tenantId: pointer.tenantId, opportunityId: pointer.opportunityId },
    `continuity:${pointer.resourceId}`,
    {
      resourceId: pointer.resourceId,
      version: server.version,
      policyEpoch: server.policyEpoch,
      controlEpoch: server.controlEpoch,
      committedMessageIds: [...server.committedMessageIds],
      committedModelId: server.committedModelId,
      committedUsageTotalCents: server.committedUsageTotalCents,
      usageCountedAt: server.usageCountedAt,
      resumedOnDeviceId: input.targetDeviceId,
      resumedOnDeviceKind: input.targetDeviceKind,
    },
  );

  return {
    status: 'resumed',
    focusRestored: true,
    requiresSnapshotRefresh: false,
    clearScreen: false,
    extraRunTriggered: false,
    extraChargeTriggered: false,
    silentFallbackAttempted: false,
    stalePageSubmitBlocked: false,
    authoritativeVersion: server.version,
    authoritativePolicyEpoch: server.policyEpoch,
    authoritativeControlEpoch: server.controlEpoch,
    targetDeviceId: input.targetDeviceId,
    targetDeviceKind: input.targetDeviceKind,
    preservedLocalDraft,
    committedMessageIds: [...server.committedMessageIds],
    committedModelId: server.committedModelId,
    committedUsageTotalCents: server.committedUsageTotalCents,
    usageCountedAt: server.usageCountedAt,
  };
}

/**
 * Stateful per-device draft & continuity coordinator (US-042, US-043, US-069):
 * Keeps uncommitted input text and pre-selected model scoped to each exact
 * device/resource pair so remote turns/refreshes never clobber local drafts, while
 * immediately wiping all drafts and cached views on revocation or identity switch.
 */
export class DeviceContinuityStore {
  private readonly drafts = new Map<string, Readonly<LocalUncommittedDraft>>();
  private readonly cacheStore: ScopedCacheStore;
  private screenClearCount = 0;

  constructor(cacheStore: ScopedCacheStore = defaultScopedCache) {
    this.cacheStore = cacheStore;
    this.cacheStore.subscribeRevocation(() => {
      this.drafts.clear();
      this.screenClearCount += 1;
    });
  }

  private draftKey(deviceId: string, resourceId: string): string {
    // Encode the ordered pair without interpreting delimiters in either ID.
    return JSON.stringify([deviceId, resourceId]);
  }

  saveLocalDraft(draft: LocalUncommittedDraft): LocalUncommittedDraft {
    const parsed = LocalUncommittedDraftSchema.parse(draft);
    this.drafts.set(this.draftKey(parsed.deviceId, parsed.resourceId), parsed);
    return { ...parsed };
  }

  getLocalDraft(
    deviceId: string,
    resourceId: string,
  ): LocalUncommittedDraft | null {
    const draft = this.drafts.get(this.draftKey(deviceId, resourceId));
    return draft ? { ...draft } : null;
  }

  clearLocalDraft(deviceId: string, resourceId: string): void {
    this.drafts.delete(this.draftKey(deviceId, resourceId));
  }

  get totalScreenClears(): number {
    return this.screenClearCount;
  }

  get draftCount(): number {
    return this.drafts.size;
  }
}
