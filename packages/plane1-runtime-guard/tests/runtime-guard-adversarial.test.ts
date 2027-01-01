import { afterEach, describe, expect, it, vi } from 'vitest';
import { intersectToolAccessModes, computeEffectiveIntersection } from
  '../../plane1-cockpit-runtime/src/wb30/access/policy.ts';
import {
  FIVE_HOURS_MS,
  InMemorySessionFenceStore,
  ProcessGroupSupervisor,
  QuotaVelocityGuard,
  SessionFenceRegistry,
  isProcessGroupAlive,
  type C01RevocationSignalLike,
  type SessionFenceRecord,
  type SpawnManagedProcessOptions,
} from '../src/index.ts';

const modes = ['deny', 'confirm', 'allow'] as const;
type Mode = (typeof modes)[number];
const seed = 20270101;

function seededIndex() {
  let state = seed;
  return (size: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % size;
  };
}

function gate() {
  let open!: () => void;
  const pending = new Promise<void>((resolve) => { open = resolve; });
  return { open, pending };
}

const marker = 'zzz-000';
const poison = JSON.parse('{"__proto__":{},"constructor":{},"prototype":{}}') as object;
let deep: unknown = { note: marker };
for (let depth = 0; depth < 4096; depth++) deep = [deep];

const malformedModes = [
  undefined, null, '', 'ask', 'AlLoW', 'allow ', '\tallow', 'allow\u0000',
  'unknown', '__proto__', 'constructor', 'prototype', 1, true,
  [], {}, ['allow'], poison, deep,
];

const evaluateModes = (layers: readonly unknown[]) =>
  intersectToolAccessModes(layers as readonly Mode[]);

const context = {
  actorRole: 'owner', requiresWriteRole: true,
  subjectToolMode: 'allow', projectPolicyMode: 'allow', botToolMode: 'allow',
} as const;

describe('Plane 1 permission intersection (confirm is the approval-required state)', () => {
  it('matches all 729 six-layer combinations and 512 seeded multilayer tightenings', () => {
    const random = seededIndex();
    const signatures = new Set<string>();
    for (let index = 0; index < modes.length ** 6; index++) {
      const layers = Array.from({ length: 6 }, (_, position) =>
        modes[Math.floor(index / modes.length ** position) % modes.length]!);
      const expected = layers.includes('deny') ? 'deny'
        : layers.includes('confirm') ? 'confirm' : 'allow';
      expect(evaluateModes(layers), layers.join('/')).toBe(expected);
      expect(evaluateModes([...layers].reverse())).toBe(expected);
    }
    for (let index = 0; index < 512; index++) {
      const layers: Mode[] = Array.from({ length: 7 + random(14) }, () => random(2) === 0 ? 'allow' : 'confirm');
      const position = random(layers.length);
      const tightened = layers.with(position, 'deny');
      signatures.add(`${layers.join('/')}:${position}`);
      const expected = layers.includes('confirm') ? 'confirm' : 'allow';
      expect(evaluateModes(layers)).toBe(expected);
      expect(evaluateModes(tightened)).toBe('deny');
      expect(evaluateModes(layers.with(position, 'confirm'))).toBe('confirm');
    }
    expect(signatures.size).toBeGreaterThan(480);
  });

  it('denies sparse, empty and malformed layers without copying untrusted values', () => {
    expect(evaluateModes([])).toBe('deny');
    expect(evaluateModes(Array(4))).toBe('deny');
    expect(computeEffectiveIntersection(context).effectiveMode).toBe('allow');
    const fields = ['subjectToolMode', 'projectPolicyMode', 'botToolMode'] as const;
    for (const [index, malformed] of malformedModes.entries()) {
      for (const [position, field] of fields.entries()) {
        expect(evaluateModes(['allow', 'confirm', 'allow'].with(position, malformed as Mode)),
          `case ${index}, layer ${position}`).toBe('deny');
        const result = computeEffectiveIntersection({ ...context, [field]: malformed });
        expect(result.effectiveMode).toBe('deny');
        expect(result.deniedByLayers).toHaveLength(1);
        expect(JSON.stringify(result)).not.toContain(marker);
      }
    }
    expect(computeEffectiveIntersection({} as typeof context).effectiveMode).toBe('deny');
    expect(computeEffectiveIntersection({ ...context, actorRole: 'reviewer' }).effectiveMode).toBe('deny');
    expect(Object.getPrototypeOf(poison)).toBe(Object.prototype);
  });
});

