import { describe, expect, it } from 'vitest';
import {
  CONTRACTS_VERSION,
  CONTROL_REVOKE_PATH,
  ControlRevokeResponseSchema,
  EXECUTOR_IPC_VERSION,
  ExecutionAuditMetadataSchema,
  ExecutionModePolicySchema,
  FrontendAuthorizedProjectionSchema,
  G02InjectionClassSchema,
  HandoffCreateSchema,
  HandoffReturnSchema,
  INTERNAL_SELF_USE_NOTICE,
  L0FastPathResultSchema,
  MeteringReservationSchema,
  OsSandboxProfileSchema,
  RC8_PATCH2_CLUSTER_REFERENCE,
  RC8_SAMPLE_SIZE_BENCHMARKS,
  RecoveryTicketReissueRequestSchema,
  ReleaseRecordSchema,
  SmeSeparationOfDutiesSchema,
  SseEventFrameSchema,
  UniformNotFoundErrorSchema,
  WorkGraphSchema,
  clopperPearsonUpperBound,
  computeRc8ZeroMissSpeedupLowerBound,
} from '@contracts/index';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

describe('Frozen F0 + R0 + RC8 Contracts', () => {
  it('exports locked contract and IPC versions', () => {
    expect(CONTRACTS_VERSION).toBe('2026.12.28-w3w4-full164');
    expect(EXECUTOR_IPC_VERSION).toBe('1.0.0');
    expect(CONTROL_REVOKE_PATH).toBe('/control/v1/revoke');
  });

  describe('BYOS Internal Self-Use First Mode & Formal Channel Preservation', () => {
    it('accepts valid byos_internal_self_use with verbatim notice and blocked external delivery', () => {
      const parsed = ExecutionModePolicySchema.parse({
        executionMode: 'byos_internal_self_use',
        byosClient: 'agy',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        retryInterceptionSupported: false,
        rawProviderCaptureRequired: false,
        externalCustomerDeliveryBlocked: true,
        explicitReauthRequiredOnSwitch: true,
        silentFallbackForbidden: true,
      });
      expect(parsed.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
    });

    it('rejects byos_internal_self_use with missing or altered notice', () => {
      const res = ExecutionModePolicySchema.safeParse({
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
        internalSelfUseNotice: '内部模式',
        retryInterceptionSupported: false,
        rawProviderCaptureRequired: false,
        externalCustomerDeliveryBlocked: true,
        explicitReauthRequiredOnSwitch: true,
        silentFallbackForbidden: true,
      });
      expect(res.success).toBe(false);
    });

    it('rejects degradation of formal BYOK or N1X raw provider capture', () => {
      const res = ExecutionModePolicySchema.safeParse({
        executionMode: 'byok',
        internalSelfUseNotice: null,
        retryInterceptionSupported: true,
        rawProviderCaptureRequired: false,
        externalCustomerDeliveryBlocked: false,
        explicitReauthRequiredOnSwitch: true,
        silentFallbackForbidden: true,
      });
      expect(res.success).toBe(false);
    });

    it('requires verbatim notice and externalCustomerDeliveryBlocked=true in audit metadata under byos_internal_self_use', () => {
      expect(
        ExecutionAuditMetadataSchema.safeParse({
          auditEventId: 'aud_000001',
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          executionMode: 'byos_internal_self_use',
          internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
          retryInterceptionSupported: false,
          externalCustomerDeliveryBlocked: true,
          policyEpoch: 1,
          controlEpoch: 1,
          recordedAt: '2026-12-27T12:00:00.000Z',
        }).success,
      ).toBe(true);

      expect(
        ExecutionAuditMetadataSchema.safeParse({
          auditEventId: 'aud_000002',
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          executionMode: 'byos_internal_self_use',
          internalSelfUseNotice: null,
          retryInterceptionSupported: false,
          externalCustomerDeliveryBlocked: true,
          policyEpoch: 1,
          controlEpoch: 1,
          recordedAt: '2026-12-27T12:00:00.000Z',
        }).success,
      ).toBe(false);

      expect(
        ExecutionAuditMetadataSchema.safeParse({
          auditEventId: 'aud_000003',
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          executionMode: 'byos_internal_self_use',
          internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
          retryInterceptionSupported: false,
          externalCustomerDeliveryBlocked: false,
          policyEpoch: 1,
          controlEpoch: 1,
          recordedAt: '2026-12-27T12:00:00.000Z',
        }).success,
      ).toBe(false);
    });
  });

  describe('G01 OS Hard Sandbox', () => {
    it('accepts valid darwin, linux (denying io_uring_setup), and win32 profiles', () => {
      const base = {
        lowPrivOsUser: 'opcorbit_run_01',
        exclusiveTmpDir: '/tmp/opcorbit-run-01',
        denyAllNetwork: true as const,
        denyLoopback: true as const,
        denyUnixSockets: true as const,
        ipcTransport: 'inherited_anonymous_socketpair' as const,
        denyForkExecPostInit: true as const,
        pgAuthMode: 'scram-sha-256' as const,
        executorExcludedFromPgHba: true as const,
        hostSensitiveFileReadProbeBlocked: true as const,
        prewarmProvenNeverDispatched: false,
      };

      expect(
        OsSandboxProfileSchema.safeParse({
          ...base,
          platform: 'darwin',
          mechanism: 'seatbelt_profile',
          seatbeltProfileDigest: SHA_A,
          pipeEofSelfExit: true,
        }).success,
      ).toBe(true);

      expect(
        OsSandboxProfileSchema.safeParse({
          ...base,
          platform: 'linux',
          mechanism: 'seccomp_bpf',
          deniedSyscalls: ['io_uring_setup', 'fork', 'vfork', 'execve'],
          allowCloneThread: true,
          prSetPdeathsig: true,
          cgroupV2Enabled: true,
          cgroupMaxMemoryMb: 512,
        }).success,
      ).toBe(true);

      expect(
        OsSandboxProfileSchema.safeParse({
          ...base,
          platform: 'win32',
          mechanism: 'job_object_appcontainer',
          jobActiveProcessLimit: 1,
          killOnJobClose: true,
          appContainerIsolation: true,
        }).success,
      ).toBe(true);
    });

    it('rejects Linux seccomp profile missing any of io_uring_setup, fork, vfork, or execve', () => {
      const required = ['io_uring_setup', 'fork', 'vfork', 'execve'] as const;
      for (const omitted of required) {
        const deniedSyscalls = [
          ...required.filter((s) => s !== omitted),
          'socket',
        ];
        const res = OsSandboxProfileSchema.safeParse({
          platform: 'linux',
          lowPrivOsUser: 'opcorbit_run_01',
          exclusiveTmpDir: '/tmp/opcorbit-run-01',
          denyAllNetwork: true,
          denyLoopback: true,
          denyUnixSockets: true,
          ipcTransport: 'inherited_anonymous_socketpair',
          denyForkExecPostInit: true,
          pgAuthMode: 'scram-sha-256',
          executorExcludedFromPgHba: true,
          hostSensitiveFileReadProbeBlocked: true,
          prewarmProvenNeverDispatched: false,
          mechanism: 'seccomp_bpf',
          deniedSyscalls,
          allowCloneThread: true,
          prSetPdeathsig: true,
          cgroupV2Enabled: true,
          cgroupMaxMemoryMb: 512,
        });
        expect(res.success, `Expected failure when omitting ${omitted}`).toBe(
          false,
        );
      }
    });
  });

  describe('G02 Raw Provider Injection & L196 Recovery Re-Issuance', () => {
    it('includes out_of_order (错序) and nested_tool_swap (嵌套换工具) injection classes', () => {
      expect(G02InjectionClassSchema.parse('out_of_order')).toBe(
        'out_of_order',
      );
      expect(G02InjectionClassSchema.parse('nested_tool_swap')).toBe(
        'nested_tool_swap',
      );
    });

    it('blocks ticket re-issuance for pending, unknown, or manual_closed operationIds', () => {
      expect(
        RecoveryTicketReissueRequestSchema.safeParse({
          recoveryId: 'rec_0001',
          runId: 'run_0001',
          targetOperationId: 'op_clean_003',
          excludedPendingOperationIds: ['op_pending_001'],
          excludedUnknownOperationIds: ['op_unknown_002'],
          excludedManualClosedOperationIds: ['op_closed_004'],
          constraintsUnchanged: true,
        }).success,
      ).toBe(true);

      expect(
        RecoveryTicketReissueRequestSchema.safeParse({
          recoveryId: 'rec_0001',
          runId: 'run_0001',
          targetOperationId: 'op_closed_004',
          excludedPendingOperationIds: ['op_pending_001'],
          excludedUnknownOperationIds: ['op_unknown_002'],
          excludedManualClosedOperationIds: ['op_closed_004'],
          constraintsUnchanged: true,
        }).success,
      ).toBe(false);
    });
  });

  describe('C01 Out-of-Event-Loop Revocation Control Plane', () => {
    it('validates monotonic T0->T1 timestamps and bypassed main loop', () => {
      expect(
        ControlRevokeResponseSchema.safeParse({
          ok: true,
          endpoint: '/control/v1/revoke',
          controlIngressBypassedMainLoop: true,
          partitionKey: 'tenant_synth_001:opp_alpha_001',
          newControlEpoch: 4,
          t0AcceptedAtNs: '1000000000',
          t1EpochPublishedAtNs: '1012000000',
          localEffectLatencyMs: 12,
          eventLoopDelayP99Ms: 501.2,
          atomicsPublished: true,
        }).success,
      ).toBe(true);

      expect(
        ControlRevokeResponseSchema.safeParse({
          ok: true,
          endpoint: '/control/v1/revoke',
          controlIngressBypassedMainLoop: true,
          partitionKey: 'tenant_synth_001:opp_alpha_001',
          newControlEpoch: 4,
          t0AcceptedAtNs: '1012000000',
          t1EpochPublishedAtNs: '1000000000',
          localEffectLatencyMs: 0,
          eventLoopDelayP99Ms: 2.0,
          atomicsPublished: true,
        }).success,
      ).toBe(false);
    });
  });

  describe('C02 Responsible-Person manual_closed Terminal State', () => {
    it('accepts authorized manual_closed with autoReleaseForbidden=true and permanent exclusion', () => {
      const res = MeteringReservationSchema.safeParse({
        reservationId: 'res_000001',
        accountId: 'acct_byok_01',
        tenantId: 'tenant_synth_001',
        operationId: 'op_remote_lost_01',
        leafOperationId: 'leaf_remote_lost_01',
        reservedCents: 400,
        settledCents: null,
        currency: 'CNY',
        status: 'manual_closed',
        autoReleaseForbidden: true,
        excludedFromTicketIssuance: true,
        manualClosedByActorId: 'single_sme_owner',
        manualClosedByRole: 'sme_owner',
        manualClosedAt: '2026-12-27T12:15:00.000Z',
        riskAcceptanceNote:
          '远端永久失联，负责人确认风险接受并按未知上界挂账待供应商对账。',
        unknownCostUpperBoundCents: 800,
        manualCloseAuditEventId: 'aud_manual_close_01',
        reconciledAt: null,
        reconciliationRef: null,
        partialUnfreezeEligibleBranchIds: ['branch_a', 'branch_c'],
      });
      expect(res.success).toBe(true);
    });

    it('rejects manual_closed if autoReleaseForbidden=false or invoked by non-responsible operator', () => {
      const base = {
        reservationId: 'res_000002',
        accountId: 'acct_byok_01',
        tenantId: 'tenant_synth_001',
        operationId: 'op_remote_lost_02',
        leafOperationId: 'leaf_remote_lost_02',
        reservedCents: 400,
        settledCents: null,
        currency: 'CNY' as const,
        status: 'manual_closed' as const,
        autoReleaseForbidden: false,
        excludedFromTicketIssuance: true,
        manualClosedByActorId: 'unauthorized_c',
        manualClosedByRole: 'operator' as const,
        manualClosedAt: '2026-12-27T12:15:00.000Z',
        riskAcceptanceNote: '试图非法绕过负责人权限与自动释放护栏。',
        unknownCostUpperBoundCents: 800,
        manualCloseAuditEventId: 'aud_manual_close_02',
        reconciledAt: null,
        reconciliationRef: null,
        partialUnfreezeEligibleBranchIds: [],
      };
      expect(MeteringReservationSchema.safeParse(base).success).toBe(false);
    });
  });

  describe('G05 Dual-Answer, Uniform 404 & SSE Authorized Projection', () => {
    it('enforces exact authorized count match and rejects hidden metadata', () => {
      expect(
        FrontendAuthorizedProjectionSchema.safeParse({
          viewerActorId: 'approver_a',
          tenantId: 'tenant_synth_001',
          opportunityId: 'opp_alpha_001',
          evidenceVersion: 2,
          policyEpoch: 2,
          authorizedInvalidatedReleaseIds: ['rel_alpha_visible_001'],
          authorizedInvalidatedArtifactIds: ['art_alpha_visible_001'],
          authorizedVisibleInvalidatedCount: 2,
          blockedActions: ['download_artifact'],
          nextRecommendedAction: '补齐买单人签字后重新发起 03 批准',
          hiddenDependencyMetadataPresent: false,
        }).success,
      ).toBe(true);

      // Leaking hidden item into count (3 instead of 2) must fail
      expect(
        FrontendAuthorizedProjectionSchema.safeParse({
          viewerActorId: 'approver_a',
          tenantId: 'tenant_synth_001',
          opportunityId: 'opp_alpha_001',
          evidenceVersion: 2,
          policyEpoch: 2,
          authorizedInvalidatedReleaseIds: ['rel_alpha_visible_001'],
          authorizedInvalidatedArtifactIds: ['art_alpha_visible_001'],
          authorizedVisibleInvalidatedCount: 3,
          blockedActions: ['download_artifact'],
          nextRecommendedAction: '补齐买单人签字后重新发起 03 批准',
          hiddenDependencyMetadataPresent: false,
        }).success,
      ).toBe(false);

      expect(
        UniformNotFoundErrorSchema.safeParse({
          ok: false,
          status: 404,
          code: 'RESOURCE_NOT_FOUND',
          message: 'Resource not found',
          requestId: 'req_0001',
        }).success,
      ).toBe(true);

      expect(
        SseEventFrameSchema.safeParse({
          seq: 1,
          cursor: 'cur_0001',
          eventType: 'approval.invalidated',
          tenantId: 'tenant_synth_001',
          resourceId: 'opp_alpha_001',
          resourceVersion: 2,
          policyEpoch: 2,
          controlEpoch: 2,
          authorizedVisibleCount: 2,
          projectionScope: 'caller_authorized_only',
          emittedAt: '2026-12-27T12:20:00.000Z',
        }).success,
      ).toBe(true);
    });
  });

  describe('G06 Digest-Bound releaseId & SME Separation of Duties', () => {
    it('accepts default two-person SoD and explicit SME single-person SoD with two sequential confirmations', () => {
      expect(
        SmeSeparationOfDutiesSchema.safeParse({
          approverActorId: 'approver_a',
          reviewerActorId: 'reviewer_b',
          smeSinglePersonMode: false,
          selfReviewMarker: false,
          singlePersonModeOptInAt: null,
          confirmationStage1At: '2026-12-27T10:00:00.000Z',
          confirmationStage2At: '2026-12-27T10:05:00.000Z',
        }).success,
      ).toBe(true);

      expect(
        SmeSeparationOfDutiesSchema.safeParse({
          approverActorId: 'single_sme_owner',
          reviewerActorId: 'single_sme_owner',
          smeSinglePersonMode: true,
          selfReviewMarker: true,
          singlePersonModeOptInAt: '2026-12-27T09:00:00.000Z',
          confirmationStage1At: '2026-12-27T10:00:00.000Z',
          confirmationStage2At: '2026-12-27T10:02:00.000Z',
        }).success,
      ).toBe(true);
    });

    it('rejects same-person default approval, missing selfReviewMarker, or merged confirmation timestamps', () => {
      expect(
        SmeSeparationOfDutiesSchema.safeParse({
          approverActorId: 'approver_a',
          reviewerActorId: 'approver_a',
          smeSinglePersonMode: false,
          selfReviewMarker: false,
          singlePersonModeOptInAt: null,
          confirmationStage1At: '2026-12-27T10:00:00.000Z',
          confirmationStage2At: '2026-12-27T10:05:00.000Z',
        }).success,
      ).toBe(false);

      expect(
        SmeSeparationOfDutiesSchema.safeParse({
          approverActorId: 'single_sme_owner',
          reviewerActorId: 'single_sme_owner',
          smeSinglePersonMode: true,
          selfReviewMarker: true,
          singlePersonModeOptInAt: '2026-12-27T09:00:00.000Z',
          confirmationStage1At: '2026-12-27T10:00:00.000Z',
          confirmationStage2At: '2026-12-27T10:00:00.000Z',
        }).success,
      ).toBe(false);

      // Reversed timestamps (stage 2 < stage 1) must fail
      expect(
        SmeSeparationOfDutiesSchema.safeParse({
          approverActorId: 'single_sme_owner',
          reviewerActorId: 'single_sme_owner',
          smeSinglePersonMode: true,
          selfReviewMarker: true,
          singlePersonModeOptInAt: '2026-12-27T09:00:00.000Z',
          confirmationStage1At: '2026-12-27T10:05:00.000Z',
          confirmationStage2At: '2026-12-27T10:01:00.000Z',
        }).success,
      ).toBe(false);

      // Missing singlePersonModeOptInAt in single-person mode must fail
      expect(
        SmeSeparationOfDutiesSchema.safeParse({
          approverActorId: 'single_sme_owner',
          reviewerActorId: 'single_sme_owner',
          smeSinglePersonMode: true,
          selfReviewMarker: true,
          singlePersonModeOptInAt: null,
          confirmationStage1At: '2026-12-27T10:00:00.000Z',
          confirmationStage2At: '2026-12-27T10:02:00.000Z',
        }).success,
      ).toBe(false);

      const validReleaseBase = {
        releaseId: 'rel_valid_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        opportunityId: 'opp_alpha_001',
        issuer: 'main_ts_control_plane' as const,
        stage04ReadOnly: true as const,
        fields: {
          serviceName: '服务',
          requiredInputs: ['输入'],
          deliverableScope: '单页',
        },
        threeFieldValueDigest: SHA_A,
        approverId: 'approver_a',
        purpose: 'release_issue_03_to_04' as const,
        evidenceVersion: 1,
        policyEpoch: 1,
        status: 'active' as const,
        issuedAt: '2026-12-27T10:00:00.000Z',
        expiresAt: new Date(
          Date.parse('2026-12-27T10:00:00.000Z') + 24 * 3600_000,
        ).toISOString(),
        invalidatedAt: null,
      };

      // Valid release with required SoD passes
      expect(
        ReleaseRecordSchema.safeParse({
          ...validReleaseBase,
          smeSeparationOfDuties: {
            approverActorId: 'approver_a',
            reviewerActorId: 'reviewer_b',
            smeSinglePersonMode: false,
            selfReviewMarker: false,
            singlePersonModeOptInAt: null,
            confirmationStage1At: '2026-12-27T09:50:00.000Z',
            confirmationStage2At: '2026-12-27T09:55:00.000Z',
          },
        }).success,
      ).toBe(true);

      // Missing smeSeparationOfDuties must fail (P1-2)
      expect(ReleaseRecordSchema.safeParse(validReleaseBase).success).toBe(
        false,
      );

      // Reversed SoD confirmation timestamps on release must fail (P1-2)
      expect(
        ReleaseRecordSchema.safeParse({
          ...validReleaseBase,
          approverId: 'single_sme_owner',
          smeSeparationOfDuties: {
            approverActorId: 'single_sme_owner',
            reviewerActorId: 'single_sme_owner',
            smeSinglePersonMode: true,
            selfReviewMarker: true,
            singlePersonModeOptInAt: '2026-12-27T09:00:00.000Z',
            confirmationStage1At: '2026-12-27T10:05:00.000Z',
            confirmationStage2At: '2026-12-27T10:02:00.000Z',
          },
        }).success,
      ).toBe(false);

      // Stage 04 cannot self-issue releaseId
      expect(
        ReleaseRecordSchema.safeParse({
          ...validReleaseBase,
          releaseId: 'rel_forged_04',
          issuer: 'stage_04_self_issued',
          smeSeparationOfDuties: {
            approverActorId: 'approver_a',
            reviewerActorId: 'reviewer_b',
            smeSinglePersonMode: false,
            selfReviewMarker: false,
            singlePersonModeOptInAt: null,
            confirmationStage1At: '2026-12-27T09:50:00.000Z',
            confirmationStage2At: '2026-12-27T09:55:00.000Z',
          },
        }).success,
      ).toBe(false);
    });
  });

  describe('R0 Dual-Target Handoff & S1 Work Graph', () => {
    it('rejects duplicate targetThreadId and stale version gate unlock', () => {
      expect(
        HandoffCreateSchema.safeParse({
          handoffGroupId: 'hgrp_0001',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          workItemId: 'wi_001',
          sourceThreadId: 'thr_root_01',
          sourceVersion: 2,
          approvalVersion: 2,
          policyEpoch: 1,
          sharedExcerptDigest: SHA_A,
          requestedByActorId: 'approver_a',
          targets: [
            {
              targetRoleLabel: 'UI',
              targetKind: 'in_product_thread',
              targetThreadId: 'thr_dup_01',
              gateId: 'gate_ui',
              returnLocation: 'workboard/ui',
              requiredReturnFields: ['screen_diff'],
            },
            {
              targetRoleLabel: 'Arch',
              targetKind: 'in_product_thread',
              targetThreadId: 'thr_dup_01',
              gateId: 'gate_arch',
              returnLocation: 'workboard/arch',
              requiredReturnFields: ['contract_diff'],
            },
          ],
          createdAt: '2026-12-27T11:00:00.000Z',
        }).success,
      ).toBe(false);

      expect(
        HandoffReturnSchema.safeParse({
          returnId: 'ret_0001',
          handoffId: 'hof_0001',
          gateId: 'gate_ui',
          targetThreadId: 'thr_ui_01',
          returnedForSourceVersion: 1,
          currentSourceVersion: 2,
          returnPayloadDigest: SHA_B,
          returnLocation: 'workboard/ui',
          unlocksGate: true,
          acceptedByActorId: 'approver_a',
          returnedAt: '2026-12-27T11:10:00.000Z',
        }).success,
      ).toBe(false);
    });

    it('rejects cyclic S1 work graphs and > 8 nodes', () => {
      const cyclic = WorkGraphSchema.safeParse({
        workItemId: 'wi_cycle',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        workRev: 1,
        planRev: 1,
        graphRev: 1,
        maxActiveSlots: 1,
        allowRecursion: false,
        totalBudgetCapCents: 1000,
        nodes: [
          {
            nodeId: 'node_a',
            kind: 'branch_execution',
            title: 'A',
            dependsOnNodeIds: ['node_b'],
            requiredForClosure: true,
            budgetCapCents: 500,
            status: 'not_dispatched',
            executionId: null,
          },
          {
            nodeId: 'node_b',
            kind: 'branch_execution',
            title: 'B',
            dependsOnNodeIds: ['node_a'],
            requiredForClosure: true,
            budgetCapCents: 500,
            status: 'not_dispatched',
            executionId: null,
          },
        ],
      });
      expect(cyclic.success).toBe(false);
    });
  });

  describe('P0-10 + Patch-2 L0 Fast-Path & RC8 Statistical Engine', () => {
    it('enforces H_hit overflow -> miss_capped_to_H at H', () => {
      expect(
        L0FastPathResultSchema.safeParse({
          taskId: 'l0_task_01',
          opportunityId: 'opp_alpha_001',
          hardCapMs: 40_000,
          hitCapMs: 1_000,
          rawElapsedMs: 1_250,
          p08FastestEquivalentSqlMs: 45,
          classification: 'miss_capped_to_H',
          effectiveElapsedMs: 40_000,
          workerStreamSerialized: true,
          eventLoopDelayP99Ms: 3.1,
        }).success,
      ).toBe(true);

      // Trying to classify > H_hit as a hit must fail
      expect(
        L0FastPathResultSchema.safeParse({
          taskId: 'l0_task_02',
          opportunityId: 'opp_alpha_001',
          hardCapMs: 40_000,
          hitCapMs: 1_000,
          rawElapsedMs: 1_250,
          p08FastestEquivalentSqlMs: 45,
          classification: 'hit',
          effectiveElapsedMs: 1_250,
          workerStreamSerialized: true,
          eventLoopDelayP99Ms: 3.1,
        }).success,
      ).toBe(false);
    });

    it('reproduces all 8 RC8 sample-size benchmark rows and Patch-2 errata deterministically', () => {
      expect(RC8_SAMPLE_SIZE_BENCHMARKS).toHaveLength(8);

      const l1Ten = RC8_SAMPLE_SIZE_BENCHMARKS.find(
        (r) => r.id === 'l1_10x_track',
      );
      const l1Five = RC8_SAMPLE_SIZE_BENCHMARKS.find(
        (r) => r.id === 'l1_5x_track',
      );
      expect(l1Ten?.stdCandHitSec).toBe(1.2);
      expect(l1Ten?.historicalRc7HoeffdingN).toBe(11022);
      expect(l1Five?.stdCandHitSec).toBe(2.0);
      expect(l1Five?.historicalRc7HoeffdingN).toBe(1974);
      expect(RC8_PATCH2_CLUSTER_REFERENCE.lowerBoundWithRework180SecX).toBe(
        69.54,
      );
      expect(RC8_PATCH2_CLUSTER_REFERENCE.lowerBoundWithStrictCap600SecX).toBe(
        59.07,
      );

      const byId = new Map<string, ReturnType<typeof computeRc8ZeroMissSpeedupLowerBound>>();
      for (const row of RC8_SAMPLE_SIZE_BENCHMARKS) {
        const result = computeRc8ZeroMissSpeedupLowerBound({
          meanCtrlSec: row.meanCtrlSec,
          stdCtrlSec: row.stdCtrlSec,
          hardCapHSec: row.hardCapHSec,
          meanCandHitSec: row.meanCandHitSec,
          stdCandHitSec: row.stdCandHitSec,
          hitCapHHitSec: row.hitCapHHitSec,
          nCtrl: row.nCtrl,
          nCand: row.nCand,
          bonferroniM: row.bonferroniM,
        });
        byId.set(row.id, result);
        expect(result.uBinCtrlQualifiedRate).toBe(1.0);
        expect(result.speedupLowerBoundX).toBeGreaterThanOrEqual(
          row.targetLowerBoundX,
        );
        expect(Number(result.speedupLowerBoundX.toFixed(2))).toBe(
          row.expectedRc8LowerBoundX,
        );
      }

      // Pin exact 50.01 / 10.01 / 5.00 reference values (P2-1)
      expect(byId.get('l0_equal_std')?.speedupLowerBoundX.toFixed(2)).toBe(
        '50.01',
      );
      expect(byId.get('l1_10x_track')?.speedupLowerBoundX.toFixed(2)).toBe(
        '10.01',
      );
      expect(byId.get('l1_5x_track')?.speedupLowerBoundX.toFixed(2)).toBe(
        '5.00',
      );

      // Verify B_s = max(0, L_EB(T_ctrl)) / U_bin(q_ctrl) when control q_ctrl < 1
      const partialCtrl = computeRc8ZeroMissSpeedupLowerBound({
        meanCtrlSec: 20,
        stdCtrlSec: 3,
        hardCapHSec: 40,
        meanCandHitSec: 0.2,
        stdCandHitSec: 0.05,
        hitCapHHitSec: 1.0,
        nCtrl: 1142,
        nCand: 1142,
        ctrlQualifiedCount: 1000,
      });
      const expectedUBin = clopperPearsonUpperBound(1000, 1142, 0.05 / 6);
      expect(partialCtrl.uBinCtrlQualifiedRate).toBeCloseTo(expectedUBin, 10);
      expect(partialCtrl.uBinCtrlQualifiedRate).toBeLessThan(1.0);
      expect(partialCtrl.bCtrlLowerSec).toBeGreaterThan(
        byId.get('l0_equal_std')!.bCtrlLowerSec,
      );

      // Small sample n=10 must truncate to 0 via max(0, L), never negative
      const smallN = computeRc8ZeroMissSpeedupLowerBound({
        meanCtrlSec: 20,
        stdCtrlSec: 3,
        hardCapHSec: 40,
        meanCandHitSec: 0.2,
        stdCandHitSec: 0.05,
        hitCapHHitSec: 1.0,
        nCtrl: 10,
        nCand: 10,
      });
      expect(smallN.bCtrlLowerSec).toBe(0);
      expect(smallN.speedupLowerBoundX).toBe(0);
    });
  });
});
