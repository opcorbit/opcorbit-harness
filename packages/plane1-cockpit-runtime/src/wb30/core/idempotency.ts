/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Transactional idempotency and command execution kernel for OOH-WB1230-BE.
 *
 * Security & atomicity guarantees:
 * 1. Re-verifies authorization on EVERY call (including same-key replays and GET /operations/:id).
 * 2. Enforces unique key (tenantId, actorId, operationId) + action + canonical payload SHA-256.
 * 3. Serializes concurrent same-key writes so business mutation executes strictly once.
 * 4. Rejects same-key altered payloads with 409 IDEMPOTENCY_PAYLOAD_MISMATCH and zero side effects.
 * 5. Atomically persists business mutation + wb30_operations + sanitized wb30_audit + wb30_outbox.
 */

import {
  wb30Err,
  wb30Ok,
  type Wb30ActorContext,
  type Wb30AuditRecord,
  type Wb30Cmd,
  type Wb30Error,
  type Wb30ErrorHttpStatus,
  type Wb30OperationRecord,
  type Wb30OutboxEvent,
  type Wb30Receipt,
  type Wb30Result,
  type Wb30Space,
  type Wb30SuccessHttpStatus,
} from './contracts.ts';
import type {
  AuditPort,
  ClockPort,
  OperationStorePort,
  OutboxPort,
  StoredOperationEntry,
  StoredOperationKey,
  TransactionRunnerPort,
  Wb30TransactionContext,
} from './ports.ts';
import {
  assertNoForbiddenKeys,
  hashCanonicalPayload,
  isValidWb30Identifier,
  parseCmd,
  sha256Hex,
  WB30_FORBIDDEN_KEYS,
} from './schema.ts';

export type Wb30AuthorizeFn = (
  actor: Wb30ActorContext,
  space: Wb30Space | null,
) => Promise<Wb30Result<void>>;

export type Wb30OutboxEventDraft = Readonly<{
  eventType: string;
  payload?: Readonly<Record<string, unknown>>;
}>;

export type Wb30CommandExecutionOutcome<TData> =
  | Readonly<{
      ok: true;
      resourceId: string;
      revision: string;
      receiptId?: string;
      httpStatus?: Wb30SuccessHttpStatus;
      buildData: (receipt: Wb30Receipt) => TData;
      auditMetadata?: Readonly<Record<string, unknown>>;
      outboxEvents?: readonly Wb30OutboxEventDraft[];
    }>
  | Readonly<{
      ok: false;
      error: Wb30Error;
      persistRejection?: boolean;
      resourceId?: string | null;
      revision?: string | null;
      auditMetadata?: Readonly<Record<string, unknown>>;
    }>;

export type ExecuteIdempotentCommandOptions<TInput, TData> = Readonly<{
  actor: Wb30ActorContext;
  action: string;
  cmd: Wb30Cmd;
  payload: TInput;
  authorize: Wb30AuthorizeFn;
  operationStore: OperationStorePort;
  auditStore: AuditPort;
  outboxStore: OutboxPort;
  clock: ClockPort;
  transactionRunner: TransactionRunnerPort;
  auditMetadata?: Readonly<Record<string, unknown>>;
  recordDeniedAudit?: boolean;
  execute: (
    tx: Wb30TransactionContext,
    parsedCmd: Wb30Cmd,
  ) => Promise<Wb30CommandExecutionOutcome<TData>>;
}>;

export type LookupOperationOptions = Readonly<{
  actor: Wb30ActorContext;
  operationId: string;
  authorize: Wb30AuthorizeFn;
  operationStore: OperationStorePort;
  clock: ClockPort;
}>;

// ---------------------------------------------------------------------------
// Audit Metadata Sanitization (Metadata-Only · Zero Credentials / Private Chat)
// ---------------------------------------------------------------------------

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(WB30_FORBIDDEN_KEYS);

const METERING_TOKEN_COUNT_KEYS: ReadonlySet<string> = new Set([
  'inputtokens',
  'outputtokens',
  'totaltokens',
  'billedtokens',
]);

const STRIPPED_EXACT_KEYS: ReadonlySet<string> = new Set([
  'text',
  'body',
  'content',
  'prompt',
  'prompttext',
  'messagetext',
  'firstmessage',
  'messages',
  'excerpt',
  'selectedexcerpt',
  'privatechat',
  'rawtext',
  'reply',
  'instruction',
  'instructions',
  'systemprompt',
  'transcript',
  'chatbody',
  'cookie',
  'cookies',
  'authorization',
  'password',
  'passwd',
  'secret',
  'secrets',
  'token',
  'tokens',
  'apikey',
  'privatekey',
  'accesskey',
  'credential',
  'credentials',
  'bearer',
  'sessiontoken',
  'csrftoken',
  'refreshtoken',
  'idtoken',
]);

