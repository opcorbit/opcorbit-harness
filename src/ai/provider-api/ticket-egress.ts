import { randomUUID } from 'node:crypto';
import type {
  AuthorizationDestinationSchema,
  AuthorizationPurposeSchema,
} from '@contracts/authorization';
import {
  OneTimeExecutionTicketSchema,
  RecoveryTicketReissueRequestSchema,
  type G02InjectionClass,
  type OneTimeExecutionTicket,
  type RawProviderCapture,
  type RecoveryTicketReissueRequest,
} from '@contracts/executor-ipc';
import type { z } from 'zod';
import {
  G02ValidationError,
  verifyCanonicalArgsMatch,
} from './raw-validator';

export type AuthorizationPurpose = z.infer<typeof AuthorizationPurposeSchema>;
export type AuthorizationDestination = z.infer<
  typeof AuthorizationDestinationSchema
>;

export type ExcludedOperationState = 'pending' | 'unknown' | 'manual_closed';

export interface SyncRevocationStatus {
  revoked: boolean;
  heartbeatExpired?: boolean;
  currentControlEpoch?: number;
  reason?: string;
}

export type SyncRevocationChecker = () => SyncRevocationStatus;

export class RevocationAbortError extends Error {
  readonly code = 'C01_REVOKED_AT_EGRESS';
  readonly heartbeatExpired: boolean;
  readonly currentControlEpoch?: number;

  constructor(
    message: string,
    opts?: { heartbeatExpired?: boolean; currentControlEpoch?: number },
  ) {
    super(message);
    this.name = 'RevocationAbortError';
    this.heartbeatExpired = Boolean(opts?.heartbeatExpired);
    this.currentControlEpoch = opts?.currentControlEpoch;
  }
}

export class G02TicketError extends Error {
  readonly code: string = 'G02_TICKET_REJECTED';
  readonly injectionClass: G02InjectionClass;

  constructor(injectionClass: G02InjectionClass, message: string, code?: string) {
    super(`[G02:${injectionClass}] ${message}`);
    this.name = 'G02TicketError';
    this.injectionClass = injectionClass;
    if (code) {
      this.code = code;
    }
  }
}

/**
 * P1-6: Thrown when a caller attempts to clear ANY permanently excluded operation
 * state (`pending`, `unknown`, or `manual_closed`). Recovery MUST derive a fresh operationId.
 */
export class PermanentExclusionError extends G02TicketError {
  readonly operationId: string;
  readonly excludedState: ExcludedOperationState;

  constructor(operationId: string, state: ExcludedOperationState) {
    super(
      'stale_reconstruction',
      `Operation "${operationId}" is permanently excluded (state=${state}) and cannot be cleared; recovery MUST derive a fresh operationId`,
      'PERMANENT_EXCLUSION_IMMUTABLE',
    );
    this.name = 'PermanentExclusionError';
    this.operationId = operationId;
    this.excludedState = state;
  }
}

/**
 * Creates a synchronous C01 revocation checker backed by a real SharedArrayBuffer + Atomics.load.
 * P1-4: REQUIRES `heartbeatView` and enforces heartbeat liveness fail-closed by default
 * (never skips heartbeat verification when omitted, uninitialized, 0n, or stale).
 */
export function createSharedEpochRevocationChecker(params: {
  epochView: Int32Array;
  epochSlot: number;
  expectedControlEpoch: number;
  heartbeatView: BigInt64Array;
  heartbeatSlot?: number;
  maxHeartbeatAgeMs?: number;
  nowMs?: () => number;
}): SyncRevocationChecker {
  const nowFn = params.nowMs ?? (() => Date.now());
  const heartbeatSlot = params.heartbeatSlot ?? 0;
  const maxAgeMs = params.maxHeartbeatAgeMs ?? 500;

  return () => {
    const currentEpoch = Atomics.load(params.epochView, params.epochSlot);
    if (currentEpoch > params.expectedControlEpoch) {
      return {
        revoked: true,
        currentControlEpoch: currentEpoch,
        reason: `Control epoch tightened (${params.expectedControlEpoch} -> ${currentEpoch})`,
      };
    }

    if (
      !params.heartbeatView ||
      !(params.heartbeatView instanceof BigInt64Array) ||
      heartbeatSlot < 0 ||
      heartbeatSlot >= params.heartbeatView.length ||
      !Number.isFinite(maxAgeMs) ||
      maxAgeMs <= 0
    ) {
      return {
        revoked: true,
        heartbeatExpired: true,
        currentControlEpoch: currentEpoch,
        reason:
          'Control-plane heartbeatView or maxHeartbeatAgeMs is missing/invalid (fail-closed)',
      };
    }

    const lastHeartbeatBig = Atomics.load(params.heartbeatView, heartbeatSlot);
    const lastHeartbeatMs = Number(lastHeartbeatBig);
    const ageMs =
      lastHeartbeatBig <= 0n
        ? Number.POSITIVE_INFINITY
        : nowFn() - lastHeartbeatMs;

    if (lastHeartbeatBig <= 0n || ageMs > maxAgeMs) {
      return {
        revoked: true,
        heartbeatExpired: true,
        currentControlEpoch: currentEpoch,
        reason: `Control-plane heartbeat expired (age=${ageMs}ms > max=${maxAgeMs}ms, fail-closed)`,
      };
    }

    return {
      revoked: false,
      heartbeatExpired: false,
      currentControlEpoch: currentEpoch,
    };
  };
}

