/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Wave A2 (HOME) domain types, repository ports, and service interface.
 * Strictly re-uses frozen contracts from `../core/index.ts`.
 * Zero imports from `features/**` or `app/**` (commercial isolation).
 */

import type {
  AuditPort,
  ClockPort,
  DecisionReconcileResult,
  GetDecisionSourceResult,
  GetHomeQuery,
  GetHomeResult,
  OperationStorePort,
  OutboxPort,
  SetDecisionDeferralCmd,
  SetDecisionDeferralResult,
  SetTaskCompletionCmd,
  SetTaskCompletionResult,
  ThreadReadPort,
  TransactionRunnerPort,
  Wb30ActorContext,
  Wb30AuthorizeFn,
  Wb30Cmd,
  Wb30HomeDecisionState,
  Wb30Receipt,
  Wb30Ref,
  Wb30Result,
  Wb30Space,
  Wb30TransactionContext,
} from '../core/index.ts';

export const HOME_SLICE_NAME = 'home' as const;

export const HOME_ROUTE_PATTERNS = Object.freeze({
  getHome: '/api/plane1/ip01/wb30/home',
  setTaskCompletion: '/api/plane1/ip01/wb30/tasks/:id/completion',
  getDecisionSource: '/api/plane1/ip01/wb30/decisions/:id/source',
  setDecisionDeferral: '/api/plane1/ip01/wb30/decisions/:id/deferral',
  reconcileDecisionOperation:
    '/api/plane1/ip01/wb30/decisions/:id/operations/:operationId',
} as const);

// ---------------------------------------------------------------------------
// Stored Domain Records (Authoritative Persistence Models)
// ---------------------------------------------------------------------------

export type StoredHomeBriefRecord = Readonly<{
  tenantId: string;
  reportId: string;
  revision: string;
  space: Wb30Space;
  ownerActorId: string;
  day: string;
  tz: string;
  title?: string;
  authorId: string;
  updatedAt: string;
  createdAt: string;
}>;

export type StoredHomeTaskRecord = Readonly<{
  tenantId: string;
  taskId: string;
  space: Wb30Space;
  ownerActorId: string;
  title: string;
  dueDay: string | null;
  dueTime?: string | null;
  done: boolean;
  version: number;
  revision: string;
  sourceRef?: Wb30Ref | null;
  lastOperationId?: string | null;
  createdAt: string;
  updatedAt: string;
}>;

export type StoredDecisionServerState =
  | Exclude<Wb30HomeDecisionState, 'deferred'>
  | 'revoked';

export type StoredDecisionRecord = Readonly<{
  tenantId: string;
  decisionId: string;
  botId: string;
  space: Wb30Space;
  ownerActorId: string;
  decisionVersion: number;
  revision: string;
  policyEpoch: number;
  title: string;
  summary: string;
  serverState: StoredDecisionServerState;
  executionPermission?: 'hidden' | 'none' | 'pending' | 'granted' | 'revoked';
  unreadByActorIds: readonly string[];
  dueDay?: string | null;
  recordedOperationId?: string | null;
  recordedActorId?: string | null;
  recordedSelectedOptionIds?: readonly string[] | null;
  recordedReceipt?: Wb30Receipt | null;
  updatedAt: string;
}>;

export type StoredDecisionDeferralRecord = Readonly<{
  tenantId: string;
  actorId: string;
  decisionId: string;
  space: Wb30Space;
  decisionVersion: number;
  version: number;
  revision: string;
  deferred: boolean;
  until: string | null;
  clearedByResolutionAt: string | null;
  lastOperationId: string | null;
  createdAt: string;
  updatedAt: string;
}>;

/**
 * Raw provenance candidate stored in `wb30_decision_sources`.
 * `verified === true` AND a complete valid `originalSource` (`Wb30Ref`) bound to
 * the exact `decisionVersion` are strictly required before it may be surfaced as
 * an original request.
 */
export type StoredDecisionSourceRecord = Readonly<{
  tenantId: string;
  decisionId: string;
  decisionVersion: number;
  verified: boolean;
  verifiedAt: string | null;
  verificationReason?: string | null;
  /** Partial or incomplete refs (e.g. isolated sessionId) are rejected at read time. */
  originalSource: Wb30Ref | null;
  isolatedSessionIdOnly?: string | null;
  isSummaryFallback?: boolean;
  authorId: string;
  createdAt: string;
  text: string;
}>;

export type StoredUnreadUpdateRecord = Readonly<{
  tenantId: string;
  updateId: string;
  space: Wb30Space;
  ownerActorId: string;
  title: string;
  unreadByActorIds: readonly string[];
  updatedAt: string;
}>;

export type StoredDecisionOperationBinding = Readonly<{
  tenantId: string;
  actorId: string;
  operationId: string;
  decisionId: string;
  submittedDecisionVersion: number;
  selectedOptionIds: readonly string[];
  committedDecisionVersion?: number | null;
  createdAt: string;
}>;

// ---------------------------------------------------------------------------
// Home Persistence Port
// ---------------------------------------------------------------------------

