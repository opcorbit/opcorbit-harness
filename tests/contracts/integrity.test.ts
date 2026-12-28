import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createAppPool, createControlPool } from '@db/pools';
import * as dbSchema from '@db/schema/index';
import {
  SYNTHETIC_ACTOR_IDS,
  SYNTHETIC_OPPORTUNITY_IDS,
  loadSyntheticFixtures,
} from '@fixtures/v1/opportunities';
import {
  ScopedCacheStore,
  SseCursorTracker,
  opcorbitFetch,
} from '@/client-runtime';
import { z } from 'zod';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

interface FeatureListDoc {
  counts: {
    totalTrackedStories: number;
    mainnetStories: number;
    nonMainnetStories: number;
    v6OpenInteractionsMainnet: number;
    archerWorkbenchRoles: number;
    mainnetBatches: number;
  };
  integrationSteward: { role: string; exclusivePaths: string[] };
  archerRoleOwnership: Array<{ role: string; exclusivePaths: string[] }>;
  optionalPilotRoles: Array<{ role: string; exclusivePaths: string[] }>;
  mainnetStories: Array<{
    id: string;
    title: string;
    batch: string;
    leadRole: string;
    designStatus: string;
    status: string;
    tests: string[];
    macScreenshots: string[];
    iosScreenshots: string[];
    evidence: unknown;
  }>;
  nonMainnetScope: {
    groups: Record<
      string,
      Array<{
        id: string;
        tests: string[];
        macScreenshots: string[];
        iosScreenshots: string[];
        evidence: unknown;
      }>
    >;
  };
}

