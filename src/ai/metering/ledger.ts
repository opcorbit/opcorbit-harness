import { randomUUID } from 'node:crypto';
import {
  MeteringReservationSchema,
  type MeteringReservation,
} from '@contracts/commands';
import {
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
} from '@contracts/identity';

/**
 * 1 cent = 10,000 micros (so 1 CNY / USD = 1,000,000 micros).
 */
export const MICROS_PER_CENT = 10_000 as const;

export type MeteringAccountKind =
  | 'byok_enterprise'
  | 'n1x_local_compute'
  | 'byos_internal_self_use';

export type MeteringCurrency = 'CNY' | 'USD';

export type MeteringReservationStatus =
  | 'reserved'
  | 'settled'
  | 'released_unexecuted'
  | 'pending_remote_unknown'
  | 'manual_closed'
  | 'reconciled_after_manual_close';

export type ResponsibleActorRoleInput =
  | 'owner'
  | 'responsible_lead'
  | 'sme_owner'
  | 'opportunity_approver'
  | 'deliverable_reviewer'
  | 'operator'
  | 'auditor_readonly'
  | (string & {});

const AUTHORIZED_MANUAL_CLOSE_ROLES = new Map<
  string,
  'sme_owner' | 'opportunity_approver'
>([
  ['owner', 'sme_owner'],
  ['sme_owner', 'sme_owner'],
  ['responsible_lead', 'opportunity_approver'],
  ['opportunity_approver', 'opportunity_approver'],
]);

export class MeteringLedgerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`[Metering:${code}] ${message}`);
    this.name = 'MeteringLedgerError';
    this.code = code;
  }
}

export class InsufficientBalanceError extends MeteringLedgerError {
  readonly availableMicros: number;
  readonly requestedMicros: number;

  constructor(availableMicros: number, requestedMicros: number) {
    super(
      'INSUFFICIENT_BALANCE',
      `Insufficient available balance: available=${availableMicros} micros < requested=${requestedMicros} micros`,
    );
    this.name = 'InsufficientBalanceError';
    this.availableMicros = availableMicros;
    this.requestedMicros = requestedMicros;
  }
}

export class UnauthorizedManualCloseError extends MeteringLedgerError {
  readonly actorRole: string;

  constructor(actorRole: string) {
    super(
      'UNAUTHORIZED_MANUAL_CLOSE',
      `Actor role "${actorRole}" is not authorized to execute manual_closed (only owner / responsible_lead / sme_owner / opportunity_approver permitted)`,
    );
    this.name = 'UnauthorizedManualCloseError';
    this.actorRole = actorRole;
  }
}

export interface MeteringAccountRecord {
  accountId: string;
  tenantId: string;
  accountKind: MeteringAccountKind;
  currency: MeteringCurrency;
  balanceMicros: number;
  reservedMicros: number;
  availableMicros: number;
  updatedAt: string;
}

export interface LateAdjustmentEntry {
  adjustmentId: string;
  reservationId: string;
  deltaMicros: number;
  adjustmentRef: string;
  reason: string;
  recordedAt: string;
}

export interface MeteringAuditEntry {
  auditEventId: string;
  tenantId: string;
  actorId: string;
  actorRole: string;
  eventType:
    | 'metering.reserved'
    | 'metering.settled'
    | 'metering.late_adjusted'
    | 'metering.pending_remote_unknown'
    | 'metering.manual_closed'
    | 'metering.reconciled_after_manual_close'
    | 'metering.released_unexecuted';
  resourceType: 'metering_reservation';
  resourceId: string;
  executionMode: ExecutionMode;
  internalSelfUseNotice: string | null;
  retryInterceptionSupported: boolean;
  externalCustomerDeliveryBlocked: boolean;
  policyEpoch: number;
  controlEpoch: number;
  payload: Record<string, unknown>;
  recordedAt: string;
}