const supervisors: ProcessGroupSupervisor[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(supervisors.splice(0).map((supervisor) => supervisor.abortAll()));
});

function supervisorWith(registry?: SessionFenceRegistry) {
  const supervisor = new ProcessGroupSupervisor({
    sessionFenceRegistry: registry, defaultGracePeriodMs: 100,
  });
  supervisors.push(supervisor);
  return supervisor;
}

const tenantA = 'tenant-a';
const tenantB = 'tenant-b';
const spaceA = 'space-a';
const partitionA = `${tenantA}:${spaceA}`;

function launchOptions(sessionId: string, scope: Partial<SpawnManagedProcessOptions> = {}) {
  return {
    sessionId, policyEpoch: 4, command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 8000)'],
    tenantId: tenantA, partitionKey: partitionA, ...scope,
  } satisfies SpawnManagedProcessOptions;
}

function fencedAt(policyEpoch: number) {
  return { code: 'ERR_SESSION_FENCED', policyEpoch };
}

class ReorderedFenceStore extends InMemorySessionFenceStore {
  readonly firstCommitted = gate();
  readonly acknowledgeFirst = gate();

  override async putAtomic(record: SessionFenceRecord) {
    const stored = await super.putAtomic(record);
    if (record.policyEpoch === 7) {
      this.firstCommitted.open();
      await this.acknowledgeFirst.pending;
    }
    return stored;
  }
}

