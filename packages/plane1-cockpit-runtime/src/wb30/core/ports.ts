/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Cross-slice frozen ports and collision-safe WB30 route registry.
 * Enables Wave A1-A4 and Wave B1-B4 slices to compose without touching `server.ts`.
 */

import {
  WB30_ROUTE_PREFIX,
  type BotCapabilities,
  type BotLifecycleState,
  type BotRuntimeState,
  type Wb30ActorContext,
  type Wb30AttachmentSelectionSpec,
  type Wb30AuditRecord,
  type Wb30ErrorCode,
  type Wb30ErrorHttpStatus,
  type Wb30HttpStatus,
  type Wb30KnowledgeContextRef,
  type Wb30OutboxEvent,
  type Wb30Receipt,
  type Wb30Ref,
  type Wb30Result,
  type Wb30RunState,
  type Wb30RunStep,
  type Wb30RunUsage,
  type Wb30Space,
  type Wb30SuccessHttpStatus,
} from './contracts.ts';
import { WB30_FORBIDDEN_KEYS } from './schema.ts';

// ---------------------------------------------------------------------------
// 1. Transaction Context & Runner Port
// ---------------------------------------------------------------------------

export interface Wb30TransactionContext {
  readonly txId: string;
}

export interface TransactionRunnerPort {
  runInTransaction<T>(fn: (tx: Wb30TransactionContext) => Promise<T>): Promise<T>;
}

// ---------------------------------------------------------------------------
// 2. Cross-Slice Domain Ports (A4->A1, A1->A3, A3->A1, B4->A3)
// ---------------------------------------------------------------------------

export type BotPolicyCheckResult = Readonly<{
  botId: string;
  space: Wb30Space;
  botRevision: string;
  permissionRevision: string;
  modelRevision: string;
  knowledgeRevision: string;
  policyEpoch: number;
  lifecycle: BotLifecycleState;
  runtime: BotRuntimeState;
  capabilities: BotCapabilities;
  configuredModelId: string;
}>;

/**
 * A4 -> A1 port: atomically re-verifies bot visibility, lifecycle, runtime
 * capabilities, and revision before accepting any new conversation or turn.
 */
export interface BotPolicyPort {
  getBotPolicy(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space: Wb30Space }>,
  ): Promise<Wb30Result<BotPolicyCheckResult>>;

  assertCanStart(
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      space: Wb30Space;
      expectedBotRevision?: string | null;
    }>,
  ): Promise<Wb30Result<BotPolicyCheckResult>>;
}

export type ThreadMessageSnapshot = Readonly<{
  ref: Wb30Ref;
  role: 'user' | 'assistant' | 'system';
  authorId: string;
  text: string;
  createdAt: string;
  runId: string | null;
  requestId: string | null;
  attachmentIds: readonly string[];
  sourceLinkKey: string | null;
}>;

/**
 * A1 -> A3 port: reads messages strictly by explicit Ref/IDs.
 * On miss or authorization failure, MUST return 404/403 and NEVER fall back to the latest message.
 */
export interface ThreadReadPort {
  getMessageByRef(
    actor: Wb30ActorContext,
    ref: Wb30Ref,
  ): Promise<Wb30Result<ThreadMessageSnapshot>>;

  getMessagesByIds(
    actor: Wb30ActorContext,
    input: Readonly<{
      space: Wb30Space;
      botId: string;
      conversationId: string;
      messageIds: readonly string[];
    }>,
  ): Promise<Wb30Result<readonly ThreadMessageSnapshot[]>>;
}

export type ContextManifestSnapshot = Readonly<{
  contextRevision: string;
  space: Wb30Space;
  botId: string;
  conversationId: string;
  messageIds: readonly string[];
  selections: readonly Wb30AttachmentSelectionSpec[];
  knowledgeRefs: readonly Wb30KnowledgeContextRef[];
  noTransfer: boolean;
  createdAt: string;
}>;

/**
 * A3 -> A1 port: resolves a staged contextRevision for the next turn while
 * re-checking actor read authorization on all referenced artifacts/messages.
 */
export interface ContextManifestPort {
  resolveContextManifest(
    actor: Wb30ActorContext,
    input: Readonly<{
      space: Wb30Space;
      botId: string;
      conversationId: string;
      contextRevision: string;
    }>,
  ): Promise<Wb30Result<ContextManifestSnapshot>>;
}

export type ConfirmedKnowledgeItem = Readonly<{
  knowledgeId: string;
  kind: 'library' | 'preference';
  revision: string;
  scope: Wb30Space;
  label: string;
  excerpt: string;
  sourceRef?: Wb30Ref | null;
}>;

