import { describe, expect, it } from 'vitest';
import {
  MobileSessionController,
  type MobileSessionSnapshot,
} from '../../../apps/mobile/src/runtime/session-controller';
import { evaluateOfflineGuard } from '../../../apps/mobile/src/runtime/offline-guard';
import { ScopedCacheStore } from '../../../apps/mobile/src/runtime/scoped-cache';

const BASE_URL = 'https://r7j.invalid';
const TENANT = 'tenant_r7j';
const TOKEN = 'synthetic-r7j-session';
const PROJECT_A = 'proj_r7j_a';
const PROJECT_B = 'proj_r7j_b';
const SESSION = '/api/v1/session';
const DRAFTS = '/api/v1/deliverables';
const INBOX = '/api/v1/inbox';
const OPPORTUNITIES = '/api/v1/opportunities';
const APPROVE = 'approve_internal_only';
const SUCCESS = { ok: true, revoked: false, ignoredStale: false };
const STALE = { ok: false, revoked: false, ignoredStale: true };

type DraftStatus = 'draft_pending_review' | 'approved_internal_only';
type GatePath = typeof SESSION | typeof DRAFTS | typeof INBOX;

interface Truth {
  policy: number;
  control: number;
  projects: readonly string[];
  project: string;
  version: number;
  status: DraftStatus;
  read: boolean;
}

const OLD: Truth = {
  policy: 2,
  control: 4,
  projects: [PROJECT_A, PROJECT_B],
  project: PROJECT_A,
  version: 3,
  status: 'draft_pending_review',
  read: false,
};
const CURRENT: Truth = {
  policy: 8,
  control: 12,
  projects: [PROJECT_B],
  project: PROJECT_B,
  version: 11,
  status: 'draft_pending_review',
  read: false,
};
const SCOPE = { tenantId: TENANT, opportunityId: 'opp_r7j' };

function fixture() {
  const cache = new ScopedCacheStore();
  const controller = new MobileSessionController({
    cacheStore: cache,
    initialSnapshot: {
      authStatus: 'AUTHENTICATED',
      sessionToken: TOKEN,
      activeActor: {
        actorId: 'actor_r7j',
        tenantId: TENANT,
        displayName: 'R7J fixture',
        role: 'operator',
        allowedProjectIds: [PROJECT_A, PROJECT_B],
        active: true,
      },
      inboxItems: [],
      opportunities: [],
    },
  });
  cache.set(SCOPE, 'synthetic-projection', 'present');
  return { cache, controller };
}

function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

function endpointGate(path: GatePath) {
  const reached = latch();
  const response = latch();
  return { path, reached, response };
}

function targetId(project: string) {
  return `drf_${project}`;
}

function inboxId(project: string) {
  return `inb_${project}`;
}

function digest(project: string) {
  return (project === PROJECT_A ? 'a' : 'b').repeat(64);
}

function reply(truth: Truth, data: unknown, status = 200) {
  return Response.json({
    ok: true,
    meta: {
      policyEpoch: truth.policy,
      controlEpoch: truth.control,
      allowedActions: truth.status === 'draft_pending_review' ? [APPROVE] : [],
    },
    data,
  }, { status });
}

function revoked(status: 401 | 409) {
  return status === 401
    ? Response.json({}, { status })
    : Response.json({
        ok: false,
        status,
        code: 'CONTROL_EPOCH_STALE',
        requestId: 'synthetic-revocation',
        operationId: null,
        message: 'Synthetic control epoch expired',
        clearClientCache: true,
      }, { status });
}

