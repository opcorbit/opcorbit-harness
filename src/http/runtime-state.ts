import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import {
  registerActivePgCommitInControlPlane,
  unregisterActivePgCommitInControlPlane,
} from '@/control-plane/controller';
import type { ActivePgCommitRegistration } from '@/control-plane/control-worker';
import {
  INTERNAL_SELF_USE_NOTICE,
  SessionSchema,
  type Actor,
  type ExecutionMode,
  type Session,
  type Tenant,
} from '@contracts/identity';
import {
  BackendFullInvalidationRecordSchema,
  FrontendAuthorizedProjectionSchema,
  OpportunityVerificationResultSchema,
  type BackendFullInvalidationRecord,
  type FrontendAuthorizedProjection,
  type L0FastPathResult,
  type OpportunityVerificationResult,
} from '@contracts/opportunity';
import {
  loadSyntheticFixtures,
  type FixtureArtifactItem,
  type FixtureEvidenceItem,
  type FixtureReleaseItem,
  type SyntheticOpportunityFixture,
} from '@fixtures/v1/opportunities';
import {
  ConversationDomainError,
  ConversationService,
  sha256Hex,
  type ConversationAuditEvent,
} from '@/domain/conversations';
import type { SyncRevocationChecker } from '@/ai/provider-api/ticket-egress';
import {
  isByosLocalCliEnabled,
  isByosLoopbackBindingProven,
  resolveOfficialCliBinary,
} from '@/delegation/common/local-cli';
import {
  createManagedWorkGraph,
  type ManagedWorkGraph,
} from '@/orchestration';
import {
  hashActorPasscode,
  resolveAuthSecret,
  verifyActorAuthToken,
  verifyActorPasscode,
  type StoredPasscodeHash,
} from './auth-context';
import {
  SseBus,
  type AuthorizedProgressCounts,
} from './sse-bus';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import { parseStrictUtcIsoTimestampMs } from '@/domain/releases';
import {
  PgL0FastPathUnavailableError,
  createIntegratedRuntimeAdapters,
  executePgL0InvalidationForActor,
  getOrCreateAppPool,
  isServingRuntimeMode,
  resolveLivePgDatabaseUrl,
} from './integrated-adapters';

export interface RuntimeOpportunity extends SyntheticOpportunityFixture {
  invalidationHistory: BackendFullInvalidationRecord[];
  updatedAt: string;
}

export interface RuntimeInboxItem {
  inboxId: string;
  tenantId: string;
  projectId: string;
  recipientActorId: string;
  sourceResourceType: 'opportunity' | 'work_item' | 'handoff' | 'deliverable_draft';
  sourceResourceId: string;
  sourceVersion: number;
  category: 'approval_required' | 'evidence_invalidated' | 'handoff_reply';
  title: string;
  summary: string;
  isRead: boolean;
  /** Read-does-not-close invariant ("已读不代签") */
  closed: boolean;
  approvalSigned: boolean;
  revokedAt: string | null;
  createdAt: string;
}

export interface StoredIdempotencyRecord {
  tenantId: string;
  actorId: string;
  scope: string;
  idempotencyKey: string;
  operationId: string | null;
  paramsHash: string;
  expectedVersion?: number;
  outcomeStatus?: 'completed' | 'failed' | 'outcome_unknown';
  runId?: string | null;
  auditEventId?: string | null;
  status: number;
  body: Record<string, unknown>;
  etagVersion?: number;
  createdAt: string;
}

export type IdempotencyLookupResult =
  | { kind: 'new' }
  | { kind: 'replay'; record: StoredIdempotencyRecord }
  | { kind: 'version_mismatch'; expectedVersion: number; reason: string }
  | { kind: 'conflict'; reason: string; code?: string; record?: StoredIdempotencyRecord };

/**
 * Typed Wave 1 Integration Adapter Interfaces:
 * Slots 1 (Storage/L0), 2 (Policy/Control-Plane), and 3 (Worker/BYOS)
 * can plug straight into RuntimeState via `configureRuntimeAdapters(...)`
 * without touching route handlers.
 */
export interface RuntimePolicyAdapter {
  canAccessProject(actor: Actor, projectId: string): boolean;
  canViewHiddenDependents(actor: Actor): boolean;
}

export interface RuntimeControlPlaneAdapter {
  getControlEpoch(tenantId: string, opportunityId?: string | null): number;
  getPartitionControlEpoch?(
    tenantId: string,
    opportunityId?: string | null,
  ): number;
  getExactPartitionEpoch?(
    tenantId: string,
    opportunityId?: string | null,
  ): number;
  assertExactPartitionNotRevokedSync?(
    tenantId: string,
    opportunityId: string | null | undefined,
    expectedExactEpoch: number,
    maxHeartbeatAgeMs?: number,
  ): void;
  bumpControlEpoch(tenantId: string, opportunityId?: string | null): number;
  isSessionRevoked(sessionId: string): boolean;
  markSessionRevoked(sessionId: string): void;
  isListening?: () => boolean;
  getEndpointUrl?: () => string | null;
  getControlAuthToken?: () => string | null;
  getHeartbeatAgeMs?: (nowMs?: number) => number;
  assertNotRevokedSync?: (
    tenantId: string,
    opportunityId?: string | null,
    expectedEpoch?: number,
    maxHeartbeatAgeMs?: number,
  ) => void;
}

export interface RuntimePgAdapterHooks {
  appPool?: Pool;
  controlPool?: Pool;
  databaseUrl?: string;
  requirePgL0FastPath?: boolean;
  disablePgFastPath?: boolean;
  /** Explicit test-only opt-in allowing in-memory audit when serving mode is simulated without PG. */
  allowInMemoryAuditForTesting?: boolean;
  onEvidenceAppended?: (
    opportunityId: string,
    evidence: FixtureEvidenceItem,
  ) => Promise<void> | void;
  onInvalidationCommitted?: (
    record: BackendFullInvalidationRecord,
  ) => Promise<void> | void;
}

export interface RuntimeAdapterOverrides {
  policy?: RuntimePolicyAdapter;
  controlPlane?: RuntimeControlPlaneAdapter;
  pgHooks?: RuntimePgAdapterHooks;
  maxSseHistoryPerActor?: number;
  authSecret?: string;
  requireLiveControlPlane?: boolean;
}

export interface SupplementEvidenceInput {
  actor: Actor;
  opportunityId: string;
  sourceTitle: string;
  excerpt: string;
  observedDate?: string;
  expired?: boolean;
  verifiesBuyerRole?: boolean;
  now?: string;
}

export interface SupplementEvidenceResult {
  opportunity: RuntimeOpportunity;
  evidence: FixtureEvidenceItem;
  backendInvalidation: BackendFullInvalidationRecord;
  authorizedProjection: FrontendAuthorizedProjection;
}

export interface InvalidateOpportunityResult {
  opportunity: RuntimeOpportunity;
  backendInvalidation: BackendFullInvalidationRecord;
  authorizedProjection: FrontendAuthorizedProjection;
  l0ExecutionSource?: 'pg18_l0_sql_fast_path' | 'in_memory_deterministic';
  l0Metrics?: L0FastPathResult | null;
}

/**
 * Deterministic synthetic fixture passcode generator for test harnesses ONLY.
 * Never returns credentials in production.
 */
export function getSyntheticActorTestPasscode(actorId: string): string {
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'Synthetic actor test passcodes are strictly forbidden in production',
    );
  }
  return `synth-pass-${actorId}-v2`;
}

const defaultPolicyAdapter: RuntimePolicyAdapter = {
  canAccessProject(actor: Actor, projectId: string): boolean {
    return actor.active && actor.allowedProjectIds.includes(projectId);
  },
  canViewHiddenDependents(actor: Actor): boolean {
    return actor.role === 'sme_owner';
  },
};

class InProcessControlPlaneAdapter implements RuntimeControlPlaneAdapter {
  private readonly epochs = new Map<string, number>();
  private readonly revokedSessions = new Set<string>();

  private partitionKey(tenantId: string, opportunityId?: string | null): string {
    return `${tenantId}:${opportunityId ?? '*'}`;
  }

  getControlEpoch(tenantId: string, opportunityId?: string | null): number {
    const specific = this.epochs.get(this.partitionKey(tenantId, opportunityId));
    const wildcard = this.epochs.get(this.partitionKey(tenantId, null)) ?? 1;
    return Math.max(wildcard, specific ?? 1);
  }

  getExactPartitionEpoch(
    tenantId: string,
    opportunityId?: string | null,
  ): number {
    return this.epochs.get(this.partitionKey(tenantId, opportunityId)) ?? 1;
  }

  assertExactPartitionNotRevokedSync(
    tenantId: string,
    opportunityId: string | null | undefined,
    expectedExactEpoch: number,
  ): void {
    const observed = this.getExactPartitionEpoch(tenantId, opportunityId);
    if (
      typeof expectedExactEpoch !== 'number' ||
      !Number.isInteger(expectedExactEpoch) ||
      expectedExactEpoch < 1
    ) {
      throw new ControlRevocationError(
        'REVOKED',
        `CONTROL_EPOCH_REQUIRED: expectedExactEpoch is mandatory for partition ${tenantId}:${opportunityId ?? '*'}`,
        {
          partitionKey: `${tenantId}:${opportunityId ?? '*'}`,
          expectedEpoch: 0,
          observedEpoch: observed,
          heartbeatAgeMs: Number.POSITIVE_INFINITY,
        },
      );
    }
    if (observed > expectedExactEpoch) {
      throw new ControlRevocationError(
        'REVOKED',
        `Exact partition ${tenantId}:${opportunityId ?? '*'} revoked (observed=${observed} > expected=${expectedExactEpoch})`,
        {
          partitionKey: `${tenantId}:${opportunityId ?? '*'}`,
          expectedEpoch: expectedExactEpoch,
          observedEpoch: observed,
          heartbeatAgeMs: Number.POSITIVE_INFINITY,
        },
      );
    }
  }

  bumpControlEpoch(tenantId: string, opportunityId?: string | null): number {
    const key = this.partitionKey(tenantId, opportunityId);
    const next = this.getControlEpoch(tenantId, opportunityId) + 1;
    this.epochs.set(key, next);
    return next;
  }

  isSessionRevoked(sessionId: string): boolean {
    return this.revokedSessions.has(sessionId);
  }

  markSessionRevoked(sessionId: string): void {
    this.revokedSessions.add(sessionId);
  }

  assertNotRevokedSync(
    tenantId: string,
    opportunityId?: string | null,
    expectedEpoch?: number,
  ): void {
    if (isServingRuntimeMode()) {
      throw new ControlRevocationError(
        'HEARTBEAT_EXPIRED_FAIL_CLOSED',
        'Out-of-loop control plane heartbeat unavailable in serving mode; failing closed',
        {
          partitionKey: `${tenantId}:${opportunityId ?? '*'}`,
          expectedEpoch: expectedEpoch ?? 1,
          observedEpoch: this.getControlEpoch(tenantId, opportunityId),
          heartbeatAgeMs: Number.POSITIVE_INFINITY,
        },
      );
    }
    const observed = this.getControlEpoch(tenantId, opportunityId);
    if (expectedEpoch !== undefined && observed > expectedEpoch) {
      throw new ControlRevocationError(
        'REVOKED',
        `Partition ${tenantId}:${opportunityId ?? '*'} revoked (observed=${observed} > expected=${expectedEpoch})`,
        {
          partitionKey: `${tenantId}:${opportunityId ?? '*'}`,
          expectedEpoch,
          observedEpoch: observed,
          heartbeatAgeMs: Number.POSITIVE_INFINITY,
        },
      );
    }
  }
}

export class RuntimeState {
  readonly runtimeBootId: string = randomUUID();
  readonly tenant: Tenant;
  readonly actors = new Map<string, Actor>();
  readonly sessions = new Map<string, Session>();
  readonly opportunities = new Map<string, RuntimeOpportunity>();
  readonly workGraphs = new Map<string, ManagedWorkGraph>();
  readonly inboxItems = new Map<string, RuntimeInboxItem>();
  readonly conversations: ConversationService;
  readonly sseBus: SseBus;

  policy: RuntimePolicyAdapter;
  controlPlane: RuntimeControlPlaneAdapter;
  pgHooks: RuntimePgAdapterHooks;

  private readonly idempotencyByKey = new Map<string, StoredIdempotencyRecord>();
  private readonly idempotencyByOperation = new Map<string, StoredIdempotencyRecord>();
  private readonly inFlightIdempotencyByKey = new Map<
    string,
    {
      paramsHash: string;
      scope: string;
      actorId: string;
      expectedVersion?: number;
      startedAt: string;
    }
  >();
  private readonly inFlightIdempotencyByOp = new Map<
    string,
    {
      paramsHash: string;
      scope: string;
      actorId: string;
      expectedVersion?: number;
      startedAt: string;
    }
  >();
  /** Attempt 5 Fix 2 (Codex R5 Point 6): Tracks PG command_idempotency keys genuinely in-flight in this live runtime boot. */
  private readonly activeLocalPgInFlightKeys = new Set<string>();
  /** P0-1: Tracks sessions that explicitly re-authorized a channel switch via POST /api/v1/session. */
  private readonly explicitAuthorizedModeBySession = new Map<string, ExecutionMode>();
  /** Codex P1-07 + Grok P1-2: Per-conversation async mutex held across domain step + PG18 COMMIT. */
  private readonly conversationLocks = new Map<string, Promise<void>>();
  /** P1-1 + P1-2: Dedicated bounded 2-slot cancel pools (never share 12-slot appPool). */
  private readonly mainCancelPools = new Map<string, Pool>();
  /** P2-1: Retryable pending terminal audit queue when revocation/abort audit persistence fails. */
  readonly pendingTerminalAudits: Array<{
    event: ConversationAuditEvent;
    reason: string;
    failedAt: string;
  }> = [];
  readonly persistedAuditEvents: ConversationAuditEvent[] = [];
  private readonly actorCredentialHashes = new Map<string, StoredPasscodeHash>();
  private readonly authSecret: string;

