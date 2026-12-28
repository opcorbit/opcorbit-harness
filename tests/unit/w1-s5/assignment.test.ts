import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ExecutionModePolicySchema,
  INTERNAL_SELF_USE_NOTICE,
} from '@contracts/identity';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  AssignmentWorkspace,
  appendConversationTurn,
  buildExecutionModePolicy,
  buildInitialAssistantMessages,
  buildInspectorModel,
  createInitialDraftSelection,
  filterModelsByQuery,
  formatModelPath,
  selectDraftByosClient,
  selectDraftExecutionMode,
  selectDraftModel,
} from '@features/assignment';

describe('W1-S5 · X6 Main Assistant Chat, Mode Switcher & Pre-Selection Zero-Call', () => {
  const fixtures = loadSyntheticFixtures();

  it('enforces exact verbatim INTERNAL_SELF_USE_NOTICE under BYOS mode and satisfies ExecutionModePolicySchema across all 3 modes', () => {
    const byosPolicy = buildExecutionModePolicy('byos_internal_self_use', 'agy');
    expect(ExecutionModePolicySchema.parse(byosPolicy)).toBeTruthy();
    expect(byosPolicy.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
    expect(byosPolicy.internalSelfUseNotice).toBe(
      '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
    );
    expect(byosPolicy.retryInterceptionSupported).toBe(false);
    expect(byosPolicy.externalCustomerDeliveryBlocked).toBe(true);

    const byokPolicy = buildExecutionModePolicy('byok');
    expect(ExecutionModePolicySchema.parse(byokPolicy)).toBeTruthy();
    expect(byokPolicy.rawProviderCaptureRequired).toBe(true);
    expect(byokPolicy.retryInterceptionSupported).toBe(true);
    expect(byokPolicy.externalCustomerDeliveryBlocked).toBe(false);

    const n1xPolicy = buildExecutionModePolicy('n1x_vllm');
    expect(ExecutionModePolicySchema.parse(n1xPolicy)).toBeTruthy();
    expect(n1xPolicy.rawProviderCaptureRequired).toBe(true);
    expect(n1xPolicy.retryInterceptionSupported).toBe(true);
    expect(n1xPolicy.silentFallbackForbidden).toBe(true);
  });

  it('guarantees pre-selection zero-call invariant across repeated mode, BYOS client, and model switches', () => {
    let draft = createInitialDraftSelection('byos_internal_self_use');
    expect(draft.preSelectOutboundCalls).toBe(0);
    expect(draft.outboundModelCallsCount).toBe(0);

    draft = selectDraftByosClient(draft, 'codex');
    expect(draft.byosClient).toBe('codex');
    expect(draft.preSelectOutboundCalls).toBe(0);
    expect(draft.outboundModelCallsCount).toBe(0);

    draft = selectDraftExecutionMode(draft, 'byok');
    expect(draft.executionMode).toBe('byok');
    expect(draft.preSelectOutboundCalls).toBe(0);
    expect(draft.outboundModelCallsCount).toBe(0);

    draft = selectDraftModel(draft, 'enterprise-gpt-4.1');
    expect(draft.modelId).toBe('enterprise-gpt-4.1');
    expect(draft.preSelectOutboundCalls).toBe(0);
    expect(draft.outboundModelCallsCount).toBe(0);

    draft = selectDraftExecutionMode(draft, 'n1x_vllm');
    expect(draft.executionMode).toBe('n1x_vllm');
    expect(draft.preSelectionChangeCount).toBe(4);
    expect(draft.preSelectOutboundCalls).toBe(0);
    expect(draft.outboundModelCallsCount).toBe(0);

    // Only explicit turn submission increments outboundModelCallsCount
    const turn = appendConversationTurn(draft, '核对商机 A 报价冲突', 2);
    expect(turn.nextDraft.outboundModelCallsCount).toBe(1);
    expect(turn.nextDraft.preSelectOutboundCalls).toBe(0);
    expect(turn.assistantTurn.receipt?.executionMode).toBe('n1x_vllm');
    expect(turn.assistantTurn.receipt?.retryInterceptionGuaranteed).toBe(true);
    expect(turn.assistantTurn.receipt?.modelPath).toBe(formatModelPath(draft));
  });

  it('marks BYOS turn receipts with retryInterceptionGuaranteed=false and verbatim notice', () => {
    const draft = createInitialDraftSelection('byos_internal_self_use');
    const result = appendConversationTurn(draft, '核对缺失证据', 2);

    expect(result.assistantTurn.receipt?.retryInterceptionGuaranteed).toBe(
      false,
    );
    expect(result.assistantTurn.receipt?.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );
    expect(result.assistantTurn.receipt?.dataSource).toBe('offline_preview');
  });

  it('supports same-path model search (US-055) and builds authorization & limit inspector (US-005, 010, 031)', () => {
    expect(filterModelsByQuery('n1x_vllm', 'qwen').length).toBe(1);
    expect(filterModelsByQuery('n1x_vllm', 'nonexistent_model')).toEqual([]);

    const inspector = buildInspectorModel(fixtures, 'opp_alpha_001', 1);
    expect(inspector.activeOpportunityId).toBe('opp_alpha_001');
    const crossRead = inspector.toolBoundaries.find(
      (t) => t.toolName === 'opportunity.cross_scope.read',
    );
    expect(crossRead?.allowed).toBe(false);
    const ledgerWrite = inspector.toolBoundaries.find(
      (t) => t.toolName === 'source_ledger.write',
    );
    expect(ledgerWrite?.allowed).toBe(false);
  });

  it('renders AssignmentWorkspace SSR markup with verbatim BYOS banner, 3 mode options, preSelectZeroCall indicator, and inspector', () => {
    const welcome = buildInitialAssistantMessages('byos_internal_self_use');
    expect(welcome[0]?.receipt?.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );

    const html = renderToStaticMarkup(
      createElement(AssignmentWorkspace, {
        fixtures,
        initialExecutionMode: 'byos_internal_self_use',
      }),
    );

    expect(html).toContain('data-testid="assistant-workspace"');
    expect(html).toContain('data-testid="execution-mode-switcher"');
    expect(html).toContain('data-testid="mode-option-byos_internal_self_use"');
    expect(html).toContain('data-testid="mode-option-byok"');
    expect(html).toContain('data-testid="mode-option-n1x_vllm"');
    expect(html).toContain('data-testid="byos-internal-self-use-banner"');
    expect(html).toContain(INTERNAL_SELF_USE_NOTICE);
    expect(html).toContain('data-testid="preselect-zero-call-indicator"');
    expect(html).toContain('preSelectZeroCall: 0 calls');
    expect(html).toContain('data-testid="auth-limit-inspector"');
    expect(html).toContain('data-testid="assistant-composer"');
  });
});
