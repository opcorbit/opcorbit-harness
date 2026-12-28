import { beforeEach, describe, expect, it } from 'vitest';
import {
  DeviceContinuityStore,
  OfflineSyncController,
  ScopedCacheStore,
  createContinuityHandoff,
  resumeOnTargetDevice,
  type AuthoritativeServerState,
} from '@/client-runtime';
import { SYNTHETIC_ACTOR_IDS, SYNTHETIC_OPPORTUNITY_IDS } from '@fixtures/v1/opportunities';

const TENANT_ID = 'tenant_synth_001';
const PROJECT_ID = 'proj_synth_pilot_a';
const NOW_ISO = '2026-12-28T00:30:00.000Z';

function makeAuthoritativeState(
  overrides: Partial<AuthoritativeServerState> = {},
): AuthoritativeServerState {
  return {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    resourceId: 'conv_alpha_001',
    version: 3,
    policyEpoch: 2,
    controlEpoch: 4,
    latestSseSeq: 10,
    actorStillAuthorized: true,
    sessionRevoked: false,
    deviceTrustRevoked: false,
    committedMessageIds: ['msg_001', 'msg_002'],
    committedModelId: 'model_a_enterprise',
    committedUsageTotalCents: 180,
    usageCountedAt: NOW_ISO,
    hostTopology: 'client_closed_host_online',
    hostReachable: true,
    originalExecutorReachable: true,
    activeRunId: null,
    snapshotAt: NOW_ISO,
    ...overrides,
  };
}