function server(truth: Truth, options: {
  gate?: ReturnType<typeof endpointGate>;
  failure?: { path: string; status: 401 | 409 | 503 };
  signIn?: boolean;
} = {}) {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== BASE_URL) throw new Error(`Unexpected origin: ${url.origin}`);
    const path = url.pathname;
    calls.push(path);
    if (options.gate?.path === path) {
      options.gate.reached.open();
      // Intentionally ignore AbortSignal, as a response can already be queued.
      await options.gate.response.wait;
    }
    if (options.failure?.path === path) {
      const { status } = options.failure;
      return status === 503 ? Response.json({}, { status }) : revoked(status);
    }
    if (path === SESSION) {
      const actor = {
        actorId: options.signIn ? 'actor_r7j_b' : 'actor_r7j',
        tenantId: TENANT,
        allowedProjectIds: truth.projects,
      };
      if (options.signIn && init?.method === 'POST') {
        return reply(truth, {
          actor,
          sessionToken: 'synthetic-account-b.signature',
          session: { policyEpoch: truth.policy, controlEpoch: truth.control },
        }, 201);
      }
      return reply(truth, {
        actor,
        session: { policyEpoch: truth.policy, controlEpoch: truth.control },
      });
    }
    const draft = {
      record: {
        draftId: targetId(truth.project),
        tenantId: TENANT,
        projectId: truth.project,
        opportunityId: SCOPE.opportunityId,
        version: truth.version,
        status: truth.status,
        renderedSha256: digest(truth.project),
        policyEpoch: truth.policy,
      },
      controlEpoch: truth.control,
    };
    if (path === DRAFTS) return reply(truth, { deliverables: [draft] });
    if (path === `${DRAFTS}/${draft.record.draftId}`) {
      return reply(truth, { deliverable: draft });
    }
    if (path === OPPORTUNITIES) return reply(truth, { opportunities: [] });
    if (path === INBOX) {
      return reply(truth, {
        items: [{
          inboxId: inboxId(truth.project),
          projectId: truth.project,
          sourceResourceType: 'deliverable_draft',
          sourceResourceId: draft.record.draftId,
          sourceVersion: truth.version,
          isRead: truth.read,
          closed: false,
          approvalSigned: truth.status === 'approved_internal_only',
          createdAt: '2026-01-01T00:00:00.000Z',
        }],
      });
    }
    throw new Error(`Unexpected endpoint: ${path}`);
  };
  return { fetchImpl, calls };
}

function refresh(controller: MobileSessionController, fetchImpl: typeof fetch) {
  return controller.rehydrateFromServer({
    baseUrl: BASE_URL,
    targetDraftIds: [],
    targetOpportunityIds: [],
    fetchImpl,
  });
}

function lifecycle(
  controller: MobileSessionController,
  nextAppState: 'active' | 'inactive' | 'background',
  fetchImpl: typeof fetch,
) {
  return controller.handleAppStateChange({ baseUrl: BASE_URL, nextAppState, fetchImpl });
}

function assertTruth(snapshot: MobileSessionSnapshot, truth: Truth) {
  const target = targetId(truth.project);
  const pending = truth.status === 'draft_pending_review';
  expect(snapshot.sessionPolicyEpoch).toBe(truth.policy);
  expect(snapshot.activeActor.allowedProjectIds).toEqual(truth.projects);
  expect(snapshot.inboxItems.map((item) => ({
    id: item.inboxId,
    project: item.projectId,
    version: item.version,
    status: item.status,
    read: item.isRead,
  }))).toEqual([{
    id: inboxId(truth.project),
    project: truth.project,
    version: truth.version,
    status: pending ? 'pending' : 'approved',
    read: truth.read,
  }]);
  expect(snapshot.pendingInboxBadgeCount).toBe(pending ? 1 : 0);
  expect(snapshot.offlineGuard).toMatchObject({
    versionSyncState: 'authoritative',
    requiresServerRehydrate: false,
    lastPolicyEpoch: truth.policy,
    lastControlEpoch: truth.control,
    lastServerVersion: truth.version,
  });
  expect(Object.keys(snapshot.offlineGuard.verifiedTargets)).toEqual([target]);
  expect(snapshot.offlineGuard.verifiedTargets[target]).toMatchObject({
    projectId: truth.project,
    version: truth.version,
    renderedSha256: digest(truth.project),
    status: truth.status,
    policyEpoch: truth.policy,
    controlEpoch: truth.control,
  });
  expect(evaluateOfflineGuard(snapshot.offlineGuard, 'approve', {
    targetId: target,
    targetKind: 'deliverable_draft',
    projectId: truth.project,
    expectedVersion: truth.version,
    expectedRenderedSha256: digest(truth.project),
    expectedPolicyEpoch: truth.policy,
    expectedControlEpoch: truth.control,
    requiredAction: APPROVE,
  }).allowed).toBe(pending);
}

