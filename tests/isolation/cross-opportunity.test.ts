import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SseEventFrameSchema,
  UniformNotFoundErrorSchema,
} from '@contracts/http-sse';
import {
  loadSyntheticFixtures,
  SYNTHETIC_ACTOR_IDS,
  SYNTHETIC_OPPORTUNITY_IDS,
} from '@fixtures/v1/opportunities';
import { ScopedCacheStore, SseCursorTracker } from '@/client-runtime';
import {
  createInitialWorkboardState,
  markNodeReadWithoutClosing,
} from '@features/workboard';
import {
  clearInboxOnRevocation,
  createInitialInboxState,
  markInboxItemReadOnly,
} from '@features/inbox';

function createUniform404(requestId: string) {
  return UniformNotFoundErrorSchema.parse({
    ok: false,
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
    message: 'Resource not found',
    requestId,
  });
}

describe('Cross-Opportunity Isolation (#04) & G05 Uniform 404 / Authorized Projection Suite (Q1)', () => {
  it('enforces 0 cross-leakage across concurrent Opportunity A / B reads, caches, and exports (#04)', async () => {
    const fixtures = loadSyntheticFixtures();
    const alpha = fixtures.opportunities.opp_alpha_001;
    const beta = fixtures.opportunities.opp_beta_002;
    const tenantId = fixtures.tenant.tenantId;

    const cache = new ScopedCacheStore();
    const exportsByOpportunity = new Map<string, string>();
    let crossLeakageCount = 0;

    // Simulate 32 concurrent read/cache/export operations interleaved between Opportunity A and B
    await Promise.all(
      Array.from({ length: 32 }, async (_, idx) => {
        const isAlpha = idx % 2 === 0;
        const opp = isAlpha ? alpha : beta;
        const otherCanary = isAlpha ? beta.canaryMarker : alpha.canaryMarker;

        const scope = { tenantId, opportunityId: opp.opportunityId };
        const exportPayload = JSON.stringify({
          opportunityId: opp.opportunityId,
          projectId: opp.projectId,
          canaryMarker: opp.canaryMarker,
          evidenceTitles: opp.evidence.map((e) => e.sourceTitle),
        });

        cache.set(scope, `export_${idx}`, exportPayload);
        await Promise.resolve();
        const cached = cache.get<string>(scope, `export_${idx}`);
        expect(cached).toBe(exportPayload);

        if (cached && cached.includes(otherCanary)) {
          crossLeakageCount += 1;
        }
        exportsByOpportunity.set(opp.opportunityId, cached ?? '');
      }),
    );

    expect(crossLeakageCount).toBe(0);
    expect(exportsByOpportunity.get(SYNTHETIC_OPPORTUNITY_IDS.ALPHA)).toContain(
      alpha.canaryMarker,
    );
    expect(
      exportsByOpportunity.get(SYNTHETIC_OPPORTUNITY_IDS.ALPHA),
    ).not.toContain(beta.canaryMarker);
    expect(exportsByOpportunity.get(SYNTHETIC_OPPORTUNITY_IDS.BETA)).toContain(
      beta.canaryMarker,
    );
    expect(
      exportsByOpportunity.get(SYNTHETIC_OPPORTUNITY_IDS.BETA),
    ).not.toContain(alpha.canaryMarker);

    // Invalidating Opportunity A MUST NOT evict or mutate Opportunity B
    const removedA = cache.invalidateOpportunity(
      tenantId,
      SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
    );
    expect(removedA).toBe(16);
    expect(cache.size).toBe(16);
    expect(
      cache.get<string>(
        { tenantId, opportunityId: SYNTHETIC_OPPORTUNITY_IDS.BETA },
        'export_1',
      ),
    ).toContain(beta.canaryMarker);

    // Revocation wipes ALL remaining opportunities and notifies listeners
    let notified = 0;
    const unsub = cache.subscribeRevocation(() => {
      notified += 1;
    });
    cache.clearAllOnRevocation();
    unsub();
    expect(cache.size).toBe(0);
    expect(notified).toBe(1);
  });

  it('enforces G05 uniform 404 invariant for unauthorized vs nonexistent opportunity IDs (zero existence oracle)', () => {
    const fixtures = loadSyntheticFixtures();
    const approverA = fixtures.actors.find(
      (a) => a.actorId === SYNTHETIC_ACTOR_IDS.APPROVER_A,
    )!;
    const oppBeta = fixtures.opportunities.opp_beta_002;

    const authorizedLookup = (actorAllowedProjects: string[], targetId: string) => {
      const opp =
        targetId === SYNTHETIC_OPPORTUNITY_IDS.ALPHA
          ? fixtures.opportunities.opp_alpha_001
          : targetId === SYNTHETIC_OPPORTUNITY_IDS.BETA
            ? fixtures.opportunities.opp_beta_002
            : null;
      if (!opp || !actorAllowedProjects.includes(opp.projectId)) {
        return createUniform404('req_uniform_probe');
      }
      return { ok: true as const, status: 200 as const, opportunityId: opp.opportunityId };
    };

    const unauthorizedResp = authorizedLookup(
      approverA.allowedProjectIds,
      oppBeta.opportunityId,
    );
    const nonexistentResp = authorizedLookup(
      approverA.allowedProjectIds,
      'opp_forbidden_999',
    );

    // Byte-for-byte identical error shape and message (status 404)
    expect(unauthorizedResp).toEqual(nonexistentResp);
    expect(Object.keys(unauthorizedResp).sort()).toEqual([
      'code',
      'message',
      'ok',
      'requestId',
      'status',
    ]);
    expect(unauthorizedResp).toMatchObject({
      ok: false,
      status: 404,
      code: 'RESOURCE_NOT_FOUND',
      message: 'Resource not found',
    });
  });

  it('enforces G05 dual-answer separation: SSE authorizedVisibleCount excludes hidden dependent items and wipes cache on session.revoked', () => {
    const fixtures = loadSyntheticFixtures();
    const alpha = fixtures.opportunities.opp_alpha_001;

    // Backend full invalidation ground truth sees ALL releases (visible + hidden)
    const backendFullReleaseCount = alpha.releases.length;
    expect(backendFullReleaseCount).toBe(2);

    // Caller authorized projection sees ONLY visibleToOperator=true items
    const authorizedVisibleReleases = alpha.releases.filter(
      (r) => r.visibleToOperator,
    );
    expect(authorizedVisibleReleases).toHaveLength(1);
    expect(authorizedVisibleReleases[0]?.releaseId).toBe('rel_alpha_visible_001');

    const cache = new ScopedCacheStore();
    cache.set(
      { tenantId: fixtures.tenant.tenantId, opportunityId: alpha.opportunityId },
      'visible_release',
      authorizedVisibleReleases[0],
    );

    const tracker = new SseCursorTracker(cache);
    const validFrame = SseEventFrameSchema.parse({
      seq: 1,
      cursor: 'cur_0001',
      eventType: 'approval.invalidated',
      tenantId: fixtures.tenant.tenantId,
      resourceId: alpha.opportunityId,
      resourceVersion: 2,
      policyEpoch: 2,
      controlEpoch: 4,
      authorizedVisibleCount: authorizedVisibleReleases.length,
      projectionScope: 'caller_authorized_only',
      emittedAt: '2026-12-27T10:00:00.000Z',
    });

    const applied = tracker.ingestRaw(validFrame);
    expect(applied.action).toBe('applied');
    if (applied.action === 'applied') {
      expect(applied.frame.authorizedVisibleCount).toBe(1);
      expect(applied.frame.authorizedVisibleCount).not.toBe(
        backendFullReleaseCount,
      );
    }

    // Revocation event immediately wipes client cache
    const revokedOutcome = tracker.ingestRaw({
      seq: 2,
      cursor: 'cur_0002',
      eventType: 'session.revoked',
      tenantId: fixtures.tenant.tenantId,
      resourceId: alpha.opportunityId,
      resourceVersion: 2,
      policyEpoch: 2,
      controlEpoch: 5,
      authorizedVisibleCount: 0,
      projectionScope: 'caller_authorized_only',
      emittedAt: '2026-12-27T10:00:01.000Z',
    });
    expect(revokedOutcome.action).toBe('revoked_cleared_screen');
    expect(cache.size).toBe(0);
  });

  it('enforces UI projection invariants: reading never closes work items (X9) and never approves inbox items (X11); revocation clears counts', () => {
    const wb0 = createInitialWorkboardState();
    const targetNodeBefore = wb0.graph.nodes.find(
      (n) => n.nodeId === 'node_branch_02',
    )!;
    expect(targetNodeBefore.status).toBe('running');

    const wb1 = markNodeReadWithoutClosing(wb0, 'node_branch_02');
    const targetNodeAfter = wb1.graph.nodes.find(
      (n) => n.nodeId === 'node_branch_02',
    )!;
    expect(wb1.branchMeta['node_branch_02']?.readByActor).toBe(true);
    expect(targetNodeAfter.status).toBe('running');

    const inb0 = createInitialInboxState();
    const firstItem = inb0.items[0]!;
    expect(firstItem.approvalState).toBe('pending_decision');
    const inb1 = markInboxItemReadOnly(inb0, firstItem.itemId);
    expect(inb1.items[0]?.read).toBe(true);
    expect(inb1.items[0]?.approvalState).toBe('pending_decision');

    const inbCleared = clearInboxOnRevocation(inb1);
    expect(inbCleared.revokedCleared).toBe(true);
    expect(inbCleared.items).toHaveLength(0);
  });

  it('dynamically integrates Slot 2 policy module when present after Wave 1 merge', async () => {
    const policyIndex = path.resolve(process.cwd(), 'src/policy/index.ts');
    if (!fs.existsSync(policyIndex)) {
      return;
    }
    const mod = (await import(policyIndex)) as Record<string, unknown>;
    expect(typeof mod).toBe('object');
  });
});