/**
 * B4 -> A3 port: returns ONLY confirmed and in-scope knowledge / preferences.
 */
export interface KnowledgeRefPort {
  listConfirmedKnowledge(
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      space: Wb30Space;
      requestedRefs?: readonly Wb30KnowledgeContextRef[];
    }>,
  ): Promise<Wb30Result<readonly ConfirmedKnowledgeItem[]>>;
}

// ---------------------------------------------------------------------------
// 3. Infrastructure Ports (Operations, Audit, Outbox, Clock, OfflineExecutor)
// ---------------------------------------------------------------------------

export type StoredOperationKey = Readonly<{
  tenantId: string;
  actorId: string;
  operationId: string;
}>;

export type StoredOperationEntry = Readonly<{
  tenantId: string;
  actorId: string;
  operationId: string;
  action: string;
  space: Wb30Space;
  payloadSha256: string;
  state: 'pending' | 'committed' | 'rejected';
  resourceId: string | null;
  revision: string | null;
  receipt: Wb30Receipt | null;
  responseData: unknown;
  httpStatus: Wb30HttpStatus;
  errorCode: Wb30ErrorCode | null;
  errorMessage: string | null;
  retryable: boolean;
  createdAt: string;
  updatedAt: string;
}>;

export type OperationBeginInput = Readonly<{
  tenantId: string;
  actorId: string;
  operationId: string;
  action: string;
  space: Wb30Space;
  payloadSha256: string;
  createdAt: string;
  updatedAt: string;
}>;

export type OperationBeginResult =
  | Readonly<{ status: 'acquired'; entry: StoredOperationEntry }>
  | Readonly<{ status: 'existing'; entry: StoredOperationEntry }>;

export interface OperationStorePort {
  get(
    key: StoredOperationKey,
    tx?: Wb30TransactionContext,
  ): Promise<StoredOperationEntry | null>;

  tryBegin(
    input: OperationBeginInput,
    tx?: Wb30TransactionContext,
  ): Promise<OperationBeginResult>;

  markCommitted(
    key: StoredOperationKey,
    update: Readonly<{
      resourceId: string;
      revision: string;
      receipt: Wb30Receipt;
      responseData: unknown;
      httpStatus: Wb30SuccessHttpStatus;
      updatedAt: string;
    }>,
    tx?: Wb30TransactionContext,
  ): Promise<StoredOperationEntry>;

  markRejected(
    key: StoredOperationKey,
    update: Readonly<{
      errorCode: Wb30ErrorCode;
      httpStatus: Wb30ErrorHttpStatus;
      errorMessage: string;
      retryable: boolean;
      resourceId?: string | null;
      revision?: string | null;
      updatedAt: string;
    }>,
    tx?: Wb30TransactionContext,
  ): Promise<StoredOperationEntry>;
}

export interface AuditPort {
  append(record: Wb30AuditRecord, tx?: Wb30TransactionContext): Promise<void>;
  listByTenant(
    tenantId: string,
    filter?: Readonly<{
      actorId?: string;
      operationId?: string;
      action?: string;
    }>,
  ): Promise<readonly Wb30AuditRecord[]>;
}

export interface OutboxPort {
  append(
    event: Wb30OutboxEvent,
    tx?: Wb30TransactionContext,
  ): Promise<Readonly<{ inserted: boolean }>>;
  listByOperation(
    tenantId: string,
    operationId: string,
  ): Promise<readonly Wb30OutboxEvent[]>;
}

export interface ClockPort {
  readonly timezone: string;
  nowIso(): string;
  nowMs(): number;
  todayDateString(tz?: string): string;
}

export type OfflineExecutorStartInput = Readonly<{
  runId: string;
  requestId: string;
  tenantId: string;
  actorId: string;
  ref: Wb30Ref;
  configuredModelId: string;
  promptText: string;
  contextMessageIds: readonly string[];
  contextSelections: readonly Wb30AttachmentSelectionSpec[];
  knowledgeRefs: readonly Wb30KnowledgeContextRef[];
  noTransfer: boolean;
}>;

export type OfflineExecutorObservation = Readonly<{
  runId: string;
  requestId: string;
  ref: Wb30Ref;
  configuredModelId: string;
  actualExecutionChannel: 'offline-stub';
  actualModelVersion: string;
  state: Wb30RunState;
  steps: readonly Wb30RunStep[];
  startedAt: string;
  endedAt: string | null;
  stopReceiptId: string | null;
  usage: Wb30RunUsage;
  failureReason: string | null;
  receivedInput: OfflineExecutorStartInput;
}>;