describe('W2-S7 Role X2: Cross-Device Continuity (US-040..043, US-047, US-069)', () => {
  let cache: ScopedCacheStore;
  let draftStore: DeviceContinuityStore;

  beforeEach(() => {
    cache = new ScopedCacheStore();
    draftStore = new DeviceContinuityStore(cache);
  });

  it('US-040 / US-041 / US-042: completes bidirectional Mac <-> iPhone chat continuity with zero extra runs/charges and preserved local drafts', () => {
    // Mac creates continuity pointer for an active conversation
    const macPointer = createContinuityHandoff({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      sourceSessionId: 'sess_mac_001',
      sourceDeviceId: 'dev_mac_001',
      sourceDeviceKind: 'mac_web',
      targetDeviceKind: 'iphone_safari',
      resourceKind: 'conversation',
      resourceId: 'conv_alpha_001',
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      conversationId: 'conv_alpha_001',
      botId: 'bot_minutes_001',
      expectedVersion: 3,
      expectedPolicyEpoch: 2,
      expectedControlEpoch: 4,
      lastSeenSseSeq: 10,
      activeStage: 'chat',
    });

    // iPhone has its own uncommitted local draft & model pre-selection (US-069)
    const iphoneLocalDraft = draftStore.saveLocalDraft({
      deviceId: 'dev_iphone_001',
      resourceId: 'conv_alpha_001',
      draftText: '请把问卷截止日期改为周五下午五点',
      pendingModelSelection: 'model_b_reasoning',
      updatedAt: NOW_ISO,
    });

    const iphoneResumed = resumeOnTargetDevice({
      pointer: macPointer,
      targetSessionId: 'sess_iphone_002',
      targetDeviceId: 'dev_iphone_001',
      targetDeviceKind: 'iphone_safari',
      targetActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      targetTenantId: TENANT_ID,
      authoritativeState: makeAuthoritativeState(),
      targetLocalDraft: iphoneLocalDraft,
      cacheStore: cache,
    });

    expect(iphoneResumed.status).toBe('resumed');
    if (iphoneResumed.status !== 'resumed') throw new Error('expected resumed');
    expect(iphoneResumed.focusRestored).toBe(true);
    expect(iphoneResumed.extraRunTriggered).toBe(false);
    expect(iphoneResumed.extraChargeTriggered).toBe(false);
    expect(iphoneResumed.committedModelId).toBe('model_a_enterprise');
    expect(iphoneResumed.committedUsageTotalCents).toBe(180);
    // Uncommitted model pre-selection & draft remain strictly local on iPhone
    expect(iphoneResumed.preservedLocalDraft?.pendingModelSelection).toBe(
      'model_b_reasoning',
    );
    expect(iphoneResumed.preservedLocalDraft?.draftText).toContain('周五下午五点');

    // Reverse handoff: iPhone -> Mac (US-043 / US-069 bidirectional)
    const iphonePointer = createContinuityHandoff({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      sourceSessionId: 'sess_iphone_002',
      sourceDeviceId: 'dev_iphone_001',
      sourceDeviceKind: 'iphone_safari',
      targetDeviceKind: 'mac_web',
      resourceKind: 'deliverable_04',
      resourceId: 'drf_alpha_001',
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      expectedVersion: 4,
      expectedPolicyEpoch: 2,
      expectedControlEpoch: 4,
      lastSeenSseSeq: 12,
      activeStage: 'stage_04',
    });

    const macResumed = resumeOnTargetDevice({
      pointer: iphonePointer,
      targetSessionId: 'sess_mac_001',
      targetDeviceId: 'dev_mac_001',
      targetDeviceKind: 'mac_web',
      targetActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      targetTenantId: TENANT_ID,
      authoritativeState: makeAuthoritativeState({
        resourceId: 'drf_alpha_001',
        version: 4,
        latestSseSeq: 12,
        committedModelId: 'model_b_reasoning',
        committedUsageTotalCents: 340,
      }),
      cacheStore: cache,
    });

    expect(macResumed.status).toBe('resumed');
    if (macResumed.status !== 'resumed') throw new Error('expected resumed');
    expect(macResumed.committedModelId).toBe('model_b_reasoning');
    expect(macResumed.committedUsageTotalCents).toBe(340);
    expect(macResumed.extraRunTriggered).toBe(false);
  });

  it('US-043 / US-069: blocks stale-page submission when authoritative version or policyEpoch advanced', () => {
    const pointer = createContinuityHandoff({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      sourceSessionId: 'sess_mac_001',
      sourceDeviceId: 'dev_mac_001',
      sourceDeviceKind: 'mac_web',
      resourceKind: 'deliverable_04',
      resourceId: 'drf_alpha_001',
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      expectedVersion: 2,
      expectedPolicyEpoch: 2,
      expectedControlEpoch: 4,
      lastSeenSseSeq: 8,
      activeStage: 'stage_04',
    });

    const result = resumeOnTargetDevice({
      pointer,
      targetSessionId: 'sess_iphone_002',
      targetDeviceId: 'dev_iphone_001',
      targetDeviceKind: 'iphone_safari',
      targetActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      targetTenantId: TENANT_ID,
      authoritativeState: makeAuthoritativeState({
        resourceId: 'drf_alpha_001',
        version: 3, // advanced!
        policyEpoch: 3, // advanced!
        latestSseSeq: 11,
      }),
      cacheStore: cache,
    });

    expect(result.status).toBe('stale_requires_refresh');
    if (result.status !== 'stale_requires_refresh') {
      throw new Error('expected stale_requires_refresh');
    }
    expect(result.focusRestored).toBe(false);
    expect(result.requiresSnapshotRefresh).toBe(true);
    expect(result.stalePageSubmitBlocked).toBe(true);
    expect(result.reasons).toEqual([
      'version_advanced',
      'policy_epoch_advanced',
      'sse_seq_lagging',
    ]);
  });

  it('US-047: enforces host topology reachability (sole host sleeping & unreachable original executor) with zero silent fallback', () => {
    const pointer = createContinuityHandoff({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      sourceSessionId: 'sess_mac_001',
      sourceDeviceId: 'dev_mac_001',
      sourceDeviceKind: 'desktop_tauri',
      resourceKind: 'work_item',
      resourceId: 'wi_alpha_001',
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      expectedVersion: 3,
      expectedPolicyEpoch: 2,
      expectedControlEpoch: 4,
      activeStage: 'workboard',
    });

    const sleeping = resumeOnTargetDevice({
      pointer,
      targetSessionId: 'sess_iphone_002',
      targetDeviceId: 'dev_iphone_001',
      targetDeviceKind: 'mobile_rn',
      targetActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      targetTenantId: TENANT_ID,
      authoritativeState: makeAuthoritativeState({
        resourceId: 'wi_alpha_001',
        hostTopology: 'sole_host_sleeping',
        hostReachable: false,
      }),
      cacheStore: cache,
    });

    expect(sleeping.status).toBe('host_unreachable_blocked');
    if (sleeping.status !== 'host_unreachable_blocked') {
      throw new Error('expected host_unreachable_blocked');
    }
    expect(sleeping.reason).toBe('sole_host_sleeping');
    expect(sleeping.silentFallbackAttempted).toBe(false);

    const execDown = resumeOnTargetDevice({
      pointer,
      targetSessionId: 'sess_iphone_002',
      targetDeviceId: 'dev_iphone_001',
      targetDeviceKind: 'mobile_rn',
      targetActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      targetTenantId: TENANT_ID,
      authoritativeState: makeAuthoritativeState({
        resourceId: 'wi_alpha_001',
        hostTopology: 'always_on_service',
        hostReachable: true,
        originalExecutorReachable: false,
      }),
      cacheStore: cache,
    });

    expect(execDown.status).toBe('host_unreachable_blocked');
    if (execDown.status !== 'host_unreachable_blocked') {
      throw new Error('expected host_unreachable_blocked');
    }
    expect(execDown.reason).toBe('original_executor_unreachable');
    expect(execDown.silentFallbackAttempted).toBe(false);
  });

  it('F02 / F06 / US-069: immediately clears screen, drafts, and ScopedCacheStore on identity switch or controlEpoch revocation', () => {
    const pointer = createContinuityHandoff({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      sourceSessionId: 'sess_mac_001',
      sourceDeviceId: 'dev_mac_001',
      sourceDeviceKind: 'mac_web',
      resourceKind: 'conversation',
      resourceId: 'conv_alpha_001',
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      expectedVersion: 3,
      expectedPolicyEpoch: 2,
      expectedControlEpoch: 4,
    });

    cache.set(
      { tenantId: TENANT_ID, opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA },
      'usage_summary',
      { cents: 180 },
    );
    draftStore.saveLocalDraft({
      deviceId: 'dev_iphone_001',
      resourceId: 'conv_alpha_001',
      draftText: 'sensitive draft',
      pendingModelSelection: 'model_b',
      updatedAt: NOW_ISO,
    });

    const clearedReasons: string[] = [];
    const switched = resumeOnTargetDevice({
      pointer,
      targetSessionId: 'sess_other_009',
      targetDeviceId: 'dev_iphone_001',
      targetDeviceKind: 'iphone_safari',
      targetActorId: SYNTHETIC_ACTOR_IDS.REVIEWER_B, // different actor!
      targetTenantId: TENANT_ID,
      authoritativeState: makeAuthoritativeState(),
      cacheStore: cache,
      onScreenClear: (r) => clearedReasons.push(r),
    });

    expect(switched.status).toBe('revoked_screen_cleared');
    if (switched.status !== 'revoked_screen_cleared') {
      throw new Error('expected revoked_screen_cleared');
    }
    expect(switched.revocationReason).toBe('identity_switched');
    expect(switched.clearScreen).toBe(true);
    expect(cache.size).toBe(0);
    expect(draftStore.draftCount).toBe(0);
    expect(draftStore.totalScreenClears).toBe(1);
    expect(clearedReasons).toEqual(['identity_switched']);

    // Control epoch revocation also wipes
    cache.set(
      { tenantId: TENANT_ID, opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA },
      'history',
      ['turn1'],
    );
    const revoked = resumeOnTargetDevice({
      pointer,
      targetSessionId: 'sess_iphone_002',
      targetDeviceId: 'dev_iphone_001',
      targetDeviceKind: 'iphone_safari',
      targetActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      targetTenantId: TENANT_ID,
      authoritativeState: makeAuthoritativeState({ controlEpoch: 5 }),
      cacheStore: cache,
    });
    expect(revoked.status).toBe('revoked_screen_cleared');
    expect(cache.size).toBe(0);
  });
});