/**
 * Lowest write-layer synchronous revocation guard (C01).
 * Executes `checkRevocationSync()` synchronously IMMEDIATELY before invoking `writeBytes`.
 * Guarantees ZERO outbound bytes are emitted if revoked or heartbeat expired.
 */
export function emitBytesWithRevocationGuard(
  payloadBytes: Uint8Array,
  checkRevocationSync: SyncRevocationChecker,
  writeBytes: (bytes: Uint8Array) => void,
): number {
  const status = checkRevocationSync();
  if (status.revoked || status.heartbeatExpired) {
    throw new RevocationAbortError(
      status.reason ??
        (status.heartbeatExpired
          ? 'Control heartbeat expired at lowest write layer (0 bytes emitted)'
          : 'Revoked at lowest write layer (0 bytes emitted)'),
      {
        heartbeatExpired: status.heartbeatExpired,
        currentControlEpoch: status.currentControlEpoch,
      },
    );
  }
  writeBytes(payloadBytes);
  return payloadBytes.byteLength;
}

export interface IssueTicketInput {
  ticketId?: string;
  tenantId: string;
  runId: string;
  callId: string;
  operationId: string;
  toolName: string;
  targetResourceId: string;
  evidenceVersion: number;
  purpose: AuthorizationPurpose;
  destination: AuthorizationDestination;
  policyEpoch: number;
  controlEpoch: number;
  approvalRef: string;
  rawCapture: RawProviderCapture;
  ttlMs?: number;
  nowMs?: number;
}

export interface ConsumeTicketInput {
  ticketId: string;
  runId: string;
  callId: string;
  operationId: string;
  toolName: string;
  targetResourceId: string;
  args: unknown;
  checkRevocationSync: SyncRevocationChecker;
  outboundBytes?: Uint8Array;
  writeBytes?: (bytes: Uint8Array) => void;
  nowMs?: number;
}

export interface ConsumeTicketAsyncInput
  extends Omit<ConsumeTicketInput, 'writeBytes'> {
  writeBytes?: (bytes: Uint8Array) => Promise<void> | void;
}

export interface ConsumeTicketResult {
  ticket: Readonly<OneTimeExecutionTicket>;
  bytesEmitted: number;
}

/**
 * Immutable One-Time Execution Ticket Issuer & Lowest-Layer Egress Guard (G02 + C01 + L196).
 */
export class TicketEgressGuard {
  private readonly tickets = new Map<string, Readonly<OneTimeExecutionTicket>>();
  private readonly operationToTicketId = new Map<string, string>();
  private readonly excludedOperations = new Map<
    string,
    ExcludedOperationState
  >();

  markOperationExcluded(
    operationId: string,
    state: ExcludedOperationState,
  ): void {
    const existing = this.excludedOperations.get(operationId);
    // manual_closed is strictly terminal and permanent
    if (existing === 'manual_closed') {
      return;
    }
    this.excludedOperations.set(operationId, state);
  }

  /**
   * P1-6: ALL THREE of `pending`, `unknown`, and `manual_closed` are PERMANENTLY
   * UN-CLEARABLE. Recovery MUST derive a brand-new `operationId`.
   */
  clearTransientExclusion(operationId: string): void {
    const existing = this.excludedOperations.get(operationId);
    if (
      existing === 'pending' ||
      existing === 'unknown' ||
      existing === 'manual_closed'
    ) {
      throw new PermanentExclusionError(operationId, existing);
    }
  }

  isOperationExcluded(operationId: string): boolean {
    return this.excludedOperations.has(operationId);
  }

  getExcludedOperationsByState(): {
    pending: string[];
    unknown: string[];
    manualClosed: string[];
  } {
    const pending: string[] = [];
    const unknown: string[] = [];
    const manualClosed: string[] = [];
    for (const [opId, state] of this.excludedOperations.entries()) {
      if (state === 'pending') pending.push(opId);
      else if (state === 'unknown') unknown.push(opId);
      else manualClosed.push(opId);
    }
    return { pending, unknown, manualClosed };
  }

