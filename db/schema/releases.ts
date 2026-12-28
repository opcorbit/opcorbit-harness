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
import { opportunities } from './opportunity';

export const releases = pgTable(
  'releases',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    opportunityId: text('opportunity_id')
      .notNull()
      .references(() => opportunities.id, { onDelete: 'restrict' }),
    issuer: text('issuer').notNull().default('main_ts_control_plane'),
    serviceName: text('service_name').notNull(),
    requiredInputs: jsonb('required_inputs').$type<string[]>().notNull(),
    deliverableScope: text('deliverable_scope').notNull(),
    threeFieldValueDigest: text('three_field_value_digest').notNull(),
    approverUserId: text('approver_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    reviewerUserId: text('reviewer_user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    smeSinglePersonMode: boolean('sme_single_person_mode')
      .notNull()
      .default(false),
    selfReviewMarker: boolean('self_review_marker').notNull().default(false),
    singlePersonModeOptInAt: timestamp('single_person_mode_opt_in_at', {
      withTimezone: true,
    }),
    confirmationStage1At: timestamp('confirmation_stage1_at', {
      withTimezone: true,
    }),
    confirmationStage2At: timestamp('confirmation_stage2_at', {
      withTimezone: true,
    }),
    purpose: text('purpose').notNull(),
    evidenceVersion: integer('evidence_version').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    status: text('status').notNull().default('active'),
    issuedAt: timestamp('issued_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
  },
  (table) => [
    index('releases_tenant_opp_idx').on(table.tenantId, table.opportunityId),
    check('releases_issuer_chk', sql`${table.issuer} = 'main_ts_control_plane'`),
    check(
      'releases_status_chk',
      sql`${table.status} IN ('active', 'invalidated', 'expired', 'revoked')`,
    ),
    check(
      'releases_sod_self_review_chk',
      sql`(${table.smeSinglePersonMode} = false AND ${table.reviewerUserId} IS NOT NULL AND ${table.reviewerUserId} <> ${table.approverUserId} AND ${table.selfReviewMarker} = false) OR (${table.smeSinglePersonMode} = true AND ${table.selfReviewMarker} = true AND ${table.singlePersonModeOptInAt} IS NOT NULL AND ${table.confirmationStage1At} IS NOT NULL AND ${table.confirmationStage2At} IS NOT NULL AND ${table.confirmationStage2At} > ${table.confirmationStage1At})`,
    ),
  ],
);

export const artifacts = pgTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    opportunityId: text('opportunity_id')
      .notNull()
      .references(() => opportunities.id, { onDelete: 'restrict' }),
    releaseId: text('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'restrict' }),
    artifactKind: text('artifact_kind').notNull(),
    version: integer('version').notNull().default(1),
    sha256Digest: text('sha256_digest').notNull(),
    byteLength: integer('byte_length').notNull(),
    storageZone: text('storage_zone')
      .notNull()
      .default('isolated_immutable_vault'),
    evidenceVersion: integer('evidence_version').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    approvalStatus: text('approval_status')
      .notNull()
      .default('draft_pending_review'),
    isHiddenFromOperator: boolean('is_hidden_from_operator')
      .notNull()
      .default(false),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('artifacts_opp_release_idx').on(
      table.tenantId,
      table.opportunityId,
      table.releaseId,
    ),
    uniqueIndex('artifacts_release_version_uidx').on(
      table.releaseId,
      table.version,
    ),
    check(
      'artifacts_storage_zone_chk',
      sql`${table.storageZone} = 'isolated_immutable_vault'`,
    ),
  ],
);