const SENSITIVE_SUBSTRINGS = [
  'secret',
  'password',
  'passwd',
  'apikey',
  'api_key',
  'privatekey',
  'private_key',
  'accesskey',
  'access_key',
  'credential',
  'authorization',
  'cookie',
  'bearer',
  'privatechat',
  'prompttext',
  'systemprompt',
  'messagetext',
] as const;

const INLINE_SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----/g,
] as const;

function shouldStripAuditKey(key: string, value: unknown): boolean {
  if (FORBIDDEN_KEY_SET.has(key)) {
    return true;
  }
  const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, '');
  const compact = normalized.replace(/_/g, '');
  if (METERING_TOKEN_COUNT_KEYS.has(compact) && typeof value === 'number') {
    return false;
  }
  if (STRIPPED_EXACT_KEYS.has(compact)) {
    return true;
  }
  if (compact.includes('token') && !METERING_TOKEN_COUNT_KEYS.has(compact)) {
    return true;
  }
  for (const sub of SENSITIVE_SUBSTRINGS) {
    if (normalized.includes(sub) || compact.includes(sub)) {
      return true;
    }
  }
  return false;
}

function sanitizeAuditValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (depth > 16) {
    return '[TRUNCATED]';
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    let clean = value;
    for (const pattern of INLINE_SECRET_PATTERNS) {
      clean = clean.replace(pattern, '[REDACTED]');
    }
    return clean;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return '[CYCLIC]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        const sanitized = sanitizeAuditValue(item, depth + 1, seen);
        if (sanitized !== undefined) {
          out.push(sanitized);
        }
      }
      return Object.freeze(out);
    }

    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      if (!Object.hasOwn(record, key)) {
        continue;
      }
      const rawChild = record[key];
      if (rawChild === undefined || shouldStripAuditKey(key, rawChild)) {
        continue;
      }
      const sanitized = sanitizeAuditValue(rawChild, depth + 1, seen);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return Object.freeze(out);
  } finally {
    seen.delete(value);
  }
}

/**
 * Strips credentials, secrets, and private chat text bodies from audit metadata.
 */
export function sanitizeWb30AuditMetadata(
  input?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (!input) {
    return Object.freeze({});
  }
  const sanitized = sanitizeAuditValue(input, 0, new WeakSet<object>());
  if (
    sanitized === null ||
    typeof sanitized !== 'object' ||
    Array.isArray(sanitized)
  ) {
    return Object.freeze({});
  }
  return sanitized as Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Per-Store Per-Key Concurrency Mutex
// ---------------------------------------------------------------------------

const storeLocks = new WeakMap<OperationStorePort, Map<string, Promise<void>>>();

function getKeyLockMap(store: OperationStorePort): Map<string, Promise<void>> {
  let map = storeLocks.get(store);
  if (!map) {
    map = new Map<string, Promise<void>>();
    storeLocks.set(store, map);
  }
  return map;
}

async function withOperationKeyLock<T>(
  store: OperationStorePort,
  key: StoredOperationKey,
  fn: () => Promise<T>,
): Promise<T> {
  const map = getKeyLockMap(store);
  const compositeKey = `${key.tenantId}\u0000${key.actorId}\u0000${key.operationId}`;
  const previous = map.get(compositeKey) ?? Promise.resolve();

  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => current);
  map.set(compositeKey, chained);

  await previous;
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (map.get(compositeKey) === chained) {
      map.delete(compositeKey);
    }
  }
}

// ---------------------------------------------------------------------------
// Replay / Stored Entry Resolution Helpers
// ---------------------------------------------------------------------------

function resolveExistingEntry<TData>(
  existing: StoredOperationEntry,
  action: string,
  payloadSha256: string,
): Wb30Result<TData> {
  if (existing.action !== action || existing.payloadSha256 !== payloadSha256) {
    return wb30Err(
      'IDEMPOTENCY_PAYLOAD_MISMATCH',
      'Operation ID was already used with a different action or payload.',
      {
        operationId: existing.operationId,
        retryable: false,
      },
    );
  }

  if (existing.state === 'committed') {
    const replayStatus: Wb30SuccessHttpStatus =
      existing.httpStatus === 201 ? 200 : (existing.httpStatus as Wb30SuccessHttpStatus);
    return wb30Ok(existing.responseData as TData, replayStatus, true);
  }

  if (existing.state === 'rejected') {
    const errorCode = existing.errorCode ?? 'VALIDATION_ERROR';
    const httpStatus = existing.httpStatus as Wb30ErrorHttpStatus;
    return wb30Err(errorCode, existing.errorMessage ?? 'Operation was rejected.', {
      httpStatus,
      retryable: existing.retryable,
      operationId: existing.operationId,
    });
  }

  return wb30Err(
    'OPERATION_PENDING',
    'Operation with this operationId is currently pending.',
    {
      retryable: true,
      operationId: existing.operationId,
    },
  );
}

