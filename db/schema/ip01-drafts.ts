import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

export const ip01Drafts = pgTable(
  'ip01_drafts',
  {
    draftId: text('draft_id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    userId: text('user_id').notNull(),
    projectId: text('project_id').notNull(),
    botId: text('bot_id').notNull(),
    version: integer('version').notNull(),
    body: text('body').notNull(),
    workItemId: text('work_item_id').unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('ip01_drafts_scope_version_idx').on(
      table.tenantId, table.userId, table.projectId, table.botId, table.draftId, table.version,
    ),
    check('ip01_drafts_positive_version_chk', sql`${table.version} > 0`),
  ],
);
