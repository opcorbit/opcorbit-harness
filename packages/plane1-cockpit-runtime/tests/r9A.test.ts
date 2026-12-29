/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { FileBackedDecisionStore } from '../src/decision-persistence.js';

const conflict = expect.objectContaining({ name: 'DecisionCardError', code: 'PERSISTENCE_CONFLICT' });
const dirs: string[] = [];
let programDir: string;
let childProgram: string;
let storeModule: string;

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r9a-decisions-'));
  dirs.push(dir);
  return dir;
}

function card(id: string) {
  return { id, botId: 'synthetic-approver', title: 'Approve invoice', summary: 'Synthetic invoice' };
}

beforeAll(() => {
  const bundle = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/decision-persistence.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  }).outputFiles[0];
  if (!bundle) throw new Error('Expected bundled decision store');
  programDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r9a-writer-'));
  storeModule = path.join(programDir, 'store.cjs');
  fs.writeFileSync(storeModule, bundle.text);
  childProgram = path.join(programDir, 'writer.cjs');
  fs.writeFileSync(childProgram, `
    const { FileBackedDecisionStore } = require('./store.cjs');
    const io = require('node:fs');
    const dir = require('node:path');
    const [file, phase] = process.argv.slice(2);
    const writer = new FileBackedDecisionStore(file, {
      initialPolicyEpoch: 41,
      persistWriter(target, serialized) {
        const pending = target + '.child-pending';
        const fd = io.openSync(pending, 'wx');
        try {
          io.writeFileSync(fd, serialized);
          io.fsyncSync(fd);
        } finally {
          io.closeSync(fd);
        }
        if (phase === 'after-rename') {
          io.renameSync(pending, target);
          const parent = io.openSync(dir.dirname(target), 'r');
          try { io.fsyncSync(parent); } finally { io.closeSync(parent); }
        }
        io.writeSync(1, 'writer-entered\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
        throw Error('parent did not stop the writer');
      }
    });
    writer.markRead({ cardId: 'invoice', actorId: 'child-reader' });
  `);
});

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  if (programDir) fs.rmSync(programDir, { recursive: true, force: true });
});

function startWriter(file: string, phase: 'before-rename' | 'after-rename') {
  const child = spawn(process.execPath, [childProgram, file, phase], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {},
  });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });

  const closed = once(child, 'close');
  const entered = Promise.race([
    once(lines, 'line').then(([line]) => line),
    closed.then(() => { throw new Error(`Writer exited before its barrier: ${stderr}`); }),
  ]);
  return {
    entered,
    async stop() {
      child.kill('SIGKILL');
      try {
        return await closed;
      } finally {
        lines.close();
      }
    },
  };
}

it('normal control: the store writes a complete v1 image at a long basename and reopens it', () => {
  const file = path.join(makeDir(), `${'a'.repeat(220)}.json`);
  new FileBackedDecisionStore(file, { initialControlEpoch: 7 }).createCard(card('invoice'));
  const store = new FileBackedDecisionStore(file);
  store.markRead({ cardId: 'invoice', actorId: 'reader' });
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(disk).toMatchObject({
    schemaVersion: 1,
    policyEpoch: 1,
    controlEpoch: 7,
    records: [{ card: { id: 'invoice', status: 'read', readBy: 'reader', serverReceiptId: null } }],
  });
  expect(new FileBackedDecisionStore(file).getCard('invoice')).toEqual(store.getCard('invoice'));
});