function buildAuditRecord(params: {
  actor: Wb30ActorContext;
  operationId: string;
  action: string;
  space: Wb30Space;
  resourceId: string | null;
  revision: string | null;
  outcome: Wb30AuditRecord['outcome'];
  errorCode: Wb30AuditRecord['errorCode'];
  metadata?: Readonly<Record<string, unknown>>;
  createdAt: string;
  salt: string;
}): Wb30AuditRecord {
  const auditId = `aud_${sha256Hex(
    `${params.actor.tenantId}:${params.actor.actorId}:${params.operationId}:${params.action}:${params.outcome}:${params.createdAt}:${params.salt}`,
  ).slice(0, 24)}`;

  return Object.freeze({
    auditId,
    tenantId: params.actor.tenantId,
    actorId: params.actor.actorId,
    actorRole: params.actor.role,
    deploymentId: params.actor.deploymentId,
    bootGeneration: params.actor.bootGeneration,
    policyEpoch: params.actor.policyEpoch,
    controlEpoch: params.actor.controlEpoch,
    operationId: params.operationId,
    action: params.action,
    space: params.space,
    resourceId: params.resourceId,
    revision: params.revision,
    outcome: params.outcome,
    errorCode: params.errorCode,
    metadata: sanitizeWb30AuditMetadata(params.metadata),
    createdAt: params.createdAt,
  });
}

async function tryAppendDeniedAudit(
  auditStore: AuditPort,
  record: Wb30AuditRecord,
): Promise<void> {
  try {
    await auditStore.append(record);
  } catch {
    // Never mask an authorization denial behind an auxiliary audit failure.
  }
}

// ---------------------------------------------------------------------------
// Public API: executeIdempotentCommand & lookupOperation
// ---------------------------------------------------------------------------

