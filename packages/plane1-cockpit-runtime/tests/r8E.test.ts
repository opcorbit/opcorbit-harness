/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import { afterEach, expect, it } from 'vitest';
import { FileBackedDecisionStore } from '../src/decision-persistence.js';

const conflict = expect.objectContaining({ name: 'DecisionCardError', code: 'PERSISTENCE_CONFLICT' });
const tempDirs: string[] = [];

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r8e-decisions-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function card(id: string) {
  return { id, botId: 'synthetic-bot', title: 'Approve invoice', summary: 'Synthetic fixture' };
}

function readDisk(file: string): Buffer {
  return fs.readFileSync(file);
}

it('normal control: initializes a blank legacy file, writes v1, and reopens for continued writes', () => {
  const file = path.join(makeDir(), 'decisions.json');
  fs.writeFileSync(file, ' \n\t');
  const first = new FileBackedDecisionStore(file, { initialPolicyEpoch: 3, initialControlEpoch: 5 });
  expect(first.listCards()).toEqual([]);
  first.createCard({ ...card('subject'), targetLabel: 'accounts-payable' });
  const read = first.markRead({ cardId: 'subject', actorId: 'reader' });
  expect(read).toMatchObject({ status: 'read', isRead: true, readBy: 'reader', serverReceiptId: null });
  expect(read.readAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

  const legacy = JSON.parse(readDisk(file).toString('utf8'));
  expect(legacy).toMatchObject({ schemaVersion: 1, policyEpoch: 3, controlEpoch: 5 });
  fs.writeFileSync(file, '  ' + JSON.stringify(legacy));
  const reopened = new FileBackedDecisionStore(file);
  expect(reopened.getCard('subject')).toEqual(read);
  expect(reopened.getMetadata('subject')).toMatchObject({ targetLabel: 'accounts-payable' });
  reopened.createCard(card('follow-up'));
  expect(new FileBackedDecisionStore(file).listCards().map(({ id }) => id)).toEqual(['subject', 'follow-up']);
});

it('rejects a stale markRead after another store appends and keeps both memory and disk intact', () => {
  const file = path.join(makeDir(), 'decisions.json');
  const winner = new FileBackedDecisionStore(file);
  winner.createCard(card('subject'));
  let writerCalls = 0;
  const stale = new FileBackedDecisionStore(file, {
    persistWriter(filePath, serialized) {
      writerCalls++;
      fs.writeFileSync(filePath, serialized);
    },
  });
  const before = stale.listCards();
  winner.createCard(card('winner'));
  const committed = readDisk(file);

  expect.soft(() => stale.markRead({ cardId: 'subject', actorId: 'stale-reader' })).toThrow(conflict);
  expect.soft(writerCalls).toBe(0);
  expect.soft(stale.listCards()).toEqual(before);
  expect.soft(readDisk(file)).toEqual(committed);
  const reopened = new FileBackedDecisionStore(file);
  expect(reopened.listCards().map(({ id }) => id)).toEqual(['subject', 'winner']);
  reopened.markRead({ cardId: 'subject', actorId: 'current-reader' });
  expect(new FileBackedDecisionStore(file).getCard('subject').readBy).toBe('current-reader');
});

it('rejects a stale createCard after another store marks read and preserves the winning read', () => {
  const file = path.join(makeDir(), 'decisions.json');
  const winner = new FileBackedDecisionStore(file);
  winner.createCard(card('subject'));
  const stale = new FileBackedDecisionStore(file);
  const before = stale.listCards();
  const read = winner.markRead({ cardId: 'subject', actorId: 'winner-reader' });
  const committed = readDisk(file);

  expect.soft(() => stale.createCard(card('loser'))).toThrow(conflict);
  expect.soft(stale.listCards()).toEqual(before);
  expect.soft(readDisk(file)).toEqual(committed);
  const reopened = new FileBackedDecisionStore(file);
  expect(reopened.getCard('subject')).toEqual(read);
  reopened.createCard(card('follow-up'));
  expect(new FileBackedDecisionStore(file).getCard('subject')).toEqual(read);
});

it('rejects an overlapping writer in another isolate before any of its state is published', async () => {
  const file = path.join(makeDir(), 'decisions.json');
  const ordinary = new FileBackedDecisionStore(file);
  ordinary.createCard(card('subject'));
  const before = readDisk(file);
  const bundle = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/decision-persistence.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const bundledStore = bundle.outputFiles[0];
  if (!bundledStore) throw new Error('Could not bundle the decision store for the writer isolate');
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(`
    ${bundledStore.text}
    const { parentPort, workerData } = require('node:worker_threads');
    const io = require('node:fs');
    const gate = new Int32Array(workerData.signal);
    const winner = new module.exports.FileBackedDecisionStore(workerData.file, {
      persistWriter(file, serialized) {
        parentPort.postMessage('writer-entered');
        if (Atomics.wait(gate, 0, 0, 15000) === 'timed-out') throw Error('writer barrier timed out');
        const temp = file + '.worker.tmp';
        io.writeFileSync(temp, serialized);
        io.renameSync(temp, file);
      }
    });
    winner.createCard(workerData.input);
    parentPort.postMessage('winner-committed');
  `, { eval: true, workerData: { file, signal: signal.buffer, input: card('winner') } });

  try {
    expect(await once(worker, 'message')).toEqual(['writer-entered']);
    expect.soft(() => ordinary.markRead({ cardId: 'subject', actorId: 'overlap-reader' })).toThrow(conflict);
    expect.soft(ordinary.getCard('subject').isRead).toBe(false);
    expect.soft(readDisk(file)).toEqual(before);
    const exit = once(worker, 'exit');
    const committed = once(worker, 'message');
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    expect(await committed).toEqual(['winner-committed']);
    expect(await exit).toEqual([0]);
    expect(() => ordinary.createCard(card('still-stale'))).toThrow(conflict);
    const reopened = new FileBackedDecisionStore(file);
    expect(reopened.listCards().map(({ id, isRead }) => [id, isRead])).toEqual([
      ['subject', false], ['winner', false],
    ]);
    reopened.markRead({ cardId: 'subject', actorId: 'reader-after-reopen' });
    expect(new FileBackedDecisionStore(file).getCard('subject').readBy).toBe('reader-after-reopen');
  } finally {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    await worker.terminate();
  }
});

it('rejects competing first initialization while its writer is active', () => {
  const file = path.join(makeDir(), 'decisions.json');
  const winner = new FileBackedDecisionStore(file, {
    initialPolicyEpoch: 11,
    persistWriter(filePath, serialized) {
      expect(filePath).toBe(file);
      expect.soft(() => new FileBackedDecisionStore(file, { initialPolicyEpoch: 29 })).toThrow(conflict);
      expect.soft(fs.existsSync(file)).toBe(false);
      fs.writeFileSync(filePath, serialized, 'utf8');
    },
  });
  expect(winner.getCurrentPolicyEpoch()).toBe(11);
  expect(new FileBackedDecisionStore(file).getCurrentPolicyEpoch()).toBe(11);
});

it('releases exclusion when an injected writer throws and allows another opener to continue', () => {
  const file = path.join(makeDir(), 'decisions.json');
  const seed = new FileBackedDecisionStore(file);
  seed.createCard(card('subject'));
  const failing = new FileBackedDecisionStore(file, {
    persistWriter() {
      throw new Error('synthetic ENOSPC');
    },
  });
  const baseline = readDisk(file);
  expect(() => failing.createCard(card('loser'))).toThrow('synthetic ENOSPC');
  expect(failing.hasCard('loser')).toBe(false);
  expect(readDisk(file)).toEqual(baseline);
  const reopened = new FileBackedDecisionStore(file);
  reopened.markRead({ cardId: 'subject', actorId: 'reader' });
  expect(new FileBackedDecisionStore(file).getCard('subject').isRead).toBe(true);
});

it('keeps live state private when a writer throws after rename and requires a fresh opener', () => {
  const file = path.join(makeDir(), 'decisions.json');
  new FileBackedDecisionStore(file).createCard(card('subject'));
  let writeCalls = 0;
  const failing = new FileBackedDecisionStore(file, {
    persistWriter(filePath, serialized) {
      writeCalls++;
      const temp = filePath + '.overridden.tmp';
      fs.writeFileSync(temp, serialized, 'utf8');
      fs.renameSync(temp, filePath);
      throw new Error('synthetic directory sync failure after rename');
    },
  });
  expect(() => failing.markRead({ cardId: 'subject', actorId: 'committed-reader' })).toThrow('directory sync failure');
  expect(failing.getCard('subject').isRead).toBe(false);
  expect.soft(() => failing.createCard(card('loser'))).toThrow(conflict);
  expect.soft(writeCalls).toBe(1);
  expect(failing.hasCard('loser')).toBe(false);
  const reopened = new FileBackedDecisionStore(file);
  expect(reopened.getCard('subject').readBy).toBe('committed-reader');
  reopened.createCard(card('follow-up'));
  expect(new FileBackedDecisionStore(file).hasCard('follow-up')).toBe(true);
});

it('rejects stale writes after file deletion or same-length document replacement', () => {
  for (const change of ['delete', 'replace'] as const) {
    const file = path.join(makeDir(), 'decisions.json');
    const store = new FileBackedDecisionStore(file);
    store.createCard(card('subject'));
    const baseline = readDisk(file);
    if (change === 'delete') {
      fs.unlinkSync(file);
    } else {
      const replacement = baseline.toString('utf8').replace('Approve invoice', 'Approve payroll');
      expect(Buffer.byteLength(replacement)).toBe(baseline.length);
      fs.writeFileSync(file, replacement, 'utf8');
    }

    expect.soft(() => store.createCard(card('loser'))).toThrow(conflict);
    expect.soft(store.hasCard('loser')).toBe(false);
    if (change === 'delete') {
      expect.soft(fs.existsSync(file)).toBe(false);
      expect.soft(new FileBackedDecisionStore(file).listCards()).toEqual([]);
    } else {
      expect.soft(new FileBackedDecisionStore(file).getCard('subject').title).toBe('Approve payroll');
    }
  }
});

function observed(store: FileBackedDecisionStore) {
  return {
    policy: store.getCurrentPolicyEpoch(),
    control: store.getCurrentControlEpoch(),
    cards: store.listCards().map(({ id, status, isRead, readBy, riskLevel, requiresDoubleConfirm, taskId }) => ({
      id, status, isRead, readBy, riskLevel, requiresDoubleConfirm, taskId,
      targetLabel: store.getMetadata(id).targetLabel ?? null,
    })),
  };
}

function expectedCard(
  id: string,
  fields: Partial<ReturnType<typeof observed>['cards'][number]> = {},
) {
  return {
    id,
    status: 'pending_verify' as const,
    isRead: false,
    readBy: null,
    riskLevel: 'standard' as const,
    requiresDoubleConfirm: false,
    taskId: null,
    targetLabel: null,
    ...fields,
  };
}

it('checks 1024 distinct deterministic winning, stale and reopened business histories', () => {
  const dir = makeDir();
  const semantics = new Set<string>();
  // The focused cases exercise the default fsync writer. This matrix keeps a real
  // disk replacement per operation while making the larger set practical to replay.
  const persistWriter = (file: string, serialized: string) => {
    const pending = file + '.pending';
    fs.writeFileSync(pending, serialized, 'utf8');
    fs.renameSync(pending, file);
  };
  for (let scenario = 0; scenario < 1024; scenario++) {
    const on = (bit: number) => (scenario & (1 << bit)) !== 0;
    const winnerCreates = on(0);
    const staleCreates = on(1);
    const subjectRead = on(2);
    const highRisk = on(3);
    const otherConfirms = on(4);
    const target = on(5) ? 'accounts-payable' : undefined;
    const taskId = on(6) ? 'close-books' : null;
    const policy = on(7) ? 3 : 1;
    const control = on(8) ? 7 : 1;
    const otherRevoked = on(9);
    const file = path.join(dir, `scenario-${scenario}.json`);

    const winner = new FileBackedDecisionStore(file, {
      initialPolicyEpoch: policy,
      initialControlEpoch: control,
      persistWriter,
    });
    winner.createCard({
      ...card('subject'), taskId, targetLabel: target,
      riskLevel: highRisk ? 'high_irreversible' : 'standard',
    });
    winner.createCard({ ...card('other'), requiresDoubleConfirm: otherConfirms });
    if (subjectRead) winner.markRead({ cardId: 'subject', actorId: 'first-reader' });
    if (otherRevoked) winner.revokeCard({ cardId: 'other', actorId: 'controller', reason: 'synthetic cancellation' });
    const stale = new FileBackedDecisionStore(file, { persistWriter });

    const subject = expectedCard('subject', {
      status: subjectRead ? 'read' : 'pending_verify',
      isRead: subjectRead,
      readBy: subjectRead ? 'first-reader' : null,
      riskLevel: highRisk ? 'high_irreversible' : 'standard',
      requiresDoubleConfirm: highRisk,
      taskId,
      targetLabel: target ?? null,
    });
    const other = expectedCard('other', {
      status: otherRevoked ? 'revoked' : 'pending_verify',
      requiresDoubleConfirm: otherConfirms,
    });
    const base = { policy, control, cards: [subject, other] };
    expect(observed(stale), `baseline ${scenario}`).toEqual(base);
    if (winnerCreates) winner.createCard(card('winner'));
    else winner.markRead({ cardId: 'other', actorId: 'winning-reader' });
    const winningCards = winnerCreates
      ? [...base.cards, expectedCard('winner')]
      : [subject, {
          ...other, status: otherRevoked ? 'revoked' : 'read', isRead: true, readBy: 'winning-reader',
        }];
    const committed = readDisk(file);
    const staleAction = (store: FileBackedDecisionStore) => staleCreates
      ? store.createCard(card('contender'))
      : store.markRead({ cardId: 'subject', actorId: 'retry-reader' });
    expect(() => staleAction(stale), `conflict ${scenario}`).toThrow(conflict);
    expect(observed(stale), `unpublished ${scenario}`).toEqual(base);
    expect(readDisk(file).equals(committed), `surviving bytes ${scenario}`).toBe(true);
    const reopened = new FileBackedDecisionStore(file, { persistWriter });
    expect(observed(reopened), `winner ${scenario}`).toEqual({ policy, control, cards: winningCards });

    staleAction(reopened);
    const recoveredCards = staleCreates
      ? [...winningCards, expectedCard('contender')]
      : [{ ...subject, status: 'read', isRead: true, readBy: subjectRead ? 'first-reader' : 'retry-reader' },
          ...winningCards.slice(1)];
    const recovered = observed(new FileBackedDecisionStore(file));
    expect(recovered, `recovered ${scenario}`).toEqual({ policy, control, cards: recoveredCards });
    semantics.add(JSON.stringify({ base: observed(stale), recovered }));
  }
  expect(semantics.size).toBe(1024);
  console.log(`R8E_CASES=${semantics.size}`);
}, 300_000);