export interface MeteringReservationRecord {
  reservationId: string;
  accountId: string;
  tenantId: string;
  operationId: string;
  leafOperationId: string;
  branchId: string | null;
  currency: MeteringCurrency;
  reservedMicros: number;
  heldMicros: number;
  settledMicros: number | null;
  status: MeteringReservationStatus;
  autoReleaseForbidden: boolean;
  excludedFromTicketIssuance: boolean;
  manualClosedBy: string | null;
  manualClosedByRole: 'sme_owner' | 'opportunity_approver' | null;
  manualClosedAt: string | null;
  riskAcceptanceNote: string | null;
  unknownCostUpperBoundMicros: number | null;
  manualCloseAuditEventId: string | null;
  reconciledAt: string | null;
  reconciliationRef: string | null;
  unfreezableIndependentBranches: string[];
  adjustments: LateAdjustmentEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface ManualCloseResult {
  reservation: Readonly<MeteringReservationRecord>;
  auditEntry: Readonly<MeteringAuditEntry>;
  unfreezableIndependentBranches: readonly string[];
  permanentlyExcludedOperationId: string;
}

export interface MeteringLedgerOptions {
  onOperationExcluded?: (
    operationId: string,
    state: 'pending' | 'unknown' | 'manual_closed',
  ) => void;
  nowMs?: () => number;
}

function assertNonNegInt(val: number, label: string): void {
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new MeteringLedgerError(
      'INVALID_AMOUNT',
      `${label} must be a non-negative safe integer (received ${String(val)})`,
    );
  }
}

function microsToCentsCeil(micros: number): number {
  return Math.ceil(micros / MICROS_PER_CENT);
}

/**
 * Role K2 Metering Reservation Ledger with C02 Responsible-Person `manual_closed`.
 *
 * Non-negotiable invariants:
 * - Atomic balance check & reservation (`reserve` / `reserveAtomic` contention-safe, `#08`).
 * - Unknown cost is NEVER treated as zero (`markPendingReconcile` locks held reservation).
 * - `manualClose` ONLY callable by authorized responsible actor (`owner` / `responsible_lead` /
 *   `sme_owner` / `opportunity_approver`), records risk acceptance + upper bound + audit event,
 *   STRICTLY FORBIDS auto-release (`autoReleaseForbidden: true`), permanently adds `operationId`
 *   to `excludedOperationIds`, and emits `unfreezableIndependentBranches`.
 * - Held reservation after `manual_closed` is released ONLY via `releaseReservationAfterReconcile`
 *   with explicit formal billing reconciliation proof (`reconciliationRef`).
 */
export class MeteringLedger {
  private readonly accounts = new Map<string, MeteringAccountRecord>();
  private readonly reservations = new Map<string, MeteringReservationRecord>();
  private readonly operationToReservation = new Map<string, string>();
  private readonly leafOperationToReservation = new Map<string, string>();
  private readonly excludedOperationIds = new Set<string>();
  private readonly permanentManualClosedOperationIds = new Set<string>();
  private readonly auditLog: MeteringAuditEntry[] = [];
  private readonly accountQueues = new Map<string, Promise<unknown>>();
  private readonly onOperationExcluded?: MeteringLedgerOptions['onOperationExcluded'];
  private readonly nowMs: () => number;

