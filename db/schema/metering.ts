import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { tenants, users } from './identity';

export const meteringAccounts = pgTable(
  'metering_accounts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    accountKind: text('account_kind').notNull(),
    currency: text('currency').notNull().default('CNY'),
    balanceCents: bigint('balance_cents', { mode: 'number' })
      .notNull()
      .default(0),
    reservedCents: bigint('reserved_cents', { mode: 'number' })
      .notNull()
      .default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('metering_accounts_tenant_idx').on(table.tenantId),
    check('metering_accounts_nonneg_bal_chk', sql`${table.balanceCents} >= 0`),
    check(
      'metering_accounts_nonneg_res_chk',
      sql`${table.reservedCents} >= 0`,
    ),
    check(
      'metering_accounts_kind_chk',
      sql`${table.accountKind} IN ('byok_enterprise', 'n1x_local_compute', 'byos_internal_self_use')`,
    ),
  ],
);

/**
 * C02 / P0-03 Metering Reservations including Responsible-Person manual_closed columns.
 * - manual_closed forbids auto-release until explicit provider reconciliation.
 * - manual_closed operationId is permanently excluded from ticket re-issuance.
 */
export const meteringReservations = pgTable(
  'metering_reservations',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => meteringAccounts.id, { onDelete: 'restrict' }),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    operationId: text('operation_id').notNull(),
    leafOperationId: text('leaf_operation_id').notNull(),
    reservedCents: integer('reserved_cents').notNull(),
    settledCents: integer('settled_cents'),
    currency: text('currency').notNull().default('CNY'),
    status: text('status').notNull().default('reserved'),
    autoReleaseForbidden: boolean('auto_release_forbidden')
      .notNull()
      .default(false),
    excludedFromTicketIssuance: boolean('excluded_from_ticket_issuance')
      .notNull()
      .default(false),
    manualClosedByUserId: text('manual_closed_by_user_id').references(
      () => users.id,
      { onDelete: 'restrict' },
    ),
    manualClosedAt: timestamp('manual_closed_at', { withTimezone: true }),
    riskAcceptanceNote: text('risk_acceptance_note'),
    unknownCostUpperBoundCents: integer('unknown_cost_upper_bound_cents'),
    manualCloseAuditEventId: text('manual_close_audit_event_id'),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
    reconciliationRef: text('reconciliation_ref'),
    partialUnfreezeBranchIds: jsonb('partial_unfreeze_branch_ids')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('metering_reservations_op_uidx').on(table.operationId),
    uniqueIndex('metering_reservations_leaf_op_uidx').on(table.leafOperationId),
    index('metering_reservations_tenant_status_idx').on(
      table.tenantId,
      table.status,
    ),
    check(
      'metering_reservations_status_chk',
      sql`${table.status} IN ('reserved', 'settled', 'released_unexecuted', 'pending_remote_unknown', 'manual_closed', 'reconciled_after_manual_close')`,
    ),
    check(
      'metering_reservations_manual_close_guard_chk',
      sql`${table.status} <> 'manual_closed' OR (${table.autoReleaseForbidden} = true AND ${table.excludedFromTicketIssuance} = true AND ${table.manualClosedByUserId} IS NOT NULL AND ${table.manualClosedAt} IS NOT NULL AND ${table.riskAcceptanceNote} IS NOT NULL AND ${table.unknownCostUpperBoundCents} IS NOT NULL AND ${table.manualCloseAuditEventId} IS NOT NULL)`,
    ),
  ],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    actorId: text('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    eventType: text('event_type').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    executionMode: text('execution_mode').notNull(),
    internalSelfUseNotice: text('internal_self_use_notice'),
    retryInterceptionSupported: boolean('retry_interception_supported')
      .notNull()
      .default(true),
    externalCustomerDeliveryBlocked: boolean(
      'external_customer_delivery_blocked',
    )
      .notNull()
      .default(false),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('audit_events_tenant_resource_idx').on(
      table.tenantId,
      table.resourceType,
      table.resourceId,
    ),
    check(
      'audit_events_execution_mode_chk',
      sql`${table.executionMode} IN ('byok', 'n1x_vllm', 'byos_internal_self_use')`,
    ),
    check(
      'audit_events_byos_notice_chk',
      sql`${table.executionMode} <> 'byos_internal_self_use' OR (${table.internalSelfUseNotice} IS NOT NULL AND ${table.retryInterceptionSupported} = false AND ${table.externalCustomerDeliveryBlocked} = true)`,
    ),
  ],
);