export interface OfflineExecutorPort {
  readonly realModelCalls: number;
  startRun(input: OfflineExecutorStartInput): Promise<OfflineExecutorObservation>;
  requestStop(
    runId: string,
    input: Readonly<{ operationId: string; reason: string }>,
  ): Promise<Wb30Result<OfflineExecutorObservation>>;
  getRun(runId: string): Promise<OfflineExecutorObservation | null>;
  listObservedRequests(): readonly OfflineExecutorStartInput[];
}

// ---------------------------------------------------------------------------
// 4. Collision-Safe WB30 Route Registry
// ---------------------------------------------------------------------------

export type Wb30HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export type Wb30SliceName =
  | 'core'
  | 'thread'
  | 'home'
  | 'evidence'
  | 'directory'
  | 'role'
  | 'access'
  | 'model'
  | 'knowledge';

export type Wb30RouteRequest = Readonly<{
  method: Wb30HttpMethod;
  pathname: string;
  params: Readonly<Record<string, string>>;
  query: Readonly<Record<string, string>>;
  body: unknown;
  actor: Wb30ActorContext;
}>;

export type Wb30RouteHandler<T = unknown> = (
  req: Wb30RouteRequest,
) => Promise<Wb30Result<T>>;

export type Wb30RouteSpec<T = unknown> = Readonly<{
  slice: Wb30SliceName;
  method: Wb30HttpMethod;
  /** Must start with `/api/plane1/ip01/wb30/`. Supports `:param` segments. */
  pattern: string;
  requiresWriteAccess: boolean;
  summary: string;
  handler: Wb30RouteHandler<T>;
}>;

export type Wb30RouteMatch = Readonly<{
  spec: Wb30RouteSpec<unknown>;
  params: Readonly<Record<string, string>>;
}>;

interface CompiledRouteSegment {
  readonly kind: 'static' | 'param';
  readonly value: string;
}

interface CompiledRouteEntry {
  readonly spec: Wb30RouteSpec<unknown>;
  readonly segments: readonly CompiledRouteSegment[];
  readonly canonicalKey: string;
  readonly staticCount: number;
}

const VALID_PARAM_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const VALID_STATIC_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const FORBIDDEN_PARAM_SET: ReadonlySet<string> = new Set(WB30_FORBIDDEN_KEYS);
const REQUIRED_PREFIX_WITH_SLASH = `${WB30_ROUTE_PREFIX}/`;

function compileRoutePattern(pattern: string): {
  segments: readonly CompiledRouteSegment[];
  canonicalPattern: string;
  staticCount: number;
} {
  if (!pattern.startsWith(REQUIRED_PREFIX_WITH_SLASH)) {
    throw new Error(
      `WB30 route pattern must start with "${REQUIRED_PREFIX_WITH_SLASH}", got "${pattern}".`,
    );
  }
  if (
    pattern.endsWith('/') ||
    pattern.includes('?') ||
    pattern.includes('#') ||
    pattern.includes('*') ||
    pattern.includes('//')
  ) {
    throw new Error(`Invalid WB30 route pattern "${pattern}".`);
  }

  const rawSegments = pattern.slice(1).split('/');
  const seenParams = new Set<string>();
  const compiled: CompiledRouteSegment[] = [];
  const canonicalParts: string[] = [];
  let staticCount = 0;

  for (const raw of rawSegments) {
    if (raw.length === 0) {
      throw new Error(`Empty segment in WB30 route pattern "${pattern}".`);
    }
    if (raw.startsWith(':')) {
      const paramName = raw.slice(1);
      if (!VALID_PARAM_NAME_RE.test(paramName) || FORBIDDEN_PARAM_SET.has(paramName)) {
        throw new Error(
          `Invalid parameter name "${paramName}" in WB30 route pattern "${pattern}".`,
        );
      }
      if (seenParams.has(paramName)) {
        throw new Error(
          `Duplicate parameter name ":${paramName}" in WB30 route pattern "${pattern}".`,
        );
      }
      seenParams.add(paramName);
      compiled.push(Object.freeze({ kind: 'param', value: paramName }));
      canonicalParts.push(':*');
    } else {
      if (!VALID_STATIC_SEGMENT_RE.test(raw)) {
        throw new Error(
          `Invalid static segment "${raw}" in WB30 route pattern "${pattern}".`,
        );
      }
      staticCount += 1;
      compiled.push(Object.freeze({ kind: 'static', value: raw }));
      canonicalParts.push(raw);
    }
  }

  return {
    segments: Object.freeze(compiled),
    canonicalPattern: `/${canonicalParts.join('/')}`,
    staticCount,
  };
}

