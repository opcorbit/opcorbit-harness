import { sql } from 'drizzle-orm';
import {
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

/**
 * Wave 3 + Wave 4 Additive Drizzle 0.45 Schema (`9` tables -> `37` tables total):
 * - work_outcomes
 * - knowledge_candidates
 * - deliverable_annotations
 * - synthetic_mail_threads
 * - quick_captures
 * - personal_automations
 * - campaign_plans
 * - s2_dual_slot_runs
 * - missed_run_checkpoints
 */

export const workOutcomes = pgTable(
  'work_outcomes',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceId: text('source_id').notNull(),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    status: text('status').notNull().default('draft'),
    followUpDueAt: timestamp('follow_up_due_at', { withTimezone: true }),
    externalAutoSendBlocked: boolean('external_auto_send_blocked')
      .notNull()
      .default(true),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('work_outcomes_tenant_project_idx').on(
      table.tenantId,
      table.projectId,
    ),
    check(
      'work_outcomes_source_kind_chk',
      sql`${table.sourceKind} IN ('opportunity', 'release', 'conversation', 'work_node')`,
    ),
    check(
      'work_outcomes_status_chk',
      sql`${table.status} IN ('draft', 'open_followup', 'awaiting_confirmation', 'completed', 'archived')`,
    ),
    check(
      'work_outcomes_external_send_chk',
      sql`${table.externalAutoSendBlocked} = true`,
    ),
  ],
);

export const knowledgeCandidates = pgTable(
  'knowledge_candidates',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    zone: text('zone').notNull().default('candidate_only'),
    sourceWriteAllowed: boolean('source_write_allowed')
      .notNull()
      .default(false),
    autoEnableAllowed: boolean('auto_enable_allowed').notNull().default(false),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    sourceRef: text('source_ref').notNull(),
    contentSha256: text('content_sha256').notNull(),
    status: text('status').notNull().default('candidate_pending_review'),
    reviewedByUserId: text('reviewed_by_user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('knowledge_candidates_tenant_status_idx').on(
      table.tenantId,
      table.status,
    ),
    check(
      'knowledge_candidates_zone_chk',
      sql`${table.zone} = 'candidate_only' AND ${table.sourceWriteAllowed} = false AND ${table.autoEnableAllowed} = false`,
    ),
    check(
      'knowledge_candidates_kind_chk',
      sql`${table.kind} IN ('knowledge_snippet', 'skill_draft', 'workflow_pattern')`,
    ),
    check(
      'knowledge_candidates_status_chk',
      sql`${table.status} IN ('candidate_pending_review', 'approved_for_manual_enable', 'rejected', 'archived')`,
    ),
  ],
);

export const deliverableAnnotations = pgTable(
  'deliverable_annotations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    deliverableId: text('deliverable_id').notNull(),
    artifactVersion: integer('artifact_version').notNull().default(1),
    artifactSha256: text('artifact_sha256').notNull(),
    mediaKind: text('media_kind').notNull(),
    anchorSelector: text('anchor_selector').notNull(),
    anchorStatus: text('anchor_status').notNull().default('attached'),
    requiresReselectOnLostAnchor: boolean('requires_reselect_on_lost_anchor')
      .notNull()
      .default(true),
    versionedResignRequired: boolean('versioned_resign_required')
      .notNull()
      .default(false),
    commentText: text('comment_text').notNull(),
    authorUserId: text('author_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('deliverable_annotations_tenant_deliv_idx').on(
      table.tenantId,
      table.deliverableId,
    ),
    check(
      'deliverable_annotations_media_kind_chk',
      sql`${table.mediaKind} IN ('document_text', 'screenshot_region', 'pdf_page')`,
    ),
    check(
      'deliverable_annotations_anchor_status_chk',
      sql`${table.anchorStatus} IN ('attached', 'anchor_lost_reselect_required', 'reattached')`,
    ),
    check(
      'deliverable_annotations_lost_anchor_resign_chk',
      sql`${table.requiresReselectOnLostAnchor} = true AND (${table.anchorStatus} <> 'anchor_lost_reselect_required' OR ${table.versionedResignRequired} = true)`,
    ),
  ],
);

