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
import { tenants } from './identity';

export const opportunities = pgTable(
  'opportunities',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    codeName: text('code_name').notNull(),
    title: text('title').notNull(),
    evidenceVersion: integer('evidence_version').notNull().default(1),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull().default(1),
    buyerVerified: boolean('buyer_verified').notNull().default(false),
    sourceReadOnly: boolean('source_read_only').notNull().default(true),
    status: text('status').notNull().default('needs_verification'),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('opportunities_tenant_project_idx').on(
      table.tenantId,
      table.projectId,
    ),
    check(
      'opportunities_source_readonly_chk',
      sql`${table.sourceReadOnly} = true`,
    ),
    check('opportunities_evidence_ver_chk', sql`${table.evidenceVersion} >= 1`),
  ],
);

export const opportunityEvidence = pgTable(
  'opportunity_evidence',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    opportunityId: text('opportunity_id')
      .notNull()
      .references(() => opportunities.id, { onDelete: 'restrict' }),
    evidenceVersion: integer('evidence_version').notNull(),
    sourceTitle: text('source_title').notNull(),
    evidenceKind: text('evidence_kind').notNull(),
    excerpt: text('excerpt').notNull(),
    sha256Digest: text('sha256_digest').notNull(),
    observedDate: text('observed_date').notNull(),
    isExpired: boolean('is_expired').notNull().default(false),
    isHiddenDependent: boolean('is_hidden_dependent').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('opportunity_evidence_opp_ver_idx').on(
      table.tenantId,
      table.opportunityId,
      table.evidenceVersion,
    ),
    uniqueIndex('opportunity_evidence_unique_digest_idx').on(
      table.opportunityId,
      table.evidenceVersion,
      table.sha256Digest,
    ),
  ],
);
