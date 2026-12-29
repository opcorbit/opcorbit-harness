import { describe, expect, it } from 'vitest';
import { CommuteRemoteStore } from '../src/mobile/commute-remote-store';
import type {
  BackendRehydrateResponse,
  BackendSubmitDecisionResponse,
  CommuteBackendAdapter,
  NeedsYouCard,
} from '../src/mobile/types';

type Decision = 'approve' | 'reject';
type SubmitRequest = Parameters<CommuteBackendAdapter['submitNeedsYouDecision']>[0];

const cardId = 'synthetic-approval';
const timestamp = '2026-12-29T00:00:00.000Z';

function card(version: number, status: NeedsYouCard['status'] = 'pending', id = cardId): NeedsYouCard {
  return {
    cardId: id,
    title: 'Synthetic release review',
    summary: 'Review local evidence',
    actionKind: 'release',
    status,
    version,
    updatedAt: timestamp,
  };
}

function projection(
  cards: readonly NeedsYouCard[],
  version: number,
  epoch = 4,
  label = 'current',
): BackendRehydrateResponse {
  return {
    ok: true,
    httpStatus: 200,
    serverVersion: version,
    controlEpoch: epoch,
    syncedAt: timestamp,
    cards,
    runs: [{
      dispatchId: 'synthetic-run',
      nodeId: 'synthetic-node',
      title: label,
      status: label === 'old' ? 'completed' : 'running',
      controlEpoch: epoch,
      startedAt: timestamp,
      updatedAt: timestamp,
    }],
    messages: [{
      messageId: 'synthetic-message',
      sessionId: 'synthetic-chat',
      role: 'assistant',
      content: label,
      createdAt: timestamp,
    }],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((pass, fail) => {
    resolve = pass;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function adapterQueue<Request, Response>() {
  const waiting: Array<{ request: Request; response: ReturnType<typeof deferred<Response>> }> = [];
  return {
    calls: waiting,
    invoke(request: Request) {
      const response = deferred<Response>();
      waiting.push({ request, response });
      return response.promise;
    },
    take(index: number) {
      const call = waiting[index];
      if (!call) throw new Error(`Adapter call ${index} did not occur`);
      return call;
    },
  };
}

function harness() {
  const reads = adapterQueue<
    Parameters<CommuteBackendAdapter['fetchAuthoritativeState']>[0],
    BackendRehydrateResponse
  >();
  const writes = adapterQueue<SubmitRequest, BackendSubmitDecisionResponse>();
  const store = new CommuteRemoteStore({
    backend: { fetchAuthoritativeState: reads.invoke, submitNeedsYouDecision: writes.invoke },
  });
  function signIn(account = 'alpha', tenant = 'first', epoch = 4) {
    store.authenticateSession({
      actorId: account,
      tenantId: tenant,
      deviceId: 'one-synthetic-device',
      sessionToken: `synthetic-session-${account}-${tenant}`,
      controlEpoch: epoch,
    });
  }
  function refresh(result: BackendRehydrateResponse) {
    const index = reads.calls.length;
    const pending = store.rehydrateFromServer([cardId]);
    reads.take(index).response.resolve(result);
    return pending;
  }
  function submit(decision: Decision = 'approve', id = cardId) {
    return store.submitNeedsYouDecision({ cardId: id, decision });
  }
  signIn();
  return { store, reads, writes, signIn, refresh, submit };
}

function receipt(
  request: SubmitRequest,
  version: number,
  { epoch = request.controlEpoch, status = 200, persisted = true } = {},
): BackendSubmitDecisionResponse {
  return {
    ok: true,
    httpStatus: status,
    receipt: {
      persisted,
      receiptId: 'synthetic-receipt',
      cardId: request.cardId,
      operationId: request.operationId,
      decision: request.decision,
      serverVersion: version,
      controlEpoch: epoch,
      persistedAt: timestamp,
    },
  };
}

const readFailure: BackendRehydrateResponse = {
  ok: false,
  httpStatus: 503,
  message: 'synthetic read failure',
};

describe('R7L local adapter', () => {
  it('control accepts sequential refreshes and a persisted approval with a newer version', async () => {
    const h = harness();
    expect((await h.refresh(projection([card(2)], 2))).ok).toBe(true);
    expect((await h.refresh(projection([card(3)], 3))).ok).toBe(true);
    const decision = h.submit();
    const write = h.writes.take(0);
    expect(write.request).toMatchObject({ ifMatchVersion: 3, controlEpoch: 4 });
    write.response.resolve(receipt(write.request, 4, { status: 201 }));
    expect(await decision).toMatchObject({
      ok: true, approved: true, localReceiptGenerated: false, operationId: write.request.operationId,
    });
    expect(h.store.getSnapshot()).toMatchObject({
      needsYouCards: [{ status: 'approved', version: 4, serverReceiptId: 'synthetic-receipt' }],
      needsYouBadgeCount: 0,
    });
  });

  it('control accepts a persisted rejection after a same-version authoritative reread', async () => {
    const h = harness();
    await h.refresh(projection([card(3)], 3));
    const decision = h.submit('reject');
    const write = h.writes.take(0);
    await h.refresh(projection([card(3)], 4));
    write.response.resolve(receipt(write.request, 3));
    expect(await decision).toMatchObject({ ok: true, approved: false, decision: 'reject' });
    expect(h.store.getSnapshot().needsYouCards[0]).toMatchObject({
      status: 'rejected', version: 3, serverReceiptId: 'synthetic-receipt',
    });
  });

  it('control releases business and transport failures for retry with the existing F07 gate', async () => {
    const h = harness();
    await h.refresh(projection([card(3)], 3));
    const conflict = h.submit();
    const firstWrite = h.writes.take(0);
    firstWrite.response.resolve({ ok: false, httpStatus: 409, message: 'synthetic conflict' });
    expect(await conflict).toMatchObject({ ok: false, httpStatus: 409, blockedByF07: false });

    const disconnected = h.submit();
    const secondWrite = h.writes.take(1);
    secondWrite.response.reject(new Error('synthetic transport error'));
    expect(await disconnected).toMatchObject({ ok: false, blockedByF07: true });
    expect(await h.submit()).toMatchObject({ ok: false, blockedByF07: true });
    expect(h.writes.calls).toHaveLength(2);

    await h.refresh(projection([card(3)], 3));
    const accepted = h.submit();
    const thirdWrite = h.writes.take(2);
    thirdWrite.response.resolve(receipt(thirdWrite.request, 4));
    expect(await accepted).toMatchObject({ ok: true, approved: true });
    expect(new Set(h.writes.calls.map(({ request }) => request.operationId))).toHaveProperty('size', 3);
  });

  it('control keeps distinct cards independent and rejects an unpersisted receipt', async () => {
    const h = harness();
    const secondCardId = 'synthetic-independent-approval';
    await h.refresh(projection([card(3), card(3, 'pending', secondCardId)], 3));
    const first = h.submit();
    const second = h.submit('reject', secondCardId);
    const firstWrite = h.writes.take(0);
    const secondWrite = h.writes.take(1);
    firstWrite.response.resolve(receipt(firstWrite.request, 4));
    secondWrite.response.resolve(receipt(secondWrite.request, 4, { persisted: false }));
    expect(await first).toMatchObject({ ok: true, approved: true });
    expect(await second).toMatchObject({ ok: false, approved: false, serverReceipt: null });
    expect(h.store.getSnapshot().needsYouCards.map(({ status }) => status)).toEqual(['approved', 'pending']);
  });

  it('control honors a same-session revocation even from an older refresh', async () => {
    const h = harness();
    const older = h.store.rehydrateFromServer();
    expect((await h.refresh(projection([card(3)], 3))).ok).toBe(true);
    h.reads.take(0).response.resolve({
      ok: false, httpStatus: 401, errorCode: 'CONTROL_EPOCH_STALE', message: 'synthetic revocation',
    });
    expect(await older).toMatchObject({ ok: false, revoked: true });
    expect(h.store.getSnapshot()).toMatchObject({
      revoked: true, needsYouCards: [], activeRuns: [], chatMessages: [], unreadCount: 0,
    });
  });

  it('control ignores a matching late response after explicit C01 revocation', async () => {
    const h = harness();
    await h.refresh(projection([card(3)], 3));
    const pending = h.submit();
    const write = h.writes.take(0);
    h.store.revokeAndClearScreen('synthetic-revocation', 5);
    const revoked = h.store.getSnapshot();
    write.response.resolve(receipt(write.request, 4));
    expect(await pending).toMatchObject({ ok: false, revoked: true, serverReceipt: null });
    expect(h.store.getSnapshot()).toBe(revoked);
  });

  it('regression drops the delayed first refresh without changing any part of the newer projection', async () => {
    const h = harness();
    const first = h.store.rehydrateFromServer([cardId]);
    expect((await h.refresh(projection([card(2, 'invalidated')], 2, 5))).ok).toBe(true);
    const latest = h.store.getSnapshot();
    h.reads.take(0).response.resolve(projection([card(1)], 1, 4, 'old'));
    expect(await first).toMatchObject({ ok: false, revoked: false, serverVersion: 2, controlEpoch: 5 });
    expect(h.store.getSnapshot()).toBe(latest);
    expect(latest).toMatchObject({
      needsYouCards: [{ version: 2, status: 'invalidated' }], unreadCount: 0, runningCount: 1,
      chatMessages: [{ content: 'current' }],
    });
  });

  const lateReadFailures = [
    ['HTTP 503', false],
    ['transport exception', true],
  ] as const;
  it.each(lateReadFailures)('regression ignores a superseded refresh failure (%s)', async (_label, throws) => {
    const h = harness();
    const first = h.store.rehydrateFromServer();
    await h.refresh(projection([card(3)], 3));
    const latest = h.store.getSnapshot();
    const response = h.reads.take(0).response;
    if (throws) response.reject(new Error('synthetic read exception'));
    else response.resolve(readFailure);
    expect(await first).toMatchObject({ ok: false, serverVersion: 3, revoked: false });
    expect(h.store.getSnapshot()).toBe(latest);
    expect(h.store.getCardApprovalGate(cardId).allowed).toBe(true);
  });

  const regressiveRefreshes = [
    ['server version', 2, 5],
    ['control epoch', 4, 4],
  ] as const;
  it.each(regressiveRefreshes)('regression ignores a latest refresh with a regressive %s', async (_label, v, epoch) => {
    const h = harness();
    await h.refresh(projection([card(3)], 3, 5));
    const current = h.store.getSnapshot();
    expect(await h.refresh(projection([card(2)], v, epoch))).toMatchObject({ ok: false, serverVersion: 3, controlEpoch: 5 });
    expect(h.store.getSnapshot()).toBe(current);
  });

  it('regression requires a fresh read after disconnection during an earlier read', async () => {
    const h = harness();
    const pending = h.store.rehydrateFromServer();
    h.store.setConnectivity({ simulatedOffline: true });
    h.store.setConnectivity({ simulatedOffline: false });
    h.reads.take(0).response.resolve(projection([card(3)], 3));
    expect(await pending).toMatchObject({ ok: false });
    expect(h.store.getCardApprovalGate(cardId).allowed).toBe(false);
    expect((await h.refresh(projection([card(3)], 3))).ok).toBe(true);
    expect(h.store.getCardApprovalGate(cardId).allowed).toBe(true);
  });

  it('regression refuses a persisted v2 receipt for submitted card v3', async () => {
    const h = harness();
    await h.refresh(projection([card(3)], 3));
    const pending = h.submit();
    const write = h.writes.take(0);
    write.response.resolve(receipt(write.request, 2));
    expect(await pending).toMatchObject({ ok: false, approved: false, serverReceipt: null });
    expect(h.store.getSnapshot()).toMatchObject({
      needsYouCards: [{ status: 'pending', version: 3 }], needsYouBadgeCount: 1,
    });
  });

  it('regression refuses a persisted v4 receipt after the card is invalidated at v5', async () => {
    const h = harness();
    await h.refresh(projection([card(3)], 3));
    const pending = h.submit();
    const write = h.writes.take(0);
    await h.refresh(projection([card(5, 'invalidated')], 5));
    const invalidation = h.store.getSnapshot();
    write.response.resolve(receipt(write.request, 4));
    expect(await pending).toMatchObject({ ok: false, approved: false, serverReceipt: null });
    expect(h.store.getSnapshot()).toBe(invalidation);
  });

  it.each([false, true])('regression keeps invalidation ahead of an older card in a newer projection, with intervening removal %s', async (remove) => {
    const h = harness();
    await h.refresh(projection([card(3)], 1003));
    const pending = h.submit();
    const write = h.writes.take(0);
    await h.refresh(projection([card(5, 'invalidated')], 1004));
    if (remove) {
      await h.refresh(projection([], 1005));
      expect(h.store.getSnapshot().needsYouCards).toEqual([]);
    }
    await h.refresh(projection([card(3)], 1006));
    const retained = h.store.getSnapshot();
    write.response.resolve(receipt(write.request, 4));
    expect(await pending).toMatchObject({ ok: false, approved: false, serverReceipt: null });
    expect(h.store.getSnapshot()).toBe(retained);
    if (remove) expect(retained.needsYouCards).toEqual([]);
    else expect(retained.needsYouCards).toMatchObject([{ status: 'invalidated', version: 5 }]);
    expect(retained.needsYouBadgeCount).toBe(0);

    await h.refresh(projection([card(6)], 1007));
    const retried = h.submit();
    const nextWrite = h.writes.take(1);
    expect(nextWrite.request.ifMatchVersion).toBe(6);
    nextWrite.response.resolve(receipt(nextWrite.request, 7));
    expect(await retried).toMatchObject({ ok: true, approved: true });
  });

  it.each([3, 4])('regression keeps a confirmed v%i decision when a stale card arrives with newer unrelated data', async (version) => {
    const h = harness();
    const otherId = 'synthetic-independent-approval';
    await h.refresh(projection([card(3), card(1, 'pending', otherId)], 1003));
    const delayedRefresh = h.store.rehydrateFromServer();
    const decision = h.submit();
    const write = h.writes.take(0);
    write.response.resolve(receipt(write.request, version));
    expect(await decision).toMatchObject({ ok: true, approved: true });
    expect(h.store.getSnapshot().needsYouCards[0]).toMatchObject({
      status: 'approved', version, serverReceiptId: 'synthetic-receipt',
    });

    h.reads.take(1).response.resolve(projection([card(3), card(2, 'pending', otherId)], 1004));
    expect(await delayedRefresh).toMatchObject({ ok: true, serverVersion: 1004 });
    expect(h.store.getSnapshot()).toMatchObject({
      needsYouCards: [
        { status: 'approved', version, serverReceiptId: 'synthetic-receipt' },
        { cardId: otherId, status: 'pending', version: 2 },
      ],
      needsYouBadgeCount: 1,
    });
    expect(h.store.getCardApprovalGate(cardId).allowed).toBe(false);
    expect(h.store.getCardApprovalGate(otherId).allowed).toBe(true);
    expect(await h.submit()).toMatchObject({ ok: false, httpStatus: 409, operationId: null });
    expect(h.writes.calls).toHaveLength(1);

    await h.refresh(projection([card(5, 'invalidated'), card(2, 'pending', otherId)], 1005));
    expect(h.store.getSnapshot().needsYouCards[0]).toMatchObject({ status: 'invalidated', version: 5 });
  });

  const priorConfirmations = [
    { decision: 'approve', status: 'approved', receiptId: 'synthetic-receipt', valid: true },
    { decision: 'reject', status: 'rejected', receiptId: 'synthetic-receipt', valid: true },
    { decision: 'approve', status: 'approved', receiptId: 'different-synthetic-receipt', valid: false },
  ] as const;
  it.each(priorConfirmations)('regression correlates a refreshed $status card and receipt $receiptId', async ({ decision, status, receiptId, valid }) => {
    const h = harness();
    await h.refresh(projection([card(3)], 1003));
    const pending = h.submit(decision);
    const write = h.writes.take(0);
    await h.refresh(projection([{ ...card(4, status), serverReceiptId: receiptId }], 1004));
    const refreshed = h.store.getSnapshot().needsYouCards[0];
    write.response.resolve(receipt(write.request, 4));
    expect(await pending).toMatchObject({
      ok: valid, approved: valid && decision === 'approve',
      serverReceipt: valid ? { receiptId, operationId: write.request.operationId } : null,
    });
    expect(h.store.getSnapshot().needsYouCards[0]).toBe(refreshed);
  });

  it('regression blocks duplicate and conflicting taps before the adapter and releases the lock on retry', async () => {
    const h = harness();
    await h.refresh(projection([card(3)], 3));
    const first = h.submit();
    const duplicate = h.submit();
    const opposite = h.submit('reject');
    const sent = h.writes.calls.length;
    for (const { response } of h.writes.calls) {
      response.resolve({ ok: false, httpStatus: 409, message: 'synthetic conflict' });
    }
    const results = await Promise.all([first, duplicate, opposite]);
    expect(sent).toBe(1);
    for (const rejected of results.slice(1)) {
      expect(rejected).toMatchObject({ ok: false, httpStatus: 409, operationId: null });
    }
    const retry = h.submit('reject');
    const write = h.writes.take(1);
    write.response.resolve(receipt(write.request, 4));
    expect(await retry).toMatchObject({ ok: true, decision: 'reject' });
  });

  it('regression clears direct account-switch data and keeps its pending lock isolated from an old response', async () => {
    const h = harness();
    await h.refresh(projection([card(3)], 3));
    h.store.setChatDraft('private synthetic draft');
    h.store.openDeepLink(`opcorbit://needs-you/${cardId}`);
    h.store.openDeepLink('opcorbit://session/synthetic-chat');
    h.store.openDeepLink('opcorbit://run/synthetic-run');
    const oldSubmission = h.submit();
    const oldRead = h.store.rehydrateFromServer([cardId]);
    h.signIn('alpha', 'second', 6);
    const empty = h.store.getSnapshot();

    await h.refresh(projection([card(3)], 3, 6, 'new account'));
    const newSubmission = h.submit();
    const newWrite = h.writes.take(1);
    const newSnapshot = h.store.getSnapshot();
    const oldWrite = h.writes.take(0);
    oldWrite.response.resolve(receipt(oldWrite.request, 4));
    h.reads.take(1).response.resolve({
      ok: false, httpStatus: 401, message: 'revocation for previous account',
    });
    expect(await oldSubmission).toMatchObject({ ok: false, serverReceipt: null });
    expect(await oldRead).toMatchObject({ ok: false, revoked: false });
    expect(h.store.getSnapshot()).toBe(newSnapshot);
    const duplicate = h.submit();
    const sent = h.writes.calls.length;
    for (const { request, response } of h.writes.calls.slice(1)) {
      response.resolve(receipt(request, 4));
    }
    expect(await newSubmission).toMatchObject({ ok: true, approved: true });
    expect(sent).toBe(2);
    expect(await duplicate).toMatchObject({ ok: false, operationId: null });
    expect(newWrite.request).toMatchObject({ controlEpoch: 6, deviceId: 'one-synthetic-device' });
    expect(empty).toMatchObject({
      tenantId: 'second', needsYouCards: [], chatMessages: [], activeRuns: [], chatDraft: '',
      selectedCardId: null, selectedSessionId: null, selectedDispatchId: null, unreadCount: 0,
    });
  });

  it('regression checks 1024 distinct deterministic business combinations against an independent outcome table', async () => {
    const earlierReads = ['lower version', 'same version', 'HTTP failure', 'exception'] as const;
    const completionOrders = ['earlier first', 'later first'] as const;
    const targetChanges = [
      { name: 'same pending target', cards: [card(3)], status: 'pending', version: 3, badge: 1, eligible: true },
      { name: 'revised pending target', cards: [card(5)], status: 'pending', version: 5, badge: 1, eligible: false },
      { name: 'invalidated target', cards: [card(5, 'invalidated')], status: 'invalidated', version: 5, badge: 0, eligible: false },
      { name: 'removed target', cards: [], status: null, version: null, badge: 0, eligible: false },
    ] as const;
    const receipts = [
      { name: 'below submitted version', version: 2, epoch: 4, eligible: false },
      { name: 'at submitted version', version: 3, epoch: 4, eligible: true },
      { name: 'above submitted version', version: 6, epoch: 4, eligible: true },
      { name: 'previous control epoch', version: 6, epoch: 3, eligible: false },
    ] as const;
    const intents = [
      { decision: 'approve', finalStatus: 'approved' },
      { decision: 'reject', finalStatus: 'rejected' },
    ] as const;
    const combinations = new Set<string>();
    let mismatches = 0;
    const examples: string[] = [];

    for (const earlier of earlierReads) {
      for (const order of completionOrders) {
        for (const target of targetChanges) {
          for (const reply of receipts) {
            for (const intent of intents) {
              for (const httpStatus of [200, 201]) {
                for (const tap of ['repeat', 'opposite']) {
                  const key = JSON.stringify([earlier, order, target.name, reply.name, intent.decision, httpStatus, tap]);
                  expect(combinations.has(key)).toBe(false);
                  combinations.add(key);

                  const h = harness();
                  expect((await h.refresh(projection([card(3)], 3))).ok).toBe(true);
                  const primary = h.submit(intent.decision);
                  const secondary = h.submit(tap === 'repeat' ? intent.decision : intent.decision === 'approve' ? 'reject' : 'approve');
                  const older = h.store.rehydrateFromServer();
                  const newer = h.store.rehydrateFromServer([cardId]);
                  const oldResponse = h.reads.take(1).response;
                  const finishOlder = async () => {
                    if (earlier === 'exception') oldResponse.reject(new Error('synthetic prior read exception'));
                    else if (earlier === 'HTTP failure') oldResponse.resolve(readFailure);
                    else oldResponse.resolve(projection([card(1), card(1, 'pending', 'extra-old-card')], earlier === 'same version' ? 5 : 1, 4, 'old'));
                    return older;
                  };
                  const finishNewer = async () => {
                    h.reads.take(2).response.resolve(projection(target.cards, 5));
                    return newer;
                  };
                  let oldResult;
                  let newResult;
                  if (order === 'earlier first') {
                    oldResult = await finishOlder();
                    newResult = await finishNewer();
                  } else {
                    newResult = await finishNewer();
                    oldResult = await finishOlder();
                  }
                  for (const { request, response } of h.writes.calls) {
                    expect(request.ifMatchVersion).toBe(3);
                    response.resolve(receipt(request, reply.version, { epoch: reply.epoch, status: httpStatus }));
                  }
                  const [result, duplicate] = await Promise.all([primary, secondary]);
                  const snapshot = h.store.getSnapshot();
                  const displayed = snapshot.needsYouCards[0];
                  const accepted = target.eligible && reply.eligible;
                  const actual = {
                    calls: h.writes.calls.length,
                    newer: newResult.ok,
                    older: oldResult.ok,
                    decision: result.ok,
                    approved: result.approved,
                    receipt: result.serverReceipt?.receiptId ?? null,
                    duplicate: [duplicate.ok, duplicate.operationId === null, duplicate.httpStatus],
                    status: displayed?.status ?? null,
                    version: displayed?.version ?? null,
                    displayedReceipt: displayed?.serverReceiptId ?? null,
                    serverVersion: snapshot.offlineGuard.lastServerVersion,
                    epoch: snapshot.controlEpoch,
                    badge: snapshot.needsYouBadgeCount,
                    unread: snapshot.unreadCount,
                    running: snapshot.runningCount,
                    message: snapshot.chatMessages[0]?.content,
                    localReceipt: result.localReceiptGenerated,
                  };
                  const expected = {
                    calls: 1,
                    newer: true,
                    older: false,
                    decision: accepted,
                    approved: accepted && intent.decision === 'approve',
                    receipt: accepted ? 'synthetic-receipt' : null,
                    duplicate: [false, true, 409],
                    status: accepted ? intent.finalStatus : target.status,
                    version: accepted ? reply.version : target.version,
                    displayedReceipt: accepted ? 'synthetic-receipt' : null,
                    serverVersion: 5,
                    epoch: 4,
                    badge: accepted ? 0 : target.badge,
                    unread: accepted ? 0 : target.badge,
                    running: 1,
                    message: 'current',
                    localReceipt: false,
                  };
                  try {
                    expect(actual).toEqual(expected);
                  } catch {
                    mismatches += 1;
                    if (examples.length < 3) examples.push(`${key}\nactual=${JSON.stringify(actual)}\nexpected=${JSON.stringify(expected)}`);
                  }
                }
              }
            }
          }
        }
      }
    }

    expect(combinations.size).toBe(1024);
    console.log(`R7L_CASES=${combinations.size}`);
    expect(mismatches, examples.join('\n')).toBe(0);
  });
});
