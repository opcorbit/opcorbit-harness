/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BlindReviewCompareView } from '../../plane1-cockpit-ui/src/index';
import {
  CrossSessionSearchService,
  OrchestrationEngine,
  type SessionMessageRecord,
} from '../../plane1-isolation-and-bots/src/index.js';
import { projectBlindReviewToCockpitView } from '../src/bridges.ts';

describe('Scenario 5 · W1-F × W1-E: Multi-Model Blind Review sha8 Lock + Cross-Session Search + BlindReviewCompareView', () => {
  it('blocks merge on dossierSha8 mismatch, flags red in BlindReviewCompareView, and verifies consistent multi-seat blind review with cross-session search', () => {
    const engine = new OrchestrationEngine();

    // --- Part A: Mismatch interception ---
    const mismatchRun = engine.createRun({
      id: 'run_blind_mismatch',
      rootBotId: 'bot_coordinator',
      repoSlug: 'zanehu-ai/opcorbit-harness',
      title: 'Wave 1 跨包安全盲审（错配拦截）',
      policyEpoch: 2,
      blindReviewRequired: true,
      dossierSha8: 'a1b2c3d4',
    });

    const seatAgy = engine.createTask({
      id: 'seat_agy',
      runId: mismatchRun.id,
      title: 'Seat A · Gemini Neon',
      taskKind: 'blind_review',
    });
    const seatCodex = engine.createTask({
      id: 'seat_codex',
      runId: mismatchRun.id,
      title: 'Seat B · Codex Astra',
      taskKind: 'blind_review',
    });
    const seatGrok = engine.createTask({
      id: 'seat_grok',
      runId: mismatchRun.id,
      title: 'Seat C · Grok 4.7',
      taskKind: 'blind_review',
    });
    const synthesisMismatch = engine.createTask({
      id: 'task_synth_mismatch',
      runId: mismatchRun.id,
      title: '最终裁决汇总',
      taskKind: 'synthesis',
      dependsOnTaskIds: [seatAgy.id, seatCodex.id, seatGrok.id],
    });

    const dispatchesA = engine.dispatchParallel(mismatchRun.id, [
      { taskId: seatAgy.id, workerBotId: 'worker_agy' },
      { taskId: seatCodex.id, workerBotId: 'worker_codex' },
      { taskId: seatGrok.id, workerBotId: 'worker_grok' },
    ]);
    expect(dispatchesA).toHaveLength(3);

    const resAgy = engine.completeDispatch({
      dispatchId: dispatchesA[0]!.id,
      outcome: 'succeeded',
      summary: '核验进程组与会话隔离通过。',
      receiptDossierSha8: 'a1b2c3d4',
    });
    expect(resAgy.mergeAllowed).toBe(true);

    // Seat B returns mismatched sha8 -> automatic red flag + merge block
    const resCodexBad = engine.completeDispatch({
      dispatchId: dispatchesA[1]!.id,
      outcome: 'succeeded',
      summary: '疑似基于过期卷宗的审查结果。',
      receiptDossierSha8: 'deadbeef',
    });
    expect(resCodexBad.mergeAllowed).toBe(false);
    expect(resCodexBad.task.status).toBe('blind_review_rejected');
    expect(resCodexBad.task.dossierMatchStatus).toBe('mismatch_rejected');
    expect(resCodexBad.redFlagReason).toContain('BLIND_REVIEW_DOSSIER_MISMATCH');

    engine.completeDispatch({
      dispatchId: dispatchesA[2]!.id,
      outcome: 'succeeded',
      summary: 'Grok 4.7 白名单核验通过。',
      receiptDossierSha8: 'a1b2c3d4',
    });

    // Downstream synthesis task MUST be blocked
    expect(engine.getTask(synthesisMismatch.id).status).toBe('blocked');
    expect(engine.getRun(mismatchRun.id).status).toBe('waiting_review');

    // Project into BlindReviewCompareView and verify mismatch highlight
    const mismatchComparison = projectBlindReviewToCockpitView({
      run: engine.getRun(mismatchRun.id),
      tasks: engine.listTasksForRun(mismatchRun.id),
      seatMetadata: {
        seat_agy: {
          label: 'Seat A · Gemini',
          engineLabel: 'agy / gemini-4-neon',
          verdict: 'pass',
          findings: [{ severity: 'note', text: '无阻断缺陷' }],
          latencyMs: 1120,
        },
        seat_codex: {
          label: 'Seat B · Codex',
          engineLabel: 'codex / gpt-6.3-astra',
          verdict: 'pass',
          findings: [],
          latencyMs: 980,
        },
        seat_grok: {
          label: 'Seat C · Grok',
          engineLabel: 'grok / grok-4.7',
          verdict: 'pass',
          findings: [],
          latencyMs: 840,
        },
      },
      conclusion: '因 Seat B 卷宗 sha8 失配，自动拦截合流。',
    });

    const mismatchHtml = renderToStaticMarkup(
      <BlindReviewCompareView review={mismatchComparison} />,
    );
    expect(mismatchHtml).toContain('data-testid="blind-review-seat-seat_agy" data-sha-match="true"');
    expect(mismatchHtml).toContain('data-testid="blind-review-seat-seat_codex" data-sha-match="false"');
    expect(mismatchHtml).toContain('(失配)');
    expect(mismatchHtml).toContain('1 席校对不一致');

    // --- Part B: Consistent 3-seat blind review + CrossSessionSearchService + BlindReviewCompareView ---
    const okRun = engine.createRun({
      id: 'run_blind_consistent',
      rootBotId: 'bot_coordinator',
      repoSlug: 'zanehu-ai/opcorbit-harness',
      title: 'Wave 1 跨包安全盲审（全席一致）',
      policyEpoch: 3,
      blindReviewRequired: true,
      dossierSha8: 'f00dbabe',
    });

    const okSeat1 = engine.createTask({
      id: 'ok_seat_1',
      runId: okRun.id,
      title: 'Seat 1 · Gemini',
      taskKind: 'blind_review',
    });
    const okSeat2 = engine.createTask({
      id: 'ok_seat_2',
      runId: okRun.id,
      title: 'Seat 2 · Codex',
      taskKind: 'blind_review',
    });
    const okSeat3 = engine.createTask({
      id: 'ok_seat_3',
      runId: okRun.id,
      title: 'Seat 3 · Grok',
      taskKind: 'blind_review',
    });
    const okSynthesis = engine.createTask({
      id: 'ok_synthesis',
      runId: okRun.id,
      title: '盲审一致汇总',
      taskKind: 'synthesis',
      dependsOnTaskIds: [okSeat1.id, okSeat2.id, okSeat3.id],
    });

    const dispatchesOk = engine.dispatchParallel(okRun.id, [
      { taskId: okSeat1.id, workerBotId: 'worker_agy' },
      { taskId: okSeat2.id, workerBotId: 'worker_codex' },
      { taskId: okSeat3.id, workerBotId: 'worker_grok' },
    ]);

    for (let i = 0; i < dispatchesOk.length; i += 1) {
      const ev = engine.completeDispatch({
        dispatchId: dispatchesOk[i]!.id,
        outcome: 'succeeded',
        summary: `盲审席位 #${i + 1} 校验 dossierSha8=f00dbabe 全部通过。`,
        receiptDossierSha8: 'f00dbabe',
      });
      expect(ev.mergeAllowed).toBe(true);
      expect(ev.task.dossierMatchStatus).toBe('matched');
    }

    // Downstream synthesis task becomes ready automatically once all 3 seats match
    expect(engine.getTask(okSynthesis.id).status).toBe('ready');

    // Index blind-review transcripts into CrossSessionSearchService
    const searchService = new CrossSessionSearchService();
    const records: SessionMessageRecord[] = [
      {
        id: 'msg_br_1',
        sessionId: 'sess_blind_01',
        runId: okRun.id,
        taskId: okSeat1.id,
        botId: 'worker_agy',
        repoSlug: 'zanehu-ai/opcorbit-harness',
        role: 'assistant',
        content: '完成 R4-01 物理隔离与 C01 进程组核验，dossierSha8 f00dbabe 一致。',
        toolTrace: [
          {
            toolName: 'verify-plane-isolation',
            callId: 'call_iso_01',
            status: 'ok',
            durationMs: 420,
            argsSummary: '--profile wave1-packages',
            executedAt: '2026-12-28T13:10:00.000Z',
          },
        ],
        screenshotRefs: [
          {
            id: 'shot_1',
            relativePath: 'artifacts/browser-ops-after.png',
            sha256: '1d78f34cf2e37a765a748de6e670ddc9058c6ee3bf0ea111c5b6bb22431174c8',
            caption: '受控网页实拍后置帧',
            capturedAt: '2026-12-28T13:10:00.000Z',
          },
        ],
        revocationEvents: [],
        policyEpoch: 3,
        occurredAt: '2026-12-28T13:10:00.000Z',
      },
      {
        id: 'msg_br_2',
        sessionId: 'sess_blind_01',
        runId: okRun.id,
        taskId: okSeat3.id,
        botId: 'worker_grok',
        repoSlug: 'zanehu-ai/opcorbit-harness',
        role: 'assistant',
        content: 'Grok 4.7 仅白名单放行核验通过，零第三方模型派发。',
        toolTrace: [],
        screenshotRefs: [],
        revocationEvents: [
          {
            controlEpoch: 7,
            policyEpoch: 3,
            reason: 'double_esc_abort_drill',
            actorId: 'operator_01',
            revokedAt: '2026-12-28T13:11:00.000Z',
          },
        ],
        policyEpoch: 3,
        occurredAt: '2026-12-28T13:11:00.000Z',
      },
    ];
    searchService.indexBatch(records);

    // Mixed CJK + English query + dimension filters
    const searchRes = searchService.search({
      query: '物理隔离 f00dbabe',
      repoSlug: 'zanehu-ai/opcorbit-harness',
      botId: 'worker_agy',
      hasToolTrace: true,
      hasScreenshots: true,
      fromTime: '2026-12-28T13:00:00.000Z',
      toTime: '2026-12-28T14:00:00.000Z',
    });
    expect(searchRes.total).toBe(1);
    expect(searchRes.hits[0]?.message.id).toBe('msg_br_1');

    const timeline = searchService.getSessionTimeline('sess_blind_01');
    expect(timeline.messages).toHaveLength(2);
    expect(timeline.toolTraceCount).toBe(1);
    expect(timeline.screenshotCount).toBe(1);
    expect(timeline.revocationEventCount).toBe(1);

    // Render consistent comparison into BlindReviewCompareView
    const okComparison = projectBlindReviewToCockpitView({
      run: engine.getRun(okRun.id),
      tasks: engine.listTasksForRun(okRun.id),
      seatMetadata: {
        ok_seat_1: {
          label: 'Seat 1 · Gemini',
          engineLabel: 'agy / gemini-4-neon',
          verdict: 'pass',
          findings: [{ severity: 'note', text: '通过全部反假绿门禁' }],
          latencyMs: 910,
        },
        ok_seat_2: {
          label: 'Seat 2 · Codex',
          engineLabel: 'codex / gpt-6.3-astra',
          verdict: 'pass',
          findings: [],
          latencyMs: 880,
        },
        ok_seat_3: {
          label: 'Seat 3 · Grok',
          engineLabel: 'grok / grok-4.7',
          verdict: 'pass',
          findings: [],
          latencyMs: 760,
        },
      },
      conclusion: '三席盲审 sha8 全席一致，允许合流。',
    });

    const okHtml = renderToStaticMarkup(
      <BlindReviewCompareView review={okComparison} />,
    );
    expect(okHtml).toContain('全席一致');
    expect(okHtml).toContain('f00dbabe');
    expect(okHtml).toContain('data-testid="blind-review-seat-ok_seat_1" data-sha-match="true"');
    expect(okHtml).toContain('data-testid="blind-review-seat-ok_seat_2" data-sha-match="true"');
    expect(okHtml).toContain('data-testid="blind-review-seat-ok_seat_3" data-sha-match="true"');
    expect(okHtml).not.toContain('(失配)');
  });
});