export const syntheticMailThreads = pgTable(
  'synthetic_mail_threads',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    syntheticOnly: boolean('synthetic_only').notNull().default(true),
    externalSendBlocked: boolean('external_send_blocked')
      .notNull()
      .default(true),
    primaryMailboxAlias: text('primary_mailbox_alias').notNull(),
    aliasThreadIds: jsonb('alias_thread_ids')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    overdueTier: text('overdue_tier').notNull().default('on_time'),
    hoursSinceLastResponse: integer('hours_since_last_response')
      .notNull()
      .default(0),
    stopFollowUpTriggered: boolean('stop_follow_up_triggered')
      .notNull()
      .default(false),
    stopReason: text('stop_reason'),
    nextFollowUpAllowed: boolean('next_follow_up_allowed')
      .notNull()
      .default(true),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('synthetic_mail_threads_tenant_tier_idx').on(
      table.tenantId,
      table.overdueTier,
    ),
    check(
      'synthetic_mail_threads_safety_chk',
      sql`${table.syntheticOnly} = true AND ${table.externalSendBlocked} = true`,
    ),
    check(
      'synthetic_mail_threads_tier_chk',
      sql`${table.overdueTier} IN ('on_time', 'overdue_72h', 'overdue_7d')`,
    ),
    check(
      'synthetic_mail_threads_stop_gate_chk',
      sql`${table.stopFollowUpTriggered} = false OR (${table.nextFollowUpAllowed} = false AND ${table.stopReason} IS NOT NULL)`,
    ),
  ],
);

export const quickCaptures = pgTable(
  'quick_captures',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    rawContent: text('raw_content').notNull(),
    suggestedCategory: text('suggested_category').notNull(),
    classificationStatus: text('classification_status')
      .notNull()
      .default('pre_classified'),
    undoable: boolean('undoable').notNull().default(true),
    undoToken: text('undo_token').notNull(),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('quick_captures_tenant_user_idx').on(table.tenantId, table.userId),
    check(
      'quick_captures_category_chk',
      sql`${table.suggestedCategory} IN ('opportunity_note', 'followup_todo', 'deliverable_feedback', 'knowledge_candidate')`,
    ),
    check(
      'quick_captures_status_chk',
      sql`${table.undoable} = true AND ${table.classificationStatus} IN ('pre_classified', 'confirmed', 'undone') AND (${table.classificationStatus} <> 'undone' OR ${table.undoneAt} IS NOT NULL)`,
    ),
  ],
);

export const personalAutomations = pgTable(
  'personal_automations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    title: text('title').notNull(),
    lifecycleStage: text('lifecycle_stage').notNull().default('draft'),
    targetActionKind: text('target_action_kind')
      .notNull()
      .default('internal_todo_only'),
    externalSendBlocked: boolean('external_send_blocked')
      .notNull()
      .default(true),
    triggerSpec: text('trigger_spec').notNull(),
    previewSummary: text('preview_summary'),
    previewedAt: timestamp('previewed_at', { withTimezone: true }),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('personal_automations_tenant_owner_idx').on(
      table.tenantId,
      table.ownerUserId,
    ),
    check(
      'personal_automations_internal_only_chk',
      sql`${table.targetActionKind} = 'internal_todo_only' AND ${table.externalSendBlocked} = true`,
    ),
    check(
      'personal_automations_stage_chk',
      sql`${table.lifecycleStage} IN ('draft', 'previewed', 'active', 'paused')`,
    ),
    check(
      'personal_automations_preview_before_active_chk',
      sql`${table.lifecycleStage} <> 'active' OR (${table.previewedAt} IS NOT NULL AND ${table.activatedAt} IS NOT NULL AND ${table.activatedAt} >= ${table.previewedAt})`,
    ),
  ],
);