export interface HomeStorePort {
  getBriefForDay(
    tenantId: string,
    day: string,
    tz: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly StoredHomeBriefRecord[]>;

  listTasksByTenant(
    tenantId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly StoredHomeTaskRecord[]>;

  getTask(
    tenantId: string,
    taskId: string,
    tx?: Wb30TransactionContext,
  ): Promise<StoredHomeTaskRecord | null>;

  saveTask(
    task: StoredHomeTaskRecord,
    tx?: Wb30TransactionContext,
  ): Promise<void>;

  listDecisionsByTenant(
    tenantId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly StoredDecisionRecord[]>;

  getDecision(
    tenantId: string,
    decisionId: string,
    tx?: Wb30TransactionContext,
  ): Promise<StoredDecisionRecord | null>;

  saveDecision(
    decision: StoredDecisionRecord,
    tx?: Wb30TransactionContext,
  ): Promise<void>;

  listDeferralsForActor(
    tenantId: string,
    actorId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly StoredDecisionDeferralRecord[]>;

  getDeferral(
    tenantId: string,
    actorId: string,
    decisionId: string,
    tx?: Wb30TransactionContext,
  ): Promise<StoredDecisionDeferralRecord | null>;

  saveDeferral(
    deferral: StoredDecisionDeferralRecord,
    tx?: Wb30TransactionContext,
  ): Promise<void>;

  clearDeferralsForDecision(
    tenantId: string,
    decisionId: string,
    clearedAt: string,
    tx?: Wb30TransactionContext,
  ): Promise<number>;

  getDecisionSource(
    tenantId: string,
    decisionId: string,
    decisionVersion: number,
    tx?: Wb30TransactionContext,
  ): Promise<StoredDecisionSourceRecord | null>;

  listUnreadUpdatesByTenant(
    tenantId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly StoredUnreadUpdateRecord[]>;

  getDecisionOperationBinding(
    tenantId: string,
    actorId: string,
    operationId: string,
    tx?: Wb30TransactionContext,
  ): Promise<StoredDecisionOperationBinding | null>;

  saveDecisionOperationBinding(
    binding: StoredDecisionOperationBinding,
    tx?: Wb30TransactionContext,
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Service Ports & Public Interface
// ---------------------------------------------------------------------------

export type HomeServicePorts = Readonly<{
  store: HomeStorePort;
  authorize: Wb30AuthorizeFn;
  operationStore: OperationStorePort;
  auditStore: AuditPort;
  outboxStore: OutboxPort;
  clock: ClockPort;
  transactionRunner: TransactionRunnerPort;
  /** Optional A1 ThreadReadPort to live-verify original source messages by explicit Wb30Ref. */
  threadReadPort?: ThreadReadPort;
}>;

export type ReconcileDecisionOperationInput = Readonly<{
  decisionId: string;
  operationId: string;
  expectedDecisionVersion: number;
  expectedSelectedOptionIds: readonly string[];
}>;

export type RecordDecisionSubmissionCmd = Wb30Cmd &
  Readonly<{
    decisionId: string;
    expectedDecisionVersion: number;
    selectedOptionIds: readonly string[];
    rejectWithError?: Readonly<{
      code: 'REVISION_CONFLICT' | 'VALIDATION_ERROR' | 'FORBIDDEN';
      message: string;
      retryable?: boolean;
    }>;
  }>;

export type RecordDecisionSubmissionResult = Readonly<{
  receipt: Wb30Receipt;
  decisionId: string;
  decisionVersion: number;
  revision: string;
  selectedOptionIds: readonly string[];
  clearedDeferralCount: number;
}>;

export interface HomeService {
  getHome(
    actor: Wb30ActorContext,
    query?: Partial<GetHomeQuery>,
  ): Promise<Wb30Result<GetHomeResult>>;

  setTaskCompletion(
    actor: Wb30ActorContext,
    cmd: SetTaskCompletionCmd,
  ): Promise<Wb30Result<SetTaskCompletionResult>>;

  getDecisionSource(
    actor: Wb30ActorContext,
    decisionId: string,
  ): Promise<Wb30Result<GetDecisionSourceResult>>;

  setDecisionDeferral(
    actor: Wb30ActorContext,
    cmd: SetDecisionDeferralCmd,
  ): Promise<Wb30Result<SetDecisionDeferralResult>>;

  reconcileDecisionOperation(
    actor: Wb30ActorContext,
    input: ReconcileDecisionOperationInput,
  ): Promise<Wb30Result<DecisionReconcileResult>>;

  /**
   * Records a server-side decision submission bound to `operationId` in the same
   * transactional kernel (`wb30_operations` + binding + automatic deferral cleanup),
   * preserving 100% compatibility with existing `/api/plane1/decisions/:id/submit`.
   */
  recordDecisionSubmission(
    actor: Wb30ActorContext,
    cmd: RecordDecisionSubmissionCmd,
  ): Promise<Wb30Result<RecordDecisionSubmissionResult>>;
}