export async function executeIdempotentCommand<TInput, TData>(
  options: ExecuteIdempotentCommandOptions<TInput, TData>,
): Promise<Wb30Result<TData>> {
  const {
    actor,
    action,
    cmd,
    payload,
    authorize,
    operationStore,
    auditStore,
    outboxStore,
    clock,
    transactionRunner,
    auditMetadata,
    recordDeniedAudit = true,
    execute,
  } = options;

  if (!isValidWb30Identifier(action)) {
    return wb30Err('VALIDATION_ERROR', 'action must be a valid identifier.');
  }

  // 1. Always re-verify base actor authentication & revocation FIRST (even before replay checks).
  const baseAuth = await authorize(actor, null);
  if (!baseAuth.ok) {
    if (recordDeniedAudit) {
      const fallbackSpace: Wb30Space = Object.freeze({ kind: 'personal' });
      const opId =
        typeof cmd === 'object' &&
        cmd !== null &&
        Object.hasOwn(cmd, 'operationId') &&
        isValidWb30Identifier((cmd as Record<string, unknown>).operationId)
          ? ((cmd as Record<string, unknown>).operationId as string)
          : 'invalid_operation_id';
      await tryAppendDeniedAudit(
        auditStore,
        buildAuditRecord({
          actor,
          operationId: opId,
          action,
          space: fallbackSpace,
          resourceId: null,
          revision: null,
          outcome: 'denied',
          errorCode: baseAuth.error.code,
          metadata: auditMetadata,
          createdAt: clock.nowIso(),
          salt: 'base-auth-denied',
        }),
      );
    }
    return baseAuth;
  }

  // 2. Strictly parse cmd and guard payload against prototype pollution.
  const parsedCmdResult = parseCmd(cmd);
  if (!parsedCmdResult.ok) {
    return parsedCmdResult;
  }
  const parsedCmd = parsedCmdResult.data;

  const payloadGuard = assertNoForbiddenKeys(payload, 'payload');
  if (!payloadGuard.ok) {
    return payloadGuard;
  }

  // 3. Re-verify space/project authorization BEFORE inspecting or returning any existing receipt.
  const spaceAuth = await authorize(actor, parsedCmd.space);
  if (!spaceAuth.ok) {
    if (recordDeniedAudit) {
      await tryAppendDeniedAudit(
        auditStore,
        buildAuditRecord({
          actor,
          operationId: parsedCmd.operationId,
          action,
          space: parsedCmd.space,
          resourceId: null,
          revision: null,
          outcome: 'denied',
          errorCode: spaceAuth.error.code,
          metadata: auditMetadata,
          createdAt: clock.nowIso(),
          salt: 'space-auth-denied',
        }),
      );
    }
    return spaceAuth;
  }

  // 4. Enforce read-only / reviewer write block (403 READ_ONLY_ROLE).
  if (actor.role === 'readonly' || actor.role === 'reviewer') {
    const readOnlyErr = wb30Err<TData>(
      'READ_ONLY_ROLE',
      `Role "${actor.role}" is not permitted to perform write action "${action}".`,
      { operationId: parsedCmd.operationId, retryable: false },
    );
    if (recordDeniedAudit) {
      await tryAppendDeniedAudit(
        auditStore,
        buildAuditRecord({
          actor,
          operationId: parsedCmd.operationId,
          action,
          space: parsedCmd.space,
          resourceId: null,
          revision: null,
          outcome: 'denied',
          errorCode: 'READ_ONLY_ROLE',
          metadata: auditMetadata,
          createdAt: clock.nowIso(),
          salt: 'readonly-denied',
        }),
      );
    }
    return readOnlyErr;
  }

  // 5. Canonicalize full request envelope and compute SHA-256 fingerprint.
  let payloadSha256: string;
  try {
    payloadSha256 = hashCanonicalPayload({
      action,
      space: parsedCmd.space,
      expectedRevision: parsedCmd.expectedRevision,
      expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
      payload,
    });
  } catch (err) {
    return wb30Err(
      'VALIDATION_ERROR',
      err instanceof Error ? err.message : 'Payload cannot be canonicalized.',
      { operationId: parsedCmd.operationId },
    );
  }

  const opKey: StoredOperationKey = Object.freeze({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    operationId: parsedCmd.operationId,
  });

  // 6. Per-key single-flight serialization so concurrent same-key writes execute strictly once.
  return withOperationKeyLock(operationStore, opKey, async () => {
    // Re-check authorization after waiting on lock to close revocation TOCTOU windows.
    const lockedAuth = await authorize(actor, parsedCmd.space);
    if (!lockedAuth.ok) {
      return lockedAuth;
    }

    const existingBeforeTx = await operationStore.get(opKey);
    if (existingBeforeTx !== null) {
      return resolveExistingEntry<TData>(existingBeforeTx, action, payloadSha256);
    }

    return transactionRunner.runInTransaction(async (tx) => {
      const startedAt = clock.nowIso();
      const begin = await operationStore.tryBegin(
        {
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          operationId: parsedCmd.operationId,
          action,
          space: parsedCmd.space,
          payloadSha256,
          createdAt: startedAt,
          updatedAt: startedAt,
        },
        tx,
      );

      if (begin.status === 'existing') {
        return resolveExistingEntry<TData>(begin.entry, action, payloadSha256);
      }

      const outcome = await execute(tx, parsedCmd);
      const finishedAt = clock.nowIso();

      if (!outcome.ok) {
        const errorWithOpId: Wb30Error = Object.freeze({
          ...outcome.error,
          operationId: outcome.error.operationId ?? parsedCmd.operationId,
        });

        if (outcome.persistRejection !== false) {
          await operationStore.markRejected(
            opKey,
            {
              errorCode: errorWithOpId.code,
              httpStatus: errorWithOpId.httpStatus,
              errorMessage: errorWithOpId.message,
              retryable: errorWithOpId.retryable,
              resourceId: outcome.resourceId ?? null,
              revision: outcome.revision ?? null,
              updatedAt: finishedAt,
            },
            tx,
          );
        }

        await auditStore.append(
          buildAuditRecord({
            actor,
            operationId: parsedCmd.operationId,
            action,
            space: parsedCmd.space,
            resourceId: outcome.resourceId ?? null,
            revision: outcome.revision ?? null,
            outcome: 'rejected',
            errorCode: errorWithOpId.code,
            metadata: { ...auditMetadata, ...outcome.auditMetadata },
            createdAt: finishedAt,
            salt: 'tx-rejected',
          }),
          tx,
        );

        return Object.freeze({
          ok: false,
          httpStatus: errorWithOpId.httpStatus,
          error: errorWithOpId,
        });
      }

      const successStatus: Wb30SuccessHttpStatus = outcome.httpStatus ?? 200;
      const receipt: Wb30Receipt = Object.freeze({
        operationId: parsedCmd.operationId,
        resourceId: outcome.resourceId,
        revision: outcome.revision,
        receiptId:
          outcome.receiptId ??
          `rcpt_${sha256Hex(
            `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${outcome.resourceId}:${outcome.revision}`,
          ).slice(0, 24)}`,
        persistedAt: finishedAt,
        serverVerified: true,
      });

      const data = outcome.buildData(receipt);

      await operationStore.markCommitted(
        opKey,
        {
          resourceId: outcome.resourceId,
          revision: outcome.revision,
          receipt,
          responseData: data,
          httpStatus: successStatus,
          updatedAt: finishedAt,
        },
        tx,
      );

      await auditStore.append(
        buildAuditRecord({
          actor,
          operationId: parsedCmd.operationId,
          action,
          space: parsedCmd.space,
          resourceId: outcome.resourceId,
          revision: outcome.revision,
          outcome: 'committed',
          errorCode: null,
          metadata: { ...auditMetadata, ...outcome.auditMetadata },
          createdAt: finishedAt,
          salt: 'tx-committed',
        }),
        tx,
      );

      const drafts = outcome.outboxEvents ?? [];
      for (let i = 0; i < drafts.length; i += 1) {
        const draft = drafts[i];
        if (!draft) {
          continue;
        }
        const seq = i + 1;
        const dedupeKey = `${parsedCmd.operationId}:${seq}`;
        const event: Wb30OutboxEvent = Object.freeze({
          eventId: `evt_${sha256Hex(
            `${actor.tenantId}:${parsedCmd.operationId}:${seq}:${draft.eventType}`,
          ).slice(0, 24)}`,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          operationId: parsedCmd.operationId,
          seq,
          eventType: draft.eventType,
          space: parsedCmd.space,
          resourceId: outcome.resourceId,
          revision: outcome.revision,
          dedupeKey,
          payload: sanitizeWb30AuditMetadata(draft.payload),
          createdAt: finishedAt,
        });
        await outboxStore.append(event, tx);
      }

      return wb30Ok(data, successStatus, false);
    });
  });
}

