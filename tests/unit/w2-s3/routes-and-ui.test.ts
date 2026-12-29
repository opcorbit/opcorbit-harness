import { fixtureSandboxCompletion } from '../../helpers/sandbox-echo-fixture';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { POST as createConversation } from '../../../app/api/v1/conversations/route';
import { POST as postMessage } from '../../../app/api/v1/conversations/[id]/messages/route';
import {
  GET as getSwitchModel,
  POST as postSwitchModel,
} from '../../../app/api/v1/conversations/[id]/switch-model/route';
import { POST as postReopen } from '../../../app/api/v1/conversations/[id]/reopen/route';
import { resetRuntimeState } from '@/http';
import { AssignmentWorkspace } from '@features/assignment/AssignmentWorkspace';
import {
  appendModelSwitchHistory,
  applyClarifyingAnswerUiState,
  applyMidTaskBranchUiAction,
  applyPauseOrReopenUiState,
  buildContextPreviewSummary,
  buildInitialAssistantMessages,
  createInitialDraftSelection,
  createInitialMultiTurnUiState,
} from '@features/assignment/model';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

let ACTOR_HEADERS: Record<string, string> = {};

describe('W2-S3 · REST Routes (switch-model & reopen) + Commercial Quiet v4 UI', () => {
  beforeEach(() => {
    resetRuntimeState();
    ACTOR_HEADERS = createSignedAuthHeaders('approver_a');
  });

  it('enforces If-Match, operationId, idempotency, mode re-auth, A->B->A switching & leaf receipts on /switch-model', async () => {
    // Create conversation in BYOK mode (v1)
    const createRes = await createConversation(
      new Request('http://localhost/api/v1/conversations', {
        method: 'POST',
        headers: { ...ACTOR_HEADERS, 'idempotency-key': 'idem_w2s3_create_01' },
        body: JSON.stringify({
          title: '同连接换模测试',
          executionMode: 'byok',
          selectedModelId: 'enterprise-claude-sonnet',
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as {
      data: { conversation: { conversationId: string; version: number } };
    };
    const convId = createdJson.data.conversation.conversationId;
    expect(createdJson.data.conversation.version).toBe(1);

    // 401 when unauthenticated
    const unauthRes = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: 'op_unauth_01',
          targetModelId: 'enterprise-gpt-4.1',
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(unauthRes.status).toBe(401);

    // G05 Uniform 404 for unauthorized actor
    const otherActorRes = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: createSignedAuthHeaders('unauthorized_c', {
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          operationId: 'op_unauth_actor_01',
          targetModelId: 'enterprise-gpt-4.1',
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(otherActorRes.status).toBe(404);
    const notFoundBody = (await otherActorRes.json()) as { code: string; message: string };
    expect(notFoundBody.code).toBe('NOT_FOUND');
    expect(notFoundBody.message).toBe('Resource not found');

    // 422 when operationId is missing
    const missingOpRes = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: { ...ACTOR_HEADERS, 'if-match': '"v1"' },
        body: JSON.stringify({
          targetModelId: 'enterprise-gpt-4.1',
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(missingOpRes.status).toBe(422);

    // 412 when If-Match mismatches
    const badIfMatchRes = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: { ...ACTOR_HEADERS, 'if-match': '"v99"' },
        body: JSON.stringify({
          operationId: 'op_bad_etag_01',
          targetModelId: 'enterprise-gpt-4.1',
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(badIfMatchRes.status).toBe(412);

    // Same-connection A -> B switch with leaf receipt recording (v1 -> v2)
    const swAB = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': '"v1"',
          'idempotency-key': 'idem_sw_ab_001',
        },
        body: JSON.stringify({
          operationId: 'op_sw_ab_001',
          targetModelId: 'enterprise-gpt-4.1',
          recordLeafReceipt: {
            turnId: 'turn_leaf_1',
            runId: 'run_leaf_1',
            turnIndex: 1,
            inputTokens: 450,
            outputTokens: 210,
          },
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(swAB.status).toBe(200);
    expect(swAB.headers.get('etag')).toBe('"v2"');
    const swABJson = (await swAB.json()) as {
      data: {
        preSelectZeroCall: boolean;
        modelCallsExecuted: number;
        switchEvent: { sameConnection: boolean; toModelId: string };
        recordedLeafReceipt: { modelId: string; providerId: string } | null;
      };
    };
    expect(swABJson.data.preSelectZeroCall).toBe(true);
    expect(swABJson.data.modelCallsExecuted).toBe(0);
    expect(swABJson.data.switchEvent.sameConnection).toBe(true);
    expect(swABJson.data.recordedLeafReceipt?.modelId).toBe('enterprise-gpt-4.1');

    // Exact retry with same Idempotency-Key replays cleanly even though version is now v2
    const replayRes = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': '"v1"',
          'idempotency-key': 'idem_sw_ab_001',
        },
        body: JSON.stringify({
          operationId: 'op_sw_ab_001',
          targetModelId: 'enterprise-gpt-4.1',
          recordLeafReceipt: {
            turnId: 'turn_leaf_1',
            runId: 'run_leaf_1',
            turnIndex: 1,
            inputTokens: 450,
            outputTokens: 210,
          },
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(replayRes.status).toBe(200);
    expect(replayRes.headers.get('x-idempotency-replayed')).toBe('true');

    // Same Idempotency-Key with altered params returns 409 conflict
    const conflictRes = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': '"v2"',
          'idempotency-key': 'idem_sw_ab_001',
        },
        body: JSON.stringify({
          operationId: 'op_sw_ab_001',
          targetModelId: 'enterprise-claude-sonnet',
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(conflictRes.status).toBe(409);

    // P1-5: Disabled BYOS channel `agy` MUST be blocked with 403 even for approver/owner!
    const deniedAgy = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': '"v2"',
          'idempotency-key': 'idem_cross_byos_agy_blocked',
        },
        body: JSON.stringify({
          operationId: 'op_cross_byos_agy_blocked',
          targetModelId: 'gemini-4-neon',
          executionMode: 'byos_internal_self_use',
          byosClient: 'agy',
          reauthConfirmed: true,
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(deniedAgy.status).toBe(403);

    // Crossing mode BYOK -> BYOS (codex) WITHOUT reauthConfirmed=true returns 409
    const deniedCross = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': '"v2"',
          'idempotency-key': 'idem_cross_byos_denied',
        },
        body: JSON.stringify({
          operationId: 'op_cross_byos_denied',
          targetModelId: 'gpt-5.3-codex',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
          reauthConfirmed: false,
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(deniedCross.status).toBe(409);

    // Crossing mode BYOK -> BYOS (codex) WITH reauthConfirmed=true succeeds and attaches verbatim BYOS notice
    const allowedCross = await postSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': '"v2"',
          'idempotency-key': 'idem_cross_byos_ok',
        },
        body: JSON.stringify({
          operationId: 'op_cross_byos_ok',
          targetModelId: 'gpt-5.3-codex',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
          reauthConfirmed: true,
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(allowedCross.status).toBe(200);
    const crossJson = (await allowedCross.json()) as {
      data: {
        modePolicy: {
          internalSelfUseNotice: string | null;
          externalCustomerDeliveryBlocked: boolean;
        };
      };
    };
    expect(crossJson.data.modePolicy.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );
    expect(crossJson.data.modePolicy.externalCustomerDeliveryBlocked).toBe(true);

    // GET /switch-model inspects switch history & leaf receipts with 0 calls
    const getRes = await getSwitchModel(
      new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
        method: 'GET',
        headers: ACTOR_HEADERS,
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      data: {
        switchHistory: unknown[];
        leafReceipts: unknown[];
        modelCallsExecuted: number;
      };
    };
    expect(getJson.data.switchHistory).toHaveLength(2);
    expect(getJson.data.leafReceipts).toHaveLength(1);
    expect(getJson.data.modelCallsExecuted).toBe(0);
  });

  it('enforces If-Match, operationId, old-version immutability, rerun leaf receipts & side-effect block on /reopen', async () => {
    using sandboxFixture = process.platform === 'linux' ? fixtureSandboxCompletion() : undefined;
    const runtime = resetRuntimeState();
    ACTOR_HEADERS = createSignedAuthHeaders('approver_a');

    // Create conversation & send 1 turn
    const createRes = await createConversation(
      new Request('http://localhost/api/v1/conversations', {
        method: 'POST',
        headers: { ...ACTOR_HEADERS, 'idempotency-key': 'idem_w2s3_reopen_create' },
        body: JSON.stringify({
          title: '旧版保留重开测试',
          executionMode: 'byok',
          selectedModelId: 'enterprise-claude-sonnet',
        }),
      }),
    );
    const convId = (
      (await createRes.json()) as {
        data: { conversation: { conversationId: string } };
      }
    ).data.conversation.conversationId;

    const msgRes = await postMessage(
      new Request(`http://localhost/api/v1/conversations/${convId}/messages`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': '"v1"',
          'idempotency-key': 'idem_w2s3_reopen_msg',
        },
        body: JSON.stringify({
          content: '核对报价草案差异',
          explainExistingOnly: true,
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(msgRes.status).toBe(201);
    const msgJson = (await msgRes.json()) as {
      data: {
        conversation: { version: number };
        receipt: { turnId: string };
      };
    };
    const currentVer = msgJson.data.conversation.version;
    const turnId = msgJson.data.receipt.turnId;

    // 412 when If-Match missing
    const missingEtag = await postReopen(
      new Request(`http://localhost/api/v1/conversations/${convId}/reopen`, {
        method: 'POST',
        headers: { ...ACTOR_HEADERS, 'idempotency-key': 'idem_reopen_no_etag' },
        body: JSON.stringify({
          operationId: 'op_reopen_no_etag',
          mode: 'reopen_thread',
          reason: '重开继续核验',
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(missingEtag.status).toBe(412);

    // Reopen thread preserving old version immutably (0 outbound calls)
    const reopenRes = await postReopen(
      new Request(`http://localhost/api/v1/conversations/${convId}/reopen`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': `"v${currentVer}"`,
          'idempotency-key': 'idem_reopen_preserve_001',
        },
        body: JSON.stringify({
          operationId: 'op_reopen_preserve_001',
          mode: 'reopen_thread',
          reason: '等待人工决策后保留旧版重开',
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(reopenRes.status).toBe(200);
    const reopenJson = (await reopenRes.json()) as {
      data: {
        preservedOldVersion: boolean;
        preservedSnapshot: { snapshotDigest: string; turnCount: number };
        newVersionNumber: number;
        modelCallsExecuted: number;
      };
    };
    expect(reopenJson.data.preservedOldVersion).toBe(true);
    expect(reopenJson.data.preservedSnapshot.turnCount).toBe(1);
    expect(reopenJson.data.preservedSnapshot.snapshotDigest).toHaveLength(64);
    expect(reopenJson.data.modelCallsExecuted).toBe(0);

    // Side-effect replay MUST return 409
    const sideEffectRes = await postReopen(
      new Request(`http://localhost/api/v1/conversations/${convId}/reopen`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': `"v${reopenJson.data.newVersionNumber}"`,
          'idempotency-key': 'idem_reopen_side_effect',
        },
        body: JSON.stringify({
          operationId: 'op_reopen_side_effect',
          mode: 'rerun_turn_with_model',
          reason: '尝试重放审批动作',
          targetTurnId: turnId,
          targetModelId: 'enterprise-gpt-4.1',
          containsSideEffectReplay: true,
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(sideEffectRes.status).toBe(409);

    // Unconfigured upstream on rerun_turn_with_model MUST fail closed with 503 (zero canned receipts!)
    const unconfRerun = await postReopen(
      new Request(`http://localhost/api/v1/conversations/${convId}/reopen`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': `"v${reopenJson.data.newVersionNumber}"`,
          'idempotency-key': 'idem_rerun_unconf_503',
        },
        body: JSON.stringify({
          operationId: 'op_rerun_unconf_503',
          mode: 'rerun_turn_with_model',
          reason: '未配置上游时重答必须失败关闭',
          targetTurnId: turnId,
          targetModelId: 'enterprise-gpt-4.1',
          includePreviousAnswerInRerun: false,
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(unconfRerun.status).toBe(503);

    // Configure real BYOK raw SSE transport -> rerun_turn_with_model executes real executeTurn + OS sandbox!
    const byokSseBytes = Buffer.from(
      `data: ${JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_rerun_b_01',
                  function: {
                    name: 'verify_opportunity',
                    arguments: '{"opportunityId":"opp_alpha_001"}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      })}\n\ndata: [DONE]\n\n`,
      'utf8',
    );
    runtime.conversations.configureExecution({
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-byok-rerun-key',
        transport: async () => byokSseBytes,
      },
    });

    // Rerun turn with Model B preserving A's version & recording new leaf receipt
    const latestVerAfterSwitch = runtime.conversations.getConversation(
      'tenant_synth_001',
      'approver_a',
      convId,
    )!.version;
    const rerunRes = await postReopen(
      new Request(`http://localhost/api/v1/conversations/${convId}/reopen`, {
        method: 'POST',
        headers: {
          ...ACTOR_HEADERS,
          'if-match': `"v${latestVerAfterSwitch}"`,
          'idempotency-key': 'idem_rerun_turn_b_001',
        },
        body: JSON.stringify({
          operationId: 'op_rerun_turn_b_001',
          mode: 'rerun_turn_with_model',
          reason: '换用 GPT-4.1 独立重答',
          targetTurnId: turnId,
          targetModelId: 'enterprise-gpt-4.1',
          includePreviousAnswerInRerun: false,
        }),
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(rerunRes.status, await rerunRes.clone().text()).toBe(200);
    const rerunJson = (await rerunRes.json()) as {
      data: {
        preservedOldVersion: boolean;
        rerunTurnVersion: { versionNumber: number; modelId: string } | null;
        leafReceipt: { modelId: string; providerId: string } | null;
        modelCallsExecuted: number;
      };
    };
    expect(rerunJson.data.preservedOldVersion).toBe(true);
    expect(rerunJson.data.rerunTurnVersion?.versionNumber).toBe(2);
    expect(rerunJson.data.rerunTurnVersion?.modelId).toBe('enterprise-gpt-4.1');
    expect(rerunJson.data.leafReceipt?.modelId).toBe('enterprise-gpt-4.1');
    expect(rerunJson.data.modelCallsExecuted).toBe(1);
  });

  it('renders commercial Quiet v4 AssignmentWorkspace + MultiTurnControls with zero visible internal slot labels and full W2-S3 controls', () => {
    const fixtures = loadSyntheticFixtures();
    const html = renderToStaticMarkup(
      createElement(AssignmentWorkspace, {
        fixtures,
        initialExecutionMode: 'byos_internal_self_use',
      }),
    );

    // All new W2-S3 controls are present
    expect(html).toContain('data-testid="multiturn-controls"');
    expect(html).toContain('data-testid="open-context-preview-btn"');
    expect(html).toContain('data-testid="model-switch-history-badges"');
    expect(html).toContain('data-testid="pause-for-human-btn"');
    expect(html).toContain('data-testid="reopen-preserve-old-btn"');
    expect(html).toContain('data-testid="clarifying-question-widget"');
    expect(html).toContain('data-testid="midtask-override-bar"');
    expect(html).toContain('data-testid="midtask-request-stop-btn"');
    expect(html).toContain('data-testid="midtask-retry-failed-btn"');
    expect(html).toContain(INTERNAL_SELF_USE_NOTICE);

    // Zero visible internal slot labels (strip HTML tags/attributes before checking visible text)
    const visibleText = html.replace(/<[^>]+>/g, ' ');
    expect(visibleText).not.toMatch(/\b(W2-S3|Slot 3|Role Y|X4|X5|X6|X9|X11)\b/);

    // Pure UI state transitions for context preview, A->B->A switch history, pause/reopen, clarifying reply & mid-task override
    const draft = createInitialDraftSelection('byok');
    const messages = buildInitialAssistantMessages('byok');
    let ui = createInitialMultiTurnUiState('opp_alpha_001');

    const preview = buildContextPreviewSummary(
      messages,
      ui.citations,
      'opp_alpha_001',
    );
    expect(preview.zeroHiddenLeakage).toBe(true);
    expect(preview.excludedItems.some((e) => e.itemId === 'cit_cross_scope_blocked_999')).toBe(true);

    ui = appendModelSwitchHistory(ui, {
      fromModelId: 'enterprise-claude-sonnet',
      toModelId: 'enterprise-gpt-4.1',
      fromMode: 'byok',
      toMode: 'byok',
      reauthConfirmed: false,
    });
    ui = appendModelSwitchHistory(ui, {
      fromModelId: 'enterprise-gpt-4.1',
      toModelId: 'enterprise-claude-sonnet',
      fromMode: 'byok',
      toMode: 'byok',
      reauthConfirmed: false,
    });
    expect(ui.switchHistory).toHaveLength(2);
    expect(ui.switchHistory.every((s) => s.outboundCallsAdded === 0)).toBe(true);

    ui = applyPauseOrReopenUiState(ui, 'reopen_preserve_old', draft, messages);
    expect(ui.threadVersion).toBe(2);
    expect(ui.preservedVersions).toHaveLength(1);
    expect(ui.preservedVersions[0]?.immutable).toBe(true);

    ui = applyClarifyingAnswerUiState(ui, 'opt_latest_v2', '确认按 V2 核对');
    expect(ui.clarifyingQuestion.status).toBe('answered');
    expect(ui.clarifyingQuestion.paidCallsTriggered).toBe(0);

    ui = applyMidTaskBranchUiAction(ui, 'cancel_optional', 'br_opt_compare');
    expect(
      ui.branches.find((b) => b.branchId === 'br_opt_compare')?.status,
    ).toBe('cancelled');

    ui = applyMidTaskBranchUiAction(ui, 'retry_failed_only');
    expect(
      ui.branches.find((b) => b.branchId === 'br_failed_pricing')?.status,
    ).toBe('completed');
  });
});