  getTicket(ticketId: string): Readonly<OneTimeExecutionTicket> | undefined {
    return this.tickets.get(ticketId);
  }

  issueTicket(input: IssueTicketInput): Readonly<OneTimeExecutionTicket> {
    const excludedState = this.excludedOperations.get(input.operationId);
    if (excludedState) {
      throw new G02TicketError(
        'stale_reconstruction',
        `Cannot issue ticket for excluded operationId "${input.operationId}" (state=${excludedState})`,
      );
    }

    if (this.operationToTicketId.has(input.operationId)) {
      throw new G02TicketError(
        'dual_ticket_consume',
        `A one-time ticket has already been issued for operationId "${input.operationId}"`,
      );
    }

    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? 60_000;
    if (ttlMs <= 0) {
      throw new Error('Ticket ttlMs must be positive');
    }

    const ticketId = input.ticketId ?? `tkt_${randomUUID().replace(/-/g, '')}`;
    const validated = OneTimeExecutionTicketSchema.parse({
      ticketId,
      tenantId: input.tenantId,
      runId: input.runId,
      callId: input.callId,
      operationId: input.operationId,
      toolName: input.toolName,
      targetResourceId: input.targetResourceId,
      evidenceVersion: input.evidenceVersion,
      purpose: input.purpose,
      destination: input.destination,
      policyEpoch: input.policyEpoch,
      controlEpoch: input.controlEpoch,
      approvalRef: input.approvalRef,
      rawCapture: input.rawCapture,
      status: 'issued',
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      consumedAt: null,
    });

    const frozen = Object.freeze({
      ...validated,
      rawCapture: Object.freeze({ ...validated.rawCapture }),
    });
    this.tickets.set(frozen.ticketId, frozen);
    this.operationToTicketId.set(frozen.operationId, frozen.ticketId);
    return frozen;
  }

  /**
   * Enforces at-most-once egress consumption with:
   * - Double-consume / replay rejection (`dual_ticket_consume`)
   * - Tool name & target resource verification (`nested_tool_swap`)
   * - Canonical argument digest binding (`arg_swap`)
   * - Synchronous C01 revocation & heartbeat expiry check immediately prior to write
   */
  consumeTicket(input: ConsumeTicketInput): ConsumeTicketResult {
    const existing = this.tickets.get(input.ticketId);
    if (!existing) {
      throw new G02TicketError(
        'stale_reconstruction',
        `Unknown ticketId "${input.ticketId}"`,
      );
    }

    if (existing.status === 'consumed') {
      throw new G02TicketError(
        'dual_ticket_consume',
        `TICKET_ALREADY_CONSUMED: One-time ticket "${input.ticketId}" has already been consumed (replay rejected)`,
        'TICKET_ALREADY_CONSUMED',
      );
    }

    if (existing.status === 'revoked') {
      throw new RevocationAbortError(
        `Ticket "${input.ticketId}" was already revoked`,
      );
    }

    const nowMs = input.nowMs ?? Date.now();
    if (
      existing.status === 'expired' ||
      nowMs >= Date.parse(existing.expiresAt)
    ) {
      const expiredTicket = Object.freeze({
        ...existing,
        status: 'expired' as const,
      });
      this.tickets.set(existing.ticketId, expiredTicket);
      throw new G02TicketError(
        'stale_reconstruction',
        `One-time ticket "${input.ticketId}" has expired`,
      );
    }

    // Verify identity & tool binding
    if (
      existing.runId !== input.runId ||
      existing.callId !== input.callId ||
      existing.operationId !== input.operationId ||
      existing.targetResourceId !== input.targetResourceId
    ) {
      throw new G02TicketError(
        'stale_reconstruction',
        `Ticket "${input.ticketId}" binding mismatch (runId/callId/operationId/targetResourceId)`,
      );
    }

    if (existing.toolName !== input.toolName) {
      throw new G02TicketError(
        'nested_tool_swap',
        `Ticket "${input.ticketId}" bound to tool "${existing.toolName}", attempted "${input.toolName}"`,
      );
    }

    // Verify canonical args digest (`arg_swap` / 换参 defense)
    try {
      verifyCanonicalArgsMatch(
        existing.rawCapture.canonicalArgsSha256,
        input.args,
      );
    } catch (err) {
      if (err instanceof G02ValidationError) {
        throw new G02TicketError(err.injectionClass, err.message);
      }
      throw err;
    }

    // Lowest-layer synchronous C01 revocation check BEFORE consumption or write
    const rev = input.checkRevocationSync();
    if (
      rev.revoked ||
      rev.heartbeatExpired ||
      (rev.currentControlEpoch !== undefined &&
        rev.currentControlEpoch > existing.controlEpoch)
    ) {
      const revokedTicket = Object.freeze({
        ...existing,
        status: 'revoked' as const,
      });
      this.tickets.set(existing.ticketId, revokedTicket);
      throw new RevocationAbortError(
        rev.reason ??
          (rev.heartbeatExpired
            ? 'Control-plane heartbeat expired before egress (0 bytes emitted)'
            : `Revoked by control epoch (${existing.controlEpoch} -> ${String(rev.currentControlEpoch)})`),
        {
          heartbeatExpired: rev.heartbeatExpired,
          currentControlEpoch: rev.currentControlEpoch,
        },
      );
    }

    // Mark consumed atomically BEFORE emitting outbound bytes so re-entrant calls cannot replay
    const consumedTicket = Object.freeze(
      OneTimeExecutionTicketSchema.parse({
        ...existing,
        status: 'consumed',
        consumedAt: new Date(nowMs).toISOString(),
      }),
    );
    this.tickets.set(existing.ticketId, consumedTicket);

    let bytesEmitted = 0;
    if (input.outboundBytes && input.writeBytes) {
      bytesEmitted = emitBytesWithRevocationGuard(
        input.outboundBytes,
        input.checkRevocationSync,
        input.writeBytes,
      );
    }

    return {
      ticket: consumedTicket,
      bytesEmitted,
    };
  }

