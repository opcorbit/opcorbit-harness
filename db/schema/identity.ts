import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const tenants = pgTable(
  'tenants',
  {
    id: text('id').primaryKey(),
    displayName: text('display_name').notNull(),
    smeSinglePersonModeEnabled: boolean('sme_single_person_mode_enabled')
      .notNull()
      .default(false),
    defaultExecutionMode: text('default_execution_mode')
      .notNull()
      .default('byos_internal_self_use'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'tenants_execution_mode_chk',
      sql`${table.defaultExecutionMode} IN ('byok', 'n1x_vllm', 'byos_internal_self_use')`,
    ),
  ],
);

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    displayName: text('display_name').notNull(),
    role: text('role').notNull(),
    allowedProjectIds: jsonb('allowed_project_ids')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('users_tenant_idx').on(table.tenantId),
    check(
      'users_role_chk',
      sql`${table.role} IN ('sme_owner', 'opportunity_approver', 'deliverable_reviewer', 'operator', 'auditor_readonly')`,
    ),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    deviceId: text('device_id').notNull(),
    deviceType: text('device_type').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull().default(1),
    controlEpoch: bigint('control_epoch', { mode: 'number' })
      .notNull()
      .default(1),
    executionMode: text('execution_mode')
      .notNull()
      .default('byos_internal_self_use'),
    explicitAuthorizedExecutionMode: text('explicit_authorized_execution_mode'),
    issuedAt: timestamp('issued_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [
    index('sessions_tenant_user_idx').on(table.tenantId, table.userId),
    uniqueIndex('sessions_tenant_device_active_idx').on(
      table.tenantId,
      table.userId,
      table.deviceId,
      table.issuedAt,
    ),
    check(
      'sessions_device_type_chk',
      sql`${table.deviceType} IN ('mac_web', 'iphone_safari', 'desktop_tauri', 'mobile_rn')`,
    ),
    check(
      'sessions_execution_mode_chk',
      sql`${table.executionMode} IN ('byok', 'n1x_vllm', 'byos_internal_self_use')`,
    ),
  ],
);
