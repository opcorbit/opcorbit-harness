import { beforeEach, describe, expect, it } from 'vitest';
import { ExtendedLifecycleOptRecordSchema } from '@contracts/extended-w3';
import {
  CrossToolReconcileError,
  getCrossToolReconcile154Engine,
  resetCrossToolReconcile154Engine,
  type CrossToolDirection,
} from '@/domain/conversations/cross-tool-reconcile-154';

const TENANT = 'tenant_synth_001';
const PROJECT = 'proj_synth_pilot_a';
const ACTOR = 'single_sme_owner';
const T0 = '2026-12-28T05:00:00.000Z';
const T1_EXPIRY = '2026-12-28T05:10:00.000Z';
const T2_TIMEOUT = '2026-12-28T05:11:00.000Z';
const T3_RESIGN = '2026-12-28T05:12:00.000Z';
const T4_NEW_EXPIRY = '2026-12-28T05:30:00.000Z';
const T5_IN_WINDOW = '2026-12-28T05:15:00.000Z';
const T6_EXPIRED = '2026-12-28T05:45:00.000Z';

describe('US-154 (L2) 4-Way Bidirectional Cross-Tool Exception Reconciliation Engine', () => {
  beforeEach(() => {
    resetCrossToolReconcile154Engine();
  });

  const directions: CrossToolDirection[] = [
    'workbench_to_external',
    'external_to_workbench',
  ];

  for (const direction of directions) {
    it(`[${direction}] handles timeout -> guarded re-sign -> out-of-order stale late reply isolation -> single-acceptance + duplicate suppression`, () => {
      const engine = getCrossToolReconcile154Engine();
      const sourceClient =
        direction === 'workbench_to_external' ? 'opcorbit_workbench' : 'codex_cli';
      const targetClient =
        direction === 'workbench_to_external' ? 'codex_cli' : 'opcorbit_workbench';

      const { exchange } = engine.registerDispatch({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        correlationId: `corr_${direction}_01`,
        direction,
        sourceClientId: sourceClient,
        targetClientId: targetClient,
        sourceVersion: 1,
        payloadBody: '请复核 03 商机版本 v1 证据清单',
        expiresAt: T1_EXPIRY,
        deliveredAt: T0,
        syntheticOnly: true,
        now: T0,
      });

      expect(
        ExtendedLifecycleOptRecordSchema.safeParse(exchange.lifecycleContract).success,
      ).toBe(true);
      expect(exchange.activeGeneration).toBe(1);

      // 1. Timeout keeps exchange in pending verification
      const timedOut = engine.markTimeoutPendingCheck({
        tenantId: TENANT,
        dispatchId: exchange.dispatchId,
        observedAt: T2_TIMEOUT,
      });
      expect(timedOut.exchange.status).toBe('timeout_pending_verification');

      // Re-sign hard-blocked if either target non-acceptance OR ledger clearance is unconfirmed
      expect(() =>
        engine.resignAfterTimeout({
          tenantId: TENANT,
          dispatchId: exchange.dispatchId,
          actorId: ACTOR,
          confirmedUnacceptedByTarget: true,
          ledgerReconciledCleared: false,
          newExpiresAt: T4_NEW_EXPIRY,
          now: T3_RESIGN,
        }),
      ).toThrow(CrossToolReconcileError);

      expect(() =>
        engine.resignAfterTimeout({
          tenantId: TENANT,
          dispatchId: exchange.dispatchId,
          actorId: ACTOR,
          confirmedUnacceptedByTarget: false,
          ledgerReconciledCleared: true,
          newExpiresAt: T4_NEW_EXPIRY,
          now: T3_RESIGN,
        }),
      ).toThrow(CrossToolReconcileError);

      // Re-sign succeeds ONLY when BOTH preconditions are confirmed -> Generation 2
      const resigned = engine.resignAfterTimeout({
        tenantId: TENANT,
        dispatchId: exchange.dispatchId,
        actorId: ACTOR,
        confirmedUnacceptedByTarget: true,
        ledgerReconciledCleared: true,
        newExpiresAt: T4_NEW_EXPIRY,
        now: T3_RESIGN,
      });
      expect(resigned.exchange.activeGeneration).toBe(2);
      expect(resigned.exchange.supersededGenerations).toEqual([1]);

      // 2. Out-of-order: Stale Generation 1 late reply arrives FIRST (before Gen 2!) -> MUST BE ISOLATED
      const staleFirst = engine.ingestReply({
        tenantId: TENANT,
        dispatchId: exchange.dispatchId,
        replyId: 'rep_gen1_late',
        generation: 1,
        direction,
        senderClientId: targetClient,
        replyBody: '迟到的旧代次结论（不应被采用）',
        observedAt: T5_IN_WINDOW,
      });
      expect(staleFirst.outcome).toBe('stale_late_reply_isolated');
      expect(staleFirst.acceptedCount).toBe(0);
      expect(staleFirst.isolatedLateReplyCount).toBe(1);
      expect(staleFirst.overwroteActiveDecision).toBe(false);
      expect(staleFirst.exchange.acceptedReply).toBeNull();

      // 3. Valid Generation 2 reply arrives -> ACCEPTED STRICTLY ONCE
      const gen2First = engine.ingestReply({
        tenantId: TENANT,
        dispatchId: exchange.dispatchId,
        replyId: 'rep_gen2_valid',
        generation: 2,
        direction,
        senderClientId: targetClient,
        replyBody: '新代次正式复核通过结论',
        observedAt: T5_IN_WINDOW,
      });
      expect(gen2First.outcome).toBe('accepted_once');
      expect(gen2First.acceptedCount).toBe(1);
      expect(gen2First.exchange.acceptedReply?.replyId).toBe('rep_gen2_valid');

      // 4. Duplicate of Generation 2 reply -> DEDUPLICATED (acceptedCount remains strictly 1!)
      const gen2Dup = engine.ingestReply({
        tenantId: TENANT,
        dispatchId: exchange.dispatchId,
        replyId: 'rep_gen2_valid',
        generation: 2,
        direction,
        senderClientId: targetClient,
        replyBody: '新代次正式复核通过结论',
        observedAt: T5_IN_WINDOW,
      });
      expect(gen2Dup.outcome).toBe('duplicate_ignored');
      expect(gen2Dup.acceptedCount).toBe(1);
      expect(gen2Dup.duplicateIgnoredCount).toBe(1);

      // 5. Another stale Gen 1 reply arriving AFTER Gen 2 -> isolated, does NOT overwrite Gen 2!
      const staleAfter = engine.ingestReply({
        tenantId: TENANT,
        dispatchId: exchange.dispatchId,
        replyId: 'rep_gen1_late_2',
        generation: 1,
        direction,
        senderClientId: targetClient,
        replyBody: '更晚到达的旧代次覆盖尝试',
        observedAt: T5_IN_WINDOW,
      });
      expect(staleAfter.outcome).toBe('stale_late_reply_isolated');
      expect(staleAfter.overwroteActiveDecision).toBe(false);
      expect(staleAfter.exchange.acceptedReply?.replyId).toBe('rep_gen2_valid');
      expect(staleAfter.isolatedLateReplyCount).toBe(2);
    });

    it(`[${direction}] isolates expired-window late replies, blocks reading body after revocation while preserving factual delivered scope, and blocks old client takeover until stopped`, () => {
      const engine = getCrossToolReconcile154Engine();
      const sourceClient =
        direction === 'workbench_to_external' ? 'opcorbit_workbench' : 'agy_cli';
      const targetClient =
        direction === 'workbench_to_external' ? 'agy_cli' : 'opcorbit_workbench';

      // Part A: Expired reply isolated pending review
      const expEx = engine.registerDispatch({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        correlationId: `corr_exp_${direction}`,
        direction,
        sourceClientId: sourceClient,
        targetClientId: targetClient,
        sourceVersion: 1,
        payloadBody: '有时效窗口的复核单',
        expiresAt: T1_EXPIRY,
        deliveredAt: T0,
        syntheticOnly: true,
        now: T0,
      }).exchange;

      const expiredReply = engine.ingestReply({
        tenantId: TENANT,
        dispatchId: expEx.dispatchId,
        replyId: 'rep_expired_01',
        generation: 1,
        direction,
        senderClientId: targetClient,
        replyBody: '超过有效期的回复',
        observedAt: T6_EXPIRED,
      });
      expect(expiredReply.outcome).toBe('expired_reply_isolated_pending_review');
      expect(expiredReply.acceptedCount).toBe(0);
      expect(expiredReply.isolatedLateReplyCount).toBe(1);

      // Part B: Old client takeover HARD-BLOCKED until BOTH stopped & in-flight cleared
      expect(() =>
        engine.attemptClientTakeover({
          tenantId: TENANT,
          dispatchId: expEx.dispatchId,
          actorId: ACTOR,
          requestingClientId: 'opcorbit_desktop_new',
          now: T5_IN_WINDOW,
        }),
      ).toThrow(CrossToolReconcileError);

      // Confirm only stopped without in-flight cleared -> still blocked
      engine.confirmOldClientStopped({
        tenantId: TENANT,
        dispatchId: expEx.dispatchId,
        oldClientStoppedConfirmed: true,
        inFlightClearedConfirmed: false,
        now: T5_IN_WINDOW,
      });
      expect(() =>
        engine.attemptClientTakeover({
          tenantId: TENANT,
          dispatchId: expEx.dispatchId,
          actorId: ACTOR,
          requestingClientId: 'opcorbit_desktop_new',
          now: T5_IN_WINDOW,
        }),
      ).toThrow(CrossToolReconcileError);

      // Confirm BOTH stopped AND in-flight cleared -> atomic takeover succeeds
      engine.confirmOldClientStopped({
        tenantId: TENANT,
        dispatchId: expEx.dispatchId,
        oldClientStoppedConfirmed: true,
        inFlightClearedConfirmed: true,
        now: T5_IN_WINDOW,
      });
      const takeover = engine.attemptClientTakeover({
        tenantId: TENANT,
        dispatchId: expEx.dispatchId,
        actorId: ACTOR,
        requestingClientId: 'opcorbit_desktop_new',
        now: T5_IN_WINDOW,
      });
      expect(takeover.allowed).toBe(true);
      expect(takeover.newActiveOwnerClientId).toBe('opcorbit_desktop_new');
      expect(takeover.generationAtTakeover).toBe(2);
      expect(takeover.exchange.blockedTakeoverAttempts).toHaveLength(2);

      // Part C: Revocation -> body read HARD-BLOCKED, factual delivered scope preserved, subsequent replies rejected
      const beforeRevokeBody = engine.readExchangeBody(TENANT, expEx.dispatchId);
      expect(beforeRevokeBody.bodyAccessible).toBe(true);
      expect(beforeRevokeBody.payloadBody).toBe('有时效窗口的复核单');

      const revoked = engine.revokeExchange({
        tenantId: TENANT,
        dispatchId: expEx.dispatchId,
        actorId: ACTOR,
        reason: '证据撤权，禁止再读正文',
        deliveredScopeOverride: `撤权前已送达 ${targetClient}（原文摘要已存证，未扩散至第三方）`,
        now: T6_EXPIRED,
      });
      expect(revoked.exchange.revoked).toBe(true);
      expect(revoked.exchange.bodyRedacted).toBe(true);
      expect(revoked.exchange.payloadBody).toBeNull();
      expect(revoked.exchange.deliveredScopeRecord.factualScopeSummary).toContain(
        '撤权前已送达',
      );

      // Reading body after revocation MUST throw REVOKED_BODY_READ_BLOCKED
      let caughtError: unknown = null;
      try {
        engine.readExchangeBody(TENANT, expEx.dispatchId);
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).toBeInstanceOf(CrossToolReconcileError);
      expect((caughtError as CrossToolReconcileError).code).toBe(
        'REVOKED_BODY_READ_BLOCKED',
      );

      // Replies arriving after revocation are strictly rejected
      const postRevokeReply = engine.ingestReply({
        tenantId: TENANT,
        dispatchId: expEx.dispatchId,
        replyId: 'rep_after_revoke',
        generation: 2,
        direction,
        senderClientId: targetClient,
        replyBody: '撤权后不应被接纳的回复',
        observedAt: T6_EXPIRED,
      });
      expect(postRevokeReply.outcome).toBe('rejected_revoked');
      expect(postRevokeReply.acceptedCount).toBe(0);
    });
  }
});
