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
import { workGraphs } from './execution';

export const handoffsR0 = pgTable(
  'handoffs_r0',
  {
    id: text('id').primaryKey(),
    handoffGroupId: text('handoff_group_id').notNull(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    workGraphId: text('work_graph_id')
      .notNull()
      .references(() => workGraphs.id, { onDelete: 'restrict' }),
    sourceThreadId: text('source_thread_id').notNull(),
    targetThreadId: text('target_thread_id').notNull(),
    targetKind: text('target_kind').notNull(),
    gateId: text('gate_id').notNull(),
    sharedExcerptDigest: text('shared_excerpt_digest').notNull(),
    sourceVersion: integer('source_version').notNull(),
    approvalVersion: integer('approval_version').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    returnLocation: text('return_location').notNull(),
    returnPayloadDigest: text('return_payload_digest'),
    returnedForSourceVersion: integer('returned_for_source_version'),
    officialReceiptId: text('official_receipt_id'),
    sourceMirrorKeys: jsonb('source_mirror_keys')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text('status').notNull().default('draft_only'),
    requestedByUserId: text('requested_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('handoffs_r0_group_target_uidx').on(
      table.handoffGroupId,
      table.targetThreadId,
    ),
    index('handoffs_r0_tenant_work_idx').on(table.tenantId, table.workGraphId),
    check(
      'handoffs_r0_target_kind_chk',
      sql`${table.targetKind} IN ('in_product_thread', 'manual_external_draft')`,
    ),
  ],
);

export const inboxItems = pgTable(
  'inbox_items',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull().default('proj_synth_pilot_a'),
    recipientUserId: text('recipient_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    sourceResourceType: text('source_resource_type').notNull(),
    sourceResourceId: text('source_resource_id').notNull(),
    sourceVersion: integer('source_version').notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    isRead: boolean('is_read').notNull().default(false),
    closed: boolean('closed').notNull().default(false),
    approvalSigned: boolean('approval_signed').notNull().default(false),
    readAt: timestamp('read_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('inbox_items_recipient_idx').on(
      table.tenantId,
      table.recipientUserId,
      table.revokedAt,
    ),
    uniqueIndex('inbox_items_dedupe_source_uidx').on(
      table.tenantId,
      table.recipientUserId,
      table.sourceResourceType,
      table.sourceResourceId,
      table.sourceVersion,
    ),
    check('inbox_items_read_never_signs_chk', sql`${table.approvalSigned} = false`),
  ],
);