  constructor(options?: MeteringLedgerOptions) {
    this.onOperationExcluded = options?.onOperationExcluded;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private withAccountLock<T>(accountId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.accountQueues.get(accountId) ?? Promise.resolve();
    const next = prev.then(
      () => fn(),
      () => fn(),
    );
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.accountQueues.set(accountId, tail);
    return next;
  }

  private getMutableAccount(accountId: string): MeteringAccountRecord {
    const acc = this.accounts.get(accountId);
    if (!acc) {
      throw new MeteringLedgerError(
        'ACCOUNT_NOT_FOUND',
        `Metering account "${accountId}" does not exist`,
      );
    }
    return acc;
  }

  private getMutableReservation(reservationId: string): MeteringReservationRecord {
    const res = this.reservations.get(reservationId);
    if (!res) {
      throw new MeteringLedgerError(
        'RESERVATION_NOT_FOUND',
        `Metering reservation "${reservationId}" does not exist`,
      );
    }
    return res;
  }

  private appendAudit(params: {
    tenantId: string;
    actorId: string;
    actorRole: string;
    eventType: MeteringAuditEntry['eventType'];
    resourceId: string;
    executionMode: ExecutionMode;
    policyEpoch: number;
    controlEpoch: number;
    payload: Record<string, unknown>;
  }): Readonly<MeteringAuditEntry> {
    const isByos = params.executionMode === 'byos_internal_self_use';
    const entry: MeteringAuditEntry = Object.freeze({
      auditEventId: `aud_${randomUUID().replace(/-/g, '')}`,
      tenantId: params.tenantId,
      actorId: params.actorId,
      actorRole: params.actorRole,
      eventType: params.eventType,
      resourceType: 'metering_reservation',
      resourceId: params.resourceId,
      executionMode: params.executionMode,
      internalSelfUseNotice: isByos ? INTERNAL_SELF_USE_NOTICE : null,
      retryInterceptionSupported: !isByos,
      externalCustomerDeliveryBlocked: isByos,
      policyEpoch: params.policyEpoch,
      controlEpoch: params.controlEpoch,
      payload: Object.freeze({ ...params.payload }),
      recordedAt: this.nowIso(),
    });
    this.auditLog.push(entry);
    return entry;
  }

  createAccount(params: {
    accountId: string;
    tenantId: string;
    accountKind: MeteringAccountKind;
    currency: MeteringCurrency;
    initialBalanceMicros: number;
  }): Readonly<MeteringAccountRecord> {
    assertNonNegInt(params.initialBalanceMicros, 'initialBalanceMicros');
    if (this.accounts.has(params.accountId)) {
      throw new MeteringLedgerError(
        'DUPLICATE_ACCOUNT',
        `Metering account "${params.accountId}" already exists`,
      );
    }
    const record: MeteringAccountRecord = {
      accountId: params.accountId,
      tenantId: params.tenantId,
      accountKind: params.accountKind,
      currency: params.currency,
      balanceMicros: params.initialBalanceMicros,
      reservedMicros: 0,
      availableMicros: params.initialBalanceMicros,
      updatedAt: this.nowIso(),
    };
    this.accounts.set(params.accountId, record);
    return Object.freeze({ ...record });
  }

  getAccountSnapshot(accountId: string): Readonly<MeteringAccountRecord> {
    const acc = this.getMutableAccount(accountId);
    return Object.freeze({
      ...acc,
      availableMicros: acc.balanceMicros - acc.reservedMicros,
    });
  }

  getReservation(
    reservationId: string,
  ): Readonly<MeteringReservationRecord> | undefined {
    const res = this.reservations.get(reservationId);
    if (!res) return undefined;
    return Object.freeze({
      ...res,
      unfreezableIndependentBranches: [...res.unfreezableIndependentBranches],
      adjustments: [...res.adjustments],
    });
  }

  isOperationExcluded(operationId: string): boolean {
    return this.excludedOperationIds.has(operationId);
  }

  getExcludedOperationIds(): string[] {
    return Array.from(this.excludedOperationIds);
  }

  getAuditLog(): readonly Readonly<MeteringAuditEntry>[] {
    return [...this.auditLog];
  }

  /**
   * Synchronous atomic balance check & reservation.
   */
  reserve(params: {
    reservationId?: string;
    accountId: string;
    tenantId: string;
    operationId: string;
    leafOperationId: string;
    amountMicros: number;
    branchId?: string;
  }): Readonly<MeteringReservationRecord> {
    assertNonNegInt(params.amountMicros, 'amountMicros');
    if (params.amountMicros === 0) {
      throw new MeteringLedgerError(
        'ZERO_RESERVATION',
        'Reservation amountMicros must be > 0 (unknown cost is never zero)',
      );
    }
    if (this.excludedOperationIds.has(params.operationId)) {
      throw new MeteringLedgerError(
        'OPERATION_EXCLUDED',
        `Operation "${params.operationId}" is permanently excluded from reservation/ticket issuance`,
      );
    }
    if (this.operationToReservation.has(params.operationId)) {
      throw new MeteringLedgerError(
        'DUPLICATE_OPERATION',
        `Reservation already exists for operationId "${params.operationId}"`,
      );
    }
    if (this.leafOperationToReservation.has(params.leafOperationId)) {
      throw new MeteringLedgerError(
        'DUPLICATE_LEAF_OPERATION',
        `Reservation already exists for leafOperationId "${params.leafOperationId}"`,
      );
    }

    const account = this.getMutableAccount(params.accountId);
    if (account.tenantId !== params.tenantId) {
      throw new MeteringLedgerError(
        'TENANT_MISMATCH',
        `Account "${params.accountId}" does not belong to tenant "${params.tenantId}"`,
      );
    }

    const available = account.balanceMicros - account.reservedMicros;
    if (available < params.amountMicros) {
      throw new InsufficientBalanceError(available, params.amountMicros);
    }

    account.reservedMicros += params.amountMicros;
    account.availableMicros = account.balanceMicros - account.reservedMicros;
    account.updatedAt = this.nowIso();

    const reservationId =
      params.reservationId ?? `res_${randomUUID().replace(/-/g, '')}`;
    const now = this.nowIso();

    const record: MeteringReservationRecord = {
      reservationId,
      accountId: params.accountId,
      tenantId: params.tenantId,
      operationId: params.operationId,
      leafOperationId: params.leafOperationId,
      branchId: params.branchId ?? null,
      currency: account.currency,
      reservedMicros: params.amountMicros,
      heldMicros: params.amountMicros,
      settledMicros: null,
      status: 'reserved',
      autoReleaseForbidden: false,
      excludedFromTicketIssuance: false,
      manualClosedBy: null,
      manualClosedByRole: null,
      manualClosedAt: null,
      riskAcceptanceNote: null,
      unknownCostUpperBoundMicros: null,
      manualCloseAuditEventId: null,
      reconciledAt: null,
      reconciliationRef: null,
      unfreezableIndependentBranches: [],
      adjustments: [],
      createdAt: now,
      updatedAt: now,
    };

    this.reservations.set(reservationId, record);
    this.operationToReservation.set(params.operationId, reservationId);
    this.leafOperationToReservation.set(params.leafOperationId, reservationId);
    return Object.freeze({ ...record });
  }

  /**
   * Contention-safe async serialized reservation (`#08`).
   */
  async reserveAtomic(params: {
    reservationId?: string;
    accountId: string;
    tenantId: string;
    operationId: string;
    leafOperationId: string;
    amountMicros: number;
    branchId?: string;
    simulateAsyncDelayMs?: number;
  }): Promise<Readonly<MeteringReservationRecord>> {
    return this.withAccountLock(params.accountId, async () => {
      if (params.simulateAsyncDelayMs && params.simulateAsyncDelayMs > 0) {
        await new Promise((r) => setTimeout(r, params.simulateAsyncDelayMs));
      }
      return this.reserve(params);
    });
  }

  /**
   * Exact leaf-request settlement (`reserved` -> `settled`).
   */
  settle(params: {
    reservationId: string;
    actualCostMicros: number;
    providerReceiptRef?: string;
  }): Readonly<MeteringReservationRecord> {
    assertNonNegInt(params.actualCostMicros, 'actualCostMicros');
    const res = this.getMutableReservation(params.reservationId);
    if (res.status !== 'reserved') {
      throw new MeteringLedgerError(
        'INVALID_STATE_TRANSITION',
        `Cannot settle reservation "${res.reservationId}" in status "${res.status}"`,
      );
    }

    const account = this.getMutableAccount(res.accountId);
    const held = res.heldMicros;
    const balanceAfterRelease = account.balanceMicros - params.actualCostMicros;
    if (balanceAfterRelease < 0) {
      throw new InsufficientBalanceError(
        account.balanceMicros,
        params.actualCostMicros,
      );
    }

    account.reservedMicros = Math.max(0, account.reservedMicros - held);
    account.balanceMicros = balanceAfterRelease;
    account.availableMicros = account.balanceMicros - account.reservedMicros;
    account.updatedAt = this.nowIso();

    res.heldMicros = 0;
    res.settledMicros = params.actualCostMicros;
    res.status = 'settled';
    res.updatedAt = this.nowIso();

    return Object.freeze({ ...res });
  }

  /**
   * Late provider billing adjustment after settlement or reconciliation.
   */
  lateAdjust(params: {
    reservationId: string;
    deltaMicros: number;
    adjustmentRef: string;
    reason: string;
  }): Readonly<MeteringReservationRecord> {
    if (!Number.isSafeInteger(params.deltaMicros) || params.deltaMicros === 0) {
      throw new MeteringLedgerError(
        'INVALID_ADJUSTMENT',
        'deltaMicros must be a non-zero safe integer',
      );
    }
    const res = this.getMutableReservation(params.reservationId);
    if (
      res.status !== 'settled' &&
      res.status !== 'reconciled_after_manual_close'
    ) {
      throw new MeteringLedgerError(
        'INVALID_STATE_TRANSITION',
        `Late adjustment requires settled or reconciled reservation (current="${res.status}")`,
      );
    }

    const account = this.getMutableAccount(res.accountId);
    const nextBalance = account.balanceMicros - params.deltaMicros;
    if (nextBalance < 0) {
      throw new InsufficientBalanceError(
        account.balanceMicros,
        params.deltaMicros,
      );
    }
    const nextSettled = (res.settledMicros ?? 0) + params.deltaMicros;
    if (nextSettled < 0) {
      throw new MeteringLedgerError(
        'INVALID_ADJUSTMENT',
        'Late adjustment cannot reduce settled cost below zero',
      );
    }

    account.balanceMicros = nextBalance;
    account.availableMicros = account.balanceMicros - account.reservedMicros;
    account.updatedAt = this.nowIso();

    res.settledMicros = nextSettled;
    res.adjustments.push({
      adjustmentId: `adj_${randomUUID().replace(/-/g, '')}`,
      reservationId: res.reservationId,
      deltaMicros: params.deltaMicros,
      adjustmentRef: params.adjustmentRef,
      reason: params.reason,
      recordedAt: this.nowIso(),
    });
    res.updatedAt = this.nowIso();
    return Object.freeze({ ...res, adjustments: [...res.adjustments] });
  }

  /**
   * Releases a reservation ONLY when the leaf call was provably never sent.
   * STRICTLY FORBIDS releasing `pending_remote_unknown` or `manual_closed` reservations!
   */
  releaseUnexecuted(params: {
    reservationId: string;
    reason: string;
  }): Readonly<MeteringReservationRecord> {
    const res = this.getMutableReservation(params.reservationId);
    if (res.autoReleaseForbidden || res.status === 'manual_closed' || res.status === 'pending_remote_unknown') {
      throw new MeteringLedgerError(
        'AUTO_RELEASE_FORBIDDEN',
        `Automatic release is STRICTLY FORBIDDEN for reservation "${res.reservationId}" (status="${res.status}"); wait for formal reconciliation`,
      );
    }
    if (res.status !== 'reserved') {
      throw new MeteringLedgerError(
        'INVALID_STATE_TRANSITION',
        `Cannot release reservation "${res.reservationId}" in status "${res.status}"`,
      );
    }

    const account = this.getMutableAccount(res.accountId);
    account.reservedMicros = Math.max(0, account.reservedMicros - res.heldMicros);
    account.availableMicros = account.balanceMicros - account.reservedMicros;
    account.updatedAt = this.nowIso();

    res.heldMicros = 0;
    res.settledMicros = 0;
    res.status = 'released_unexecuted';
    res.updatedAt = this.nowIso();
    return Object.freeze({ ...res });
  }

  /**
   * Marks an unreachable / timed-out remote operation as `pending_remote_unknown`.
   * Unknown cost is NEVER treated as zero: held reservation stays locked and
   * `operationId` is excluded from ticket re-issuance.
   */
  markPendingReconcile(params: {
    reservationId: string;
    reason: string;
    actorId?: string;
    executionMode?: ExecutionMode;
    policyEpoch?: number;
    controlEpoch?: number;
  }): Readonly<MeteringReservationRecord> {
    const res = this.getMutableReservation(params.reservationId);
    if (res.status !== 'reserved') {
      throw new MeteringLedgerError(
        'INVALID_STATE_TRANSITION',
        `Cannot mark pending_remote_unknown from status "${res.status}"`,
      );
    }

    res.status = 'pending_remote_unknown';
    res.autoReleaseForbidden = true;
    res.excludedFromTicketIssuance = true;
    res.settledMicros = null; // Unknown cost is NEVER treated as zero
    res.updatedAt = this.nowIso();

    this.excludedOperationIds.add(res.operationId);
    this.onOperationExcluded?.(res.operationId, 'unknown');

    this.appendAudit({
      tenantId: res.tenantId,
      actorId: params.actorId ?? 'system_watchdog',
      actorRole: 'operator',
      eventType: 'metering.pending_remote_unknown',
      resourceId: res.reservationId,
      executionMode: params.executionMode ?? 'byok',
      policyEpoch: params.policyEpoch ?? 0,
      controlEpoch: params.controlEpoch ?? 0,
      payload: {
        operationId: res.operationId,
        heldMicros: res.heldMicros,
        reason: params.reason,
      },
    });

    return Object.freeze({ ...res });
  }

  /**
   * C02 Responsible-Person Manual Close:
   * - ONLY callable by authorized responsible actor (`owner` / `responsible_lead` /
   *   `sme_owner` / `opportunity_approver`).
   * - Records `riskAcceptanceNote`, `unknownCostUpperBoundMicros`, `manualClosedBy`,
   *   and immutable audit entry.
   * - STRICTLY FORBIDS automatic release of held reservation (`heldMicros` stays locked!).
   * - Permanently adds `operationId` to `excludedOperationIds` so recovery NEVER re-issues a ticket.
   * - Emits `unfreezableIndependentBranches` signal for sibling branches with zero dependency.
   */
  manualClose(params: {
    reservationId: string;
    manualClosedBy: string;
    actorRole: ResponsibleActorRoleInput;
    riskAcceptanceNote: string;
    unknownCostUpperBoundMicros: number;
    independentBranchIds?: readonly string[];
    executionMode?: ExecutionMode;
    policyEpoch?: number;
    controlEpoch?: number;
  }): ManualCloseResult {
    const normalizedRole = AUTHORIZED_MANUAL_CLOSE_ROLES.get(params.actorRole);
    if (!normalizedRole) {
      throw new UnauthorizedManualCloseError(params.actorRole);
    }

    const note = params.riskAcceptanceNote?.trim() ?? '';
    if (note.length < 10) {
      throw new MeteringLedgerError(
        'INVALID_RISK_NOTE',
        'manual_closed requires an explicit riskAcceptanceNote of at least 10 characters',
      );
    }

    assertNonNegInt(
      params.unknownCostUpperBoundMicros,
      'unknownCostUpperBoundMicros',
    );
    if (params.unknownCostUpperBoundMicros === 0) {
      throw new MeteringLedgerError(
        'INVALID_UPPER_BOUND',
        'unknownCostUpperBoundMicros must be > 0 (unknown remote cost cannot be declared zero)',
      );
    }

    const res = this.getMutableReservation(params.reservationId);
    if (res.status !== 'pending_remote_unknown') {
      throw new MeteringLedgerError(
        'INVALID_STATE_TRANSITION',
        `manual_closed can only transition from pending_remote_unknown (current="${res.status}")`,
      );
    }

    // Filter out the pending reservation's own branchId so only truly independent sibling branches unfreeze
    const unfreezableIndependentBranches = Array.from(
      new Set(
        (params.independentBranchIds ?? []).filter(
          (b) => b.length >= 3 && b !== res.branchId,
        ),
      ),
    );

    const auditEntry = this.appendAudit({
      tenantId: res.tenantId,
      actorId: params.manualClosedBy,
      actorRole: normalizedRole,
      eventType: 'metering.manual_closed',
      resourceId: res.reservationId,
      executionMode: params.executionMode ?? 'byok',
      policyEpoch: params.policyEpoch ?? 0,
      controlEpoch: params.controlEpoch ?? 0,
      payload: {
        operationId: res.operationId,
        heldMicros: res.heldMicros,
        unknownCostUpperBoundMicros: params.unknownCostUpperBoundMicros,
        riskAcceptanceNote: note,
        autoReleaseForbidden: true,
        excludedFromTicketIssuance: true,
        unfreezableIndependentBranches,
      },
    });

    const now = this.nowIso();
    res.status = 'manual_closed';
    res.autoReleaseForbidden = true; // STRICTLY FORBIDS automatic release
    res.excludedFromTicketIssuance = true; // PERMANENTLY excluded from ticket issuance
    res.manualClosedBy = params.manualClosedBy;
    res.manualClosedByRole = normalizedRole;
    res.manualClosedAt = now;
    res.riskAcceptanceNote = note;
    res.unknownCostUpperBoundMicros = params.unknownCostUpperBoundMicros;
    res.manualCloseAuditEventId = auditEntry.auditEventId;
    res.unfreezableIndependentBranches = unfreezableIndependentBranches;
    res.updatedAt = now;

    // Permanently exclude operationId so recovery NEVER re-issues a ticket
    this.excludedOperationIds.add(res.operationId);
    this.permanentManualClosedOperationIds.add(res.operationId);
    this.onOperationExcluded?.(res.operationId, 'manual_closed');

    // Note: account.reservedMicros is INTENTIONALLY UNCHANGED — held reservation remains locked!

    return {
      reservation: Object.freeze({
        ...res,
        unfreezableIndependentBranches: [...unfreezableIndependentBranches],
      }),
      auditEntry,
      unfreezableIndependentBranches: Object.freeze([
        ...unfreezableIndependentBranches,
      ]),
      permanentlyExcludedOperationId: res.operationId,
    };
  }

  /**
   * Releases a `manual_closed` (or `pending_remote_unknown`) held reservation ONLY once
   * formal provider billing reconciliation proof (`reconciliationRef`) arrives.
   * Keeps `operationId` PERMANENTLY excluded from future ticket issuance.
   */
  releaseReservationAfterReconcile(params: {
    reservationId: string;
    reconciliationRef: string;
    reconciledCostMicros: number;
    reconciledBy: string;
    executionMode?: ExecutionMode;
    policyEpoch?: number;
    controlEpoch?: number;
  }): Readonly<MeteringReservationRecord> {
    assertNonNegInt(params.reconciledCostMicros, 'reconciledCostMicros');
    const ref = params.reconciliationRef?.trim() ?? '';
    if (ref.length < 4) {
      throw new MeteringLedgerError(
        'MISSING_RECONCILIATION_PROOF',
        'Formal provider billing reconciliationRef (>= 4 chars) is mandatory before releasing held reservation',
      );
    }

    const res = this.getMutableReservation(params.reservationId);
    if (res.status !== 'manual_closed') {
      throw new MeteringLedgerError(
        'INVALID_STATE_TRANSITION',
        `releaseReservationAfterReconcile requires status="manual_closed" (current="${res.status}")`,
      );
    }

    const account = this.getMutableAccount(res.accountId);
    const nextBalance = account.balanceMicros - params.reconciledCostMicros;
    if (nextBalance < 0) {
      throw new InsufficientBalanceError(
        account.balanceMicros,
        params.reconciledCostMicros,
      );
    }

    account.reservedMicros = Math.max(0, account.reservedMicros - res.heldMicros);
    account.balanceMicros = nextBalance;
    account.availableMicros = account.balanceMicros - account.reservedMicros;
    account.updatedAt = this.nowIso();

    const now = this.nowIso();
    res.heldMicros = 0;
    res.settledMicros = params.reconciledCostMicros;
    res.status = 'reconciled_after_manual_close';
    res.reconciledAt = now;
    res.reconciliationRef = ref;
    res.excludedFromTicketIssuance = true; // Remains permanently excluded!
    res.updatedAt = now;

    this.appendAudit({
      tenantId: res.tenantId,
      actorId: params.reconciledBy,
      actorRole: res.manualClosedByRole ?? 'sme_owner',
      eventType: 'metering.reconciled_after_manual_close',
      resourceId: res.reservationId,
      executionMode: params.executionMode ?? 'byok',
      policyEpoch: params.policyEpoch ?? 0,
      controlEpoch: params.controlEpoch ?? 0,
      payload: {
        operationId: res.operationId,
        reconciliationRef: ref,
        reconciledCostMicros: params.reconciledCostMicros,
      },
    });

    return Object.freeze({
      ...res,
      unfreezableIndependentBranches: [...res.unfreezableIndependentBranches],
    });
  }

  /**
   * Projects internal micro-precision record to the frozen `MeteringReservationSchema` contract.
   */
  toContractReservation(reservationId: string): MeteringReservation {
    const res = this.getMutableReservation(reservationId);
    return MeteringReservationSchema.parse({
      reservationId: res.reservationId,
      accountId: res.accountId,
      tenantId: res.tenantId,
      operationId: res.operationId,
      leafOperationId: res.leafOperationId,
      reservedCents: microsToCentsCeil(res.reservedMicros),
      settledCents:
        res.settledMicros === null
          ? null
          : microsToCentsCeil(res.settledMicros),
      currency: res.currency,
      status: res.status,
      autoReleaseForbidden: res.autoReleaseForbidden,
      excludedFromTicketIssuance: res.excludedFromTicketIssuance,
      manualClosedByActorId: res.manualClosedBy,
      manualClosedByRole: res.manualClosedByRole,
      manualClosedAt: res.manualClosedAt,
      riskAcceptanceNote: res.riskAcceptanceNote,
      unknownCostUpperBoundCents:
        res.unknownCostUpperBoundMicros === null
          ? null
          : microsToCentsCeil(res.unknownCostUpperBoundMicros),
      manualCloseAuditEventId: res.manualCloseAuditEventId,
      reconciledAt: res.reconciledAt,
      reconciliationRef: res.reconciliationRef,
      partialUnfreezeEligibleBranchIds: [...res.unfreezableIndependentBranches],
    });
  }
}
