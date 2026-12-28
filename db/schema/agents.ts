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

export const bots = pgTable(
  'bots',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    displayName: text('display_name').notNull(),
    templateId: text('template_id'),
    sourceKind: text('source_kind').notNull().default('blank'),
    activeRevisionId: text('active_revision_id'),
    activeVersionNumber: integer('active_version_number').notNull().default(1),
    lifecycleStatus: text('lifecycle_status').notNull().default('draft'),
    readinessState: text('readiness_state').notNull().default('unconfigured'),
    inheritsCreatorPrivileges: boolean('inherits_creator_privileges')
      .notNull()
      .default(false),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull().default(1),
    createdByUserId: text('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('bots_tenant_project_idx').on(table.tenantId, table.projectId),
    check(
      'bots_no_creator_inherit_chk',
      sql`${table.inheritsCreatorPrivileges} = false`,
    ),
    check(
      'bots_source_kind_chk',
      sql`${table.sourceKind} IN ('template', 'blank', 'natural_language_draft')`,
    ),
    check(
      'bots_lifecycle_status_chk',
      sql`${table.lifecycleStatus} IN ('draft', 'active', 'paused', 'deactivated')`,
    ),
    check(
      'bots_readiness_state_chk',
      sql`${table.readinessState} IN ('unconfigured', 'needs_scope_binding', 'ready_for_internal_use', 'ready_for_controlled_production', 'blocked_by_policy')`,
    ),
  ],
);

export const agentRevisions = pgTable(
  'agent_revisions',
  {
    id: text('id').primaryKey(),
    botId: text('bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'restrict' }),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    versionNumber: integer('version_number').notNull(),
    immutable: boolean('immutable').notNull().default(true),
    systemPrompt: text('system_prompt').notNull(),
    allowedTools: jsonb('allowed_tools')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    defaultExecutionMode: text('default_execution_mode')
      .notNull()
      .default('byos_internal_self_use'),
    configSha256: text('config_sha256').notNull(),
    createdByUserId: text('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    changeSummary: text('change_summary').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('agent_revisions_bot_version_uidx').on(
      table.botId,
      table.versionNumber,
    ),
    index('agent_revisions_tenant_bot_idx').on(table.tenantId, table.botId),
    check('agent_revisions_immutable_chk', sql`${table.immutable} = true`),
    check(
      'agent_revisions_exec_mode_chk',
      sql`${table.defaultExecutionMode} IN ('byok', 'n1x_vllm', 'byos_internal_self_use')`,
    ),
  ],
);