describe('F0 Repository Integrity, Fixtures, Drizzle & Client Runtime', () => {
  describe('docs/feature-list.json & 41+1 Zero-Overlap Archer Ownership', () => {
    const featureList = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'docs/feature-list.json'), 'utf8'),
    ) as FeatureListDoc;

    it('registers exactly 102 unique mainnet US + 62 isolated non-mainnet US (164 total) with tracking fields', () => {
      expect(featureList.mainnetStories).toHaveLength(102);
      expect(featureList.counts.mainnetStories).toBe(102);
      expect(featureList.counts.nonMainnetStories).toBe(62);
      expect(featureList.counts.totalTrackedStories).toBe(164);

      const ids = featureList.mainnetStories.map((s) => s.id);
      expect(new Set(ids).size).toBe(102);

      for (const story of featureList.mainnetStories) {
        expect(story.id).toMatch(/^US-\d{3}$/);
        expect(story.title.length).toBeGreaterThan(0);
        expect(story.batch.length).toBeGreaterThan(0);
        expect(story.leadRole.length).toBeGreaterThan(0);
        expect(['planned', 'in_progress', 'verified']).toContain(story.status);
        expect(Array.isArray(story.tests)).toBe(true);
        expect(Array.isArray(story.macScreenshots)).toBe(true);
        expect(Array.isArray(story.iosScreenshots)).toBe(true);
        expect('evidence' in story).toBe(true);
        if (story.status === 'verified') {
          expect(story.tests.length).toBeGreaterThan(0);
          expect(story.macScreenshots.length).toBeGreaterThan(0);
          expect(story.iosScreenshots.length).toBeGreaterThan(0);
          expect(story.evidence).toBeTruthy();
        }
      }

      const nonMainnetStories = Object.values(
        featureList.nonMainnetScope.groups,
      ).flatMap((arr) => arr);
      expect(nonMainnetStories).toHaveLength(62);
      for (const story of nonMainnetStories) {
        expect(story.id).toMatch(/^US-\d{3}$/);
        expect(Array.isArray(story.tests)).toBe(true);
        expect(Array.isArray(story.macScreenshots)).toBe(true);
        expect(Array.isArray(story.iosScreenshots)).toBe(true);
        expect('evidence' in story).toBe(true);
      }

      const nonMainnetIds = nonMainnetStories.map((item) => item.id);
      expect(new Set([...ids, ...nonMainnetIds]).size).toBe(164);
    });

    it('tracks exactly 36 V6 partial-interaction items matching docs/ui-v6-open-interactions.md', () => {
      const partialStories = featureList.mainnetStories.filter(
        (s) => s.designStatus === '部分',
      );
      expect(partialStories).toHaveLength(36);
      expect(featureList.counts.v6OpenInteractionsMainnet).toBe(36);

      const md = fs.readFileSync(
        path.join(ROOT_DIR, 'docs/ui-v6-open-interactions.md'),
        'utf8',
      );
      for (const s of partialStories) {
        expect(md).toContain(`\`${s.id}\``);
      }
    });

    it('enforces mutually exclusive non-overlapping directory prefixes across all 41+1 roles + Role I + optional pilots', () => {
      // 41 original workbench roles + P-ctrl (+1) = 42
      expect(featureList.archerRoleOwnership).toHaveLength(42);
      expect(
        featureList.archerRoleOwnership.some((r) => r.role === 'P-ctrl'),
      ).toBe(true);

      const allRoles = [
        featureList.integrationSteward,
        ...featureList.archerRoleOwnership,
        ...featureList.optionalPilotRoles,
      ];

      const rolePaths = allRoles.flatMap((r) =>
        r.exclusivePaths.map((p) => ({ role: r.role, path: p })),
      );

      for (let i = 0; i < rolePaths.length; i++) {
        for (let j = i + 1; j < rolePaths.length; j++) {
          const a = rolePaths[i]!;
          const b = rolePaths[j]!;
          if (a.role === b.role) continue;
          const overlaps =
            a.path === b.path ||
            a.path.startsWith(b.path) ||
            b.path.startsWith(a.path);
          expect(
            overlaps,
            `Path overlap detected between ${a.role}:${a.path} and ${b.role}:${b.path}`,
          ).toBe(false);
        }
      }
    });
  });

  describe('Synthetic Dual-Opportunity A/B Fixtures', () => {
    const bundle = loadSyntheticFixtures();

    it('preserves strict A/B isolation and zero real PII', () => {
      expect(bundle.syntheticOnly).toBe(true);
      expect(bundle.containsRealPii).toBe(false);

      const rawJson = JSON.stringify(bundle);
      expect(rawJson).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);

      const alpha = bundle.opportunities[SYNTHETIC_OPPORTUNITY_IDS.ALPHA];
      const beta = bundle.opportunities[SYNTHETIC_OPPORTUNITY_IDS.BETA];

      expect(alpha.projectId).not.toBe(beta.projectId);
      expect(alpha.canaryMarker).not.toBe(beta.canaryMarker);
      expect(JSON.stringify(alpha)).not.toContain(beta.canaryMarker);
      expect(JSON.stringify(beta)).not.toContain(alpha.canaryMarker);

      // Opportunity A has expired evidence, quote conflicts, missing buyer sign-off, and hidden G05 dependent
      expect(alpha.evidence.some((e) => e.expired)).toBe(true);
      expect(alpha.conflicts.length).toBeGreaterThanOrEqual(1);
      expect(alpha.buyerVerified).toBe(false);
      expect(alpha.releases.some((r) => !r.visibleToOperator)).toBe(true);
      expect(alpha.artifacts.some((a) => !a.visibleToOperator)).toBe(true);

      // Required 4 synthetic actors exist
      const actorIds = bundle.actors.map((a) => a.actorId);
      expect(actorIds).toEqual(
        expect.arrayContaining(Object.values(SYNTHETIC_ACTOR_IDS)),
      );
    });
  });

  describe('Drizzle 0.45 Schema, SQL Migration & Dual PG Pools', () => {
    const sqlText = fs.readFileSync(
      path.join(ROOT_DIR, 'db/migrations/0000_f0_init.sql'),
      'utf8',
    );

    const expectedTables = [
      'tenants',
      'users',
      'sessions',
      'opportunities',
      'opportunity_evidence',
      'authorization_grants',
      'control_epochs',
      'releases',
      'artifacts',
      'command_idempotency',
      'work_graphs',
      'work_nodes',
      'run_leases',
      'execution_tickets',
      'metering_accounts',
      'metering_reservations',
      'audit_events',
      'handoffs_r0',
      'inbox_items',
    ];

    it('declares all 19 tables in both Drizzle schema and 0000_f0_init.sql with append-only control_epochs trigger', () => {
      expect(Object.keys(dbSchema).length).toBeGreaterThanOrEqual(
        expectedTables.length,
      );

      for (const table of expectedTables) {
        expect(sqlText).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Append-only trigger protection on control_epochs
      expect(sqlText).toContain('trg_control_epochs_append_only');
      expect(sqlText).toContain('BEFORE UPDATE OR DELETE ON control_epochs');

      // C02 manual_closed, G06 SoD, BYOS notice & BIGINT policy_epoch checks
      expect(sqlText).toContain('single_person_mode_opt_in_at TIMESTAMPTZ');
      expect(sqlText).toContain('confirmation_stage2_at > confirmation_stage1_at');
      expect(sqlText).toContain('metering_reservations_manual_close_guard_chk');
      expect(sqlText).toContain('manual_closed_at IS NOT NULL');
      expect(sqlText).toContain('manual_close_audit_event_id IS NOT NULL');
      expect(sqlText).toContain('external_customer_delivery_blocked BOOLEAN NOT NULL DEFAULT FALSE');
      expect(sqlText).toContain('audit_events_byos_notice_chk');
      expect(sqlText).toContain('policy_epoch BIGINT NOT NULL DEFAULT 1');

      // WorkbenchShell explicit re-authorization gate (P1-6)
      const shellSrc = fs.readFileSync(
        path.join(ROOT_DIR, 'features/shell/WorkbenchShell.tsx'),
        'utf8',
      );
      expect(shellSrc).toContain('data-testid="execution-mode-reauth-dialog"');
      expect(shellSrc).toContain('data-testid="execution-mode-reauth-confirm"');
      expect(shellSrc).toContain('data-testid="execution-mode-reauth-cancel"');

      // Balanced BEGIN / COMMIT transaction block
      expect(sqlText.trimStart().startsWith('--')).toBe(true);
      expect(sqlText).toContain('BEGIN;');
      expect(sqlText).toContain('COMMIT;');
    });

    it('creates separated app and control pools with hard-capped M0-SPEC timeouts and forbids options override', async () => {
      expect(() => createAppPool({})).toThrow(/DATABASE_URL/);
      expect(() => createControlPool({})).toThrow(/CONTROL_DATABASE_URL/);

      const appPool = createAppPool({
        DATABASE_URL: 'postgresql://opcorbit_app@127.0.0.1:5432/test_db',
      });
      const ctrlPool = createControlPool({
        CONTROL_DATABASE_URL:
          'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db',
        OPCORBIT_CTRL_LOCK_TIMEOUT_MS: '200',
        OPCORBIT_CTRL_STATEMENT_TIMEOUT_MS: '450',
      });

      expect(ctrlPool.options.options).toContain('lock_timeout=200ms');
      expect(ctrlPool.options.options).toContain('statement_timeout=450ms');
      // Discrete pg.Pool fields must be used instead of raw connectionString (Grok P1-4)
      expect(ctrlPool.options.connectionString).toBeUndefined();
      expect(ctrlPool.options.host).toBe('127.0.0.1');
      expect(ctrlPool.options.port).toBe(5432);
      expect(ctrlPool.options.database).toBe('test_db');
      expect(ctrlPool.options.user).toBe('opcorbit_ctrl');

      // Exceeding M0-SPEC ceiling MUST be clamped to 250ms / 500ms (P1-4)
      const cappedPool = createControlPool({
        CONTROL_DATABASE_URL:
          'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db',
        OPCORBIT_CTRL_LOCK_TIMEOUT_MS: '9999',
        OPCORBIT_CTRL_STATEMENT_TIMEOUT_MS: '9999',
      });
      expect(cappedPool.options.options).toContain('lock_timeout=250ms');
      expect(cappedPool.options.options).toContain('statement_timeout=500ms');

      // DSN query parameters attempting to override options/timeouts MUST fail closed (Grok P1-4 + P2-1)
      const maliciousDsns = [
        'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db?options=-c%20lock_timeout=0',
        'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db?OPTIONS=-c%20statement_timeout=0',
        'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db?lock_timeout=0',
        'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db?statement_timeout=0',
        'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db?%6fptions=-c%20lock_timeout=0',
        'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db?Lock_Timeout=0',
        'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db?%73tatement_timeout=0',
        'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db?option%73=-c%20lock_timeout=0',
      ];
      for (const badUrl of maliciousDsns) {
        expect(
          () => createControlPool({ CONTROL_DATABASE_URL: badUrl }),
          `Expected fail-closed rejection for DSN: ${badUrl}`,
        ).toThrow(/forbids query parameter/i);
      }

      // Attempting to strip or override options via overrides MUST be rejected (P1-4)
      expect(() =>
        createControlPool(
          {
            CONTROL_DATABASE_URL:
              'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db',
          },
          { options: '' } as unknown as Parameters<typeof createControlPool>[1],
        ),
      ).toThrow(/forbids overriding PostgreSQL options/);

      expect(() =>
        createControlPool(
          {
            CONTROL_DATABASE_URL:
              'postgresql://opcorbit_ctrl@127.0.0.1:5432/test_db',
          },
          {
            options: '-c lock_timeout=0 -c statement_timeout=0',
          } as unknown as Parameters<typeof createControlPool>[1],
        ),
      ).toThrow(/forbids overriding PostgreSQL options/);

      await appPool.end();
      await ctrlPool.end();
      await cappedPool.end();
    });
  });

  describe('Client Runtime Isolation, Revocation Wipe & SSE Gap Detection', () => {
    it('isolates scoped cache entries and clears all state on revocation or 401', async () => {
      const cache = new ScopedCacheStore();
      let notified = 0;
      const unsub = cache.subscribeRevocation(() => {
        notified += 1;
      });

      cache.set(
        { tenantId: 'tenant_synth_001', opportunityId: 'opp_alpha_001' },
        'summary',
        'alpha-only',
      );
      cache.set(
        { tenantId: 'tenant_synth_001', opportunityId: 'opp_beta_002' },
        'summary',
        'beta-only',
      );

      expect(
        cache.get(
          { tenantId: 'tenant_synth_001', opportunityId: 'opp_alpha_001' },
          'summary',
        ),
      ).toBe('alpha-only');

      // Cross-origin URLs must be rejected immediately
      await expect(
        opcorbitFetch('https://evil.example/api', z.unknown(), {
          cacheStore: cache,
        }),
      ).rejects.toThrow(/Same-origin/);

      // 401 response must wipe scoped cache
      const mock401Fetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            ok: false,
            status: 401,
            code: 'UNAUTHENTICATED_CLEAR_SCREEN',
            message: 'Session revoked',
            requestId: 'req_revoked_01',
            operationId: null,
            clearClientCache: true,
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );

      const result = await opcorbitFetch('/api/v1/session', z.unknown(), {
        cacheStore: cache,
        fetchImpl: mock401Fetch,
      });
      expect(result.ok).toBe(false);
      expect(cache.size).toBe(0);
      expect(notified).toBeGreaterThanOrEqual(1);
      unsub();
    });

    it('detects SSE duplicate seq, seq gaps, and wipes cache on session.revoked', () => {
      const cache = new ScopedCacheStore();
      cache.set(
        { tenantId: 'tenant_synth_001', opportunityId: 'opp_alpha_001' },
        'state',
        'loaded',
      );
      const tracker = new SseCursorTracker(cache);

      const baseFrame = {
        tenantId: 'tenant_synth_001',
        resourceId: 'opp_alpha_001',
        resourceVersion: 1,
        policyEpoch: 1,
        controlEpoch: 1,
        authorizedVisibleCount: 1,
        projectionScope: 'caller_authorized_only' as const,
        emittedAt: '2026-12-27T12:00:00.000Z',
      };

      const first = tracker.ingestRaw({
        ...baseFrame,
        seq: 1,
        cursor: 'cur_0001',
        eventType: 'work.changed',
      });
      expect(first.action).toBe('applied');

      const dup = tracker.ingestRaw({
        ...baseFrame,
        seq: 1,
        cursor: 'cur_0001',
        eventType: 'work.changed',
      });
      expect(dup.action).toBe('ignored_duplicate_or_stale');

      const gap = tracker.ingestRaw({
        ...baseFrame,
        seq: 4,
        cursor: 'cur_0004',
        eventType: 'node.changed',
      });
      expect(gap.action).toBe('gap_requires_snapshot_resync');

      const revoked = tracker.ingestRaw({
        ...baseFrame,
        seq: 5,
        cursor: 'cur_0005',
        eventType: 'session.revoked',
      });
      expect(revoked.action).toBe('revoked_cleared_screen');
      expect(cache.size).toBe(0);
    });
  });
});