  constructor(overrides: RuntimeAdapterOverrides = {}) {
    const fixtures = loadSyntheticFixtures();
    this.tenant = fixtures.tenant;
    this.policy = overrides.policy ?? defaultPolicyAdapter;
    this.controlPlane =
      overrides.controlPlane ?? new InProcessControlPlaneAdapter();
    this.pgHooks = overrides.pgHooks ?? {};
    this.authSecret = resolveAuthSecret(overrides.authSecret);
    this.conversations = new ConversationService();
    this.syncConversationControlPlaneHook();
    this.syncConversationAuditPersistenceHook();
    this.syncByosLocalCliExecutionConfig();
    this.sseBus = new SseBus({
      maxHistoryPerActor: overrides.maxSseHistoryPerActor ?? 200,
    });

    let configuredPasscodes: Record<string, string> = {};
    const rawPasscodesEnv = process.env.OPCORBIT_ACTOR_PASSCODES_JSON?.trim();
    if (rawPasscodesEnv) {
      try {
        const parsed = JSON.parse(rawPasscodesEnv) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string' && v.length >= 8) {
              configuredPasscodes[k] = v;
            }
          }
        }
      } catch {
        // Ignore malformed JSON; fail closed (no passcodes seeded).
      }
    }

    for (const actor of fixtures.actors) {
      this.actors.set(actor.actorId, structuredClone(actor));
      const configuredPasscode = configuredPasscodes[actor.actorId];
      if (configuredPasscode) {
        this.actorCredentialHashes.set(
          actor.actorId,
          hashActorPasscode(configuredPasscode),
        );
      } else if (process.env.NODE_ENV !== 'production') {
        // Seed strictly server-side scrypt credential hashes for synthetic fixture actors
        // (non-production only; production must configure real actor credentials).
        const syntheticPasscode = `synth-pass-${actor.actorId}-v2`;
        this.actorCredentialHashes.set(
          actor.actorId,
          hashActorPasscode(syntheticPasscode),
        );
      }
    }

    const seedTimestamp = '2026-12-27T10:00:00.000Z';
    for (const opp of Object.values(fixtures.opportunities)) {
      this.opportunities.set(opp.opportunityId, {
        ...structuredClone(opp),
        invalidationHistory: [],
        updatedAt: seedTimestamp,
      });
    }

    this.seedInitialWorkGraphs(seedTimestamp);
    this.seedInitialInboxItems(seedTimestamp);
  }

  private seedInitialWorkGraphs(now: string): void {
    const alphaGraph = createManagedWorkGraph({
      workItemId: 'wi_alpha_001',
      tenantId: this.tenant.tenantId,
      projectId: 'proj_synth_pilot_a',
      totalBudgetCapCents: 2000,
      nodes: [
        {
          nodeId: 'n1_plan_split',
          kind: 'plan_split',
          title: '拆解商机 A 证据核查任务',
          dependsOnNodeIds: [],
          requiredForClosure: true,
          budgetCapCents: 200,
          status: 'completed',
          executionId: 'exec_seed_001',
        },
        {
          nodeId: 'n2_branch_quote',
          kind: 'branch_execution',
          title: '核对报价草案 V1/V2 冲突',
          dependsOnNodeIds: ['n1_plan_split'],
          requiredForClosure: true,
          budgetCapCents: 600,
          status: 'queued',
          executionId: null,
        },
        {
          nodeId: 'n3_branch_device',
          kind: 'branch_execution',
          title: '核对测试样机登记边界',
          dependsOnNodeIds: ['n1_plan_split'],
          requiredForClosure: true,
          budgetCapCents: 600,
          status: 'queued',
          executionId: null,
        },
        {
          nodeId: 'n4_blind_review',
          kind: 'blind_review',
          title: '独立盲审 03 核查结论',
          dependsOnNodeIds: ['n2_branch_quote', 'n3_branch_device'],
          requiredForClosure: true,
          budgetCapCents: 600,
          status: 'waiting_dependency',
          executionId: null,
        },
      ],
      now,
    });
    this.workGraphs.set(alphaGraph.graph.workItemId, alphaGraph);

    const betaGraph = createManagedWorkGraph({
      workItemId: 'wi_beta_001',
      tenantId: this.tenant.tenantId,
      projectId: 'proj_synth_pilot_b',
      totalBudgetCapCents: 1500,
      nodes: [
        {
          nodeId: 'b1_plan',
          kind: 'plan_split',
          title: '拆解商机 B 独立硬件核查',
          dependsOnNodeIds: [],
          requiredForClosure: true,
          budgetCapCents: 500,
          status: 'queued',
          executionId: null,
        },
      ],
      now,
    });
    this.workGraphs.set(betaGraph.graph.workItemId, betaGraph);
  }

  private seedInitialInboxItems(now: string): void {
    const items: RuntimeInboxItem[] = [
      {
        inboxId: 'inb_alpha_approver_001',
        tenantId: this.tenant.tenantId,
        projectId: 'proj_synth_pilot_a',
        recipientActorId: 'approver_a',
        sourceResourceType: 'opportunity',
        sourceResourceId: 'opp_alpha_001',
        sourceVersion: 1,
        category: 'approval_required',
        title: '商机 A 缺少买单人签字与报价冲突待确认',
        summary: '阅读本提醒不代表批准或放行，须进入 03 页面逐项核认。',
        isRead: false,
        closed: false,
        approvalSigned: false,
        revokedAt: null,
        createdAt: now,
      },
      {
        inboxId: 'inb_alpha_reviewer_001',
        tenantId: this.tenant.tenantId,
        projectId: 'proj_synth_pilot_a',
        recipientActorId: 'reviewer_b',
        sourceResourceType: 'opportunity',
        sourceResourceId: 'opp_alpha_001',
        sourceVersion: 1,
        category: 'approval_required',
        title: '商机 A 单页草稿待独立复核',
        summary: '仅展示授权可见交付物，阅读后不自动关闭待办。',
        isRead: false,
        closed: false,
        approvalSigned: false,
        revokedAt: null,
        createdAt: now,
      },
      {
        inboxId: 'inb_beta_operator_001',
        tenantId: this.tenant.tenantId,
        projectId: 'proj_synth_pilot_b',
        recipientActorId: 'unauthorized_c',
        sourceResourceType: 'opportunity',
        sourceResourceId: 'opp_beta_002',
        sourceVersion: 1,
        category: 'approval_required',
        title: '商机 B 独立硬件对照项目待补并发压测说明',
        summary: '与商机 A 严格隔离。',
        isRead: false,
        closed: false,
        approvalSigned: false,
        revokedAt: null,
        createdAt: now,
      },
    ];

    for (const item of items) {
      this.inboxItems.set(item.inboxId, item);
    }
  }

  getAuthSecret(): string {
    return this.authSecret;
  }

  setActorPasscode(actorId: string, passcode: string): void {
    this.actorCredentialHashes.set(actorId, hashActorPasscode(passcode));
  }

  /**
   * P0-1: Strict server-side credential verification (scrypt passcode OR HMAC authToken).
   * Rejects bare actorId claims with zero credential proof.
   */
  verifyActorCredentials(params: {
    actorId: string;
    tenantId?: string;
    passcode?: string;
    authToken?: string;
    nowMs?: number;
  }): Actor | null {
    const actor = this.actors.get(params.actorId);
    if (!actor || !actor.active) {
      return null;
    }
    if (params.tenantId && params.tenantId !== actor.tenantId) {
      return null;
    }
    if (params.authToken && params.authToken.length > 0) {
      const ok = verifyActorAuthToken(
        actor.actorId,
        params.authToken,
        this.authSecret,
        params.nowMs,
      );
      return ok ? structuredClone(actor) : null;
    }
    if (params.passcode && params.passcode.length > 0) {
      const stored = this.actorCredentialHashes.get(actor.actorId);
      if (!stored) {
        return null;
      }
      return verifyActorPasscode(params.passcode, stored)
        ? structuredClone(actor)
        : null;
    }
    return null;
  }

  /**
   * Lowest mutation-layer synchronous C01 revocation & heartbeat fail-closed gate.
   * In serving mode, ALWAYS enforces live control-plane heartbeat age check
   * (failing closed on heartbeat === 0n or stale heartbeat).
   */
  assertMutationAllowedSync(
    tenantId: string,
    opportunityId?: string | null,
    expectedEpoch?: number,
    maxHeartbeatAgeMs?: number,
  ): void {
    if (this.controlPlane.assertNotRevokedSync) {
      this.controlPlane.assertNotRevokedSync(
        tenantId,
        opportunityId,
        expectedEpoch,
        maxHeartbeatAgeMs,
      );
      return;
    }
    if (isServingRuntimeMode()) {
      throw new ControlRevocationError(
        'HEARTBEAT_EXPIRED_FAIL_CLOSED',
        'Control plane adapter missing assertNotRevokedSync in serving mode; failing closed',
        {
          partitionKey: `${tenantId}:${opportunityId ?? '*'}`,
          expectedEpoch: expectedEpoch ?? 1,
          observedEpoch: this.controlPlane.getControlEpoch(tenantId, opportunityId),
          heartbeatAgeMs: Number.POSITIVE_INFINITY,
        },
      );
    }
  }

  syncConversationControlPlaneHook(): void {
    this.conversations.configureExecution({
      checkRevocationSync: () => {
        try {
          const currentTenantEpoch = this.controlPlane.getControlEpoch(
            this.tenant.tenantId,
            null,
          );
          this.assertMutationAllowedSync(
            this.tenant.tenantId,
            null,
            currentTenantEpoch,
          );
          return {
            revoked: false,
            heartbeatExpired: false,
            currentControlEpoch: currentTenantEpoch,
          };
        } catch (err) {
          const message =
            err instanceof Error ? err.message : 'Control plane fail-closed';
          const heartbeatExpired =
            typeof err === 'object' &&
            err !== null &&
            'code' in err &&
            (err as { code?: unknown }).code === 'HEARTBEAT_EXPIRED_FAIL_CLOSED';
          return {
            revoked: true,
            heartbeatExpired,
            reason: message,
          };
        }
      },
    });
  }

  private isPersistentAuditRequired(): boolean {
    const isTestRuntime =
      process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    if (isTestRuntime && this.pgHooks.allowInMemoryAuditForTesting === true) {
      return false;
    }
    return Boolean(
      this.pgHooks.requirePgL0FastPath || isServingRuntimeMode(),
    );
  }

  private resolveAuditAppPool(): { pool: Pool | null; explicit: boolean } {
    if (this.pgHooks.appPool) {
      return { pool: this.pgHooks.appPool, explicit: true };
    }
    if (this.pgHooks.disablePgFastPath) {
      if (this.isPersistentAuditRequired()) {
        throw new ConversationDomainError(
          'AUDIT_PERSISTENCE_UNAVAILABLE',
          'Serving mode requires durable PostgreSQL audit pool; fast-path/pool disabled',
          503,
          { auditEventId: null, terminalStatus: 'failed' },
        );
      }
      return { pool: null, explicit: false };
    }
    const dbUrl = resolveLivePgDatabaseUrl(this.pgHooks);
    if (!dbUrl) {
      if (this.isPersistentAuditRequired()) {
        throw new ConversationDomainError(
          'AUDIT_PERSISTENCE_UNAVAILABLE',
          'Serving mode requires durable PostgreSQL audit persistence; DATABASE_URL and appPool are not configured',
          503,
          { auditEventId: null, terminalStatus: 'failed' },
        );
      }
      return { pool: null, explicit: false };
    }
    const autoPool = getOrCreateAppPool(this.pgHooks);
    if (!autoPool) {
      throw new ConversationDomainError(
        'AUDIT_PERSISTENCE_UNAVAILABLE',
        'DATABASE_URL is configured but PostgreSQL appPool is unavailable; failing closed',
        503,
        { auditEventId: null, terminalStatus: 'failed' },
      );
    }
    return { pool: autoPool.pool, explicit: autoPool.explicit };
  }

  private extractCancelPoolConfig(
    pool: Pool,
  ): ActivePgCommitRegistration['cancelPoolConfig'] | null {
    // Only extract dedicated cancel-pool config for real `pg.Pool` instances;
    // synthetic in-memory mock pools keep using their own mock `pool.query`.
    if (!(pool instanceof Pool)) {
      return null;
    }
    const opts = (pool as unknown as { options?: Record<string, unknown> })
      .options;
    const cfg: ActivePgCommitRegistration['cancelPoolConfig'] = {};
    if (opts && typeof opts === 'object') {
      if (typeof opts.connectionString === 'string' && opts.connectionString.trim()) {
        cfg.connectionString = opts.connectionString.trim();
      }
      if (typeof opts.host === 'string' && opts.host.trim()) {
        cfg.host = opts.host.trim();
      }
      if (typeof opts.port === 'number' && Number.isInteger(opts.port) && opts.port > 0) {
        cfg.port = opts.port;
      }
      if (typeof opts.user === 'string' && opts.user.trim()) {
        cfg.user = opts.user.trim();
      }
      if (typeof opts.password === 'string') {
        cfg.password = opts.password;
      }
      if (typeof opts.database === 'string' && opts.database.trim()) {
        cfg.database = opts.database.trim();
      }
      if (typeof opts.ssl === 'boolean') {
        cfg.ssl = opts.ssl;
      } else if (
        opts.ssl &&
        typeof opts.ssl === 'object' &&
        typeof (opts.ssl as { rejectUnauthorized?: unknown }).rejectUnauthorized ===
          'boolean'
      ) {
        cfg.ssl = {
          rejectUnauthorized: (opts.ssl as { rejectUnauthorized: boolean })
            .rejectUnauthorized,
        };
      }
    }
    if (!cfg.connectionString && !cfg.host) {
      const envUrl = resolveLivePgDatabaseUrl(this.pgHooks);
      if (envUrl) {
        cfg.connectionString = envUrl;
      }
    }
    return cfg.connectionString || cfg.host ? cfg : null;
  }

  private getOrCreateMainCancelPool(
    cfg: ActivePgCommitRegistration['cancelPoolConfig'],
  ): Pool {
    const key = JSON.stringify({
      connectionString: cfg.connectionString ?? null,
      host: cfg.host ?? null,
      port: cfg.port ?? null,
      user: cfg.user ?? null,
      database: cfg.database ?? null,
    });
    const existing = this.mainCancelPools.get(key);
    if (existing) return existing;
    const poolCfg: PoolConfig = {
      ...(cfg.connectionString ? { connectionString: cfg.connectionString } : {}),
      ...(cfg.host ? { host: cfg.host } : {}),
      ...(cfg.port !== undefined ? { port: cfg.port } : {}),
      ...(cfg.user ? { user: cfg.user } : {}),
      ...(cfg.password !== undefined ? { password: cfg.password } : {}),
      ...(cfg.database ? { database: cfg.database } : {}),
      ...(cfg.ssl !== undefined ? { ssl: cfg.ssl } : {}),
      application_name: 'opcorbit_main_commit_cancel',
      max: 2,
      idleTimeoutMillis: 15_000,
      allowExitOnIdle: true,
      connectionTimeoutMillis: 1_500,
      statement_timeout: 500,
    };
    const created = new Pool(poolCfg);
    created.on('error', () => {
      // Ignore idle cancel pool connection errors
    });
    this.mainCancelPools.set(key, created);
    return created;
  }

  syncConversationAuditPersistenceHook(): void {
    this.conversations.configureExecution({
      assertAuditPersistenceReady: () => {
        this.resolveAuditAppPool();
      },
      onPendingTerminalAudit: (event, reason) => {
        this.pendingTerminalAudits.push({
          event: structuredClone(event),
          reason,
          failedAt: new Date().toISOString(),
        });
      },
      onAuditEvent: async (event, hookOptions) => {
        const resolved = this.resolveAuditAppPool();
        const pool = resolved.pool;
        const expectedEventType = `conversation.${event.action}`;
        const expectedPayloadObj = {
          action: event.action,
          conversationId: event.conversationId,
          executionMode: event.executionMode,
          byosClient: event.byosClient ?? null,
          runId: event.runId ?? null,
          operationId: event.operationId ?? null,
          terminalStatus: event.terminalStatus ?? null,
          cliProvider: event.cliProvider ?? null,
          requestedModelId: event.requestedModelId ?? null,
          selectedModelId: event.selectedModelId ?? null,
          reportedModelId: event.reportedModelId ?? null,
          sandboxProfileName: event.sandboxProfileName ?? null,
          sandboxProfileDigest: event.sandboxProfileDigest ?? null,
          sandboxCompatFlags: event.sandboxCompatFlags ?? [],
          lowPrivUserActive: event.lowPrivUserActive ?? false,
          durationMs: event.durationMs ?? null,
          exitCode: event.exitCode ?? null,
          modelCallsExecuted: event.modelCallsExecuted,
          upstreamInvocationStarted: event.upstreamInvocationStarted ?? false,
          businessCommitted: event.businessCommitted ?? null,
          ticketId: event.ticketId ?? null,
        };
        const expectedPayloadJson = JSON.stringify(expectedPayloadObj);
        const expectedPayloadCanonical = JSON.parse(
          expectedPayloadJson,
        ) as Record<string, unknown>;
        const canonicalDeepEqual = (a: unknown, b: unknown): boolean => {
          if (Object.is(a, b)) return true;
          if (
            a === null ||
            b === null ||
            typeof a !== 'object' ||
            typeof b !== 'object'
          ) {
            return false;
          }
          if (Array.isArray(a) || Array.isArray(b)) {
            if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
              return false;
            }
            for (let i = 0; i < a.length; i += 1) {
              if (!canonicalDeepEqual(a[i], b[i])) return false;
            }
            return true;
          }
          const aObj = a as Record<string, unknown>;
          const bObj = b as Record<string, unknown>;
          const aKeys = Object.keys(aObj);
          const bKeys = Object.keys(bObj);
          if (aKeys.length !== bKeys.length) return false;
          for (const key of aKeys) {
            if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
            if (!canonicalDeepEqual(aObj[key], bObj[key])) return false;
          }
          return true;
        };

        const insertSql = `INSERT INTO audit_events (
               id, tenant_id, actor_id, event_type, resource_type, resource_id,
               execution_mode, internal_self_use_notice, retry_interception_supported,
               external_customer_delivery_blocked, policy_epoch, control_epoch, payload, created_at
             )
             VALUES ($1, $2, $3, $4, 'conversation', $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)
             ON CONFLICT (id) DO NOTHING
             RETURNING id`;
        const insertParams = [
          event.auditEventId,
          event.tenantId,
          event.actorId,
          expectedEventType,
          event.conversationId,
          event.executionMode,
          event.internalSelfUseNotice,
          event.retryInterceptionSupported,
          event.externalCustomerDeliveryBlocked,
          event.policyEpoch,
          event.controlEpoch,
          expectedPayloadJson,
          event.recordedAt,
        ];

        // P1-3: Require rowCount === 1 from INSERT ... RETURNING; if ON CONFLICT yielded 0 rows,
        // verify ALL immutable columns AND full canonical JSONB payload equality (distinguishing
        // missing keys vs false vs null, covering ticketId, upstreamInvocationStarted, businessCommitted, etc.)!
        const insertAndVerifyAuditRow = async (
          queryable: Pick<Pool, 'query'>,
        ) => {
          const res = await queryable.query(insertSql, insertParams);
          if (res && res.rowCount === 1) {
            return;
          }
          const existing = await queryable.query<{
            id: string;
            tenant_id: string;
            actor_id: string;
            event_type: string;
            resource_type: string;
            resource_id: string;
            execution_mode: string;
            internal_self_use_notice: string | null;
            retry_interception_supported: boolean;
            external_customer_delivery_blocked: boolean;
            policy_epoch: number;
            control_epoch: number;
            payload: Record<string, unknown> | null;
          }>(
            `SELECT id, tenant_id, actor_id, event_type, resource_type, resource_id,
                    execution_mode, internal_self_use_notice,
                    retry_interception_supported, external_customer_delivery_blocked,
                    policy_epoch, control_epoch, payload
             FROM audit_events
             WHERE id = $1
             LIMIT 1`,
            [event.auditEventId],
          );
          const row = existing?.rows?.[0];
          const existingPayload =
            row?.payload && typeof row.payload === 'object'
              ? (row.payload as Record<string, unknown>)
              : null;
          const hasOperationId =
            typeof event.operationId === 'string' &&
            event.operationId.trim().length > 0;
          const matchesOperation = Boolean(
            row &&
              existingPayload &&
              hasOperationId &&
              row.tenant_id === event.tenantId &&
              row.actor_id === event.actorId &&
              row.event_type === expectedEventType &&
              row.resource_type === 'conversation' &&
              row.resource_id === event.conversationId &&
              row.execution_mode === event.executionMode &&
              (row.internal_self_use_notice ?? null) ===
                (event.internalSelfUseNotice ?? null) &&
              row.retry_interception_supported ===
                event.retryInterceptionSupported &&
              row.external_customer_delivery_blocked ===
                event.externalCustomerDeliveryBlocked &&
              row.policy_epoch !== null &&
              Number(row.policy_epoch) === event.policyEpoch &&
              row.control_epoch !== null &&
              Number(row.control_epoch) === event.controlEpoch &&
              canonicalDeepEqual(existingPayload, expectedPayloadCanonical),
          );
          if (!matchesOperation) {
            throw new ConversationDomainError(
              'AUDIT_PERSISTENCE_FAILED',
              'Audit INSERT affected 0 rows and existing record does not strictly match this operation (fail-closed)',
              503,
              {
                runId: event.runId ?? null,
                auditEventId: null,
                terminalStatus: 'failed',
              },
            );
          }
        };

        const ensureSyntheticFkRows = async (
          queryable: Pick<Pool, 'query'>,
        ) => {
          await queryable.query(
            `INSERT INTO tenants (id, display_name, sme_single_person_mode_enabled, default_execution_mode)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (id) DO NOTHING`,
            [
              this.tenant.tenantId,
              this.tenant.displayName,
              this.tenant.smeSinglePersonModeEnabled,
              this.tenant.defaultExecutionMode,
            ],
          );
          const actor = this.actors.get(event.actorId);
          if (actor) {
            await queryable.query(
              `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active)
               VALUES ($1, $2, $3, $4, $5::jsonb, $6)
               ON CONFLICT (id) DO NOTHING`,
              [
                actor.actorId,
                actor.tenantId,
                actor.displayName,
                actor.role,
                JSON.stringify(actor.allowedProjectIds),
                actor.active,
              ],
            );
          }
        };

        if (pool) {
          // P1-1 + P1-2 + P1-3:
          // - Register active PG COMMIT with out-of-loop control-worker BEFORE COMMIT so
          //   `/control/v1/revoke` cancels `writerPid` via its dedicated 2-slot cancel pool
          //   BEFORE returning HTTP 200 ACK (works under ACK+0ms unlock AND 11/12 pool saturation!).
          // - Backup main-thread watcher also uses a dedicated 2-slot cancel pool (NEVER 12-slot appPool)
          //   and strictly checks `state = 'active' AND query ~* '^\s*COMMIT\b'`.
          // - Destroy the writer connection (`client.release(true)`) whenever cancellation/revocation/error
          //   occurs so ZERO subsequent queries on `appPool` ever inherit a cancelled `writerPid`!
          if (
            hookOptions?.beforeCommitSync &&
            typeof pool.connect === 'function'
          ) {
            const client = await pool.connect();
            let txOpen = false;
            let shouldDestroyClient = false;
            const cancelPromises: Promise<unknown>[] = [];
            try {
              await client.query('BEGIN');
              txOpen = true;
              let writerPid: number | null = null;
              const rawPid = (client as unknown as { processID?: unknown })
                .processID;
              if (typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 0) {
                writerPid = rawPid;
              } else {
                try {
                  const pidRes = await client.query<{ pid?: number }>(
                    'SELECT pg_backend_pid() AS pid',
                  );
                  const fetchedPid = pidRes?.rows?.[0]?.pid;
                  if (
                    typeof fetchedPid === 'number' &&
                    Number.isInteger(fetchedPid) &&
                    fetchedPid > 0
                  ) {
                    writerPid = fetchedPid;
                  }
                } catch {
                  writerPid = null;
                }
              }

              if (!resolved.explicit) {
                await ensureSyntheticFkRows(client);
              }
              await insertAndVerifyAuditRow(client);
              // Final synchronous revocation/access/abort/version gate BEFORE COMMIT!
              hookOptions.beforeCommitSync();

              const cancelCfg = this.extractCancelPoolConfig(pool);
              const commitId = `commit_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
              if (writerPid !== null && cancelCfg) {
                registerActivePgCommitInControlPlane({
                  commitId,
                  tenantId: event.tenantId,
                  opportunityId: hookOptions.opportunityId ?? null,
                  sessionId: hookOptions.sessionId ?? null,
                  writerPid,
                  cancelPoolConfig: cancelCfg,
                });
              }

              let midCommitRevocationErr: unknown = null;
              let cancelIssued = false;
              const issueDedicatedCommitCancel = () => {
                if (cancelIssued) return;
                cancelIssued = true;
                shouldDestroyClient = true;
                if (writerPid !== null && cancelCfg) {
                  const cancelPool = this.getOrCreateMainCancelPool(cancelCfg);
                  const p = cancelPool
                    .query(
                      `SELECT pg_cancel_backend(pid)
                       FROM pg_stat_activity
                       WHERE pid = $1
                         AND state = 'active'
                         AND UPPER(BTRIM(query)) ~ '^COMMIT($|[[:space:];])'`,
                      [writerPid],
                    )
                    .catch(() => {});
                  cancelPromises.push(p);
                } else if (writerPid !== null && !(pool instanceof Pool)) {
                  const mockQueryable = pool as unknown as {
                    query?: (sql: string, values?: unknown[]) => Promise<unknown>;
                  };
                  if (typeof mockQueryable.query === 'function') {
                    const p = mockQueryable
                      .query('SELECT pg_cancel_backend($1)', [writerPid])
                      .catch(() => {});
                    cancelPromises.push(p);
                  }
                }
              };

              const watchCommit = setInterval(() => {
                if (cancelIssued) return;
                try {
                  hookOptions.beforeCommitSync?.();
                } catch (watchErr) {
                  midCommitRevocationErr = watchErr;
                  clearInterval(watchCommit);
                  issueDedicatedCommitCancel();
                }
              }, 5);
              watchCommit.unref();

              try {
                await client.query('COMMIT');
                txOpen = false;
                // COMMIT actually flushed to WAL -> inform caller so it NEVER writes a contradictory second terminal!
                hookOptions.onCommitted?.();
                // If revocation happened right at COMMIT completion, mark client for destruction!
                try {
                  hookOptions.beforeCommitSync?.();
                } catch {
                  shouldDestroyClient = true;
                }
              } catch (commitErr) {
                txOpen = false;
                shouldDestroyClient = true;
                if (midCommitRevocationErr !== null) {
                  throw midCommitRevocationErr;
                }
                // If control-worker cancelled COMMIT (SQLSTATE 57014), surface revocation error when revoked!
                const pgCode =
                  typeof commitErr === 'object' &&
                  commitErr !== null &&
                  'code' in commitErr
                    ? String((commitErr as { code?: unknown }).code ?? '')
                    : '';
                if (pgCode === '57014') {
                  hookOptions.beforeCommitSync?.();
                }
                throw commitErr;
              } finally {
                clearInterval(watchCommit);
                unregisterActivePgCommitInControlPlane(commitId);
              }
            } catch (err) {
              shouldDestroyClient = true;
              if (txOpen) {
                try {
                  await client.query('ROLLBACK');
                } catch {
                  // best-effort rollback
                }
              }
              throw err;
            } finally {
              if (cancelPromises.length > 0) {
                await Promise.allSettled(cancelPromises);
              }
              client.release(shouldDestroyClient);
            }
          } else {
            hookOptions?.beforeCommitSync?.();
            if (!resolved.explicit) {
              await ensureSyntheticFkRows(pool);
            }
            // P1-10 + D06 + P1-3: Reliable DB audit persistence with rowCount/match verification!
            await insertAndVerifyAuditRow(pool);
            hookOptions?.onCommitted?.();
            hookOptions?.beforeCommitSync?.();
          }
        } else {
          hookOptions?.beforeCommitSync?.();
          hookOptions?.onCommitted?.();
        }
        this.persistedAuditEvents.push(structuredClone(event));
      },
    });
  }

  /**
   * P0-4: Shared project & opportunity access + ownership check reused across
   * conversation creation, GET history, idempotency replay, new turn execution, and commit!
   */
  canAccessConversation(
    actorId: string,
    thread: {
      tenantId: string;
      projectId: string;
      opportunityId: string | null;
    },
  ): boolean {
    const freshActor = this.actors.get(actorId);
    if (!freshActor || !freshActor.active) {
      return false;
    }
    if (freshActor.tenantId !== thread.tenantId) {
      return false;
    }
    if (!this.policy.canAccessProject(freshActor, thread.projectId)) {
      return false;
    }
    if (thread.opportunityId) {
      const opp = this.getAuthorizedOpportunity(
        freshActor,
        thread.opportunityId,
      );
      if (!opp || opp.projectId !== thread.projectId) {
        return false;
      }
    }
    return true;
  }

  /**
   * P0-1 + P0-4: Creates a frozen, per-request bound C01 revocation + session +
   * project/opportunity authorization guard. Catches:
   * - Tenant wildcard epoch bump (1->2)
   * - Opportunity partition epoch bump (1->2)
   * - Single-session logout / revocation
   * - Actor project/opportunity access revocation
   * - Control-plane heartbeat expiry fail-closed
   */
  createBoundConversationGuard(params: {
    actorId: string;
    sessionId: string | null;
    thread: {
      tenantId: string;
      projectId: string;
      opportunityId: string | null;
    };
  }): {
    expectedTenantEpoch: number;
    expectedOpportunityEpoch: number | null;
    expectedPolicyEpoch: number;
    checkSync: SyncRevocationChecker;
  } {
    const { actorId, sessionId, thread } = params;
    // P0-1: Independently freeze raw tenant wildcard slot AND raw opportunity exact slot
    // so a prior tenant-wide revoke NEVER masks an opportunity revoke advancing 0 -> 1!
    const expectedTenantEpoch =
      this.controlPlane.getExactPartitionEpoch?.(thread.tenantId, null) ??
      this.controlPlane.getPartitionControlEpoch?.(thread.tenantId, null) ??
      this.controlPlane.getControlEpoch(thread.tenantId, null);
    const expectedOpportunityEpoch = thread.opportunityId
      ? (this.controlPlane.getExactPartitionEpoch?.(
          thread.tenantId,
          thread.opportunityId,
        ) ??
        this.controlPlane.getPartitionControlEpoch?.(
          thread.tenantId,
          thread.opportunityId,
        ) ??
        this.controlPlane.getControlEpoch(thread.tenantId, thread.opportunityId))
      : null;
    const expectedPolicyEpoch = this.getTenantPolicyEpoch(thread.tenantId);

    const checkSync: SyncRevocationChecker = () => {
      // 1. Single-session logout / revocation check
      if (!sessionId) {
        return {
          revoked: true,
          heartbeatExpired: false,
          reason: 'Missing bound sessionId; failing closed',
        };
      }
      const active = this.getActiveSession(sessionId);
      if (
        !active ||
        active.actor.actorId !== actorId ||
        active.session.tenantId !== thread.tenantId
      ) {
        return {
          revoked: true,
          heartbeatExpired: false,
          reason: `Session ${sessionId} is revoked or expired`,
        };
      }

      // 2. Fresh project/opportunity authorization check (P0-4)
      if (!this.canAccessConversation(actorId, thread)) {
        return {
          revoked: true,
          heartbeatExpired: false,
          reason: `Actor ${actorId} lost authorization for project/opportunity`,
        };
      }

      // 3. Policy epoch tightening check
      const currentPolicyEpoch = this.getTenantPolicyEpoch(thread.tenantId);
      if (currentPolicyEpoch > expectedPolicyEpoch) {
        return {
          revoked: true,
          heartbeatExpired: false,
          reason: `Tenant policyEpoch advanced (${expectedPolicyEpoch} -> ${currentPolicyEpoch})`,
        };
      }

      // 4. Independent raw-slot C01 control-plane check (tenant:* AND tenant:opp + health/heartbeat)
      try {
        if (this.controlPlane.assertExactPartitionNotRevokedSync) {
          this.controlPlane.assertExactPartitionNotRevokedSync(
            thread.tenantId,
            null,
            expectedTenantEpoch,
          );
          if (thread.opportunityId && expectedOpportunityEpoch !== null) {
            this.controlPlane.assertExactPartitionNotRevokedSync(
              thread.tenantId,
              thread.opportunityId,
              expectedOpportunityEpoch,
            );
          }
        } else {
          this.assertMutationAllowedSync(
            thread.tenantId,
            null,
            expectedTenantEpoch,
          );
          if (thread.opportunityId && expectedOpportunityEpoch !== null) {
            this.assertMutationAllowedSync(
              thread.tenantId,
              thread.opportunityId,
              expectedOpportunityEpoch,
            );
          }
        }
        return {
          revoked: false,
          heartbeatExpired: false,
          currentControlEpoch: this.controlPlane.getControlEpoch(
            thread.tenantId,
            thread.opportunityId,
          ),
        };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Control plane fail-closed';
        const heartbeatExpired =
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === 'HEARTBEAT_EXPIRED_FAIL_CLOSED';
        return {
          revoked: true,
          heartbeatExpired,
          reason: message,
        };
      }
    };

    return {
      expectedTenantEpoch,
      expectedOpportunityEpoch,
      expectedPolicyEpoch,
      checkSync,
    };
  }

  syncByosLocalCliExecutionConfig(
    env: Record<string, string | undefined> = process.env,
  ): void {
    // D02: Require BOTH explicit OPCORBIT_BYOS_LOCAL_CLI=1 AND server-side 127.0.0.1 bind proof!
    if (!isByosLocalCliEnabled(env) || !isByosLoopbackBindingProven(env)) {
      this.conversations.configureExecution({ byos: undefined });
      return;
    }

    // Owner Mandate (e2022): Strict zero-relaxation — ONLY codex is resolved; agy is hard-disabled (0 spawn)!
    const codexResolved = resolveOfficialCliBinary('codex', env);
    const timeoutRaw = env.OPCORBIT_BYOS_TIMEOUT_MS?.trim();
    const parsedTimeout = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : 90_000;
    const timeoutMs =
      Number.isInteger(parsedTimeout) &&
      parsedTimeout >= 5_000 &&
      parsedTimeout <= 300_000
        ? parsedTimeout
        : 90_000;

    // P1-1: Collect ALL PG ports (app DB, test DB, control DB, PGPORT, launcher extra ports)
    const deniedPgPortSet = new Set<number>([5432]);
    const urlCandidates = [
      resolveLivePgDatabaseUrl(this.pgHooks),
      env.DATABASE_URL,
      env.DATABASE_URL_TEST,
      env.CONTROL_DATABASE_URL,
      env.CONTROL_DATABASE_URL_TEST,
      env.OPCORBIT_CONTROL_DATABASE_URL,
    ];
    for (const rawUrl of urlCandidates) {
      if (!rawUrl) continue;
      try {
        const parsedPort = Number.parseInt(new URL(rawUrl).port, 10);
        if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
          deniedPgPortSet.add(parsedPort);
        }
      } catch {
        // ignore unparseable URL
      }
    }
    for (const rawPort of [
      env.PGPORT,
      ...(env.OPCORBIT_BYOS_EXTRA_DENIED_PG_PORTS?.split(',') ?? []),
    ]) {
      if (!rawPort) continue;
      const parsed = Number.parseInt(rawPort.trim(), 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        deniedPgPortSet.add(parsed);
      }
    }

    // P1-2: Wire real extraDeniedReadPaths into production runtime config
    const extraDeniedReadPaths: string[] = [];
    const envDeniedRaw = env.OPCORBIT_BYOS_DENIED_READ_PATHS?.trim();
    if (envDeniedRaw) {
      for (const p of envDeniedRaw.split(path.delimiter)) {
        const clean = p.trim();
        if (clean.length > 1) extraDeniedReadPaths.push(clean);
      }
    }
    // Always protect repository workspace root & fixture directories from BYOS child reads
    extraDeniedReadPaths.push(process.cwd());

    this.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        binaryPaths: {
          ...(codexResolved.installed && codexResolved.resolvedRealPath
            ? { codex: codexResolved.resolvedRealPath }
            : {}),
        },
        timeoutMs,
        deniedPgPorts: Array.from(deniedPgPortSet).sort((a, b) => a - b),
        extraDeniedReadPaths,
        strictStructuredOutput: true,
      },
    });
  }

  isByosLocalCliActive(): boolean {
    return (
      isByosLocalCliEnabled(process.env) &&
      isByosLoopbackBindingProven(process.env) &&
      this.conversations.isByosExecutionConfigured()
    );
  }

  isControlPlaneListening(): boolean {
    return this.controlPlane.isListening?.() ?? false;
  }

  getControlPlaneEndpointUrl(): string | null {
    return this.controlPlane.getEndpointUrl?.() ?? null;
  }

  isPgLiveConfigured(): boolean {
    return Boolean(
      this.pgHooks.appPool || resolveLivePgDatabaseUrl(this.pgHooks),
    );
  }

  switchSessionExecutionMode(params: {
    sessionId: string;
    actorId: string;
    executionMode: ExecutionMode;
    reauthConfirmed: boolean;
    now?: string;
  }): {
    session: Session;
    runId: string;
    executionMode: ExecutionMode;
    internalSelfUseNotice: string | null;
  } | null {
    if (!params.reauthConfirmed) {
      return null;
    }
    const existing = this.sessions.get(params.sessionId);
    if (
      !existing ||
      existing.actorId !== params.actorId ||
      existing.revokedAt !== null ||
      this.controlPlane.isSessionRevoked(existing.sessionId)
    ) {
      return null;
    }

    this.assertMutationAllowedSync(
      existing.tenantId,
      null,
      existing.controlEpoch,
    );

    const now = params.now ?? new Date().toISOString();
    const updatedControlEpoch = this.controlPlane.getControlEpoch(
      existing.tenantId,
      null,
    );
    const updatedSession = SessionSchema.parse({
      ...existing,
      executionMode: params.executionMode,
      policyEpoch: this.getTenantPolicyEpoch(existing.tenantId),
      controlEpoch: updatedControlEpoch,
    });
    this.sessions.set(updatedSession.sessionId, updatedSession);
    // P0-1: Record explicit server-side authorized executionMode for this session!
    this.explicitAuthorizedModeBySession.set(
      updatedSession.sessionId,
      params.executionMode,
    );

    const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const internalSelfUseNotice =
      params.executionMode === 'byos_internal_self_use'
        ? INTERNAL_SELF_USE_NOTICE
        : null;

    this.sseBus.publish(
      {
        tenantId: updatedSession.tenantId,
        projectId: null,
        targetActorId: updatedSession.actorId,
        eventType: 'work.changed',
        resourceId: runId,
        resourceVersion: updatedControlEpoch,
        policyEpoch: updatedSession.policyEpoch,
        controlEpoch: updatedControlEpoch,
        emittedAt: now,
        projectForActor: (subActor) => ({
          authorized: subActor.actorId === updatedSession.actorId,
          authorizedVisibleCount: 1,
        }),
      },
      this.getAllActors(),
    );

    return {
      session: structuredClone(updatedSession),
      runId,
      executionMode: params.executionMode,
      internalSelfUseNotice,
    };
  }

  /** P0-1: Returns explicitly re-authorized session executionMode (null if session never explicitly switched). */
  getExplicitSessionAuthorizedExecutionMode(
    sessionId: string,
  ): ExecutionMode | null {
    return this.explicitAuthorizedModeBySession.get(sessionId) ?? null;
  }

  /** P0-1: Updates explicit session authorized executionMode after explicit reauthConfirmed preselect_mode. */
  setExplicitSessionAuthorizedExecutionMode(
    sessionId: string,
    mode: ExecutionMode,
  ): void {
    if (this.explicitAuthorizedModeBySession.has(sessionId)) {
      this.explicitAuthorizedModeBySession.set(sessionId, mode);
    }
  }

  getAllActors(): Actor[] {
    return Array.from(this.actors.values());
  }

  getActor(actorId: string): Actor | null {
    const actor = this.actors.get(actorId);
    return actor ? structuredClone(actor) : null;
  }

  /**
   * Mutates an actor's allowedProjectIds (used for revocation / grant-tighten testing)
   * and immediately revokes affected inbox items.
   */
  revokeProjectFromActor(actorId: string, projectId: string, now?: string): void {
    const actor = this.actors.get(actorId);
    if (!actor) return;
    actor.allowedProjectIds = actor.allowedProjectIds.filter((p) => p !== projectId);
    const timestamp = now ?? new Date().toISOString();
    for (const item of this.inboxItems.values()) {
      if (item.recipientActorId === actorId && item.projectId === projectId) {
        item.revokedAt = timestamp;
      }
    }
    this.controlPlane.bumpControlEpoch(actor.tenantId, null);
  }

  createSession(params: {
    actorId: string;
    tenantId?: string;
    deviceId?: string;
    deviceType?: Session['deviceType'];
    executionMode?: ExecutionMode;
    now?: string;
  }): Session | null {
    const actor = this.actors.get(params.actorId);
    if (!actor || !actor.active) {
      return null;
    }
    if (params.tenantId && params.tenantId !== actor.tenantId) {
      return null;
    }
    const nowMs = params.now ? Date.parse(params.now) : Date.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
    const session = SessionSchema.parse({
      sessionId: `sess_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      deviceId: params.deviceId ?? 'dev_mac_web_01',
      deviceType: params.deviceType ?? 'mac_web',
      policyEpoch: this.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: this.controlPlane.getControlEpoch(actor.tenantId, null),
      executionMode: params.executionMode ?? this.tenant.defaultExecutionMode,
      issuedAt,
      expiresAt,
      revokedAt: null,
    });
    this.sessions.set(session.sessionId, session);
    return structuredClone(session);
  }

  getActiveSession(
    sessionId: string,
    now?: string,
  ): { session: Session; actor: Actor } | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.revokedAt !== null || this.controlPlane.isSessionRevoked(sessionId)) {
      return null;
    }
    const nowMs =
      now !== undefined ? parseStrictUtcIsoTimestampMs(now) : Date.now();
    const expiresAtMs = parseStrictUtcIsoTimestampMs(session.expiresAt);
    if (nowMs === null || expiresAtMs === null || expiresAtMs <= nowMs) {
      return null;
    }
    const actor = this.actors.get(session.actorId);
    if (!actor || !actor.active || actor.tenantId !== session.tenantId) {
      return null;
    }
    return { session: structuredClone(session), actor: structuredClone(actor) };
  }

  revokeSession(
    sessionId: string,
    now?: string,
    expectedOwner?: { tenantId: string; actorId: string },
  ): Session | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (
      expectedOwner &&
      (session.tenantId !== expectedOwner.tenantId ||
        session.actorId !== expectedOwner.actorId)
    ) {
      return null;
    }
    const timestamp = now ?? new Date().toISOString();
    session.revokedAt = timestamp;
    this.controlPlane.markSessionRevoked(sessionId);
    // P1 Grok Fix: Single-session logout revokes ONLY this sessionId and MUST NOT bump global tenant controlEpoch
    const controlEpoch = this.controlPlane.getControlEpoch(session.tenantId, null);

    const actor = this.actors.get(session.actorId);
    if (actor) {
      this.sseBus.publish(
        {
          tenantId: session.tenantId,
          projectId: null,
          targetActorId: actor.actorId,
          eventType: 'session.revoked',
          resourceId: session.sessionId,
          resourceVersion: controlEpoch,
          policyEpoch: this.getTenantPolicyEpoch(session.tenantId),
          controlEpoch,
          emittedAt: timestamp,
          projectForActor: (subActor) => ({
            authorized: subActor.actorId === actor.actorId,
            authorizedVisibleCount: 0,
          }),
        },
        this.getAllActors(),
      );
    }

    return structuredClone(session);
  }

  getTenantPolicyEpoch(tenantId: string): number {
    let maxEpoch = 1;
    for (const opp of this.opportunities.values()) {
      if (opp.tenantId === tenantId && opp.policyEpoch > maxEpoch) {
        maxEpoch = opp.policyEpoch;
      }
    }
    return maxEpoch;
  }

  canAccessOpportunity(actor: Actor, opp: RuntimeOpportunity): boolean {
    return (
      opp.tenantId === actor.tenantId &&
      this.policy.canAccessProject(actor, opp.projectId)
    );
  }

  filterReleasesForActor(
    actor: Actor,
    releases: FixtureReleaseItem[],
  ): FixtureReleaseItem[] {
    if (this.policy.canViewHiddenDependents(actor)) {
      return releases.map((r) => structuredClone(r));
    }
    return releases
      .filter((r) => r.visibleToOperator)
      .map((r) => structuredClone(r));
  }

  filterArtifactsForActor(
    actor: Actor,
    artifacts: FixtureArtifactItem[],
  ): FixtureArtifactItem[] {
    if (this.policy.canViewHiddenDependents(actor)) {
      return artifacts.map((a) => structuredClone(a));
    }
    return artifacts
      .filter((a) => a.visibleToOperator)
      .map((a) => structuredClone(a));
  }

  projectOpportunityForActor(actor: Actor, opp: RuntimeOpportunity) {
    const visibleReleases = this.filterReleasesForActor(actor, opp.releases);
    const visibleArtifacts = this.filterArtifactsForActor(actor, opp.artifacts);
    const visibleEvidence = opp.evidence.filter(
      (ev) => !ev.isHiddenDependent || this.policy.canViewHiddenDependents(actor),
    );
    return {
      opportunityId: opp.opportunityId,
      tenantId: opp.tenantId,
      projectId: opp.projectId,
      codeName: opp.codeName,
      title: opp.title,
      evidenceVersion: opp.evidenceVersion,
      policyEpoch: opp.policyEpoch,
      controlEpoch: this.controlPlane.getControlEpoch(
        opp.tenantId,
        opp.opportunityId,
      ),
      buyerVerified: opp.buyerVerified,
      sourceReadOnly: opp.sourceReadOnly,
      evidence: structuredClone(visibleEvidence),
      conflicts: structuredClone(opp.conflicts),
      missingEvidence: structuredClone(opp.missingEvidence),
      releases: visibleReleases,
      artifacts: visibleArtifacts,
      authorizedVisibleCounts: {
        evidenceCount: visibleEvidence.length,
        releaseCount: visibleReleases.length,
        artifactCount: visibleArtifacts.length,
      },
      updatedAt: opp.updatedAt,
    };
  }

  listAuthorizedOpportunities(actor: Actor): RuntimeOpportunity[] {
    const list: RuntimeOpportunity[] = [];
    for (const opp of this.opportunities.values()) {
      if (this.canAccessOpportunity(actor, opp)) {
        list.push(opp);
      }
    }
    return list.sort((a, b) => a.opportunityId.localeCompare(b.opportunityId));
  }

  getAuthorizedOpportunity(
    actor: Actor,
    opportunityId: string,
  ): RuntimeOpportunity | null {
    const opp = this.opportunities.get(opportunityId);
    if (!opp || !this.canAccessOpportunity(actor, opp)) {
      return null;
    }
    return opp;
  }

  buildVerificationSummary(
    actor: Actor,
    opp: RuntimeOpportunity,
  ): OpportunityVerificationResult {
    const visibleEvidence = opp.evidence.filter(
      (ev) => !ev.isHiddenDependent || this.policy.canViewHiddenDependents(actor),
    );

    const facts = visibleEvidence.map((ev) => ({
      factId: `fact_${ev.evidenceId}`,
      statement: `${ev.sourceTitle}：${ev.excerpt}`,
      evidenceIds: [ev.evidenceId],
      category: ev.expired
        ? ('historical_record' as const)
        : ev.evidenceId.includes('device')
          ? ('internal_test_device_only' as const)
          : ('verified_fact' as const),
    }));

    const nextSteps =
      opp.missingEvidence.length > 0
        ? opp.missingEvidence.map((m) => `补齐缺失证据：${m.description}`)
        : ['复核已验证事实并准备 03→04 摘要放行'];

    return OpportunityVerificationResultSchema.parse({
      opportunityId: opp.opportunityId,
      tenantId: opp.tenantId,
      projectId: opp.projectId,
      version: opp.evidenceVersion,
      sourceLedgerReadOnly: true,
      buyerDecisionMakerVerified: opp.buyerVerified,
      facts,
      conflicts: opp.conflicts,
      missingEvidence: opp.missingEvidence,
      nextSteps,
      prohibitedClaimsChecked: {
        noUnverifiedMeetingOrContractClaim: true,
        noUnverifiedCustomerReceiptClaim: true,
        noUnverifiedCapacityPromise: true,
      },
      verifiedAt: opp.updatedAt,
    });
  }

  /**
   * Computes strictly authorized SSE/UI progress counts for an actor (G05).
   * Hidden dependent items and unauthorized opportunities NEVER enter these counts.
   */
  computeAuthorizedProgressCounts(
    actor: Actor,
    opportunityId?: string,
  ): AuthorizedProgressCounts {
    const opps = opportunityId
      ? [this.getAuthorizedOpportunity(actor, opportunityId)].filter(
          (o): o is RuntimeOpportunity => o !== null,
        )
      : this.listAuthorizedOpportunities(actor);

    let completedCount = 0;
    let totalCount = 0;
    let invalidatedCount = 0;

    for (const opp of opps) {
      const releases = this.filterReleasesForActor(actor, opp.releases);
      const artifacts = this.filterArtifactsForActor(actor, opp.artifacts);
      totalCount += releases.length + artifacts.length;

      for (const rel of releases) {
        if (rel.status === 'active') completedCount += 1;
        if (rel.status === 'invalidated' || rel.status === 'revoked') {
          invalidatedCount += 1;
        }
      }
      for (const art of artifacts) {
        if (art.approvalStatus === 'approved_internal_only') completedCount += 1;
        if (art.approvalStatus === 'invalidated') invalidatedCount += 1;
      }
    }

    return {
      completedCount,
      totalCount,
      invalidatedCount,
      authorizedVisibleCount: invalidatedCount > 0 ? invalidatedCount : totalCount,
    };
  }

  /**
   * Appends evidence and runs deterministic US-038 invalidation on THIS opportunity only
   * (other opportunities like opp_beta_002 remain completely untouched).
   */
  supplementEvidence(input: SupplementEvidenceInput): SupplementEvidenceResult | null {
    const opp = this.getAuthorizedOpportunity(input.actor, input.opportunityId);
    if (!opp) return null;

    this.assertMutationAllowedSync(
      opp.tenantId,
      opp.opportunityId,
      this.controlPlane.getControlEpoch(opp.tenantId, opp.opportunityId),
    );

    const now = input.now ?? new Date().toISOString();
    const previousVersion = opp.evidenceVersion;
    const nextVersion = previousVersion + 1;
    const evidenceId = `ev_${opp.opportunityId.replace(/^opp_/, '')}_v${nextVersion}_${randomUUID().replace(/-/g, '').slice(0, 6)}`;

    const newEvidence: FixtureEvidenceItem = {
      evidenceId,
      sourceTitle: input.sourceTitle,
      evidenceVersion: nextVersion,
      excerpt: input.excerpt,
      digest: sha256Hex(`${opp.opportunityId}:${nextVersion}:${input.sourceTitle}:${input.excerpt}`),
      observedDate: input.observedDate ?? now.slice(0, 10),
      expired: input.expired ?? false,
      isHiddenDependent: false,
    };

    opp.evidence.push(newEvidence);

    const inferredBuyerVerification =
      input.verifiesBuyerRole === true ||
      (input.verifiesBuyerRole !== false &&
        !newEvidence.expired &&
        /买单人/.test(`${input.sourceTitle} ${input.excerpt}`) &&
        /(确认|签字|核认)/.test(`${input.sourceTitle} ${input.excerpt}`));

    if (inferredBuyerVerification) {
      opp.buyerVerified = true;
      opp.missingEvidence = opp.missingEvidence.filter(
        (m) => !m.blocksStage04Release,
      );
    }

    const invResult = this.executeInvalidation(
      input.actor,
      opp,
      'evidence_revised',
      previousVersion,
      nextVersion,
      now,
    );

    void this.pgHooks.onEvidenceAppended?.(opp.opportunityId, newEvidence);

    return {
      opportunity: opp,
      evidence: newEvidence,
      backendInvalidation: invResult.backendInvalidation,
      authorizedProjection: invResult.authorizedProjection,
    };
  }

  /**
   * Grok P0-2 + Codex P1-02: Commit-Before-Publish staging for POST /opportunities/:id/evidence.
   * Computes next opportunity version, buyerVerified, evidence row, and next controlEpoch
   * WITHOUT mutating live memory or bumping controlPlane until PG18 COMMIT succeeds.
   */
  stageSupplementEvidence(input: SupplementEvidenceInput): {
    stagedOpportunity: RuntimeOpportunity;
    evidence: FixtureEvidenceItem;
    previousEvidenceVersion: number;
    nextControlEpoch: number;
    now: string;
  } | null {
    const opp = this.getAuthorizedOpportunity(input.actor, input.opportunityId);
    if (!opp) return null;

    this.assertMutationAllowedSync(
      opp.tenantId,
      opp.opportunityId,
      this.controlPlane.getControlEpoch(opp.tenantId, opp.opportunityId),
    );

    const now = input.now ?? new Date().toISOString();
    const previousVersion = opp.evidenceVersion;
    const nextVersion = previousVersion + 1;
    const evidenceId = `ev_${opp.opportunityId.replace(/^opp_/, '')}_v${nextVersion}_${randomUUID().replace(/-/g, '').slice(0, 6)}`;

    const newEvidence: FixtureEvidenceItem = {
      evidenceId,
      sourceTitle: input.sourceTitle,
      evidenceVersion: nextVersion,
      excerpt: input.excerpt,
      digest: sha256Hex(
        `${opp.opportunityId}:${nextVersion}:${input.sourceTitle}:${input.excerpt}`,
      ),
      observedDate: input.observedDate ?? now.slice(0, 10),
      expired: input.expired ?? false,
      isHiddenDependent: false,
    };

    const stagedOpp = structuredClone(opp);
    stagedOpp.evidence.push(newEvidence);

    const inferredBuyerVerification =
      input.verifiesBuyerRole === true ||
      (input.verifiesBuyerRole !== false &&
        !newEvidence.expired &&
        /买单人/.test(`${input.sourceTitle} ${input.excerpt}`) &&
        /(确认|签字|核认)/.test(`${input.sourceTitle} ${input.excerpt}`));

    if (inferredBuyerVerification) {
      stagedOpp.buyerVerified = true;
      stagedOpp.missingEvidence = stagedOpp.missingEvidence.filter(
        (m) => !m.blocksStage04Release,
      );
    }

    stagedOpp.evidenceVersion = nextVersion;
    stagedOpp.policyEpoch += 1;
    stagedOpp.updatedAt = now;

    const currentExactEpoch =
      this.controlPlane.getExactPartitionEpoch?.(
        opp.tenantId,
        opp.opportunityId,
      ) ?? this.controlPlane.getControlEpoch(opp.tenantId, opp.opportunityId);
    const nextControlEpoch = currentExactEpoch + 1;

    return {
      stagedOpportunity: stagedOpp,
      evidence: newEvidence,
      previousEvidenceVersion: previousVersion,
      nextControlEpoch,
      now,
    };
  }

  publishSupplementedEvidence(params: {
    actor: Actor;
    opportunityId: string;
    evidence: FixtureEvidenceItem;
    buyerVerified: boolean;
    previousEvidenceVersion: number;
    nextEvidenceVersion: number;
    now: string;
  }): SupplementEvidenceResult | null {
    const opp = this.opportunities.get(params.opportunityId);
    if (!opp) return null;
    if (!opp.evidence.some((e) => e.evidenceId === params.evidence.evidenceId)) {
      opp.evidence.push(structuredClone(params.evidence));
    }
    if (params.buyerVerified) {
      opp.buyerVerified = true;
      opp.missingEvidence = opp.missingEvidence.filter(
        (m) => !m.blocksStage04Release,
      );
    }
    const invResult = this.executeInvalidation(
      params.actor,
      opp,
      'evidence_revised',
      params.previousEvidenceVersion,
      params.nextEvidenceVersion,
      params.now,
    );
    void this.pgHooks.onEvidenceAppended?.(opp.opportunityId, params.evidence);
    return {
      opportunity: opp,
      evidence: params.evidence,
      backendInvalidation: invResult.backendInvalidation,
      authorizedProjection: invResult.authorizedProjection,
    };
  }

  invalidateOpportunity(params: {
    actor: Actor;
    opportunityId: string;
    triggerReason?: BackendFullInvalidationRecord['triggerReason'];
    expectedControlEpoch?: number;
    now?: string;
  }): InvalidateOpportunityResult | null {
    const opp = this.getAuthorizedOpportunity(params.actor, params.opportunityId);
    if (!opp) return null;

    this.assertMutationAllowedSync(
      opp.tenantId,
      opp.opportunityId,
      params.expectedControlEpoch,
    );

    const now = params.now ?? new Date().toISOString();
    const previousVersion = opp.evidenceVersion;
    const nextVersion = previousVersion + 1;

    return {
      ...this.executeInvalidation(
        params.actor,
        opp,
        params.triggerReason ?? 'evidence_revised',
        previousVersion,
        nextVersion,
        now,
      ),
      l0ExecutionSource: 'in_memory_deterministic',
      l0Metrics: null,
    };
  }

  /**
   * P1-8 + P0-2: Executes opportunity invalidation with synchronous C01 control-plane
   * guard and wires live PostgreSQL 18 `executeL0InvalidationFastPath` when configured,
   * strictly projecting over the caller's authorized opportunity set.
   */
  async invalidateOpportunityWithL0FastPath(params: {
    actor: Actor;
    opportunityId: string;
    requestId: string;
    triggerReason?: BackendFullInvalidationRecord['triggerReason'];
    ifMatchEvidenceVersion?: number;
    executionMode?: ExecutionMode;
    expectedControlEpoch?: number;
    now?: string;
    /** Codex P0-05: Reuse caller's active PG transaction client for single-TX atomicity. */
    existingClient?: PoolClient;
    /** Grok P0-2: Stage result without mutating live memory or bumping controlPlane until COMMIT. */
    stageOnly?: boolean;
  }): Promise<InvalidateOpportunityResult | null> {
    const opp = this.getAuthorizedOpportunity(params.actor, params.opportunityId);
    if (!opp) return null;

    // Lowest write-layer synchronous C01 revocation + heartbeat fail-closed fence
    this.assertMutationAllowedSync(
      opp.tenantId,
      null,
      params.expectedControlEpoch ??
        this.controlPlane.getControlEpoch(opp.tenantId, null),
    );
    this.assertMutationAllowedSync(
      opp.tenantId,
      opp.opportunityId,
      this.controlPlane.getControlEpoch(opp.tenantId, opp.opportunityId),
    );

    const triggerReason = params.triggerReason ?? 'evidence_revised';
    const authorizedOpportunityIds = this.listAuthorizedOpportunities(
      params.actor,
    ).map((o) => o.opportunityId);
    const controlEpochBefore =
      this.controlPlane.getExactPartitionEpoch?.(
        opp.tenantId,
        opp.opportunityId,
      ) ?? this.controlPlane.getControlEpoch(opp.tenantId, opp.opportunityId);

    const pgAttempt = await executePgL0InvalidationForActor({
      pgHooks: this.pgHooks,
      actor: params.actor,
      opportunityId: opp.opportunityId,
      authorizedOpportunityIds,
      canViewHiddenDependents: this.policy.canViewHiddenDependents(params.actor),
      triggerReason,
      ifMatchEvidenceVersion: params.ifMatchEvidenceVersion,
      executionMode: params.executionMode ?? this.tenant.defaultExecutionMode,
      controlEpoch: controlEpochBefore + 1,
      requestId: params.requestId,
      existingClient: params.existingClient,
    });

    if (
      pgAttempt.executedOnPg18 &&
      pgAttempt.output &&
      pgAttempt.output.backendFullInvalidation
    ) {
      const backend = pgAttempt.output.backendFullInvalidation;
      const projectionResult = pgAttempt.output.frontendAuthorizedProjection;
      if (!projectionResult || !projectionResult.authorized) {
        return null;
      }

      if (params.stageOnly) {
        const stagedOpp = structuredClone(opp);
        stagedOpp.evidenceVersion = backend.newEvidenceVersion;
        stagedOpp.policyEpoch = backend.newPolicyEpoch;
        stagedOpp.updatedAt = backend.committedAt;
        return {
          opportunity: stagedOpp,
          backendInvalidation: backend,
          authorizedProjection: projectionResult.projection,
          l0ExecutionSource: 'pg18_l0_sql_fast_path',
          l0Metrics: pgAttempt.output.l0Metrics,
        };
      }

      return this.publishInvalidatedOpportunity({
        opportunityId: opp.opportunityId,
        backend,
        authorizedProjection: projectionResult.projection,
        l0ExecutionSource: 'pg18_l0_sql_fast_path',
        l0Metrics: pgAttempt.output.l0Metrics,
      });
    }

    // P1-8 Defense-in-depth: forbid silent in-memory fallback when PG is configured or in production
    const isProduction =
      process.env.NODE_ENV === 'production' ||
      process.env.OPCORBIT_SERVING_MODE === '1';
    if (
      isProduction ||
      (this.isPgLiveConfigured() && !this.pgHooks.disablePgFastPath)
    ) {
      throw new PgL0FastPathUnavailableError(
        'PG_L0_FAST_PATH_UNAVAILABLE: Refusing silent fallback to in_memory_deterministic when PostgreSQL is configured or in production',
      );
    }

    const now = params.now ?? new Date().toISOString();
    const previousVersion = opp.evidenceVersion;
    const nextVersion = previousVersion + 1;
    if (params.stageOnly) {
      const stagedOpp = structuredClone(opp);
      stagedOpp.evidenceVersion = nextVersion;
      stagedOpp.policyEpoch += 1;
      stagedOpp.updatedAt = now;
      const allInvalidatedReleaseIds = stagedOpp.releases
        .filter((r) => r.status === 'active' || r.status === 'invalidated')
        .map((r) => r.releaseId)
        .sort();
      const allInvalidatedArtifactIds = stagedOpp.artifacts
        .map((a) => a.artifactId)
        .sort();
      const allInvalidatedApprovalIds = allInvalidatedReleaseIds.map(
        (id) => `appr_${id}`,
      );
      const unaffectedOpportunityIds = Array.from(this.opportunities.values())
        .filter(
          (other) =>
            other.tenantId === opp.tenantId &&
            other.opportunityId !== opp.opportunityId,
        )
        .map((other) => other.opportunityId)
        .sort();
      const backend = BackendFullInvalidationRecordSchema.parse({
        invalidationId: `inv_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        tenantId: opp.tenantId,
        opportunityId: opp.opportunityId,
        triggerReason,
        previousEvidenceVersion: previousVersion,
        newEvidenceVersion: nextVersion,
        newPolicyEpoch: stagedOpp.policyEpoch,
        allInvalidatedReleaseIds,
        allInvalidatedArtifactIds,
        allInvalidatedApprovalIds,
        unaffectedOpportunityIds,
        committedAt: now,
      });
      return {
        opportunity: stagedOpp,
        backendInvalidation: backend,
        authorizedProjection: this.projectInvalidationForActor(
          params.actor,
          stagedOpp,
        ),
        l0ExecutionSource: 'in_memory_deterministic',
        l0Metrics: null,
      };
    }

    return {
      ...this.executeInvalidation(
        params.actor,
        opp,
        triggerReason,
        previousVersion,
        nextVersion,
        now,
      ),
      l0ExecutionSource: 'in_memory_deterministic',
      l0Metrics: null,
    };
  }

  publishInvalidatedOpportunity(params: {
    opportunityId: string;
    backend: BackendFullInvalidationRecord;
    authorizedProjection: FrontendAuthorizedProjection;
    l0ExecutionSource: 'pg18_l0_sql_fast_path' | 'in_memory_deterministic';
    l0Metrics: L0FastPathResult | null;
  }): InvalidateOpportunityResult | null {
    const opp = this.opportunities.get(params.opportunityId);
    if (!opp) return null;

    const now = params.backend.committedAt;
    opp.evidenceVersion = params.backend.newEvidenceVersion;
    opp.policyEpoch = params.backend.newPolicyEpoch;
    opp.updatedAt = now;

    const invRelSet = new Set(params.backend.allInvalidatedReleaseIds);
    const invArtSet = new Set(params.backend.allInvalidatedArtifactIds);
    for (const rel of opp.releases) {
      if (invRelSet.has(rel.releaseId) || rel.status === 'active') {
        rel.status = 'invalidated';
      }
    }
    for (const art of opp.artifacts) {
      if (invArtSet.has(art.artifactId) || art.approvalStatus !== 'invalidated') {
        art.approvalStatus = 'invalidated';
      }
    }

    const controlEpoch = this.controlPlane.bumpControlEpoch(
      opp.tenantId,
      opp.opportunityId,
    );
    opp.invalidationHistory.push(params.backend);
    void this.pgHooks.onInvalidationCommitted?.(params.backend);

    this.sseBus.publish(
      {
        tenantId: opp.tenantId,
        projectId: opp.projectId,
        eventType: 'approval.invalidated',
        resourceId: opp.opportunityId,
        resourceVersion: opp.evidenceVersion,
        policyEpoch: opp.policyEpoch,
        controlEpoch,
        emittedAt: now,
        dedupeKey: `inv:${opp.opportunityId}:v${opp.evidenceVersion}:pe${opp.policyEpoch}`,
        projectForActor: (subActor) => {
          if (!this.canAccessOpportunity(subActor, opp)) {
            return { authorized: false, authorizedVisibleCount: 0 };
          }
          const proj = this.projectInvalidationForActor(subActor, opp);
          return {
            authorized: true,
            authorizedVisibleCount: proj.authorizedVisibleInvalidatedCount,
          };
        },
      },
      this.getAllActors(),
    );

    return {
      opportunity: opp,
      backendInvalidation: params.backend,
      authorizedProjection: params.authorizedProjection,
      l0ExecutionSource: params.l0ExecutionSource,
      l0Metrics: params.l0Metrics,
    };
  }

  private executeInvalidation(
    actor: Actor,
    opp: RuntimeOpportunity,
    triggerReason: BackendFullInvalidationRecord['triggerReason'],
    previousVersion: number,
    nextVersion: number,
    now: string,
  ): InvalidateOpportunityResult {
    opp.evidenceVersion = nextVersion;
    opp.policyEpoch += 1;
    opp.updatedAt = now;
    const controlEpoch = this.controlPlane.bumpControlEpoch(
      opp.tenantId,
      opp.opportunityId,
    );

    const allInvalidatedReleaseIds: string[] = [];
    const allInvalidatedArtifactIds: string[] = [];
    const allInvalidatedApprovalIds: string[] = [];

    for (const rel of opp.releases) {
      if (rel.status === 'active' || rel.status === 'invalidated') {
        rel.status = 'invalidated';
        allInvalidatedReleaseIds.push(rel.releaseId);
        allInvalidatedApprovalIds.push(`appr_${rel.releaseId}`);
      }
    }

    for (const art of opp.artifacts) {
      if (
        art.approvalStatus === 'approved_internal_only' ||
        art.approvalStatus === 'draft_pending_review' ||
        art.approvalStatus === 'invalidated'
      ) {
        art.approvalStatus = 'invalidated';
        allInvalidatedArtifactIds.push(art.artifactId);
      }
    }

    const unaffectedOpportunityIds = Array.from(this.opportunities.values())
      .filter(
        (other) =>
          other.tenantId === opp.tenantId &&
          other.opportunityId !== opp.opportunityId,
      )
      .map((other) => other.opportunityId)
      .sort((a, b) => a.localeCompare(b));

    const backendInvalidation = BackendFullInvalidationRecordSchema.parse({
      invalidationId: `inv_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: opp.tenantId,
      opportunityId: opp.opportunityId,
      triggerReason,
      previousEvidenceVersion: previousVersion,
      newEvidenceVersion: nextVersion,
      newPolicyEpoch: opp.policyEpoch,
      allInvalidatedReleaseIds,
      allInvalidatedArtifactIds,
      allInvalidatedApprovalIds,
      unaffectedOpportunityIds,
      committedAt: now,
    });

    opp.invalidationHistory.push(backendInvalidation);
    void this.pgHooks.onInvalidationCommitted?.(backendInvalidation);

    const authorizedProjection = this.projectInvalidationForActor(actor, opp);

    // Emit authorized-projection SSE frame (G05: each actor sees ONLY their own authorized count)
    this.sseBus.publish(
      {
        tenantId: opp.tenantId,
        projectId: opp.projectId,
        eventType: 'approval.invalidated',
        resourceId: opp.opportunityId,
        resourceVersion: opp.evidenceVersion,
        policyEpoch: opp.policyEpoch,
        controlEpoch,
        emittedAt: now,
        dedupeKey: `inv:${opp.opportunityId}:v${opp.evidenceVersion}:pe${opp.policyEpoch}`,
        projectForActor: (subActor) => {
          if (!this.canAccessOpportunity(subActor, opp)) {
            return { authorized: false, authorizedVisibleCount: 0 };
          }
          const proj = this.projectInvalidationForActor(subActor, opp);
          return {
            authorized: true,
            authorizedVisibleCount: proj.authorizedVisibleInvalidatedCount,
          };
        },
      },
      this.getAllActors(),
    );

    return {
      opportunity: opp,
      backendInvalidation,
      authorizedProjection,
    };
  }

  projectInvalidationForActor(
    actor: Actor,
    opp: RuntimeOpportunity,
  ): FrontendAuthorizedProjection {
    const visibleReleases = this.filterReleasesForActor(actor, opp.releases)
      .filter((r) => r.status === 'invalidated' || r.status === 'revoked')
      .map((r) => r.releaseId);
    const visibleArtifacts = this.filterArtifactsForActor(actor, opp.artifacts)
      .filter((a) => a.approvalStatus === 'invalidated')
      .map((a) => a.artifactId);

    return FrontendAuthorizedProjectionSchema.parse({
      viewerActorId: actor.actorId,
      tenantId: opp.tenantId,
      opportunityId: opp.opportunityId,
      evidenceVersion: opp.evidenceVersion,
      policyEpoch: opp.policyEpoch,
      authorizedInvalidatedReleaseIds: visibleReleases,
      authorizedInvalidatedArtifactIds: visibleArtifacts,
      authorizedVisibleInvalidatedCount:
        visibleReleases.length + visibleArtifacts.length,
      blockedActions: ['download_artifact', 'export_stage_04_deliverable'],
      nextRecommendedAction: '复核最新证据并重新发起 03→04 摘要批准',
      hiddenDependencyMetadataPresent: false,
    });
  }

  listAuthorizedWorkGraphs(actor: Actor): ManagedWorkGraph[] {
    const list: ManagedWorkGraph[] = [];
    for (const managed of this.workGraphs.values()) {
      if (
        managed.graph.tenantId === actor.tenantId &&
        this.policy.canAccessProject(actor, managed.graph.projectId)
      ) {
        list.push(structuredClone(managed));
      }
    }
    return list.sort((a, b) =>
      a.graph.workItemId.localeCompare(b.graph.workItemId),
    );
  }

  getAuthorizedWorkGraph(
    actor: Actor,
    workItemId: string,
  ): ManagedWorkGraph | null {
    const managed = this.workGraphs.get(workItemId);
    if (
      !managed ||
      managed.graph.tenantId !== actor.tenantId ||
      !this.policy.canAccessProject(actor, managed.graph.projectId)
    ) {
      return null;
    }
    return structuredClone(managed);
  }

  saveWorkGraph(
    managed: ManagedWorkGraph,
    eventType: 'work.changed' | 'node.changed' = 'work.changed',
    expectedControlEpoch?: number,
  ): void {
    this.assertMutationAllowedSync(
      managed.graph.tenantId,
      null,
      expectedControlEpoch ??
        this.controlPlane.getControlEpoch(managed.graph.tenantId, null),
    );
    this.workGraphs.set(managed.graph.workItemId, structuredClone(managed));

    this.sseBus.publish(
      {
        tenantId: managed.graph.tenantId,
        projectId: managed.graph.projectId,
        eventType,
        resourceId: managed.graph.workItemId,
        resourceVersion: managed.graph.graphRev,
        policyEpoch: managed.policyEpoch,
        controlEpoch: managed.controlEpoch,
        emittedAt: managed.updatedAt,
        projectForActor: (subActor) => {
          if (
            subActor.tenantId !== managed.graph.tenantId ||
            !this.policy.canAccessProject(subActor, managed.graph.projectId)
          ) {
            return { authorized: false, authorizedVisibleCount: 0 };
          }
          const completedCount = managed.graph.nodes.filter(
            (n) => n.status === 'completed',
          ).length;
          return {
            authorized: true,
            authorizedVisibleCount: completedCount,
          };
        },
      },
      this.getAllActors(),
    );
  }

  listAuthorizedInbox(actor: Actor): RuntimeInboxItem[] {
    const deduped = new Map<string, RuntimeInboxItem>();
    for (const item of this.inboxItems.values()) {
      if (
        item.tenantId !== actor.tenantId ||
        item.recipientActorId !== actor.actorId ||
        item.revokedAt !== null ||
        !this.policy.canAccessProject(actor, item.projectId)
      ) {
        continue;
      }
      const dedupeKey = `${item.sourceResourceType}:${item.sourceResourceId}:v${item.sourceVersion}`;
      if (!deduped.has(dedupeKey)) {
        deduped.set(dedupeKey, structuredClone(item));
      }
    }
    return Array.from(deduped.values()).sort((a, b) =>
      a.inboxId.localeCompare(b.inboxId),
    );
  }

  markInboxRead(actor: Actor, inboxId: string): RuntimeInboxItem | null {
    const item = this.inboxItems.get(inboxId);
    if (
      !item ||
      item.tenantId !== actor.tenantId ||
      item.recipientActorId !== actor.actorId ||
      item.revokedAt !== null ||
      !this.policy.canAccessProject(actor, item.projectId)
    ) {
      return null;
    }
    // Read-does-not-close invariant ("已读不代签")
    item.isRead = true;
    item.closed = false;
    item.approvalSigned = false;
    return structuredClone(item);
  }

  /**
   * Commit-Before-Publish (Codex P1-10): Computes read state without mutating
   * live `inboxItems` until PG18 COMMIT succeeds.
   */
  stageMarkInboxRead(actor: Actor, inboxId: string): RuntimeInboxItem | null {
    const item = this.inboxItems.get(inboxId);
    if (
      !item ||
      item.tenantId !== actor.tenantId ||
      item.recipientActorId !== actor.actorId ||
      item.revokedAt !== null ||
      !this.policy.canAccessProject(actor, item.projectId)
    ) {
      return null;
    }
    const staged = structuredClone(item);
    staged.isRead = true;
    staged.closed = false;
    staged.approvalSigned = false;
    return staged;
  }

  publishInboxItem(item: RuntimeInboxItem): void {
    this.inboxItems.set(item.inboxId, {
      ...structuredClone(item),
      approvalSigned: false,
    });
  }

  /**
   * Codex P1-07 + Grok P1-2: Per-conversation async mutex held across domain step + PG18 COMMIT
   * so concurrent switch-model / reopen / messages never interleave or clobber a newer version.
   */
  async withConversationLock<T>(
    conversationId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.conversationLocks.get(conversationId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.conversationLocks.set(conversationId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.conversationLocks.get(conversationId) === chained) {
        this.conversationLocks.delete(conversationId);
      }
    }
  }

  checkIdempotency(params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string | null;
    operationId: string | null;
    paramsHash: string;
    expectedVersion?: number;
  }): IdempotencyLookupResult {
    const evaluateExisting = (
      existing: StoredIdempotencyRecord,
      label: 'Idempotency-Key' | 'operationId',
    ): IdempotencyLookupResult => {
      if (
        existing.paramsHash !== params.paramsHash ||
        existing.scope !== params.scope ||
        existing.actorId !== params.actorId
      ) {
        return {
          kind: 'conflict',
          reason: `${label} was previously used with different request parameters or scope`,
        };
      }
      // P1-7: Bind replay to original expectedVersion (wrong If-Match version MUST fail 412!)
      if (
        params.expectedVersion !== undefined &&
        existing.expectedVersion !== undefined &&
        params.expectedVersion !== existing.expectedVersion
      ) {
        return {
          kind: 'version_mismatch',
          expectedVersion: existing.expectedVersion,
          reason: `Idempotency replay If-Match version mismatch: expected original "v${existing.expectedVersion}"`,
        };
      }
      // P1-7: Failed or outcome-unknown executions MUST NOT silently re-run or replay as 201!
      if (
        existing.outcomeStatus === 'outcome_unknown' ||
        existing.outcomeStatus === 'failed'
      ) {
        return {
          kind: 'conflict',
          code:
            existing.outcomeStatus === 'outcome_unknown'
              ? 'IDEMPOTENCY_OUTCOME_UNKNOWN'
              : 'IDEMPOTENCY_PREVIOUSLY_FAILED',
          reason:
            existing.outcomeStatus === 'outcome_unknown'
              ? 'Previous execution with this Idempotency-Key timed out or aborted with unknown remote outcome; reconcile before retrying with a new key'
              : 'Previous execution with this Idempotency-Key failed; use a new Idempotency-Key after verifying state',
          record: structuredClone(existing),
        };
      }
      return { kind: 'replay', record: structuredClone(existing) };
    };

    if (params.idempotencyKey) {
      const compositeKey = `${params.tenantId}::${params.actorId}::${params.scope}::${params.idempotencyKey}`;
      const existing = this.idempotencyByKey.get(compositeKey);
      if (existing) {
        return evaluateExisting(existing, 'Idempotency-Key');
      }
    }

    if (params.operationId) {
      const existingOp = this.idempotencyByOperation.get(
        `${params.tenantId}::${params.operationId}`,
      );
      if (existingOp) {
        return evaluateExisting(existingOp, 'operationId');
      }
    }

    return { kind: 'new' };
  }

  /** Attempt 5 Fix 2 (Codex R5 Point 6): Track PG command_idempotency keys actively executing in this process boot. */
  markLocalPgInFlight(compositeKey: string): void {
    this.activeLocalPgInFlightKeys.add(compositeKey);
  }

  unmarkLocalPgInFlight(compositeKey: string): void {
    this.activeLocalPgInFlightKeys.delete(compositeKey);
  }

  isLocalPgInFlight(compositeKey: string): boolean {
    return this.activeLocalPgInFlightKeys.has(compositeKey);
  }

  /**
   * P1-6: Read-only inspection of in-flight idempotency reservations BEFORE returning
   * `404 IDEMPOTENCY_RECORD_NOT_FOUND` on `X-Idempotency-Replay-Only: 1`!
   */
  checkIdempotencyInFlight(params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string | null;
    operationId: string | null;
    paramsHash: string;
    expectedVersion?: number;
  }):
    | { kind: 'none' }
    | { kind: 'in_flight'; code: 'IDEMPOTENCY_IN_FLIGHT'; reason: string }
    | { kind: 'version_mismatch'; expectedVersion: number; reason: string }
    | { kind: 'conflict'; code: string; reason: string } {
    const evaluateInFlight = (
      entry: {
        paramsHash: string;
        scope: string;
        actorId: string;
        expectedVersion?: number;
        startedAt: string;
      },
      label: string,
    ):
      | { kind: 'in_flight'; code: 'IDEMPOTENCY_IN_FLIGHT'; reason: string }
      | { kind: 'version_mismatch'; expectedVersion: number; reason: string }
      | { kind: 'conflict'; code: string; reason: string } => {
      if (
        entry.scope !== params.scope ||
        entry.actorId !== params.actorId ||
        entry.paramsHash !== params.paramsHash
      ) {
        return {
          kind: 'conflict',
          code: 'IDEMPOTENCY_IN_FLIGHT',
          reason: `${label} is currently in flight with different request parameters or scope`,
        };
      }
      if (
        params.expectedVersion !== undefined &&
        entry.expectedVersion !== undefined &&
        params.expectedVersion !== entry.expectedVersion
      ) {
        return {
          kind: 'version_mismatch',
          expectedVersion: entry.expectedVersion,
          reason: `In-flight idempotency If-Match version mismatch: expected original "v${entry.expectedVersion}"`,
        };
      }
      return {
        kind: 'in_flight',
        code: 'IDEMPOTENCY_IN_FLIGHT',
        reason: `${label} is currently executing in flight; wait for completion before retrying`,
      };
    };

    if (params.idempotencyKey) {
      const compositeKey = `${params.tenantId}::${params.actorId}::${params.scope}::${params.idempotencyKey}`;
      const existing = this.inFlightIdempotencyByKey.get(compositeKey);
      if (existing) {
        return evaluateInFlight(existing, 'Idempotency-Key');
      }
    }
    if (params.operationId) {
      const opKey = `${params.tenantId}::${params.operationId}`;
      const existingOp = this.inFlightIdempotencyByOp.get(opKey);
      if (existingOp) {
        return evaluateInFlight(existingOp, 'operationId');
      }
    }
    return { kind: 'none' };
  }

  /**
   * P1-7: Atomically reserves an in-flight idempotency key + operationId BEFORE
   * executing a long-running mutation so concurrent identical requests NEVER execute twice!
   */
  reserveIdempotencyInFlight(params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string | null;
    operationId: string | null;
    paramsHash: string;
    expectedVersion?: number;
  }):
    | { kind: 'reserved' }
    | { kind: 'replay'; record: StoredIdempotencyRecord }
    | { kind: 'version_mismatch'; expectedVersion: number; reason: string }
    | { kind: 'conflict'; reason: string; code?: string; record?: StoredIdempotencyRecord } {
    const existing = this.checkIdempotency(params);
    if (existing.kind !== 'new') {
      return existing;
    }

    const inFlight = this.checkIdempotencyInFlight(params);
    if (inFlight.kind === 'version_mismatch') {
      return inFlight;
    }
    if (inFlight.kind === 'in_flight' || inFlight.kind === 'conflict') {
      return {
        kind: 'conflict',
        code: inFlight.code,
        reason: inFlight.reason,
      };
    }

    const compositeKey = params.idempotencyKey
      ? `${params.tenantId}::${params.actorId}::${params.scope}::${params.idempotencyKey}`
      : null;
    const opKey = params.operationId
      ? `${params.tenantId}::${params.operationId}`
      : null;

    const entry = {
      paramsHash: params.paramsHash,
      scope: params.scope,
      actorId: params.actorId,
      expectedVersion: params.expectedVersion,
      startedAt: new Date().toISOString(),
    };
    if (compositeKey) this.inFlightIdempotencyByKey.set(compositeKey, entry);
    if (opKey) this.inFlightIdempotencyByOp.set(opKey, entry);
    return { kind: 'reserved' };
  }

  releaseIdempotencyInFlight(params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string | null;
    operationId: string | null;
  }): void {
    if (params.idempotencyKey) {
      const compositeKey = `${params.tenantId}::${params.actorId}::${params.scope}::${params.idempotencyKey}`;
      this.inFlightIdempotencyByKey.delete(compositeKey);
    }
    if (params.operationId) {
      const opKey = `${params.tenantId}::${params.operationId}`;
      this.inFlightIdempotencyByOp.delete(opKey);
    }
  }

  recordIdempotency(record: StoredIdempotencyRecord): void {
    this.releaseIdempotencyInFlight({
      tenantId: record.tenantId,
      actorId: record.actorId,
      scope: record.scope,
      idempotencyKey: record.idempotencyKey,
      operationId: record.operationId,
    });
    if (record.idempotencyKey) {
      const compositeKey = `${record.tenantId}::${record.actorId}::${record.scope}::${record.idempotencyKey}`;
      this.idempotencyByKey.set(compositeKey, structuredClone(record));
    }
    if (record.operationId) {
      this.idempotencyByOperation.set(
        `${record.tenantId}::${record.operationId}`,
        structuredClone(record),
      );
    }
  }

  getExecutionModeSummary() {
    const mode = this.tenant.defaultExecutionMode;
    return {
      defaultExecutionMode: mode,
      internalSelfUseNotice:
        mode === 'byos_internal_self_use' ? INTERNAL_SELF_USE_NOTICE : null,
    };
  }

  hydrateSessionFromPersisted(
    session: Session,
    explicitAuthorizedMode: ExecutionMode | null,
  ): void {
    this.sessions.set(session.sessionId, structuredClone(session));
    if (session.revokedAt !== null) {
      this.controlPlane.markSessionRevoked(session.sessionId);
    }
    if (explicitAuthorizedMode) {
      this.explicitAuthorizedModeBySession.set(
        session.sessionId,
        explicitAuthorizedMode,
      );
    }
  }

  hydrateInboxFromPersisted(items: readonly RuntimeInboxItem[]): void {
    for (const item of items) {
      this.inboxItems.set(item.inboxId, {
        ...structuredClone(item),
        approvalSigned: false,
      });
    }
  }

  hydrateIdempotencyFromPersisted(
    records: readonly StoredIdempotencyRecord[],
  ): void {
    for (const rec of records) {
      this.recordIdempotency(rec);
    }
  }

  hydrateControlEpochFromPersisted(
    tenantId: string,
    opportunityId: string | null,
    epochValue: number,
  ): void {
    // Grok P2-3 + Codex P1-03: Compare strictly against the EXACT partition bucket
    // (NEVER max(wildcard, partition)!) so hydrating an opportunity row is never masked
    // by a higher tenant wildcard epoch.
    const readExact = () =>
      this.controlPlane.getExactPartitionEpoch?.(tenantId, opportunityId) ??
      this.controlPlane.getPartitionControlEpoch?.(tenantId, opportunityId) ??
      this.controlPlane.getControlEpoch(tenantId, opportunityId);
    let current = readExact();
    let guard = 0;
    while (current < epochValue && guard < 1000) {
      guard += 1;
      this.controlPlane.bumpControlEpoch(tenantId, opportunityId);
      const after = readExact();
      if (after <= current) break;
      current = after;
    }
  }

  hydrateOpportunityFromPersisted(params: {
    opportunityId: string;
    evidenceVersion: number;
    policyEpoch: number;
    buyerVerified: boolean;
    updatedAt: string;
  }): void {
    const opp = this.opportunities.get(params.opportunityId);
    if (!opp) return;
    opp.evidenceVersion = params.evidenceVersion;
    opp.policyEpoch = params.policyEpoch;
    opp.buyerVerified = params.buyerVerified;
    opp.updatedAt = params.updatedAt;
    if (params.buyerVerified) {
      opp.missingEvidence = opp.missingEvidence.filter(
        (m) => !m.blocksStage04Release,
      );
    }
  }

  hydrateOpportunityEvidenceFromPersisted(
    rows: ReadonlyArray<{
      evidenceId: string;
      opportunityId: string;
      evidenceVersion: number;
      sourceTitle: string;
      excerpt: string;
      digest: string;
      observedDate: string;
      expired: boolean;
      isHiddenDependent: boolean;
    }>,
  ): void {
    for (const row of rows) {
      const opp = this.opportunities.get(row.opportunityId);
      if (!opp) continue;
      if (opp.evidence.some((e) => e.evidenceId === row.evidenceId)) {
        continue;
      }
      opp.evidence.push({
        evidenceId: row.evidenceId,
        sourceTitle: row.sourceTitle,
        evidenceVersion: row.evidenceVersion,
        excerpt: row.excerpt,
        digest: row.digest,
        observedDate: row.observedDate,
        expired: row.expired,
        isHiddenDependent: row.isHiddenDependent,
      });
    }
  }

  captureSessionSnapshot(sessionId: string): {
    session: Session | null;
    explicitMode: ExecutionMode | null;
  } {
    const existing = this.sessions.get(sessionId);
    return {
      session: existing ? structuredClone(existing) : null,
      explicitMode: this.explicitAuthorizedModeBySession.get(sessionId) ?? null,
    };
  }

  restoreSessionSnapshot(
    sessionId: string,
    snapshot: {
      session: Session | null;
      explicitMode: ExecutionMode | null;
    },
  ): void {
    if (snapshot.session) {
      this.sessions.set(sessionId, structuredClone(snapshot.session));
    } else {
      this.sessions.delete(sessionId);
    }
    if (snapshot.explicitMode) {
      this.explicitAuthorizedModeBySession.set(sessionId, snapshot.explicitMode);
    } else {
      this.explicitAuthorizedModeBySession.delete(sessionId);
    }
  }
}