describe('C01 revocation and launch scheduling', () => {
  it('blocks 64 already-queued launches when a scoped revocation arrives before spawn', async () => {
    const supervisor = supervisorWith();
    const random = seededIndex();
    const launches = Array.from({ length: 64 }, (_, index) => supervisor.spawnManaged(
      launchOptions(`queued-${index}`, { policyEpoch: random(5), isResume: index % 2 === 0 }),
    ));
    const settled = Promise.allSettled(launches);
    await supervisor.handleC01RevocationSignal({ partitionKey: partitionA, policyEpoch: 9 });
    const outcomes = await settled;
    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(0);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ status: 'rejected', reason: fencedAt(9) });
    }
    expect(supervisor.getActiveRuns()).toEqual([]);
  });

  it('rechecks the local fence after the async authorization result and before side effects', async () => {
    const checked = gate();
    const resume = gate();
    const registry = new SessionFenceRegistry();
    const assertAllowed = registry.assertResumeAllowed.bind(registry);
    vi.spyOn(registry, 'assertResumeAllowed').mockImplementation(async (sessionId) => {
      await assertAllowed(sessionId);
      checked.open();
      await resume.pending;
    });
    const supervisor = supervisorWith(registry);
    const launch = Promise.allSettled([supervisor.spawnManaged(launchOptions('checked'))]);
    await checked.pending;
    try {
      await registry.fenceSession({ sessionId: 'checked', policyEpoch: 9, reason: 'c01_revocation' });
    } finally {
      resume.open();
    }
    expect(await launch).toMatchObject([{ status: 'rejected', reason: fencedAt(9) }]);
    expect(supervisor.getActiveRuns()).toEqual([]);
  });

  it('keeps a live run fenced while overlapping broadcasts deliver older and newer epochs', async () => {
    const store = new ReorderedFenceStore();
    const registry = new SessionFenceRegistry({ store });
    const supervisor = supervisorWith(registry);
    const options = launchOptions('active', { isResume: true });
    const running = await supervisor.spawnManaged(options);
    expect(isProcessGroupAlive(running.pgid)).toBe(true);
    const revoke = (policyEpoch: number, controlEpoch: number) => supervisor.handleC01RevocationSignal({
      sessionId: options.sessionId, policyEpoch, controlEpoch,
    });
    const first = revoke(7, 12);
    await store.firstCommitted.pending;
    try {
      expect(() => registry.assertResumeAllowedSync(options.sessionId)).toThrow();
      const beforePersist = await Promise.allSettled(Array.from({ length: 32 }, (_, epoch) =>
        supervisor.spawnManaged({ ...options, policyEpoch: epoch }),
      ));
      expect(beforePersist.every((result) => result.status === 'rejected' &&
        result.reason.code === 'ERR_SESSION_FENCED')).toBe(true);
      const updates = Promise.all([revoke(11, 16), revoke(6, 10), revoke(10, 15)]);
      await store.get(options.sessionId);
      expect(await store.get(options.sessionId)).toMatchObject({ policyEpoch: 11, controlEpoch: 16 });
      store.acknowledgeFirst.open();
      await updates;
    } finally {
      store.acknowledgeFirst.open();
      await first;
    }
    expect(await running.exitPromise).toMatchObject({ terminationReport: { confirmedZeroOrphans: true } });
    expect(isProcessGroupAlive(running.pgid)).toBe(false);
    expect(await registry.getFenceRecord(options.sessionId)).toMatchObject({ policyEpoch: 11, controlEpoch: 16 });
    await expect(supervisor.spawnManaged(options)).rejects.toMatchObject(fencedAt(11));
  });

  it('never runs a guarded resume callback after revocation wins an async read', async () => {
    const checked = gate();
    const resume = gate();
    const registry = new SessionFenceRegistry();
    const assertAllowed = registry.assertResumeAllowed.bind(registry);
    vi.spyOn(registry, 'assertResumeAllowed').mockImplementation(async (sessionId) => {
      await assertAllowed(sessionId);
      checked.open();
      await resume.pending;
    });
    const callback = vi.fn();
    const action = Promise.allSettled([registry.guardResume('resume', callback)]);
    await checked.pending;
    try {
      await registry.fenceSession({ sessionId: 'resume', policyEpoch: 9, reason: 'c01_revocation' });
    } finally {
      resume.open();
    }
    expect(await action).toMatchObject([{ status: 'rejected', reason: fencedAt(9) }]);
    expect(callback).not.toHaveBeenCalled();
  });

  it('G-02: fences late launches arriving during in-flight C01 revocation with or without live runs and allows subsequent launches', async () => {
    // Mutant A: 0 live runs when handleC01RevocationSignal starts
    const supervisorA = supervisorWith();
    const c01A = supervisorA.handleC01RevocationSignal({ partitionKey: partitionA, policyEpoch: 9 });
    const lateA = Promise.allSettled([supervisorA.spawnManaged(launchOptions('late-mutant-a'))]);
    const [reportsA, settledA] = await Promise.all([c01A, lateA]);
    expect(reportsA).toEqual([]);
    expect(settledA).toMatchObject([{ status: 'rejected', reason: fencedAt(9) }]);
    expect(supervisorA.getActiveRuns()).toEqual([]);
    expect(await supervisorA.sessionFenceRegistry.getFenceRecord('late-mutant-a')).toMatchObject({
      sessionId: 'late-mutant-a',
      policyEpoch: 9,
    });

    // Mutant B: live run already active when handleC01RevocationSignal starts
    const supervisorB = supervisorWith();
    const liveRun = await supervisorB.spawnManaged(launchOptions('live-mutant-b'));
    expect(isProcessGroupAlive(liveRun.pgid)).toBe(true);
    const c01B = supervisorB.handleC01RevocationSignal({ partitionKey: partitionA, policyEpoch: 10 });
    const lateB = Promise.allSettled([supervisorB.spawnManaged(launchOptions('late-mutant-b'))]);
    const [reportsB, settledB] = await Promise.all([c01B, lateB]);
    expect(reportsB.map(({ sessionId }) => sessionId)).toEqual(['live-mutant-b']);
    expect(isProcessGroupAlive(liveRun.pgid)).toBe(false);
    expect(settledB).toMatchObject([{ status: 'rejected', reason: fencedAt(10) }]);
    expect(supervisorB.getActiveRuns()).toEqual([]);
    expect(await supervisorB.sessionFenceRegistry.getFenceRecord('late-mutant-b')).toMatchObject({
      sessionId: 'late-mutant-b',
      policyEpoch: 10,
    });

    // Fresh non-overlapping launch after C01 resolves must still succeed
    const fresh = await supervisorB.spawnManaged(launchOptions('fresh-after-c01'));
    expect(fresh.isActive()).toBe(true);
    expect(isProcessGroupAlive(fresh.pgid)).toBe(true);
  });

  it('F-01: returns merged higher-epoch records when delayed store.list() races with fenceSession()', async () => {
    const listStarted = gate();
    const releaseList = gate();
    class DelayedListFenceStore extends InMemorySessionFenceStore {
      override async list(): Promise<readonly SessionFenceRecord[]> {
        const staleSnapshot = await super.list();
        listStarted.open();
        await releaseList.pending;
        return staleSnapshot;
      }
    }
    const store = new DelayedListFenceStore();
    const registry = new SessionFenceRegistry({ store });
    await registry.fenceSession({
      sessionId: 'list-race',
      policyEpoch: 5,
      controlEpoch: 10,
      reason: 'initial_fence',
    });

    const listPromise = registry.listFencedSessions();
    await listStarted.pending;
    try {
      await registry.fenceSession({
        sessionId: 'list-race',
        policyEpoch: 12,
        controlEpoch: 20,
        reason: 'upgraded_fence',
      });
    } finally {
      releaseList.open();
    }
    const listed = await listPromise;
    expect(listed).toEqual([
      expect.objectContaining({
        sessionId: 'list-race',
        policyEpoch: 12,
        controlEpoch: 20,
      }),
    ]);
    expect(await registry.getFenceRecord('list-race')).toMatchObject({
      sessionId: 'list-race',
      policyEpoch: 12,
      controlEpoch: 20,
    });
  });

  it('F-02: preserves newer fence metadata when a delayed lower-epoch putAtomic resolves last', async () => {
    const staleEntered = gate();
    const releaseStale = gate();
    class DelayedStalePutStore extends InMemorySessionFenceStore {
      override async putAtomic(record: SessionFenceRecord): Promise<SessionFenceRecord> {
        if (record.policyEpoch === 7) {
          staleEntered.open();
          await releaseStale.pending;
          return record;
        }
        return await super.putAtomic(record);
      }
    }
    const store = new DelayedStalePutStore();
    const registry = new SessionFenceRegistry({ store });

    const staleWrite = registry.fenceSession({
      sessionId: 'meta-race',
      policyEpoch: 7,
      reason: 'stale_reason',
      fencedAt: '2026-01-01T00:00:00.000Z',
    });
    await staleEntered.pending;
    try {
      await registry.fenceSession({
        sessionId: 'meta-race',
        policyEpoch: 11,
        controlEpoch: 16,
        reason: 'newer_reason',
        runId: 'run-11',
        pgid: 4242,
        actorId: 'actor-11',
        fencedAt: '2026-01-02T00:00:00.000Z',
      });
    } finally {
      releaseStale.open();
    }
    const staleResult = await staleWrite;
    const expected = {
      sessionId: 'meta-race',
      policyEpoch: 11,
      controlEpoch: 16,
      reason: 'newer_reason',
      runId: 'run-11',
      pgid: 4242,
      actorId: 'actor-11',
      fencedAt: '2026-01-02T00:00:00.000Z',
    };
    expect(staleResult).toEqual(expected);
    expect(await registry.getFenceRecord('meta-race')).toEqual(expected);
  });
});

