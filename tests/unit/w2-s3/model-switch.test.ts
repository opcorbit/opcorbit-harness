import { describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  ModelSwitchCoordinator,
  ModelSwitchError,
  assertNoSilentFallback,
} from '@/domain/conversations';

describe('W2-S3 · Model Switching A->B->A, Pre-Select Zero-Call, Mode Re-Auth & Zero Silent Fallback', () => {
  it('supports same-connection A -> B -> A switching with 0 outbound calls and strict leaf metering separation (US-054, 055, 056, 060)', () => {
    const coordinator = new ModelSwitchCoordinator();
    const convId = 'conv_aba_001';

    const init = coordinator.initializeConversationSelection({
      conversationId: convId,
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    });
    expect(init.preSelectOutboundCalls).toBe(0);
    expect(init.connectionId).toBe('conn_byok_enterprise_primary');

    // Turn 1 executed on Model A
    const receiptA1 = coordinator.recordLeafTurnReceipt({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      turnId: 'turn_1',
      runId: 'run_1',
      leafOperationId: 'op_turn_1',
      turnIndex: 1,
      modelId: 'enterprise-claude-sonnet',
      executionMode: 'byok',
      inputTokens: 1000,
      outputTokens: 500,
    });
    expect(receiptA1.modelId).toBe('enterprise-claude-sonnet');
    expect(receiptA1.providerId).toBe('byok_anthropic');
    expect(receiptA1.rawProviderCaptureRequired).toBe(true);
    expect(receiptA1.retryInterceptionGuaranteed).toBe(true);
    expect(receiptA1.externalCustomerDeliveryBlocked).toBe(false);

    // Switch A -> B on the SAME connection (0 outbound calls, no mode crossing)
    const swAB = coordinator.switchModel({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_switch_a_to_b',
      targetModelId: 'enterprise-gpt-4.1',
    });
    expect(swAB.preSelectZeroCall).toBe(true);
    expect(swAB.modelCallsExecuted).toBe(0);
    expect(swAB.preSelectOutboundCalls).toBe(0);
    expect(swAB.switchEvent.sameConnection).toBe(true);
    expect(swAB.switchEvent.crossedExecutionMode).toBe(false);
    expect(swAB.switchEvent.fromModelId).toBe('enterprise-claude-sonnet');
    expect(swAB.switchEvent.toModelId).toBe('enterprise-gpt-4.1');

    // Turn 2 executed on Model B
    const receiptB2 = coordinator.recordLeafTurnReceipt({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      turnId: 'turn_2',
      runId: 'run_2',
      leafOperationId: 'op_turn_2',
      turnIndex: 2,
      modelId: 'enterprise-gpt-4.1',
      executionMode: 'byok',
      inputTokens: 800,
      outputTokens: 400,
    });
    expect(receiptB2.modelId).toBe('enterprise-gpt-4.1');
    expect(receiptB2.providerId).toBe('byok_openai');

    // Switch B -> A back on the SAME connection (0 outbound calls)
    const swBA = coordinator.switchModel({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_switch_b_to_a',
      targetModelId: 'enterprise-claude-sonnet',
    });
    expect(swBA.preSelectZeroCall).toBe(true);
    expect(swBA.modelCallsExecuted).toBe(0);
    expect(swBA.switchEvent.sameConnection).toBe(true);
    expect(swBA.switchHistory).toHaveLength(2);

    // Turn 3 executed back on Model A
    coordinator.recordLeafTurnReceipt({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      turnId: 'turn_3',
      runId: 'run_3',
      leafOperationId: 'op_turn_3',
      turnIndex: 3,
      modelId: 'enterprise-claude-sonnet',
      executionMode: 'byok',
      inputTokens: 600,
      outputTokens: 400,
    });

    // Verify leaf metering separation across A -> B -> A
    const receipts = coordinator.getLeafReceipts(convId);
    expect(receipts).toHaveLength(3);
    expect(receipts.map((r) => r.modelId)).toEqual([
      'enterprise-claude-sonnet',
      'enterprise-gpt-4.1',
      'enterprise-claude-sonnet',
    ]);

    const rollups = coordinator.summarizeUsageByModel(convId);
    expect(rollups).toHaveLength(2);
    const sonnetRollup = rollups.find(
      (r) => r.modelId === 'enterprise-claude-sonnet',
    );
    const gptRollup = rollups.find((r) => r.modelId === 'enterprise-gpt-4.1');
    expect(sonnetRollup?.turnCount).toBe(2);
    expect(sonnetRollup?.inputTokens).toBe(1600);
    expect(sonnetRollup?.outputTokens).toBe(900);
    expect(gptRollup?.turnCount).toBe(1);
    expect(gptRollup?.inputTokens).toBe(800);
    expect(gptRollup?.outputTokens).toBe(400);
  });

  it('requires explicit re-authorization when crossing execution modes and attaches verbatim BYOS notice + external delivery block', () => {
    const coordinator = new ModelSwitchCoordinator();
    const convId = 'conv_reauth_001';

    coordinator.initializeConversationSelection({
      conversationId: convId,
      executionMode: 'byos_internal_self_use',
      modelId: 'gemini-4-neon',
      byosClient: 'agy',
    });

    // Crossing BYOS -> BYOK without reauthConfirmed MUST fail
    expect(() =>
      coordinator.switchModel({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        conversationId: convId,
        operationId: 'op_cross_denied',
        targetModelId: 'enterprise-claude-sonnet',
        targetExecutionMode: 'byok',
        reauthConfirmed: false,
      }),
    ).toThrowError(ModelSwitchError);

    // Crossing BYOS -> BYOK with explicit reauthConfirmed=true succeeds with 0 outbound calls
    const toByok = coordinator.switchModel({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_cross_byok',
      targetModelId: 'enterprise-claude-sonnet',
      targetExecutionMode: 'byok',
      reauthConfirmed: true,
    });
    expect(toByok.modelCallsExecuted).toBe(0);
    expect(toByok.switchEvent.crossedExecutionMode).toBe(true);
    expect(toByok.switchEvent.reauthConfirmed).toBe(true);
    expect(toByok.modePolicy.rawProviderCaptureRequired).toBe(true);
    expect(toByok.modePolicy.externalCustomerDeliveryBlocked).toBe(false);

    // Crossing BYOK -> N1X without reauthConfirmed MUST fail
    expect(() =>
      coordinator.switchModel({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        conversationId: convId,
        operationId: 'op_cross_n1x_denied',
        targetModelId: 'qwen3-32b-n1x-int4',
        targetExecutionMode: 'n1x_vllm',
      }),
    ).toThrowError(/explicit re-authorization/i);

    // Crossing BYOK -> N1X -> BYOS with explicit re-auth attaches verbatim notice & externalCustomerDeliveryBlocked=true
    const toN1x = coordinator.switchModel({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_cross_n1x',
      targetModelId: 'qwen3-32b-n1x-int4',
      targetExecutionMode: 'n1x_vllm',
      reauthConfirmed: true,
    });
    expect(toN1x.activeSelection.executionMode).toBe('n1x_vllm');

    const backToByos = coordinator.switchModel({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_cross_byos',
      targetModelId: 'gpt-5.3-codex',
      targetExecutionMode: 'byos_internal_self_use',
      targetByosClient: 'codex',
      reauthConfirmed: true,
    });
    expect(backToByos.modePolicy.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );
    expect(backToByos.modePolicy.externalCustomerDeliveryBlocked).toBe(true);
    expect(backToByos.modePolicy.retryInterceptionSupported).toBe(false);
    expect(backToByos.auditEvent.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );
    expect(backToByos.auditEvent.externalCustomerDeliveryBlocked).toBe(true);

    const byosReceipt = coordinator.recordLeafTurnReceipt({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      turnId: 'turn_byos_1',
      runId: 'run_byos_1',
      leafOperationId: 'op_byos_1',
      turnIndex: 1,
      modelId: 'gpt-5.3-codex',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      inputTokens: 300,
      outputTokens: 200,
    });
    expect(byosReceipt.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
    expect(byosReceipt.externalCustomerDeliveryBlocked).toBe(true);
    expect(byosReceipt.retryInterceptionGuaranteed).toBe(false);
  });

  it('blocks silent fallback (#13/F03), filters models by capability/quota, and checks material gaps (US-055, US-056)', () => {
    const coordinator = new ModelSwitchCoordinator();
    coordinator.registerModel({
      modelId: 'quota-empty-model',
      versionOrAlias: 'v1',
      label: 'Quota Empty Model',
      connectionId: 'conn_byok_enterprise_primary',
      connectionLabel: '企业 BYOK 主连接',
      providerId: 'byok_openai',
      executionMode: 'byok',
      meteringType: 'byok_enterprise_api',
      capabilities: {
        supportsTools: false,
        supportsAttachments: false,
        supportsCancel: true,
      },
      availabilityStatus: 'quota_exhausted',
      unavailableReason: '额度不足，禁止选择',
      contextWindowTokens: 32_000,
      estimatedCostPer1kCents: 10,
    });

    coordinator.registerModel({
      modelId: 'scoped-model-b',
      versionOrAlias: 'v1',
      label: 'Scoped Model B',
      connectionId: 'conn_byok_enterprise_primary',
      connectionLabel: '企业 BYOK 主连接',
      providerId: 'byok_openai',
      executionMode: 'byok',
      meteringType: 'byok_enterprise_api',
      capabilities: {
        supportsTools: true,
        supportsAttachments: true,
        supportsCancel: true,
      },
      availabilityStatus: 'available',
      unavailableReason: null,
      contextWindowTokens: 64_000,
      estimatedCostPer1kCents: 10,
      accessibleMaterialIds: ['mat_a'],
    });

    const grouped = coordinator.listModelsGroupedByConnection({
      executionMode: 'byok',
      query: 'quota',
    });
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.models[0]?.availabilityStatus).toBe('quota_exhausted');

    // Empty search returns [] cleanly
    expect(
      coordinator.listModelsGroupedByConnection({ query: 'no_such_model_xyz' }),
    ).toEqual([]);

    coordinator.initializeConversationSelection({
      conversationId: 'conv_fallback_001',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    });

    // Unavailable model MUST NOT silently fall back
    expect(() =>
      coordinator.switchModel({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        conversationId: 'conv_fallback_001',
        operationId: 'op_unavail',
        targetModelId: 'quota-empty-model',
      }),
    ).toThrowError(ModelSwitchError);

    // Material access gap MUST be surfaced rather than pretending verification
    expect(() =>
      coordinator.switchModel({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        conversationId: 'conv_fallback_001',
        operationId: 'op_mat_gap',
        targetModelId: 'scoped-model-b',
        requiredMaterialIds: ['mat_a', 'mat_restricted_b'],
      }),
    ).toThrowError(/lacks access to required materials/i);

    // Runtime silent-fallback assertion guard
    expect(() =>
      assertNoSilentFallback({
        requestedModelId: 'enterprise-claude-sonnet',
        actualModelId: 'enterprise-gpt-4.1',
        requestedExecutionMode: 'byok',
        actualExecutionMode: 'byok',
      }),
    ).toThrowError(/Silent fallback blocked/i);
  });

  it('enforces R0-05b fail-closed 403 anti-escalation on agy reruns, client smuggling, auditor_readonly, session lock & stale controlEpoch', () => {
    const coordinator = new ModelSwitchCoordinator();
    const convId = 'conv_r005b_guard_001';
    coordinator.initializeConversationSelection({
      conversationId: convId,
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    });

    const expect403 = (fn: () => unknown, expectedCode: string) => {
      try {
        fn();
        throw new Error(`Expected ModelSwitchError(${expectedCode})`);
      } catch (err) {
        expect(err).toBeInstanceOf(ModelSwitchError);
        const mse = err as ModelSwitchError;
        expect(mse.status).toBe(403);
        expect(mse.code).toBe(expectedCode);
      }
    };

    // 1. Read-only auditor cannot switch models
    expect403(
      () =>
        coordinator.switchModel({
          tenantId: 'tenant_synth_sme',
          actorId: 'auditor_1',
          actorRole: 'auditor_readonly',
          conversationId: convId,
          operationId: 'op_auditor_403',
          targetModelId: 'enterprise-gpt-4.1',
        }),
      'FORBIDDEN_ROLE_CHANNEL_ESCALATION',
    );

    // 2. Client smuggling: codex model + targetByosClient='agy'
    expect403(
      () =>
        coordinator.switchModel({
          tenantId: 'tenant_synth_sme',
          actorId: 'approver_a',
          actorRole: 'opportunity_approver',
          conversationId: convId,
          operationId: 'op_smuggle_403',
          targetModelId: 'gpt-5.3-codex',
          targetExecutionMode: 'byos_internal_self_use',
          targetByosClient: 'agy',
          reauthConfirmed: true,
        }),
      'BYOS_CLIENT_ESCALATION_FORBIDDEN',
    );

    // 3. Rerun execution into policy-disabled agy channel
    expect403(
      () =>
        coordinator.switchModel({
          tenantId: 'tenant_synth_sme',
          actorId: 'approver_a',
          actorRole: 'opportunity_approver',
          conversationId: convId,
          operationId: 'op_rerun_agy_403',
          targetModelId: 'gemini-4-neon',
          targetExecutionMode: 'byos_internal_self_use',
          targetByosClient: 'agy',
          reauthConfirmed: true,
          isRerunExecution: true,
        }),
      'BYOS_CHANNEL_EXECUTION_FORBIDDEN',
    );

    // 4. Non-owner role (operator) attempting to select agy
    expect403(
      () =>
        coordinator.switchModel({
          tenantId: 'tenant_synth_sme',
          actorId: 'operator_1',
          actorRole: 'operator',
          conversationId: convId,
          operationId: 'op_operator_agy_403',
          targetModelId: 'gemini-4-neon',
          targetExecutionMode: 'byos_internal_self_use',
          targetByosClient: 'agy',
          reauthConfirmed: true,
        }),
      'BYOS_CHANNEL_ESCALATION_FORBIDDEN',
    );

    // 5. Session explicit channel lock blocks switching to another executionMode
    expect403(
      () =>
        coordinator.switchModel({
          tenantId: 'tenant_synth_sme',
          actorId: 'approver_a',
          actorRole: 'opportunity_approver',
          conversationId: convId,
          operationId: 'op_sess_lock_403',
          targetModelId: 'gpt-5.3-codex',
          targetExecutionMode: 'byos_internal_self_use',
          targetByosClient: 'codex',
          sessionAuthorizedMode: 'byok',
          reauthConfirmed: true,
        }),
      'SESSION_CHANNEL_ESCALATION_FORBIDDEN',
    );

    // 6. Stale controlEpoch rejected fail-closed with 403
    expect403(
      () =>
        coordinator.switchModel({
          tenantId: 'tenant_synth_sme',
          actorId: 'approver_a',
          actorRole: 'opportunity_approver',
          conversationId: convId,
          operationId: 'op_stale_epoch_403',
          targetModelId: 'enterprise-gpt-4.1',
          controlEpoch: 3,
          expectedControlEpoch: 1,
        }),
      'EPOCH_AUTHORIZATION_FORBIDDEN',
    );
  });
});