  /**
   * P2-5: Async variant of `consumeTicket` that atomically flips ticket status
   * to `consumed` synchronously BEFORE awaiting async `writeBytes`, guaranteeing
   * strictly at-most-once egress under concurrent `Promise.all` contention.
   */
  async consumeTicketAsync(
    input: ConsumeTicketAsyncInput,
  ): Promise<ConsumeTicketResult> {
    const { writeBytes, outboundBytes, ...syncInput } = input;
    // Synchronously validate and atomically claim/mark ticket consumed BEFORE any await!
    const claimed = this.consumeTicket(syncInput);

    let bytesEmitted = 0;
    if (outboundBytes && writeBytes) {
      const status = input.checkRevocationSync();
      if (status.revoked || status.heartbeatExpired) {
        throw new RevocationAbortError(
          status.reason ??
            (status.heartbeatExpired
              ? 'Control heartbeat expired at lowest async write layer (0 bytes emitted)'
              : 'Revoked at lowest async write layer (0 bytes emitted)'),
          {
            heartbeatExpired: status.heartbeatExpired,
            currentControlEpoch: status.currentControlEpoch,
          },
        );
      }
      await writeBytes(outboundBytes);
      bytesEmitted = outboundBytes.byteLength;
    }

    return {
      ticket: claimed.ticket,
      bytesEmitted,
    };
  }

  /**
   * L196 Recovery Ticket Re-Issue Guardrail:
   * Explicitly rejects/excludes ANY operationId in `pending`, `unknown`, or `manual_closed`
   * state (both from the validated request AND from the guard's own exclusion registry).
   */
  deriveRecoveryTicket(
    request: RecoveryTicketReissueRequest,
    newTicketInput: IssueTicketInput,
  ): Readonly<OneTimeExecutionTicket> {
    const parsed = RecoveryTicketReissueRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw new G02TicketError(
        'stale_reconstruction',
        `Recovery ticket reissue rejected: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      );
    }

    const req = parsed.data;
    if (newTicketInput.operationId !== req.targetOperationId) {
      throw new G02TicketError(
        'stale_reconstruction',
        `newTicketInput.operationId ("${newTicketInput.operationId}") must match targetOperationId ("${req.targetOperationId}")`,
      );
    }

    // Record caller-declared exclusions defensively so they cannot be bypassed later
    for (const opId of req.excludedPendingOperationIds) {
      this.markOperationExcluded(opId, 'pending');
    }
    for (const opId of req.excludedUnknownOperationIds) {
      this.markOperationExcluded(opId, 'unknown');
    }
    for (const opId of req.excludedManualClosedOperationIds) {
      this.markOperationExcluded(opId, 'manual_closed');
    }

    // Check guard's authoritative exclusion registry as well
    const internalState = this.excludedOperations.get(req.targetOperationId);
    if (internalState) {
      throw new G02TicketError(
        'stale_reconstruction',
        `Cannot derive recovery ticket for operationId "${req.targetOperationId}" in state "${internalState}"`,
      );
    }

    return this.issueTicket(newTicketInput);
  }
}
