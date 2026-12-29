import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';

import {
  FileBackedDecisionStore,
  type DecisionAttemptInput,
} from '../src/decision-persistence.js';
import { DecisionCardService } from '../../plane1-isolation-and-bots/src/decisions/service.js';

const notice = '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
const dirs: string[] = [];
const permission = {
  cardId: 'sample',
  canView: true,
  canDecide: true,
  checkedAt: '2025-01-01T00:00:00.000Z',
  policyEpoch: 1,
  controlEpoch: 1,
};
const audit = {
  internalSelfUseNotice: notice,
  retryInterceptionSupported: false,
  externalCustomerDeliveryBlocked: true,
};

function newStore(options?: ConstructorParameters<typeof FileBackedDecisionStore>[1]) {
  const dir = fs.mkdtempSync(path.resolve('.ip01-t04-test-'));
  dirs.push(dir);
  const store = new FileBackedDecisionStore(path.join(dir, 'decisions-state.json'), options);
  store.createCard({ id: 'sample', botId: 'synthetic-bot', title: 'Title', summary: 'Summary' });
  return store;
}

function attempt(
  entry: DecisionAttemptInput['entry'],
  intent: DecisionAttemptInput['intent'],
  overrides: Partial<DecisionAttemptInput> = {},
): DecisionAttemptInput {
  return {
    cardId: 'sample', actorId: entry, entry, sourceOperationId: `source-${entry}`,
    intent, expectedVersion: 1, expectedPolicyEpoch: 1,
    permission, scope: { cardId: 'sample', runId: null, taskId: null },
    executionMode: 'byos_internal_self_use',
    byosEvidence: { displayedNotice: notice, audit },
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('IP01 S04 B4 durable contest', () => {
  it.each([
    ['mobile', 'reject', 'cockpit', 'approve'],
    ['cockpit', 'reject', 'mobile', 'approve'],
    ['cockpit', 'approve', 'mobile', 'reject'],
    ['mobile', 'reject', 'cockpit', 'reject'],
  ] as const)('%s %s commits first against %s %s', async (firstEntry, firstIntent, secondEntry, secondIntent) => {
    const firstStore = newStore();
    const secondStore = new FileBackedDecisionStore(firstStore.filePath);
    const results = await Promise.all([
      Promise.resolve().then(() => firstStore.submitDecisionAttempt(attempt(firstEntry, firstIntent))),
      Promise.resolve().then(() => secondStore.submitDecisionAttempt(attempt(secondEntry, secondIntent))),
    ]);
    const [winner, loser] = results;
    expect(winner.outcome).toBe('committed');
    expect(loser).toMatchObject({ outcome: 'conflict', decisionId: winner.decisionId, newActions: [] });
    expect(loser.attemptId).not.toBe(winner.attemptId);
    const reopened = new FileBackedDecisionStore(firstStore.filePath);
    expect(reopened.getCard('sample')).toMatchObject({
      version: 2,
      status: firstIntent === 'reject' ? 'rejected' : 'approved_persisted',
      serverReceiptId: winner.decisionId,
    });
    expect(reopened.getDecisionAttempts('sample')).toMatchObject([
      { attemptId: winner.attemptId, entry: firstEntry, sourceOperationId: `source-${firstEntry}`,
        intent: firstIntent, permission, expectedVersion: 1,
        expectedPolicyEpoch: 1, scope: { cardId: 'sample' }, responseLost: false },
      { attemptId: loser.attemptId, entry: secondEntry, sourceOperationId: `source-${secondEntry}`,
        intent: secondIntent, outcome: 'conflict',
        decisionId: winner.decisionId, newActions: [] },
    ]);
    expect(winner.newActions).toHaveLength(firstIntent === 'approve' ? 1 : 0);
  });

  it('serializes genuinely concurrent opposite answers from separate worker stores', async () => {
    const store = newStore();
    const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const program = `
      import { existsSync } from 'node:fs';
      import { registerHooks } from 'node:module';
      import { parentPort, workerData } from 'node:worker_threads';
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
            const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
            if (existsSync(candidate)) return next(candidate.href, context);
          }
          return next(specifier, context);
        },
      });
      const { FileBackedDecisionStore } = await import(workerData.moduleUrl);
      const store = new FileBackedDecisionStore(workerData.path);
      parentPort.postMessage('ready');
      Atomics.wait(workerData.barrier, 0, 0);
      parentPort.postMessage(store.submitDecisionAttempt(workerData.input));
    `;
    const workers = [attempt('cockpit', 'approve'), attempt('mobile', 'reject')].map((input) =>
      new Worker(new URL(`data:text/javascript,${encodeURIComponent(program)}`), {
        workerData: {
          moduleUrl: new URL('../src/decision-persistence.ts', import.meta.url).href,
          path: store.filePath, barrier, input,
        },
      }),
    );
    try {
      expect(await Promise.all(workers.map((worker) => once(worker, 'message')))).toEqual([['ready'], ['ready']]);
      const replies = Promise.all(workers.map((worker) => once(worker, 'message')));
      Atomics.store(barrier, 0, 1);
      Atomics.notify(barrier, 0);
      const persisted = (await replies).map(([reply]) => reply);
      expect(persisted.map((result) => result.outcome).sort()).toEqual(['committed', 'conflict']);
      const auditTrail = store.getDecisionAttempts('sample');
      expect(auditTrail).toHaveLength(2);
      const [winner, loser] = auditTrail;
      expect(winner).toMatchObject({ outcome: 'committed' });
      expect(loser).toMatchObject({ outcome: 'conflict', decisionId: winner?.decisionId, newActions: [] });
      expect(winner?.attemptId).not.toBe(loser?.attemptId);
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  });

  it('looks up the original rejection after a lost response and retains it through revocation', () => {
    const store = newStore();
    const winner = store.submitDecisionAttempt(attempt('mobile', 'reject'));
    store.recordDecisionResponseLoss('sample', winner.attemptId);
    const reopened = new FileBackedDecisionStore(store.filePath);
    const before = fs.readFileSync(store.filePath, 'utf8');
    expect(reopened.lookupDecision('sample', permission)).toMatchObject({
      access: 'visible',
      decision: { decisionId: winner.decisionId, intent: 'reject', newActions: [] },
    });
    expect(fs.readFileSync(store.filePath, 'utf8')).toBe(before);
    expect(reopened.getDecisionAttempts('sample')[0]).toMatchObject({ responseLost: true });
    const withdrawn = reopened.revokeCard({ cardId: 'sample', actorId: 'owner', reason: 'withdraw' });
    expect(withdrawn).toMatchObject({ status: 'rejected', serverReceiptId: winner.decisionId });
    expect(withdrawn.revokedAt).toBeTruthy();
    expect(reopened.lookupDecision('sample', { ...permission, canView: false })).toEqual({ access: 'lost' });
  });

  it('can recover the original approval receipt after loss with zero new actions on lookup', () => {
    const store = newStore();
    const winner = store.submitDecisionAttempt(attempt('cockpit', 'approve'));
    expect(winner.newActions).toHaveLength(1);
    store.recordDecisionResponseLoss('sample', winner.attemptId);
    expect(store.lookupDecision('sample', permission)).toMatchObject({
      decision: { decisionId: winner.decisionId, intent: 'approve', newActions: [] },
    });
    expect(store.getDecisionAttempts('sample')).toMatchObject([{ responseLost: true }]);
  });

  it.each(['adopt_report', 'defer'] as const)('records %s with zero new execution', (intent) => {
    const store = newStore();
    const result = store.submitDecisionAttempt(attempt('cockpit', intent));
    expect(result).toMatchObject({ outcome: 'committed', intent, newActions: [] });
    expect(store.lookupDecision('sample', permission)).toMatchObject({
      decision: { decisionId: result.decisionId, intent, newActions: [] },
    });
  });

  it.each([
    ['version', { expectedVersion: 2 }, 'OPTIMISTIC_LOCK_CONFLICT'],
    ['policy', { expectedPolicyEpoch: 2 }, 'STALE_POLICY_EPOCH'],
    ['control', { permission: { ...permission, controlEpoch: 2 } }, 'STALE_CONTROL_EPOCH'],
    ['scope', { scope: { cardId: 'another', runId: null, taskId: null } }, 'DECISION_SCOPE_MISMATCH'],
    ['access', { permission: { ...permission, canView: false } }, 'ACCESS_LOST'],
    ['access scope', { permission: { ...permission, cardId: 'another' } }, 'ACCESS_LOST'],
    ['null intent', { intent: null as unknown as DecisionAttemptInput['intent'] }, 'INVALID_DECISION_ACTION'],
  ] as const)('audits %s mismatch with no decision or actions', (_kind, overrides, code) => {
    const store = newStore();
    const result = store.submitDecisionAttempt(attempt('mobile', 'approve', overrides));
    expect(result).toMatchObject({ outcome: 'blocked', code, decisionId: null, newActions: [] });
    expect(store.getDecisionAttempts('sample')).toHaveLength(1);
    expect(store.getCard('sample').serverReceiptId).toBeNull();
  });

  it('does not publish a failed write and preserves a durable rejection audit on rollback', () => {
    let failWrite = false;
    let store: FileBackedDecisionStore | undefined;
    let receivedBeforePublish = false;
    store = newStore({
      persistWriter(filePath, data) {
        if (failWrite) throw new Error('synthetic write fault');
        if (data.includes('"outcome": "committed"')) {
          receivedBeforePublish = Boolean(store?.getCard('sample').serverReceiptId);
        }
        fs.writeFileSync(filePath + '.fixture', data);
        fs.renameSync(filePath + '.fixture', filePath);
      },
    });
    failWrite = true;
    expect(() => store!.submitDecisionAttempt(attempt('mobile', 'reject'))).toThrow('synthetic write fault');
    expect(store.getCard('sample').serverReceiptId).toBeNull();
    failWrite = false;
    const winner = store.submitDecisionAttempt(attempt('mobile', 'reject'));
    expect(receivedBeforePublish).toBe(false);
    const bytes = fs.readFileSync(store.filePath, 'utf8');
    failWrite = true;
    expect(() => store!.submitDecisionAttempt(attempt('cockpit', 'approve'))).toThrow('synthetic write fault');
    expect(fs.readFileSync(store.filePath, 'utf8')).toBe(bytes);
    expect(new FileBackedDecisionStore(store.filePath).getDecisionAttempts('sample')).toMatchObject([{
      decisionId: winner.decisionId, intent: 'reject', newActions: [],
    }]);
  });

  it('returns pending while a renamed decision still has an active writer', () => {
    let reader: FileBackedDecisionStore | undefined;
    let duringWrite: ReturnType<FileBackedDecisionStore['lookupDecision']> | undefined;
    const store = newStore({
      persistWriter(filePath, data) {
        fs.writeFileSync(filePath + '.fixture', data);
        fs.renameSync(filePath + '.fixture', filePath);
        if (reader) {
          duringWrite = reader.lookupDecision('sample', permission);
          throw new Error('synthetic interruption before directory sync');
        }
      },
    });
    reader = new FileBackedDecisionStore(store.filePath);
    expect(() => store.submitDecisionAttempt(attempt('mobile', 'reject'))).toThrow('synthetic interruption');
    expect(duringWrite).toEqual({ access: 'pending' });
    expect(store.getCard('sample').serverReceiptId).toBeNull();
    expect(reader.lookupDecision('sample', permission)).toMatchObject({
      access: 'visible', decision: { intent: 'reject', newActions: [] },
    });
  });

  it('rejects a malformed legacy action instead of silently recording a refusal', () => {
    const service = new DecisionCardService();
    service.createCard({ id: 'sample', botId: 'synthetic-bot', title: 'Title', summary: 'Summary' });
    expect(() => service.submitDecision({
      cardId: 'sample', actorId: 'operator', expectedPolicyEpoch: 1, expectedVersion: 1,
      action: 'malformed' as 'reject',
    })).toThrow(expect.objectContaining({ code: 'INVALID_DECISION_ACTION' }));
    expect(service.getCard('sample').serverReceiptId).toBeNull();
  });
});

describe('IP01 S04 B5 and projection', () => {
  it.each([
    ['missing disclosure', { audit }, 'BYOS_NOTICE_MISSING'],
    ['partial audit', { displayedNotice: notice, audit: { ...audit, externalCustomerDeliveryBlocked: false } }, 'BYOS_AUDIT_MISSING'],
    ['missing audit', { displayedNotice: notice }, 'BYOS_AUDIT_MISSING'],
  ] as const)('freezes new actions on %s while retaining the decision and exact audit fields', (_kind, byosEvidence, freezeReason) => {
    const store = newStore();
    const result = store.submitDecisionAttempt(attempt('cockpit', 'approve', { byosEvidence }));
    expect(result).toMatchObject({ outcome: 'committed', freezeReason, newActions: [] });
    expect(new FileBackedDecisionStore(store.filePath).getDecisionAttempts('sample')[0]).toMatchObject({
      byosAudit: audit, newActions: [], decisionId: result.decisionId,
    });
  });

  it('keeps a refusal valid when disclosure or execution audit is missing', () => {
    const store = newStore();
    const result = store.submitDecisionAttempt(attempt('mobile', 'reject', { byosEvidence: undefined }));
    expect(result).toMatchObject({ outcome: 'committed', intent: 'reject', newActions: [], byosAudit: audit });
  });

  it('maps a verified refusal to success on submission and reopen with independent access and revocation', async () => {
    const { mapIp01DecisionSubmit, projectIp01Decision } = await import(
      '../../plane1-integration-suite/src/ip01-decision-mapping.js'
    );
    const store = newStore();
    const result = store.submitDecisionAttempt(attempt('cockpit', 'reject'));
    const card = new FileBackedDecisionStore(store.filePath).getCard('sample');
    const projected = projectIp01Decision(card);
    expect(projected).toMatchObject({ state: 'rejected', receipt: { receiptId: result.decisionId } });
    expect(mapIp01DecisionSubmit({ card, serverReceiptId: result.decisionId! })).toMatchObject({
      ok: true, httpStatus: 200, state: 'rejected', receipt: projected.receipt,
    });
    expect(mapIp01DecisionSubmit({ card, serverReceiptId: 'mismatched' })).toMatchObject({ ok: false });
    expect(projectIp01Decision(card, { canView: false })).toEqual({
      state: 'access_lost', receipt: null, executionPermission: 'hidden',
    });
    const revoked = store.revokeCard({ cardId: 'sample', actorId: 'owner', reason: 'withdraw' });
    expect(projectIp01Decision(revoked)).toMatchObject({
      state: 'rejected', executionPermission: 'revoked', receipt: projected.receipt,
    });
  });

  it.each(['adopt_report', 'defer'] as const)('retains the %s receipt after revocation', async (intent) => {
    const { projectIp01Decision } = await import('../../plane1-integration-suite/src/ip01-decision-mapping.js');
    const store = newStore();
    const accepted = store.submitDecisionAttempt(attempt('cockpit', intent));
    const revoked = store.revokeCard({ cardId: 'sample', actorId: 'owner', reason: 'withdraw' });
    expect(projectIp01Decision(revoked, { intent })).toMatchObject({
      state: intent === 'adopt_report' ? 'report_adopted' : 'deferred',
      receipt: { receiptId: accepted.decisionId }, executionPermission: 'revoked',
    });
  });
});