function assertCleared(snapshot: MobileSessionSnapshot) {
  expect(snapshot).toMatchObject({
    authStatus: 'UNAUTHENTICATED',
    sessionToken: null,
    tenantName: '',
    projectName: '',
    inboxItems: [],
    pendingInboxBadgeCount: 0,
    opportunities: [],
    workNodes: [],
    assistantMessages: [],
    drafts: { todayQuickMemo: '', assistantComposer: '' },
  });
  expect(snapshot.offlineGuard.verifiedTargets).toEqual({});
  expect(evaluateOfflineGuard(snapshot.offlineGuard, 'approve').allowed).toBe(false);
}

describe('R7J offline rehydrate', () => {
  it('control: a single authoritative read installs permissions, epochs, tasks and approval truth', async () => {
    const { controller, cache } = fixture();
    try {
      const backend = server(CURRENT);
      expect(await refresh(controller, backend.fetchImpl)).toEqual(SUCCESS);
      expect(backend.calls).toEqual([SESSION, DRAFTS, INBOX]);
      assertTruth(controller.getSnapshot(), CURRENT);
      expect(cache.get(SCOPE, 'synthetic-projection')).toBe('present');
    } finally {
      controller.dispose();
    }
  });

  it('control: a current revoke wipes the session, cache and visible data', async () => {
    const { controller, cache } = fixture();
    try {
      await refresh(controller, server(CURRENT).fetchImpl);
      controller.updateDraft('todayQuickMemo', 'synthetic memo');
      await refresh(controller, server(CURRENT, {
        failure: { path: DRAFTS, status: 409 },
      }).fetchImpl);
      assertCleared(controller.getSnapshot());
      expect(controller.getSnapshot().revokedNotice).toBeTruthy();
      expect(cache.size).toBe(0);
    } finally {
      controller.dispose();
    }
  });

  it('control: a background boundary locks approvals and the foreground read restores verified targets', async () => {
    const { controller } = fixture();
    const gate = endpointGate(INBOX);
    const truth = { ...CURRENT, projects: [PROJECT_A, PROJECT_B] };
    const backend = server(truth, { gate });
    try {
      await lifecycle(controller, 'background', backend.fetchImpl);
      expect(controller.getSnapshot().privacyCurtainVisible).toBe(true);
      expect(evaluateOfflineGuard(controller.getSnapshot().offlineGuard, 'approve').allowed).toBe(false);
      const resume = lifecycle(controller, 'active', backend.fetchImpl);
      await gate.reached.wait;
      expect(controller.getSnapshot().foregroundAuthPending).toBe(true);
      expect(controller.getSnapshot().privacyCurtainVisible).toBe(true);
      gate.response.open();
      await resume;
      expect(controller.getSnapshot().privacyCurtainVisible).toBe(false);
      assertTruth(controller.getSnapshot(), truth);
    } finally {
      gate.response.open();
      controller.dispose();
    }
  });

  it('race: a late 2 cannot echo over 8 in the same session and request generation', async () => {
    const { controller, cache } = fixture();
    const gate = endpointGate(SESSION);
    const old = server(OLD, { gate });
    try {
      const generation = controller.getSnapshot().requestGeneration;
      const slow = refresh(controller, old.fetchImpl);
      await gate.reached.wait;
      expect(await refresh(controller, server(CURRENT).fetchImpl)).toEqual(SUCCESS);
      const winning = controller.getSnapshot();
      assertTruth(winning, CURRENT);
      const echoes: number[] = [];
      controller.subscribe((snapshot) => echoes.push(snapshot.sessionPolicyEpoch));
      gate.response.open();
      const outcome = await slow;
      const after = controller.getSnapshot();
      expect({
        outcome,
        generation: after.requestGeneration,
        sessionPolicyEpoch: after.sessionPolicyEpoch,
        projects: after.activeActor.allowedProjectIds,
        tasks: after.inboxItems.map((item) => item.inboxId),
        guardEpoch: after.offlineGuard.lastPolicyEpoch,
        echoes,
      }).toEqual({
        outcome: STALE,
        generation,
        sessionPolicyEpoch: 8,
        projects: [PROJECT_B],
        tasks: [inboxId(PROJECT_B)],
        guardEpoch: 8,
        echoes: [],
      });
      expect(after).toBe(winning);
      expect(cache.size).toBe(1);
    } finally {
      gate.response.open();
      controller.dispose();
    }
  });

  it('race: 1024 unique business combinations obey the latest-started refresh contract', async () => {
    const cases = new Set<string>();
    const failures: string[] = [];
    let failureCount = 0;
    for (let bits = 0; bits < 1024; bits += 1) {
      const variant = (index: number) => (bits & (1 << index)) !== 0;
      const oldFirst = variant(0);
      const gate = endpointGate(variant(1) ? INBOX : SESSION);
      const old: Truth = {
        ...OLD,
        policy: variant(2) ? 8 : 2,
        projects: variant(3) ? [PROJECT_A] : [PROJECT_A, PROJECT_B],
        status: variant(4) ? 'approved_internal_only' : 'draft_pending_review',
      };
      const latest: Truth = {
        ...CURRENT,
        policy: variant(5) ? 9 : 8,
        projects: variant(6) ? [PROJECT_A, PROJECT_B] : [PROJECT_B],
        status: variant(7) ? 'approved_internal_only' : 'draft_pending_review',
        read: variant(8),
        version: variant(9) ? 12 : 11,
      };
      const meaning = JSON.stringify([oldFirst, gate.path, old, latest]);
      cases.add(meaning);

      const { controller } = fixture();
      const latestGate = endpointGate(INBOX);
      try {
        const before = controller.getSnapshot();
        const first = refresh(controller, server(old, { gate }).fetchImpl);
        await gate.reached.wait;
        const second = refresh(controller, server(latest, { gate: latestGate }).fetchImpl);
        await latestGate.reached.wait;
        let staleOutcome: Awaited<typeof first>;
        let winningOutcome: Awaited<typeof second>;
        let preserved: boolean;
        if (oldFirst) {
          gate.response.open();
          staleOutcome = await first;
          preserved = controller.getSnapshot() === before;
          latestGate.response.open();
          winningOutcome = await second;
        } else {
          latestGate.response.open();
          winningOutcome = await second;
          const winning = controller.getSnapshot();
          gate.response.open();
          staleOutcome = await first;
          preserved = controller.getSnapshot() === winning;
        }
        expect(staleOutcome).toEqual(STALE);
        expect(winningOutcome).toEqual(SUCCESS);
        expect(preserved).toBe(true);
        expect(controller.getSnapshot().requestGeneration).toBe(before.requestGeneration);
        assertTruth(controller.getSnapshot(), latest);
      } catch (error) {
        failureCount += 1;
        if (failures.length < 3) failures.push(`${meaning}: ${String(error)}`);
      } finally {
        gate.response.open();
        latestGate.response.open();
        controller.dispose();
      }
    }
    console.log(`R7J_CASES=${cases.size}`);
    expect(cases.size).toBe(1024);
    expect(failureCount, failures.join('\n')).toBe(0);
  }, 30_000);

  it('race: a superseded failure cannot lock a healthy current session', async () => {
    const { controller } = fixture();
    const gate = endpointGate(SESSION);
    try {
      const failing = refresh(controller, server(OLD, {
        gate,
        failure: { path: SESSION, status: 503 },
      }).fetchImpl);
      await gate.reached.wait;
      expect(await refresh(controller, server(CURRENT).fetchImpl)).toEqual(SUCCESS);
      const healthy = controller.getSnapshot();
      gate.response.open();
      expect(await failing).toEqual(STALE);
      expect(controller.getSnapshot()).toBe(healthy);
      assertTruth(healthy, CURRENT);
    } finally {
      gate.response.open();
      controller.dispose();
    }
  });

  it('race: latest failure locks approvals until a new legal read completes', async () => {
    const { controller } = fixture();
    const gate = endpointGate(INBOX);
    try {
      const old = refresh(controller, server(OLD, { gate }).fetchImpl);
      await gate.reached.wait;
      expect(await refresh(controller, server(CURRENT, {
        failure: { path: SESSION, status: 503 },
      }).fetchImpl)).toEqual({ ok: false, revoked: false, ignoredStale: false });
      const locked = controller.getSnapshot();
      expect(locked.offlineGuard.versionSyncState).toBe('stale_offline');
      expect(evaluateOfflineGuard(locked.offlineGuard, 'approve').allowed).toBe(false);
      gate.response.open();
      expect(await old).toEqual(STALE);
      expect(controller.getSnapshot()).toBe(locked);
      expect(await refresh(controller, server(CURRENT).fetchImpl)).toEqual(SUCCESS);
      assertTruth(controller.getSnapshot(), CURRENT);
    } finally {
      gate.response.open();
      controller.dispose();
    }
  });

  it('control: a superseded request still revokes the current identity on HTTP 401', async () => {
    const { controller, cache } = fixture();
    const gate = endpointGate(SESSION);
    try {
      const old = refresh(controller, server(OLD, {
        gate,
        failure: { path: SESSION, status: 401 },
      }).fetchImpl);
      await gate.reached.wait;
      expect(await refresh(controller, server(CURRENT).fetchImpl)).toEqual(SUCCESS);
      controller.updateDraft('todayQuickMemo', 'synthetic memo');
      gate.response.open();
      await old;
      assertCleared(controller.getSnapshot());
      expect(controller.getSnapshot().revokedNotice).toBeTruthy();
      expect(cache.size).toBe(0);
    } finally {
      gate.response.open();
      controller.dispose();
    }
  });

  it.each([401, 409] as const)(
    'race: late revocation HTTP %i from the switched-out actor cannot clear the new session',
    async (status) => {
      const { controller, cache } = fixture();
      const gate = endpointGate(INBOX);
      try {
        expect(await refresh(controller, server(CURRENT).fetchImpl)).toEqual(SUCCESS);
        controller.updateDraft('assistantComposer', 'synthetic private draft');
        const old = refresh(controller, server(CURRENT, {
          gate,
          failure: { path: INBOX, status },
        }).fetchImpl);
        await gate.reached.wait;
        const other = { ...CURRENT, policy: 3, control: 5, version: 2 };
        const switching = controller.signInWithCredentials({
          baseUrl: BASE_URL,
          actorId: 'actor_r7j_b',
          passcode: 'synthetic-only',
          fetchImpl: server(other, { signIn: true }).fetchImpl,
        });
        assertCleared(controller.getSnapshot());
        expect(cache.size).toBe(0);
        expect((await switching).ok).toBe(true);
        const signedIn = controller.getSnapshot();
        expect(signedIn.activeActor.actorId).toBe('actor_r7j_b');
        expect(signedIn.authStatus).toBe('AUTHENTICATED');
        assertTruth(signedIn, other);
        cache.set(SCOPE, 'synthetic-new-actor', 'present');
        const cacheGeneration = cache.generation;

        gate.response.open();
        expect(await old).toEqual(STALE);
        expect(controller.getSnapshot()).toBe(signedIn);
        expect(cache.generation).toBe(cacheGeneration);
        expect(cache.get(SCOPE, 'synthetic-new-actor')).toBe('present');
      } finally {
        gate.response.open();
        controller.dispose();
      }
    },
  );

  it.each([401, 409] as const)(
    'race: HTTP %i from before a lifecycle boundary cannot overwrite the resumed session',
    async (status) => {
      const { controller, cache } = fixture();
      const gate = endpointGate(INBOX);
      try {
        const old = refresh(controller, server(OLD, {
          gate,
          failure: { path: INBOX, status },
        }).fetchImpl);
        await gate.reached.wait;
        const truth = { ...CURRENT, projects: [PROJECT_A, PROJECT_B] };
        const foreground = server(truth).fetchImpl;
        await lifecycle(controller, 'inactive', foreground);
        expect(controller.getSnapshot().privacyCurtainVisible).toBe(true);
        await lifecycle(controller, 'active', foreground);
        const resumed = controller.getSnapshot();
        assertTruth(resumed, truth);
        gate.response.open();
        expect(await old).toEqual(STALE);
        expect(controller.getSnapshot()).toBe(resumed);
        expect(cache.size).toBe(1);
      } finally {
        gate.response.open();
        controller.dispose();
      }
    },
  );

  it('race: an older foreground read cannot overwrite a newer manual read', async () => {
    const { controller } = fixture();
    const gate = endpointGate(INBOX);
    try {
      const foreground = server(OLD, { gate }).fetchImpl;
      await lifecycle(controller, 'background', foreground);
      const resume = lifecycle(controller, 'active', foreground);
      await gate.reached.wait;
      expect(controller.getSnapshot().privacyCurtainVisible).toBe(true);
      expect(await refresh(controller, server(CURRENT).fetchImpl)).toEqual(SUCCESS);
      const current = controller.getSnapshot();
      expect(current.privacyCurtainVisible).toBe(false);
      gate.response.open();
      await resume;
      expect(controller.getSnapshot()).toBe(current);
      assertTruth(current, CURRENT);
    } finally {
      gate.response.open();
      controller.dispose();
    }
  });

  it('race: an offline transition keeps the guard locked against a queued success', async () => {
    const { controller } = fixture();
    const gate = endpointGate(INBOX);
    try {
      const old = refresh(controller, server(OLD, { gate }).fetchImpl);
      await gate.reached.wait;
      controller.applyConnectivity({ isConnected: false });
      const offline = controller.getSnapshot();
      expect(offline.offlineGuard.phase).toBe('offline');
      gate.response.open();
      expect(await old).toEqual(STALE);
      expect(controller.getSnapshot()).toBe(offline);
      expect(evaluateOfflineGuard(offline.offlineGuard, 'approve').allowed).toBe(false);

      controller.applyConnectivity({ isConnected: true });
      expect(await refresh(controller, server(CURRENT).fetchImpl)).toEqual(SUCCESS);
      assertTruth(controller.getSnapshot(), CURRENT);
    } finally {
      gate.response.open();
      controller.dispose();
    }
  });

  it('race: connectivity lost during foreground verification releases the curtain with approvals locked', async () => {
    const { controller } = fixture();
    const gate = endpointGate(INBOX);
    try {
      const backend = server(CURRENT, { gate }).fetchImpl;
      await lifecycle(controller, 'background', backend);
      const resume = lifecycle(controller, 'active', backend);
      await gate.reached.wait;
      expect(controller.getSnapshot().privacyCurtainVisible).toBe(true);
      controller.applyConnectivity({ isInternetReachable: false });
      gate.response.open();
      await resume;
      const offline = controller.getSnapshot();
      expect(offline.privacyCurtainVisible).toBe(false);
      expect(offline.offlineGuard.phase).toBe('offline');
      expect(evaluateOfflineGuard(offline.offlineGuard, 'approve').allowed).toBe(false);
    } finally {
      gate.response.open();
      controller.dispose();
    }
  });
});