/**
 * Drives `GET /api/plane1/ip01/wb30/operations/:id`.
 * Re-verifies actor authorization (including revocation and space visibility) on every read.
 */
export async function lookupOperation(
  options: LookupOperationOptions,
): Promise<Wb30Result<Wb30OperationRecord>> {
  const { actor, operationId, authorize, operationStore, clock } = options;

  const baseAuth = await authorize(actor, null);
  if (!baseAuth.ok) {
    return baseAuth;
  }

  if (!isValidWb30Identifier(operationId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'operationId must be a valid identifier.',
    );
  }

  const entry = await operationStore.get({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    operationId,
  });

  if (entry === null) {
    return wb30Ok(
      Object.freeze({
        operationId,
        state: 'unknown',
        updatedAt: clock.nowIso(),
      }),
      200,
    );
  }

  // Re-verify space access so losing project membership blocks reading stale project receipts.
  const spaceAuth = await authorize(actor, entry.space);
  if (!spaceAuth.ok) {
    return spaceAuth;
  }

  if (entry.state === 'committed' && entry.receipt !== null) {
    return wb30Ok(
      Object.freeze({
        operationId: entry.operationId,
        state: 'committed',
        action: entry.action,
        receipt: entry.receipt,
        resourceId: entry.resourceId ?? entry.receipt.resourceId,
        revision: entry.revision ?? entry.receipt.revision,
        updatedAt: entry.updatedAt,
      }),
      200,
    );
  }

  if (entry.state === 'rejected') {
    return wb30Ok(
      Object.freeze({
        operationId: entry.operationId,
        state: 'rejected',
        action: entry.action,
        errorCode: entry.errorCode ?? 'VALIDATION_ERROR',
        httpStatus: entry.httpStatus as Wb30ErrorHttpStatus,
        reason: entry.errorMessage ?? 'Operation was rejected.',
        retryable: entry.retryable,
        ...(entry.resourceId !== null ? { resourceId: entry.resourceId } : {}),
        ...(entry.revision !== null ? { revision: entry.revision } : {}),
        updatedAt: entry.updatedAt,
      }),
      200,
    );
  }

  return wb30Ok(
    Object.freeze({
      operationId: entry.operationId,
      state: 'pending',
      action: entry.action,
      ...(entry.resourceId !== null ? { resourceId: entry.resourceId } : {}),
      ...(entry.revision !== null ? { revision: entry.revision } : {}),
      updatedAt: entry.updatedAt,
    }),
    200,
  );
}
