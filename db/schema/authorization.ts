import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { tenants, users } from './identity';
import { opportunities } from './opportunity';

export const authorizationGrants = pgTable(
  'authorization_grants',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    opportunityId: text('opportunity_id').references(() => opportunities.id, {
      onDelete: 'restrict',
    }),
    granteeUserId: text('grantee_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    granterUserId: text('granter_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    botInstanceId: text('bot_instance_id'),
    allowedFields: jsonb('allowed_fields').$type<string[]>().notNull(),
    purpose: text('purpose').notNull(),
    destination: text('destination').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
    inheritsCreatorPrivileges: boolean('inherits_creator_privileges')
      .notNull()
      .default(false),
    issuedAt: timestamp('issued_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [
    index('auth_grants_scope_idx').on(
      table.tenantId,
      table.projectId,
      table.opportunityId,
      table.granteeUserId,
    ),
    check(
      'auth_grants_no_creator_inherit_chk',
      sql`${table.inheritsCreatorPrivileges} = false`,
    ),
  ],
);

/**
 * C01 + Round 2 Patch-1 Append-Only Control Epochs Table.
 * Written exclusively via dedicated short-tx control pool (opcorbit_ctrl) with lock_timeout.
 * SQL trigger blocks UPDATE and DELETE so revocation epochs are strictly monotonic & immutable.
 */
export const controlEpochs = pgTable(
  'control_epochs',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    opportunityId: text('opportunity_id'),
    partitionKey: text('partition_key').notNull(),
    epochValue: bigint('epoch_value', { mode: 'number' }).notNull(),
    commandId: text('command_id').notNull(),
    actorId: text('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    reason: text('reason').notNull(),
    t0AcceptedAtNs: text('t0_accepted_at_ns').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('control_epochs_partition_epoch_uidx').on(
      table.partitionKey,
      table.epochValue,
    ),
    uniqueIndex('control_epochs_command_uidx').on(table.commandId),
    index('control_epochs_tenant_partition_idx').on(
      table.tenantId,
      table.partitionKey,
    ),
    check('control_epochs_value_positive_chk', sql`${table.epochValue} >= 1`),
  ],
);