describe('independent rehydrate revocation verification', () => {
  it('race: current HTTP 401 clears before its body finishes and blocks a queued HTTP 200', async () => {
    const { controller, cache } = fixture();
    const wire = latch();
    const responseUponRequest = latch();
    const bodyStarted = latch();
    const bodyFinished = latch();
    const latest = endpointGate(INBOX);
    const authorization: (string | null)[] = [];
    class SlowUnauthorizedResponse extends Response {
      override async json(): Promise<unknown> {
        bodyStarted.open();
        await bodyFinished.wait;
        return {};
      }
    }

    const slowUnauthorized: typeof fetch = async (_input, init) => {
      authorization.push(new Headers(init?.headers).get('Authorization'));
      wire.open();
      await responseUponRequest.wait;
      return new SlowUnauthorizedResponse(null, { status: 401 });
    };

    try {
      const epochGeneration = cache.generation;
      const first = refresh(controller, slowUnauthorized);
      await wire.wait;
      const second = refresh(controller, server(CURRENT, { gate: latest }).fetchImpl);
      await latest.reached.wait;
      // Revocation can settle the request before the body reader is called.
      const responsePath = Promise.race([
        bodyStarted.wait.then(() => 'slow-body' as const),
        first.then(() => 'early-return' as const),
      ]);
      responseUponRequest.open();
      const observedPath = await responsePath;

      expect(authorization).toEqual([`Bearer ${TOKEN}`]);
      assertCleared(controller.getSnapshot());
      expect(cache.generation).toBe(epochGeneration + 1);
      expect(cache.size).toBe(0);

      const revokedSnapshot = controller.getSnapshot();
      latest.response.open();
      expect(await second).toEqual(STALE);
      bodyFinished.open();
      await first;
      expect(controller.getSnapshot()).toBe(revokedSnapshot);
      expect(cache.generation).toBe(epochGeneration + 1);
      console.log(`R7J_401_PATH=${observedPath}`);
    } finally {
      responseUponRequest.open();
      latest.response.open();
      bodyFinished.open();
      controller.dispose();
    }
  });
});