export class Wb30RouterRegistry {
  private readonly entriesByCanonicalKey = new Map<string, CompiledRouteEntry>();
  private readonly entriesByMethod = new Map<Wb30HttpMethod, CompiledRouteEntry[]>();

  register<T = unknown>(spec: Wb30RouteSpec<T>): void {
    const compiled = compileRoutePattern(spec.pattern);
    const canonicalKey = `${spec.method} ${compiled.canonicalPattern}`;
    const existing = this.entriesByCanonicalKey.get(canonicalKey);
    if (existing !== undefined) {
      throw new Error(
        `WB30 route collision for "${spec.method} ${spec.pattern}" (collides with "${existing.spec.method} ${existing.spec.pattern}" from slice "${existing.spec.slice}").`,
      );
    }

    const frozenSpec = Object.freeze({ ...spec }) as Wb30RouteSpec<unknown>;
    const entry: CompiledRouteEntry = Object.freeze({
      spec: frozenSpec,
      segments: compiled.segments,
      canonicalKey,
      staticCount: compiled.staticCount,
    });

    this.entriesByCanonicalKey.set(canonicalKey, entry);
    const list = this.entriesByMethod.get(spec.method) ?? [];
    list.push(entry);
    // Deterministic matching precedence: more static segments match first.
    list.sort((a, b) => {
      if (b.staticCount !== a.staticCount) {
        return b.staticCount - a.staticCount;
      }
      return a.canonicalKey < b.canonicalKey ? -1 : a.canonicalKey > b.canonicalKey ? 1 : 0;
    });
    this.entriesByMethod.set(spec.method, list);
  }

  has(method: Wb30HttpMethod, pattern: string): boolean {
    try {
      const compiled = compileRoutePattern(pattern);
      return this.entriesByCanonicalKey.has(`${method} ${compiled.canonicalPattern}`);
    } catch {
      return false;
    }
  }

  match(method: Wb30HttpMethod, pathname: string): Wb30RouteMatch | null {
    if (
      !pathname.startsWith(REQUIRED_PREFIX_WITH_SLASH) ||
      pathname.includes('?') ||
      pathname.includes('#') ||
      pathname.includes('\u0000')
    ) {
      return null;
    }
    const normalizedPath =
      pathname.length > 1 && pathname.endsWith('/')
        ? pathname.slice(0, -1)
        : pathname;
    const rawSegments = normalizedPath.slice(1).split('/');
    const candidates = this.entriesByMethod.get(method);
    if (!candidates || candidates.length === 0) {
      return null;
    }

    for (const candidate of candidates) {
      if (candidate.segments.length !== rawSegments.length) {
        continue;
      }
      const params: Record<string, string> = Object.create(null) as Record<string, string>;
      let matched = true;

      for (let i = 0; i < candidate.segments.length; i += 1) {
        const expected = candidate.segments[i];
        const actual = rawSegments[i];
        if (expected === undefined || actual === undefined || actual.length === 0) {
          matched = false;
          break;
        }
        if (expected.kind === 'static') {
          if (actual !== expected.value) {
            matched = false;
            break;
          }
        } else {
          let decoded: string;
          try {
            decoded = decodeURIComponent(actual);
          } catch {
            matched = false;
            break;
          }
          if (
            decoded.length === 0 ||
            decoded.includes('/') ||
            decoded.includes('\u0000') ||
            decoded === '.' ||
            decoded === '..'
          ) {
            matched = false;
            break;
          }
          params[expected.value] = decoded;
        }
      }

      if (matched) {
        // Materialize clean plain object with validated non-forbidden keys.
        const safeParams: Record<string, string> = {};
        for (const key of Object.keys(params)) {
          const val = params[key];
          if (val !== undefined && !FORBIDDEN_PARAM_SET.has(key)) {
            safeParams[key] = val;
          }
        }
        return Object.freeze({
          spec: candidate.spec,
          params: Object.freeze(safeParams),
        });
      }
    }

    return null;
  }

  list(): readonly Wb30RouteSpec<unknown>[] {
    const specs: Wb30RouteSpec<unknown>[] = [];
    for (const entry of this.entriesByCanonicalKey.values()) {
      specs.push(entry.spec);
    }
    return Object.freeze(specs);
  }
}
