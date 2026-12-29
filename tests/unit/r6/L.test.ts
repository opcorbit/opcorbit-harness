import { describe, expect, it } from 'vitest';
import {
  CrossToolReconcile154Engine,
  type CrossToolDirection,
  type CrossToolExchangeRecord,
  type CrossToolReconcileError,
  type DeliveredScopeRecord,
} from '@/domain/conversations/cross-tool-reconcile-154';

const TENANT = 'tenant_r6l';
const ACTOR = 'actor_r6l';
const PAYLOAD = 'Synthetic dispatch';
const RECEIPT = 'Synthetic accepted receipt';
const RECEIPT_ID = 'receipt-original';

function at(second: number): string {
  return new Date(Date.UTC(2026, 11, 29, 0, 0, second)).toISOString();
}

function fixture(
  direction: CrossToolDirection = 'workbench_to_external',
  delivered = true,
) {
  const engine = new CrossToolReconcile154Engine();
  const [sourceClientId, targetClientId] = direction === 'workbench_to_external'
    ? ['workbench', 'synthetic-tool'] as const
    : ['synthetic-tool', 'workbench'] as const;
  const registered = engine.registerDispatch({
    tenantId: TENANT,
    projectId: 'project_r6l',
    actorId: ACTOR,
    correlationId: 'synthetic-r6l',
    direction,
    sourceClientId,
    targetClientId,
    sourceVersion: 1,
    payloadBody: PAYLOAD,
    expiresAt: at(10),
    deliveredAt: delivered ? at(1) : null,
    syntheticOnly: true,
    now: at(0),
  });
  return {
    engine,
    registered,
    key: { tenantId: TENANT, dispatchId: registered.exchange.dispatchId },
    targetClientId,
    direction,
  };
}

type Fixture = ReturnType<typeof fixture>;

function read(f: Fixture) {
  return f.engine.getExchange(f.key.tenantId, f.key.dispatchId);
}

function body(f: Fixture) {
  return f.engine.readExchangeBody(f.key.tenantId, f.key.dispatchId);
}

function send(
  f: Fixture,
  generation: number,
  observedSecond: number,
  replyId = RECEIPT_ID,
  replyBody = RECEIPT,
) {
  return f.engine.ingestReply({
    ...f.key,
    generation,
    replyId,
    replyBody,
    direction: f.direction,
    senderClientId: f.targetClientId,
    observedAt: at(observedSecond),
  });
}

function timeout(f: Fixture, second: number) {
  return f.engine.markTimeoutPendingCheck({ ...f.key, observedAt: at(second) });
}

function resign(
  f: Fixture,
  second: number,
  newExpiry: number,
  confirmedUnacceptedByTarget = true,
  ledgerReconciledCleared = true,
) {
  return f.engine.resignAfterTimeout({
    ...f.key,
    actorId: ACTOR,
    confirmedUnacceptedByTarget,
    ledgerReconciledCleared,
    newExpiresAt: at(newExpiry),
    now: at(second),
  });
}

function revoke(f: Fixture, second: number) {
  return f.engine.revokeExchange({
    ...f.key,
    actorId: ACTOR,
    reason: 'Synthetic withdrawal',
    now: at(second),
  });
}

function expectError(
  call: () => unknown,
  code: string,
  httpStatus: CrossToolReconcileError['httpStatus'] = 409,
) {
  expect(call).toThrow(expect.objectContaining({
    name: 'CrossToolReconcileError',
    code,
    httpStatus,
  }));
}

function corruptScope(scope: DeliveredScopeRecord) {
  scope.factualScopeSummary = 'Tampered delivery';
  scope.deliveredBeforeRevocation = !scope.deliveredBeforeRevocation;
}

function expectDetached(f: Fixture, exposed: CrossToolExchangeRecord) {
  const expected = structuredClone(exposed);
  exposed.status = 'dispatched';
  exposed.revoked = false;
  exposed.bodyRedacted = false;
  exposed.activeGeneration = 99;
  exposed.acceptedCount = 400;
  exposed.payloadBody = 'Tampered payload';
  exposed.supersededGenerations.push(99);
  exposed.seenReplyKeys.splice(0);
  exposed.lifecycleContract.auditSummary = 'Tampered audit';
  corruptScope(exposed.deliveredScopeRecord);
  if (exposed.acceptedReply) exposed.acceptedReply.bodyText = 'Tampered receipt';
  const [isolated] = exposed.isolatedLateReplies;
  if (isolated) isolated.replyId = 'tampered-reply';
  const [resignRecord] = exposed.resignHistory;
  if (resignRecord) resignRecord.toGeneration = 99;
  const [takeover] = exposed.takeoverHistory;
  if (takeover) takeover.toClientId = 'tampered-client';
  const [blockedAttempt] = exposed.blockedTakeoverAttempts;
  if (blockedAttempt) blockedAttempt.reason = 'Tampered rejection';
  expect(read(f)).toEqual(expected);
}