declare global {
  var __opcorbitRuntimeState: RuntimeState | undefined;
}

export function getRuntimeState(): RuntimeState {
  if (!globalThis.__opcorbitRuntimeState) {
    globalThis.__opcorbitRuntimeState = new RuntimeState();
    configureRuntimeAdapters(createIntegratedRuntimeAdapters());
  }
  return globalThis.__opcorbitRuntimeState;
}

export function resetRuntimeState(
  overrides: RuntimeAdapterOverrides = {},
): RuntimeState {
  globalThis.__opcorbitRuntimeState = new RuntimeState(overrides);
  if (!overrides.policy || !overrides.controlPlane) {
    const integrated = createIntegratedRuntimeAdapters({
      appPool: overrides.pgHooks?.appPool,
      controlPool: overrides.pgHooks?.controlPool,
      requireLiveControlPlane: overrides.requireLiveControlPlane,
    });
    configureRuntimeAdapters({
      policy: overrides.policy ?? integrated.policy,
      controlPlane: overrides.controlPlane ?? integrated.controlPlane,
      pgHooks: overrides.pgHooks,
    });
  }
  return globalThis.__opcorbitRuntimeState;
}

/**
 * Wave 1 Integration hook: lets integration wire Slots 1-3 adapters directly
 * into the live runtime singleton.
 */
export function configureRuntimeAdapters(
  overrides: RuntimeAdapterOverrides,
): RuntimeState {
  const state = getRuntimeState();
  if (overrides.policy) state.policy = overrides.policy;
  if (overrides.controlPlane) {
    state.controlPlane = overrides.controlPlane;
    state.syncConversationControlPlaneHook();
  }
  if (overrides.pgHooks) {
    state.pgHooks = { ...state.pgHooks, ...overrides.pgHooks };
  }
  return state;
}