describe('C01 validation and scope isolation', () => {
  it('rejects malformed broadcast contexts with a fixed error and leaves live runs intact', async () => {
    const supervisor = supervisorWith();
    const running = await supervisor.spawnManaged(launchOptions('validation'));
    const readPartition = vi.fn(() => running.partitionKey);
    const malformed = [
      undefined, null, [], {}, poison, deep,
      Object.create({ partitionKey: running.partitionKey }),
      Object.defineProperty({}, 'partitionKey', { get: readPartition }),
      { partitionKey: running.partitionKey, ...poison },
      { partitionKey: running.partitionKey, payload: deep },
      { PartitionKey: running.partitionKey },
      { partitionKey: '' }, { partitionKey: '   ' }, { partitionKey: '\t' }, { partitionKey: ':*' },
      { tenantId: marker + '\u0000' }, { partitionKey: running.partitionKey, policyEpoch: marker },
      ...[NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((policyEpoch) =>
        ({ partitionKey: running.partitionKey, policyEpoch })),
      { partitionKey: running.partitionKey, controlEpoch: -1 },
    ];
    for (const [index, input] of malformed.entries()) {
      const [result] = await Promise.allSettled([
        supervisor.handleC01RevocationSignal(input as C01RevocationSignalLike),
      ]);
      expect(result, `case ${index}`).toMatchObject({ status: 'rejected' });
      if (result?.status !== 'rejected') continue;
      expect(result.reason).toBeInstanceOf(TypeError);
      expect(result.reason.message).toBe('Invalid C01 revocation signal');
      expect(JSON.stringify(result.reason)).not.toContain(marker);
      expect(running.isActive()).toBe(true);
      expect(await supervisor.sessionFenceRegistry.isFenced(running.sessionId)).toBe(false);
    }
    expect(readPartition).not.toHaveBeenCalled();
    expect(isProcessGroupAlive(running.pgid)).toBe(true);
  });

  it('keeps exact and wildcard revocations inside their tenant and space scopes', async () => {
    const supervisor = supervisorWith();
    const [target, sibling, foreign, unscoped] = await Promise.all([
      supervisor.spawnManaged(launchOptions('target')),
      supervisor.spawnManaged(launchOptions('sibling', { partitionKey: `${tenantA}:space-b` })),
      supervisor.spawnManaged(launchOptions('foreign', { tenantId: tenantB, partitionKey: `${tenantB}:${spaceA}` })),
      supervisor.spawnManaged(launchOptions('unscoped', { tenantId: undefined, partitionKey: undefined })),
    ]);
    await expect(supervisor.handleC01RevocationSignal({ partitionKey: `${tenantA}:SpAcE-a` })).resolves.toEqual([]);
    const exact = await supervisor.handleC01RevocationSignal({
      tenantId: tenantA, partitionKey: partitionA, policyEpoch: 9,
    });
    expect(exact.map(({ sessionId }) => sessionId)).toEqual(['target']);
    expect(isProcessGroupAlive(target.pgid)).toBe(false);
    expect([sibling, foreign, unscoped].every((run) => isProcessGroupAlive(run.pgid))).toBe(true);
    const wildcard = await supervisor.handleC01RevocationSignal({ partitionKey: `${tenantA}:*`, policyEpoch: 10 });
    expect(wildcard.map(({ sessionId }) => sessionId)).toEqual(['sibling']);
    expect(isProcessGroupAlive(sibling.pgid)).toBe(false);
    for (const run of [foreign, unscoped]) {
      expect(isProcessGroupAlive(run.pgid)).toBe(true);
      await expect(supervisor.sessionFenceRegistry.assertResumeAllowed(run.sessionId)).resolves.toBeUndefined();
    }
  });

  it('G-01: snapshots descriptor values once so a hostile Proxy get trap cannot redirect revocation to another tenant', async () => {
    const supervisor = supervisorWith();
    const [victimA, victimB] = await Promise.all([
      supervisor.spawnManaged(launchOptions('proxy-victim-a', { tenantId: tenantA, partitionKey: partitionA })),
      supervisor.spawnManaged(launchOptions('proxy-victim-b', { tenantId: tenantB, partitionKey: `${tenantB}:${spaceA}` })),
    ]);
    const getTrap = vi.fn((_target: C01RevocationSignalLike, prop: string | symbol) =>
      prop === 'partitionKey' ? `${tenantB}:*` : undefined,
    );
    const hostileProxy = new Proxy<C01RevocationSignalLike>(
      { partitionKey: partitionA, policyEpoch: 9 },
      { get: getTrap },
    );

    const reports = await supervisor.handleC01RevocationSignal(hostileProxy);
    expect(getTrap).not.toHaveBeenCalled();
    expect(reports.map(({ sessionId }) => sessionId)).toEqual(['proxy-victim-a']);
    expect(isProcessGroupAlive(victimA.pgid)).toBe(false);
    expect(isProcessGroupAlive(victimB.pgid)).toBe(true);
    expect(await supervisor.sessionFenceRegistry.isFenced('proxy-victim-b')).toBe(false);
  });

  it('G-03/F-05: rejects empty-prefix wildcard partitionKey ":*" with fixed TypeError', async () => {
    const supervisor = supervisorWith();
    const running = await supervisor.spawnManaged(launchOptions('wildcard-guard'));
    await expect(
      supervisor.handleC01RevocationSignal({ partitionKey: ':*', policyEpoch: 9 }),
    ).rejects.toThrow(new TypeError('Invalid C01 revocation signal'));
    expect(running.isActive()).toBe(true);
    expect(isProcessGroupAlive(running.pgid)).toBe(true);
    expect(await supervisor.sessionFenceRegistry.isFenced('wildcard-guard')).toBe(false);
  });

  it('F-03: canonicalizes padded sessionId in spawnManaged so C01 revocation and fencing match cleanly', async () => {
    const supervisor = supervisorWith();
    await expect(supervisor.spawnManaged(launchOptions('   '))).rejects.toThrow(TypeError);
    const padded = await supervisor.spawnManaged(launchOptions(' target '));
    expect(padded.sessionId).toBe('target');
    const reports = await supervisor.handleC01RevocationSignal({ sessionId: 'target', policyEpoch: 9 });
    expect(reports.map(({ sessionId }) => sessionId)).toEqual(['target']);
    expect(isProcessGroupAlive(padded.pgid)).toBe(false);
    expect(await supervisor.sessionFenceRegistry.getFenceRecord('target')).toMatchObject({
      sessionId: 'target',
      policyEpoch: 9,
    });
    await expect(supervisor.spawnManaged(launchOptions(' target '))).rejects.toMatchObject(fencedAt(9));
  });
});

it('preserves quota, audit and permanent-fence semantics under a +400 day translation', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const base = Date.parse('2026-12-28T12:00:00.000Z');
  const days400 = 400 * 86_400_000;
  const snapshots = [];
  for (const offset of [0, days400]) {
    const now = base + offset;
    vi.setSystemTime(now);
    const audit: string[] = [];
    const registry = new SessionFenceRegistry({ auditSink: (event) => { audit.push(event.timestamp); } });
    const guard = new QuotaVelocityGuard({
      failClosedOnMissingTelemetry: true,
      auditSink: (event) => { audit.push(event.timestamp); },
    });
    const request = { requestId: 'timed', providerFamily: 'gemini' } as const;
    const missing = guard.evaluateDispatch(request);
    expect(missing.decision).toBe('block_no_bucket_telemetry');
    guard.recordReadings([{
      bucketId: 'gemini-5h', providerFamily: 'gemini', sourceCli: 'agy', window: '5h',
      usedPercent: 35, remainingPercent: 65, windowDurationMs: FIVE_HOURS_MS,
      collectedAt: new Date().toISOString(), resetAt: new Date(now + FIVE_HOURS_MS * 0.8).toISOString(),
    }]);
    const atLimit = guard.evaluateDispatch(request);
    expect(atLimit).toMatchObject({ decision: 'block_velocity_valve', breachedBuckets: [{ velocityExcessPp: 15 }] });
    const record = await registry.fenceSession({ sessionId: 'timed', policyEpoch: 13, reason: 'c01_revocation' });
    vi.setSystemTime(now + days400);
    await expect(registry.assertResumeAllowed('timed')).rejects.toMatchObject(fencedAt(13));
    expect(await registry.getFenceRecord('timed')).toEqual(record);
    expect(audit).toHaveLength(4);
    snapshots.push({
      decisions: [missing.decision, atLimit.decision],
      auditTimes: audit.map((time) => Date.parse(time) - now),
      fenceTime: Date.parse(record.fencedAt) - now,
      snapshotTime: Date.parse(atLimit.trafficLight.generatedAt) - now,
    });
  }
  expect(snapshots).toEqual(Array(2).fill({
    decisions: ['block_no_bucket_telemetry', 'block_velocity_valve'],
    auditTimes: [0, 0, 0, days400], fenceTime: 0, snapshotTime: 0,
  }));
});