export const campaignPlans = pgTable(
  'campaign_plans',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    opportunityId: text('opportunity_id')
      .notNull()
      .references(() => opportunities.id, { onDelete: 'restrict' }),
    independentVersion: integer('independent_version').notNull().default(1),
    title: text('title').notNull(),
    status: text('status').notNull().default('draft'),
    linkedOnePagerReleaseIds: jsonb('linked_one_pager_release_ids')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    revisionTriggeredInvalidation: boolean('revision_triggered_invalidation')
      .notNull()
      .default(false),
    invalidatedOnePagerIds: jsonb('invalidated_one_pager_ids')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    externalDistributionForbidden: boolean('external_distribution_forbidden')
      .notNull()
      .default(true),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('campaign_plans_opp_version_uidx').on(
      table.opportunityId,
      table.independentVersion,
    ),
    index('campaign_plans_tenant_opp_idx').on(
      table.tenantId,
      table.opportunityId,
    ),
    check(
      'campaign_plans_version_external_chk',
      sql`${table.independentVersion} >= 1 AND ${table.externalDistributionForbidden} = true`,
    ),
    check(
      'campaign_plans_status_chk',
      sql`${table.status} IN ('draft', 'active', 'revised', 'archived')`,
    ),
  ],
);

export const s2DualSlotRuns = pgTable(
  's2_dual_slot_runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    workGraphId: text('work_graph_id').notNull(),
    executionMode: text('execution_mode').notNull().default('byok'),
    readOnly: boolean('read_only').notNull().default(true),
    maxConcurrentSlots: integer('max_concurrent_slots').notNull().default(2),
    activeSlots: integer('active_slots').notNull().default(0),
    subGraphNodeCount: integer('sub_graph_node_count').notNull().default(1),
    overlapWindowMs: integer('overlap_window_ms').notNull().default(0),
    downgradedToS1: boolean('downgraded_to_s1').notNull().default(false),
    downgradeReason: text('downgrade_reason'),
    status: text('status').notNull().default('running_parallel'),
    slots: jsonb('slots')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('s2_dual_slot_runs_tenant_graph_idx').on(
      table.tenantId,
      table.workGraphId,
    ),
    check(
      's2_dual_slot_runs_guard_chk',
      sql`${table.executionMode} = 'byok' AND ${table.readOnly} = true AND ${table.maxConcurrentSlots} = 2 AND ${table.activeSlots} BETWEEN 0 AND 2 AND ${table.subGraphNodeCount} BETWEEN 1 AND 8`,
    ),
    check(
      's2_dual_slot_runs_status_chk',
      sql`${table.status} IN ('running_parallel', 'completed_parallel', 'downgraded_s1_completed', 'aborted_revoked')`,
    ),
    check(
      's2_dual_slot_runs_downgrade_chk',
      sql`${table.downgradedToS1} = false OR ${table.downgradeReason} IS NOT NULL`,
    ),
  ],
);

export const missedRunCheckpoints = pgTable(
  'missed_run_checkpoints',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    jobId: text('job_id').notNull(),
    originalRunId: text('original_run_id').notNull(),
    timezone: text('timezone').notNull(),
    scheduledLocalWallClock: text('scheduled_local_wall_clock').notNull(),
    dstTransitionKind: text('dst_transition_kind').notNull().default('none'),
    utcExecutionTimestamp: timestamp('utc_execution_timestamp', {
      withTimezone: true,
    }),
    singleRunOnly: boolean('single_run_only').notNull().default(true),
    executionCount: integer('execution_count').notNull().default(0),
    unknownStateCheckMode: text('unknown_state_check_mode')
      .notNull()
      .default('original_run_id_only'),
    recoveryOutcome: text('recovery_outcome').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('missed_run_checkpoints_tenant_orig_run_uidx').on(
      table.tenantId,
      table.originalRunId,
    ),
    index('missed_run_checkpoints_tenant_job_idx').on(
      table.tenantId,
      table.jobId,
    ),
    check(
      'missed_run_checkpoints_single_run_chk',
      sql`${table.singleRunOnly} = true AND ${table.unknownStateCheckMode} = 'original_run_id_only' AND ${table.executionCount} BETWEEN 0 AND 1`,
    ),
    check(
      'missed_run_checkpoints_dst_gap_chk',
      sql`${table.dstTransitionKind} IN ('none', 'spring_forward_gap', 'fall_back_repeat') AND (${table.dstTransitionKind} <> 'spring_forward_gap' OR (${table.utcExecutionTimestamp} IS NULL AND ${table.executionCount} = 0))`,
    ),
    check(
      'missed_run_checkpoints_outcome_chk',
      sql`${table.recoveryOutcome} IN ('executed_once', 'skipped_dst_gap_empty_utc', 'deduped_fall_back_once', 'checked_original_id_pending')`,
    ),
  ],
);