it('creates, writes and reopens when all external commands return ENOENT', async () => {
  const dir = fs.realpathSync(makeDir());
  const bundle = fs.realpathSync(storeModule);
  const file = path.join(dir, 'decisions.json');
  const program = `
    const assert = require('node:assert/strict');
    const commands = require('node:child_process');
    const unavailable = () => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    };
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
      commands[name] = unavailable;
    }
    require('node:module').syncBuiltinESMExports();
    assert.equal(process.env.PATH, '');
    assert.throws(() => commands.spawnSync(process.execPath, ['--version']), { code: 'ENOENT' });
    const { FileBackedDecisionStore } = require(process.argv[1]);
    const file = process.argv[2];
    new FileBackedDecisionStore(file).createCard({ id: 'invoice', botId: 'synthetic', title: 'Pay invoice', summary: 'Offline fixture' });
    const reopened = new FileBackedDecisionStore(file);
    reopened.markRead({ cardId: 'invoice', actorId: 'reviewer' });
    assert.equal(new FileBackedDecisionStore(file).getCard('invoice').readBy, 'reviewer');
  `;
  const child = spawn(process.execPath, ['-e', program, bundle, file], {
    env: { PATH: '' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  expect(await once(child, 'close'), stderr).toEqual([0, null]);
  expect(new FileBackedDecisionStore(file).getCard('invoice').readBy).toBe('reviewer');
});

it('releases an active aliased worker write immediately when worker.terminate resolves', async () => {
  const dir = makeDir();
  const file = path.join(dir, 'decisions.json');
  const alias = path.join(dir, 'alias.json');
  const seed = new FileBackedDecisionStore(file);
  seed.createCard(card('invoice'));
  fs.symlinkSync(file, alias);
  const before = fs.readFileSync(file);
  const worker = new Worker(`
    const fs = require('node:fs');
    const { parentPort, workerData } = require('node:worker_threads');
    const { FileBackedDecisionStore } = require(workerData.storeModule);
    const store = new FileBackedDecisionStore(workerData.alias, {
      persistWriter(target, payload) {
        fs.writeFileSync(target + '.worker-pending', payload, { flag: 'wx' });
        parentPort.postMessage('writer-entered');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
        throw new Error('worker termination barrier expired');
      },
    });
    store.markRead({ cardId: 'invoice', actorId: 'worker-reader' });
  `, { eval: true, workerData: { alias, storeModule }, env: { PATH: '' } });
  let pending: Buffer;
  try {
    expect(await once(worker, 'message')).toEqual(['writer-entered']);
    pending = fs.readFileSync(file + '.worker-pending');
    expect(() => seed.createCard(card('blocked'))).toThrow(conflict);
    expect(() => new FileBackedDecisionStore(alias).createCard(card('also-blocked'))).toThrow(conflict);
    expect(seed.hasCard('blocked')).toBe(false);
    expect(fs.readFileSync(file)).toEqual(before);
  } finally {
    expect(await worker.terminate()).toBe(1);
  }

  const recovered = new FileBackedDecisionStore(alias);
  recovered.createCard(card('recovered'));
  expect(() => seed.createCard(card('stale'))).toThrow(conflict);
  const reopened = new FileBackedDecisionStore(file);
  expect(reopened.listCards().map(({ id }) => id)).toEqual(['invoice', 'recovered']);
  expect(reopened.getCard('invoice').readBy).toBeNull();
  expect(fs.readFileSync(file + '.worker-pending')).toEqual(pending);
});

it.each(['before-rename', 'after-rename'] as const)(
  'rejects a live process and recovers its lock after SIGKILL %s',
  async (phase) => {
    const dir = makeDir();
    const file = path.join(dir, 'decisions.json');
    const stale = new FileBackedDecisionStore(file);
    stale.createCard(card('invoice'));
    const original = fs.readFileSync(file);
    const alias = path.join(dir, 'alias.json');
    fs.symlinkSync(file, alias);
    const child = startWriter(file, phase);
    let image: Buffer;
    let contender: FileBackedDecisionStore;
    try {
      expect(await child.entered).toBe('writer-entered');
      image = fs.readFileSync(file);
      expect(image.equals(original)).toBe(phase === 'before-rename');
      contender = new FileBackedDecisionStore(alias);
      expect(contender.getCard('invoice').readBy).toBe(phase === 'after-rename' ? 'child-reader' : null);
      expect(() => contender.createCard(card('blocked'))).toThrow(conflict);
      expect(contender.hasCard('blocked')).toBe(false);
      expect(fs.readFileSync(file)).toEqual(image);

      const independent = path.join(dir, 'independent.json');
      new FileBackedDecisionStore(independent).createCard(card('separate-approval'));
      expect(new FileBackedDecisionStore(independent).hasCard('separate-approval')).toBe(true);
    } finally {
      expect(await child.stop()).toEqual([null, 'SIGKILL']);
    }

    expect(fs.readFileSync(file)).toEqual(image);
    const pending = file + '.child-pending';
    const unrelated = path.join(dir, '.decisions.json.others.tmp');
    fs.writeFileSync(unrelated, 'another process owns these bytes');
    const pendingImage = phase === 'before-rename' ? fs.readFileSync(pending) : null;
    if (phase === 'after-rename') {
      // The image is stale even after the kernel has released exclusion.
      expect(() => stale.createCard(card('stale'))).toThrow(conflict);
      expect(stale.hasCard('stale')).toBe(false);
      expect(fs.readFileSync(file)).toEqual(image);
    }

    const recovered = new FileBackedDecisionStore(file);
    recovered.createCard(card('recovered'));
    const reopened = new FileBackedDecisionStore(file);
    expect(reopened.listCards().map(({ id }) => id)).toEqual(['invoice', 'recovered']);
    expect(reopened.getCard('invoice').readBy).toBe(phase === 'after-rename' ? 'child-reader' : null);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('another process owns these bytes');
    if (pendingImage) expect(fs.readFileSync(pending)).toEqual(pendingImage);
  },
);

it('recovers when the first initialization dies before rename', async () => {
  const file = path.join(makeDir(), 'decisions.json');
  const child = startWriter(file, 'before-rename');
  try {
    expect(await child.entered).toBe('writer-entered');
    expect(fs.existsSync(file)).toBe(false);
    expect(() => new FileBackedDecisionStore(file, { initialPolicyEpoch: 13 })).toThrow(conflict);
  } finally {
    expect(await child.stop()).toEqual([null, 'SIGKILL']);
  }
  const recovered = new FileBackedDecisionStore(file, { initialPolicyEpoch: 13 });
  expect(recovered.getCurrentPolicyEpoch()).toBe(13);
  expect(recovered.listCards()).toEqual([]);
  recovered.createCard(card('invoice'));
  expect(new FileBackedDecisionStore(file).hasCard('invoice')).toBe(true);
});

it('rejects legacy and foreign locks without changing their contents or the image', () => {
  const dir = makeDir();
  const bytes = JSON.stringify({ schemaVersion: 1, policyEpoch: 3, controlEpoch: 5, records: [] });
  const legacy = path.join(dir, 'legacy.json');
  const unknown = path.join(dir, 'unknown.json');
  const empty = path.join(dir, 'empty.json');
  const alias = path.join(dir, 'alias.json');
  const previousProtocol = path.join(dir, 'previous-protocol.json');
  const wal = path.join(dir, 'foreign-wal.json');
  const files = [legacy, unknown, empty, alias, previousProtocol, wal];
  for (const file of files) fs.writeFileSync(file, bytes);

  fs.mkdirSync(legacy + '.lock');
  fs.writeFileSync(legacy + '.lock/owner', 'owned by the old writer');
  fs.writeFileSync(unknown + '.lock', 'opaque foreign lock');
  fs.writeFileSync(empty + '.lock', '');
  fs.symlinkSync(unknown + '.lock', alias + '.lock');
  const previousMarker = 'opcorbit-decision-store:flock:v1\n';
  fs.writeFileSync(previousProtocol + '.lock', previousMarker);
  const foreign = new DatabaseSync(wal + '.lock');
  try {
    expect(foreign.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode).toBe('wal');
    foreign.exec("CREATE TABLE unrelated (item TEXT); INSERT INTO unrelated VALUES ('synthetic')");
  } finally {
    foreign.close();
  }
  const foreignImage = fs.readFileSync(wal + '.lock');
  const past = new Date('2000-01-01T00:00:00.000Z');
  fs.utimesSync(legacy + '.lock', past, past);
  fs.utimesSync(unknown + '.lock', past, past);

  const entries = fs.readdirSync(dir).sort();
  for (const file of files) {
    const store = new FileBackedDecisionStore(file);
    expect(() => store.createCard(card('blocked'))).toThrow(conflict);
    expect(store.listCards()).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  }
  expect(fs.readFileSync(legacy + '.lock/owner', 'utf8')).toBe('owned by the old writer');
  expect(fs.readFileSync(unknown + '.lock', 'utf8')).toBe('opaque foreign lock');
  expect(fs.readFileSync(empty + '.lock', 'utf8')).toBe('');
  expect(fs.readlinkSync(alias + '.lock')).toBe(unknown + '.lock');
  expect(fs.readFileSync(previousProtocol + '.lock', 'utf8')).toBe(previousMarker);
  expect(fs.readFileSync(wal + '.lock')).toEqual(foreignImage);
  expect(fs.readdirSync(dir).sort()).toEqual(entries);
});

function observe(store: FileBackedDecisionStore) {
  return {
    policy: store.getCurrentPolicyEpoch(),
    control: store.getCurrentControlEpoch(),
    cards: store.listCards().map(({ id, status, readBy, riskLevel, requiresDoubleConfirm, taskId, title }) => ({
      id, status, readBy, riskLevel, requiresDoubleConfirm, taskId, title,
      target: store.getMetadata(id).targetLabel ?? null,
    })),
  };
}

it('checks 1024 distinct failed-write, retry and reopen histories against independent outcomes', () => {
  const dir = makeDir();
  const semantics = new Set<string>();
  const persistWriter = (file: string, serialized: string) => {
    const pending = file + '.matrix-pending';
    fs.writeFileSync(pending, serialized, { flag: 'wx' });
    fs.renameSync(pending, file);
  };
  for (let scenario = 0; scenario < 1024; scenario++) {
    const on = (bit: number) => Boolean(scenario & (1 << bit));
    const policy = on(0) ? 17 : 4;
    const control = on(1) ? 21 : 9;
    const riskLevel = on(2) ? 'high_irreversible' : 'standard';
    const requiresDoubleConfirm = on(3);
    const taskId = on(4) ? 'year-end-close' : null;
    const target = on(5) ? 'accounts-payable' : null;
    const title = on(6) ? 'Approve payroll' : 'Approve invoice';
    const wasRead = on(7);
    const revoke = on(8);
    const companionTitle = on(9) ? 'Approve vendor onboarding' : 'Approve refund';
    const renamed = on(0) !== on(8);
    const file = path.join(dir, `decisions-${scenario}.json`);
    const seed = new FileBackedDecisionStore(file, {
      initialPolicyEpoch: policy, initialControlEpoch: control, persistWriter,
    });
    seed.createCard({ ...card('invoice'), riskLevel, taskId, title, targetLabel: target ?? undefined });
    seed.createCard({ ...card('companion'), title: companionTitle, requiresDoubleConfirm });
    if (wasRead) seed.markRead({ cardId: 'invoice', actorId: 'first-reader' });
    const baseCard = {
      id: 'invoice', status: wasRead ? 'read' : 'pending_verify', readBy: wasRead ? 'first-reader' : null,
      riskLevel, requiresDoubleConfirm: riskLevel === 'high_irreversible', taskId, title, target,
    };
    const companion = {
      id: 'companion', status: 'pending_verify', readBy: null, riskLevel: 'standard',
      requiresDoubleConfirm, taskId: null, title: companionTitle, target: null,
    };
    const base = { policy, control, cards: [baseCard, companion] };
    const changed = {
      ...companion,
      status: revoke ? 'revoked' : 'read',
      readBy: revoke ? null : 'second-reader',
    };
    const expected = { policy, control, cards: [baseCard, changed] };
    const before = fs.readFileSync(file);
    const mutate = (store: FileBackedDecisionStore) => revoke
      ? store.revokeCard({ cardId: 'companion', actorId: 'controller', reason: 'synthetic withdrawal' })
      : store.markRead({ cardId: 'companion', actorId: 'second-reader' });

    let persistCalls = 0;
    const failing = new FileBackedDecisionStore(file, {
      persistWriter(filePath, serialized) {
        persistCalls++;
        if (renamed) persistWriter(filePath, serialized);
        throw new Error('synthetic disk failure');
      },
    });
    expect(() => mutate(failing), `failure ${scenario}`).toThrow('synthetic disk failure');
    expect(persistCalls).toBe(1);
    expect(observe(failing)).toEqual(base);
    expect(fs.readFileSync(file).equals(before)).toBe(!renamed);
    const survivor = new FileBackedDecisionStore(file, { persistWriter });
    expect(observe(survivor)).toEqual(renamed ? expected : base);
    if (renamed) {
      expect(() => failing.advanceControlEpoch(control + 1)).toThrow(conflict);
      expect(persistCalls).toBe(1);
      survivor.advanceControlEpoch(control + 1);
    } else {
      mutate(survivor);
    }
    const recovered = observe(new FileBackedDecisionStore(file));
    expect(recovered).toEqual({ ...expected, control: control + Number(renamed) });
    // The file names vary for isolation. The uniqueness key contains business state only.
    semantics.add(JSON.stringify({ initial: observe(failing), recovered }));
  }
  expect(semantics.size).toBe(1024);
  console.log(`R9A_CASES=${semantics.size}`);
}, 300_000);