describe('W2-S7 Role X2: Weak-Network & Offline Resilience (US-046, US-069, F02)', () => {
  let cache: ScopedCacheStore;
  let controller: OfflineSyncController;

  beforeEach(() => {
    cache = new ScopedCacheStore();
    controller = new OfflineSyncController({
      identity: {
        tenantId: TENANT_ID,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        sessionId: 'sess_mobile_001',
        deviceId: 'dev_iphone_001',
      },
      cacheStore: cache,
      snapshotLoader: async () => ({
        seq: 15,
        cursor: 'cur_015',
        resourceVersions: { opp_alpha_001: 6 },
        policyEpoch: 2,
        controlEpoch: 4,
      }),
    });
  });

  it('F02: deduplicates replayed SSE frames, blocks late older resource versions, and executes fullSnapshotReload on sequence gaps', async () => {
    const makeFrame = (seq: number, resourceVersion: number) => ({
      seq,
      cursor: `cur_${String(seq).padStart(3, '0')}`,
      eventType: 'work.changed' as const,
      tenantId: TENANT_ID,
      resourceId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      resourceVersion,
      policyEpoch: 2,
      controlEpoch: 4,
      authorizedVisibleCount: 2,
      projectionScope: 'caller_authorized_only' as const,
      emittedAt: NOW_ISO,
    });

    const first = await controller.processSseFrame(makeFrame(10, 3));
    expect(first.kind).toBe('applied');
    expect(controller.currentSseSeq).toBe(10);

    // Replayed duplicate seq=10 must be dropped
    const dup = await controller.processSseFrame(makeFrame(10, 3));
    expect(dup.kind).toBe('deduplicated_or_late');
    if (dup.kind === 'deduplicated_or_late') {
      expect(dup.reason).toBe('duplicate_or_stale_seq');
    }

    // Gap from 10 -> 14 triggers fullSnapshotReload -> advances to seq=15, version=6
    const gap = await controller.processSseFrame(makeFrame(14, 5));
    expect(gap.kind).toBe('gap_reloaded_snapshot');
    if (gap.kind !== 'gap_reloaded_snapshot') {
      throw new Error('expected gap_reloaded_snapshot');
    }
    expect(gap.gapDetected).toBe(true);
    expect(gap.fullSnapshotReloaded).toBe(true);
    expect(gap.syncedSeq).toBe(15);
    expect(controller.totalFullSnapshotReloads).toBe(1);
    expect(controller.getAppliedResourceVersion(SYNTHETIC_OPPORTUNITY_IDS.ALPHA)).toBe(6);

    // Late frame arriving with seq=16 but older resourceVersion=4 must NOT roll back version 6
    const lateVersion = await controller.processSseFrame(makeFrame(16, 4));
    expect(lateVersion.kind).toBe('deduplicated_or_late');
    if (lateVersion.kind === 'deduplicated_or_late') {
      expect(lateVersion.reason).toBe('stale_resource_version');
    }
    expect(controller.getAppliedResourceVersion(SYNTHETIC_OPPORTUNITY_IDS.ALPHA)).toBe(6);
  });

  it('US-046 / F02: HARD-BLOCKS offline approvals (zero fake receipts), blocks duplicate actions while prior operationId is pending (even with fresh idempotencyKey), and rejects parameter mutations', async () => {
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);

    // 1. Offline approval is HARD-BLOCKED with zero fake local receipts
    controller.setNetworkState('offline');
    const offlineApproval = controller.beginAction({
      operationId: 'op_offline_apr_001',
      idempotencyKey: 'idem-000001',
      resourceId: 'rel_alpha_001',
      intent: 'approve_release',
      paramsHash: hashA,
      ifMatchVersion: 2,
      isApprovalAction: true,
    });
    expect(offlineApproval.allowed).toBe(false);
    if (offlineApproval.allowed) throw new Error('must be blocked offline');
    expect(offlineApproval.code).toBe('OFFLINE_APPROVAL_HARD_BLOCKED');
    expect(offlineApproval.fakeLocalReceiptIssued).toBe(false);
    expect(offlineApproval.queuedForAutoSubmit).toBe(false);
    expect(controller.listPendingOperations()).toHaveLength(0);

    // 2. Online submission registers pending operationId
    controller.setNetworkState('online');
    const first = controller.beginAction({
      operationId: 'op_apr_001',
      idempotencyKey: 'idem-000002',
      resourceId: 'rel_alpha_001',
      intent: 'approve_release',
      paramsHash: hashA,
      ifMatchVersion: 2,
      isApprovalAction: true,
      reservedCents: 250,
    });
    expect(first.allowed).toBe(true);

    // 3. Same operationId with mutated paramsHash -> PARAMS_MUTATION_REJECTED
    const mutated = controller.beginAction({
      operationId: 'op_apr_001',
      idempotencyKey: 'idem-000002',
      resourceId: 'rel_alpha_001',
      intent: 'approve_release',
      paramsHash: hashB,
      ifMatchVersion: 2,
    });
    expect(mutated.allowed).toBe(false);
    if (!mutated.allowed) {
      expect(mutated.code).toBe('PARAMS_MUTATION_REJECTED');
    }

    // 4. Disconnect mid-flight -> transitions op_apr_001 to unknown_pending_reconcile
    controller.setNetworkState('offline');
    expect(controller.listPendingOperations()[0]?.status).toBe(
      'unknown_pending_reconcile',
    );

    // 5. Reconnect -> even a brand-new operationId + fresh idempotencyKey on the same resource/intent is BLOCKED until original receipt is reconciled!
    controller.setNetworkState('online');
    const bypassAttempt = controller.beginAction({
      operationId: 'op_apr_002_fresh',
      idempotencyKey: 'idem-000003',
      resourceId: 'rel_alpha_001',
      intent: 'approve_release',
      paramsHash: hashA,
      ifMatchVersion: 2,
      isApprovalAction: true,
    });
    expect(bypassAttempt.allowed).toBe(false);
    if (!bypassAttempt.allowed) {
      expect(bypassAttempt.code).toBe('PRIOR_OPERATION_PENDING');
      expect(bypassAttempt.blockingOperationId).toBe('op_apr_001');
    }

    // 6. Query original operationId receipt: still_pending_unknown preserves reservation & keeps lock
    const stillPending = await controller.reconcilePendingOperations(
      async (opId) => ({
        operationId: opId,
        status: 'still_pending_unknown',
        reservedCentsPreserved: 250,
      }),
    );
    expect(stillPending.stillPendingUnknown).toHaveLength(1);
    expect(stillPending.stillPendingUnknown[0]?.reservedCents).toBe(250);
    expect(controller.listPendingOperations()).toHaveLength(1);

    // 7. Once server confirms committed, converges to single committed decision & releases pending lock
    const reconciled = await controller.reconcilePendingOperations(
      async (opId) => ({
        operationId: opId,
        status: 'committed',
        committedVersion: 3,
        decisionId: 'dec_alpha_001',
      }),
    );
    expect(reconciled.committed).toHaveLength(1);
    expect(controller.listPendingOperations()).toHaveLength(0);
    expect(controller.getCommittedDecision('op_apr_001')).toEqual({
      decisionId: 'dec_alpha_001',
      committedVersion: 3,
    });
    expect(controller.getAppliedResourceVersion('rel_alpha_001')).toBe(3);
  });

  it('F02 / US-069: instantly clears screen and wipes ScopedCacheStore on identity switch or session.revoked SSE', async () => {
    const clearEvents: string[] = [];
    controller.subscribeScreenClear((e) => clearEvents.push(e.reason));

    cache.set(
      { tenantId: TENANT_ID, opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA },
      'bill_cache',
      { cents: 999 },
    );

    const switched = controller.switchIdentity({
      tenantId: TENANT_ID,
      actorId: SYNTHETIC_ACTOR_IDS.REVIEWER_B,
      sessionId: 'sess_mobile_002',
      deviceId: 'dev_iphone_001',
    });
    expect(switched.cleared).toBe(true);
    expect(cache.size).toBe(0);
    expect(controller.totalScreenClears).toBe(1);
    expect(clearEvents[0]).toContain('identity_switch');

    // Repopulate cache and deliver session.revoked SSE frame
    cache.set(
      { tenantId: TENANT_ID, opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA },
      'history_cache',
      ['m1'],
    );
    const revokedOutcome = await controller.processSseFrame({
      seq: 1,
      cursor: 'cur_001',
      eventType: 'session.revoked',
      tenantId: TENANT_ID,
      resourceId: 'sess_mobile_002',
      resourceVersion: 1,
      policyEpoch: 2,
      controlEpoch: 5,
      authorizedVisibleCount: 0,
      projectionScope: 'caller_authorized_only',
      emittedAt: NOW_ISO,
    });

    expect(revokedOutcome.kind).toBe('revoked_screen_cleared');
    expect(cache.size).toBe(0);
    expect(controller.totalScreenClears).toBe(2);
  });
});