describe('R6L US-154 acceptance terminal state', () => {
  it('control: valid timeout, two-confirmation re-sign, isolation, suppression and revocation', () => {
    const f = fixture();
    expect(timeout(f, 11).exchange.status).toBe('timeout_pending_verification');
    expectError(() => resign(f, 12, 20, false, true), 'RESIGN_PRECONDITION_UNMET');
    expectError(() => resign(f, 12, 20, true, false), 'RESIGN_PRECONDITION_UNMET');
    expectError(() => resign(f, 12, 20, false, false), 'RESIGN_PRECONDITION_UNMET');
    expect(f.engine.getTenantVersion(TENANT)).toBe(3);
    expect(resign(f, 12, 20).exchange).toMatchObject({
      status: 'resigned_active',
      activeGeneration: 2,
      supersededGenerations: [1],
      resignHistory: [{ fromGeneration: 1, toGeneration: 2 }],
    });
    expect(send(f, 1, 15).outcome).toBe('stale_late_reply_isolated');
    expect(send(f, 2, 21).outcome).toBe('expired_reply_isolated_pending_review');
    expect(send(f, 2, 20).outcome).toBe('accepted_once');
    expect(send(f, 2, 22, 'different-reply', 'different body')).toMatchObject({
      outcome: 'duplicate_ignored', acceptedCount: 1, duplicateIgnoredCount: 1,
    });
    expect(body(f).acceptedReplyBody).toBe(RECEIPT);
    const delivery = structuredClone(body(f).deliveredScopeRecord);
    expect(revoke(f, 23).exchange).toMatchObject({
      status: 'revoked', acceptedCount: 1, controlEpoch: 2, payloadBody: null,
      acceptedReply: { replyId: RECEIPT_ID, bodyText: null }, deliveredScopeRecord: delivery,
    });
    expectError(() => body(f), 'REVOKED_BODY_READ_BLOCKED', 403);
    expect(send(f, 2, 24).outcome).toBe('rejected_revoked');
  });

  it('ignores a late timeout after acceptance without touching timestamps, audit, or version', () => {
    const f = fixture();
    const accepted = send(f, 1, 9);
    expect(accepted.outcome).toBe('accepted_once');
    const expected = structuredClone(accepted.exchange);
    expect(timeout(f, 11)).toEqual({ exchange: expected, version: accepted.version });
    expect(read(f)).toEqual(expected);
    expect(f.engine.getTenantVersion(TENANT)).toBe(accepted.version);
  });

  it('blocks direct and post-timeout re-sign of an accepted exchange and keeps its original decision', () => {
    const f = fixture('external_to_workbench');
    const accepted = send(f, 1, 10);
    const expected = structuredClone(accepted.exchange);
    expectError(() => resign(f, 11, 20), 'RESIGN_PRECONDITION_UNMET');
    timeout(f, 12);
    expectError(() => resign(f, 13, 21), 'RESIGN_PRECONDITION_UNMET');
    expect(f.engine.getTenantVersion(TENANT)).toBe(accepted.version);
    expect(send(f, 1, 14, 'second-receipt', 'replacement')).toMatchObject({
      outcome: 'duplicate_ignored', acceptedCount: 1,
      exchange: {
        status: 'accepted_completed',
        activeGeneration: 1,
        resignHistory: [],
        acceptedReply: expected.acceptedReply,
      },
    });
  });

  it('requires a pending timeout, consumes it once, and allows a later genuine timeout', () => {
    const f = fixture();
    expectError(() => resign(f, 8, 20), 'RESIGN_PRECONDITION_UNMET');
    const dispatched = structuredClone(f.registered);
    expect(timeout(f, 10)).toEqual(dispatched);
    const pending = timeout(f, 11);
    expect(pending).toMatchObject({
      version: 3, exchange: { status: 'timeout_pending_verification', timeoutObservedAt: at(11) },
    });
    const expectedPending = structuredClone(pending);
    expect(timeout(f, 12)).toEqual(expectedPending);
    const resigned = resign(f, 13, 20);
    expect(resigned).toMatchObject({
      version: 4, exchange: { status: 'resigned_active', activeGeneration: 2 },
    });
    const expectedResigned = structuredClone(resigned);
    expectError(() => resign(f, 14, 30), 'RESIGN_PRECONDITION_UNMET');
    expect(timeout(f, 15)).toEqual(expectedResigned);
    expect(timeout(f, 21).exchange.timeoutObservedAt).toBe(at(21));
    expect(resign(f, 22, 30).exchange).toMatchObject({
      activeGeneration: 3, supersededGenerations: [1, 2],
      resignHistory: [{ fromGeneration: 1, toGeneration: 2 }, { fromGeneration: 2, toGeneration: 3 }],
    });
  });

  it('allows a receipt observed in-window before re-sign even after a timeout is recorded', () => {
    const f = fixture();
    timeout(f, 11);
    expect(send(f, 1, 10)).toMatchObject({
      outcome: 'accepted_once', acceptedCount: 1,
      exchange: { status: 'accepted_completed', timeoutObservedAt: at(11) },
    });
    expectError(() => resign(f, 12, 20), 'RESIGN_PRECONDITION_UNMET');
  });

  it('rejects unissued in-window generations without consuming the acceptance slot', () => {
    const f = fixture();
    expectError(() => send(f, 2, 3), 'REPLY_GENERATION_NOT_ACTIVE');
    expect(f.engine.getTenantVersion(TENANT)).toBe(2);
    expect(read(f)).toMatchObject({ acceptedCount: 0, acceptedReply: null, seenReplyKeys: [] });
    expect(send(f, 1, 4).outcome).toBe('accepted_once');
    expectError(() => send(f, 2, 5), 'REPLY_GENERATION_NOT_ACTIVE');
  });

  it('never accepts again after a guarded takeover advances an accepted exchange', () => {
    const f = fixture();
    const accepted = send(f, 1, 4);
    expect(accepted.outcome).toBe('accepted_once');
    const expectedReceipt = structuredClone(accepted.exchange.acceptedReply);
    f.engine.confirmOldClientStopped({
      ...f.key, oldClientStoppedConfirmed: true, inFlightClearedConfirmed: true, now: at(5),
    });
    expect(f.engine.attemptClientTakeover({
      ...f.key, actorId: ACTOR, requestingClientId: 'replacement-tool', now: at(6),
    })).toMatchObject({ allowed: true, generationAtTakeover: 2 });
    expect(send(f, 1, 7).outcome).toBe('stale_late_reply_isolated');
    expect(send(f, 2, 8, 'takeover-receipt', 'replacement')).toMatchObject({
      outcome: 'duplicate_ignored', acceptedCount: 1,
      exchange: { status: 'accepted_completed', acceptedReply: expectedReceipt },
    });
    expectError(() => send(f, 3, 9), 'REPLY_GENERATION_NOT_ACTIVE');
    expect(body(f).acceptedReplyBody).toBe(RECEIPT);
  });

  it('keeps revocation terminal across timeout, re-sign and later replies', () => {
    const f = fixture();
    send(f, 1, 9);
    const revoked = revoke(f, 10);
    const expected = structuredClone(revoked.exchange);
    expectError(() => timeout(f, 11), 'EXCHANGE_ALREADY_REVOKED');
    expectError(() => resign(f, 12, 20), 'EXCHANGE_ALREADY_REVOKED');
    expect(read(f)).toEqual(expected);
    expect(f.engine.getTenantVersion(TENANT)).toBe(revoked.version);
    expect(send(f, 2, 13)).toMatchObject({
      outcome: 'rejected_revoked', acceptedCount: 1,
      exchange: { status: 'revoked', payloadBody: null, acceptedReply: { bodyText: null } },
    });
  });

  it('detaches registration and read/list views', () => {
    const f = fixture();
    expectDetached(f, f.registered.exchange);
    const fetched = read(f);
    if (!fetched) throw new Error('Synthetic exchange missing');
    expectDetached(f, fetched);
    const listed = f.engine.listExchanges(TENANT);
    const [entry] = listed;
    if (!entry) throw new Error('Synthetic exchange missing from list');
    expectDetached(f, entry);
    listed.length = 0;
    expect(f.engine.listExchanges(TENANT)).toHaveLength(1);
    expect(f.engine.listExchanges('tenant_other')).toEqual([]);
    expect(f.engine.getExchange('tenant_other', f.key.dispatchId)).toBeNull();
  });

  it('detaches the delivery scope exposed by body reads', () => {
    const f = fixture();
    const exposedBody = body(f);
    const expected = structuredClone(exposedBody.deliveredScopeRecord);
    corruptScope(exposedBody.deliveredScopeRecord);
    expect(revoke(f, 10).exchange.deliveredScopeRecord).toEqual(expected);
  });

  it('detaches every mutation result and keeps earlier snapshots stable as the engine advances', () => {
    const f = fixture();
    const registered = structuredClone(f.registered.exchange);
    expectDetached(f, timeout(f, 11).exchange);
    expect(f.registered.exchange).toEqual(registered);
    expectDetached(f, timeout(f, 12).exchange);
    expectDetached(f, resign(f, 13, 20).exchange);
    expectDetached(f, timeout(f, 14).exchange);
    expectDetached(f, send(f, 1, 15).exchange);
    expectDetached(f, send(f, 2, 21).exchange);

    const accepted = send(f, 2, 18);
    const originalReceipt = structuredClone(accepted.exchange.acceptedReply);
    expectDetached(f, accepted.exchange);
    expectDetached(f, send(f, 2, 19).exchange);
    const ignoredTimeout = timeout(f, 22);
    expectDetached(f, ignoredTimeout.exchange);

    const takeoverArgs = {
      ...f.key, actorId: ACTOR, requestingClientId: 'replacement-tool', now: at(23),
    };
    expectError(
      () => f.engine.attemptClientTakeover(takeoverArgs), 'OLD_CLIENT_NOT_STOPPED_TAKEOVER_BLOCKED',
    );
    expectDetached(f, f.engine.confirmOldClientStopped({
      ...f.key, oldClientStoppedConfirmed: true, inFlightClearedConfirmed: true, now: at(24),
    }).exchange);
    const takeover = f.engine.attemptClientTakeover({ ...takeoverArgs, now: at(25) });
    expect(takeover.exchange.blockedTakeoverAttempts).toHaveLength(1);
    expect(takeover.exchange.takeoverHistory).toHaveLength(1);
    expectDetached(f, takeover.exchange);
    expectDetached(f, revoke(f, 26).exchange);
    expectDetached(f, send(f, 3, 27).exchange);
    expect(read(f)?.acceptedReply).toEqual({ ...originalReceipt, bodyText: null });
    expectError(() => body(f), 'REVOKED_BODY_READ_BLOCKED', 403);
  });

  it('checks 1024 distinct deterministic US-154 scenarios against the receipt invariants', () => {
    const semantics = new Set<string>();
    for (let index = 0; index < 1024; index += 1) {
      const enabled = (bit: number) => (index & (1 << bit)) !== 0;
      const direction = enabled(0) ? 'external_to_workbench' : 'workbench_to_external';
      const delivered = enabled(1);
      const afterResign = enabled(2);
      const atExpiry = enabled(3);
      const sameId = enabled(4);
      const sameBody = enabled(5);
      const retryAfterTimeout = enabled(6);
      const retryAfterExpiry = enabled(7);
      const withdraw = enabled(8);
      const checkLateGeneration = enabled(9);
      const meaning = JSON.stringify([
        direction, delivered, afterResign, atExpiry, sameId, sameBody,
        retryAfterTimeout, retryAfterExpiry, withdraw, checkLateGeneration,
      ]);
      expect(semantics.has(meaning), meaning).toBe(false);
      semantics.add(meaning);

      const f = fixture(direction, delivered);
      const generation = afterResign ? 2 : 1;
      const expiry = afterResign ? 20 : 10;
      const firstAt = atExpiry ? expiry : expiry - 2;
      const initialIsolationCount = afterResign ? 1 : 0;
      let expectedVersion = 2;
      expect(f.registered.version, meaning).toBe(expectedVersion);
      if (afterResign) {
        expect(timeout(f, 11).exchange.status, meaning).toBe('timeout_pending_verification');
        expect(resign(f, 12, expiry).exchange.activeGeneration, meaning).toBe(generation);
        const stale = send(f, 1, 13, 'old-generation');
        expectedVersion += 3;
        expect(stale, meaning).toMatchObject({
          outcome: 'stale_late_reply_isolated', acceptedCount: 0,
          isolatedLateReplyCount: 1, version: expectedVersion,
        });
      }

      const expectedReceipt = {
        replyId: RECEIPT_ID, generation, direction,
        senderClientId: f.targetClientId, bodyText: RECEIPT, acceptedAt: at(firstAt),
      };
      const first = send(f, generation, firstAt);
      expectedVersion += 1;
      expect(first, meaning).toMatchObject({
        outcome: 'accepted_once', acceptedCount: 1, duplicateIgnoredCount: 0,
        isolatedLateReplyCount: initialIsolationCount, version: expectedVersion,
        exchange: { status: 'accepted_completed', acceptedReply: expectedReceipt },
      });

      const retryAt = retryAfterExpiry ? expiry + 1 : expiry;
      const retry = () => {
        const replay = send(
          f, generation, retryAt, sameId ? RECEIPT_ID : 'second-id',
          sameBody ? RECEIPT : 'second body',
        );
        expectedVersion += 1;
        expect(replay, meaning).toMatchObject({
          outcome: 'duplicate_ignored', acceptedCount: 1, duplicateIgnoredCount: 1,
          isolatedLateReplyCount: initialIsolationCount, overwroteActiveDecision: false,
          version: expectedVersion, exchange: { acceptedReply: expectedReceipt },
        });
      };

      if (!retryAfterTimeout) retry();
      const before = structuredClone(read(f));
      expect(timeout(f, expiry + 2), meaning).toEqual({ exchange: before, version: expectedVersion });
      expectError(() => resign(f, expiry + 3, expiry + 20), 'RESIGN_PRECONDITION_UNMET');
      expect(read(f), meaning).toEqual(before);
      expect(f.engine.getTenantVersion(TENANT), meaning).toBe(expectedVersion);
      if (retryAfterTimeout) retry();

      if (checkLateGeneration) {
        const expiredFuture = send(f, generation + 1, expiry + 4, 'expired-future');
        expectedVersion += 1;
        expect(expiredFuture, meaning).toMatchObject({
          outcome: 'expired_reply_isolated_pending_review', acceptedCount: 1,
          duplicateIgnoredCount: 1, isolatedLateReplyCount: initialIsolationCount + 1,
          overwroteActiveDecision: false, version: expectedVersion,
          exchange: { status: 'accepted_completed', acceptedReply: expectedReceipt },
        });
      }

      const expectedDelivery = {
        deliveredToClientId: f.targetClientId,
        deliveredAt: delivered ? at(1) : null,
        deliveredBeforeRevocation: delivered,
      };
      if (withdraw) {
        const withdrawn = revoke(f, expiry + 5);
        expectedVersion += 1;
        expect(withdrawn, meaning).toMatchObject({
          version: expectedVersion,
          exchange: {
            status: 'revoked', activeGeneration: generation, acceptedCount: 1,
            controlEpoch: 2, payloadBody: null, bodyRedacted: true,
            acceptedReply: { ...expectedReceipt, bodyText: null }, deliveredScopeRecord: expectedDelivery,
          },
        });
        expectError(() => body(f), 'REVOKED_BODY_READ_BLOCKED', 403);
        expectError(() => timeout(f, expiry + 6), 'EXCHANGE_ALREADY_REVOKED');
        expectError(() => resign(f, expiry + 7, expiry + 30), 'EXCHANGE_ALREADY_REVOKED');
        expect(send(f, generation, expiry + 8), meaning).toMatchObject({
          outcome: 'rejected_revoked', acceptedCount: 1, version: expectedVersion + 1,
        });
        expectedVersion += 1;
      } else {
        expect(body(f), meaning).toMatchObject({
          payloadBody: PAYLOAD, acceptedReplyBody: RECEIPT, deliveredScopeRecord: expectedDelivery,
        });
        expect(read(f), meaning).toMatchObject({
          status: 'accepted_completed', activeGeneration: generation, expiresAt: at(expiry),
          timeoutObservedAt: afterResign ? at(11) : null, acceptedCount: 1,
          duplicateIgnoredCount: 1, acceptedReply: expectedReceipt,
        });
      }
      expect(f.engine.getTenantVersion(TENANT), meaning).toBe(expectedVersion);
    }
    expect(semantics.size).toBe(1024);
    console.log(`R6L_CASES=${semantics.size}`);
  });
});
