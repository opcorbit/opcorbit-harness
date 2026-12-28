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
import { sessions, tenants, users } from './identity';
import { opportunities } from './opportunity';
import { artifacts, releases } from './releases';

export const deliverableDrafts = pgTable(
  'deliverable_drafts',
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
    artifactId: text('artifact_id').references(() => artifacts.id, {
      onDelete: 'restrict',
    }),
    version: integer('version').notNull().default(1),
    status: text('status').notNull().default('draft_pending_review'),
    title: text('title').notNull(),
    sections: jsonb('sections')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    renderedSha256: text('rendered_sha256').notNull(),
    evidenceVersion: integer('evidence_version').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    externalDistributionForbidden: boolean('external_distribution_forbidden')
      .notNull()
      .default(true),
    returnReason: text('return_reason'),
    reviewerUserId: text('reviewer_user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    markdown: text('markdown').notNull().default(''),
    visibleToOperator: boolean('visible_to_operator').notNull().default(true),
    priorDraftId: text('prior_draft_id'),
    revisionIntent: text('revision_intent'),
    requiredChanges: jsonb('required_changes')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    approvalDecision: jsonb('approval_decision').$type<Record<string, unknown> | null>(),
    approvalReceiptId: text('approval_receipt_id'),
    approvedControlEpoch: bigint('approved_control_epoch', { mode: 'number' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('deliverable_drafts_release_version_uidx').on(
      table.releaseId,
      table.version,
    ),
    index('deliverable_drafts_tenant_opp_idx').on(
      table.tenantId,
      table.opportunityId,
    ),
    check(
      'deliverable_drafts_status_chk',
      sql`${table.status} IN ('draft_rendering', 'draft_pending_review', 'returned_for_revision', 'approved_internal_only', 'invalidated')`,
    ),
    check(
      'deliverable_drafts_external_block_chk',
      sql`${table.externalDistributionForbidden} = true`,
    ),
  ],
);

export const reconciliationEntries = pgTable(
  'reconciliation_entries',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    logicalDelegationId: text('logical_delegation_id').notNull(),
    displayName: text('display_name').notNull(),
    executionMode: text('execution_mode').notNull(),
    mergedMirrorKeys: jsonb('merged_mirror_keys')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    officialReceiptId: text('official_receipt_id'),
    countedQuantity: integer('counted_quantity').notNull().default(1),
    reservedCents: integer('reserved_cents').notNull().default(0),
    actualPaidCents: integer('actual_paid_cents'),
    refundCents: integer('refund_cents').notNull().default(0),
    unknownCostUpperBoundCents: integer('unknown_cost_upper_bound_cents'),
    coverageGapCents: integer('coverage_gap_cents').notNull().default(0),
    costClassification: text('cost_classification').notNull(),
    reconciledByUserId: text('reconciled_by_user_id').references(
      () => users.id,
      { onDelete: 'restrict' },
    ),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('reconciliation_entries_tenant_delegation_uidx').on(
      table.tenantId,
      table.logicalDelegationId,
    ),
    index('reconciliation_entries_tenant_class_idx').on(
      table.tenantId,
      table.costClassification,
    ),
    check(
      'reconciliation_entries_counted_one_chk',
      sql`${table.countedQuantity} = 1`,
    ),
    check(
      'reconciliation_entries_exec_mode_chk',
      sql`${table.executionMode} IN ('byok', 'n1x_vllm', 'byos_internal_self_use')`,
    ),
    check(
      'reconciliation_entries_unknown_sep_chk',
      sql`(${table.costClassification} IN ('pending_remote_unknown', 'manual_closed_unknown_pending_reconciliation') AND ${table.actualPaidCents} IS NULL AND ${table.unknownCostUpperBoundCents} IS NOT NULL) OR (${table.costClassification} IN ('settled_known', 'refunded_known', 'reconciled_after_manual_close') AND ${table.actualPaidCents} IS NOT NULL)`,
    ),
  ],
);

export const dailyBriefs = pgTable(
  'daily_briefs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    period: text('period').notNull(),
    businessDate: text('business_date').notNull(),
    triggeredByUserId: text('triggered_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    manualOnly: boolean('manual_only').notNull().default(true),
    autoScheduleEnabled: boolean('auto_schedule_enabled')
      .notNull()
      .default(false),
    readOnlyCheck: boolean('read_only_check').notNull().default(true),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
    items: jsonb('items')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    generatedAt: timestamp('generated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('daily_briefs_tenant_date_idx').on(
      table.tenantId,
      table.projectId,
      table.businessDate,
      table.period,
    ),
    check('daily_briefs_period_chk', sql`${table.period} IN ('morning', 'evening')`),
    check(
      'daily_briefs_manual_only_chk',
      sql`${table.manualOnly} = true AND ${table.autoScheduleEnabled} = false AND ${table.readOnlyCheck} = true`,
    ),
  ],
);

export const incidentCycles = pgTable(
  'incident_cycles',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    cycleKey: text('cycle_key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    cycleNumber: integer('cycle_number').notNull().default(1),
    previousClosedCycleId: text('previous_closed_cycle_id'),
    status: text('status').notNull().default('open'),
    mergedAlertCount: integer('merged_alert_count').notNull().default(1),
    sourceAlertIds: jsonb('source_alert_ids')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    diagnosticsReadOnly: boolean('diagnostics_read_only')
      .notNull()
      .default(true),
    escalatedToRole: text('escalated_to_role'),
    latestFailureAt: timestamp('latest_failure_at', {
      withTimezone: true,
    }).notNull(),
    recoveryVerifiedAt: timestamp('recovery_verified_at', {
      withTimezone: true,
    }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    openedAt: timestamp('opened_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('incident_cycles_tenant_key_uidx').on(
      table.tenantId,
      table.cycleKey,
    ),
    index('incident_cycles_tenant_fp_idx').on(table.tenantId, table.fingerprint),
    check(
      'incident_cycles_status_chk',
      sql`${table.status} IN ('open', 'investigating', 'escalated', 'closure_blocked_by_new_failure', 'closed_verified')`,
    ),
    check(
      'incident_cycles_readonly_diag_chk',
      sql`${table.diagnosticsReadOnly} = true`,
    ),
    check(
      'incident_cycles_recurrence_link_chk',
      sql`${table.cycleNumber} = 1 OR ${table.previousClosedCycleId} IS NOT NULL`,
    ),
    check(
      'incident_cycles_close_guard_chk',
      sql`${table.status} <> 'closed_verified' OR (${table.recoveryVerifiedAt} IS NOT NULL AND ${table.closedAt} IS NOT NULL AND ${table.latestFailureAt} <= ${table.recoveryVerifiedAt})`,
    ),
  ],
);

export const deviceTrustSessions = pgTable(
  'device_trust_sessions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'restrict' }),
    deviceId: text('device_id').notNull(),
    deviceKind: text('device_kind').notNull(),
    deviceLabel: text('device_label').notNull(),
    originUrl: text('origin_url').notNull(),
    trustStatus: text('trust_status').notNull().default('trusted'),
    controlEpochAtBind: bigint('control_epoch_at_bind', {
      mode: 'number',
    }).notNull(),
    controlEpochAtRevoke: bigint('control_epoch_at_revoke', { mode: 'number' }),
    boundAt: timestamp('bound_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    unboundAt: timestamp('unbound_at', { withTimezone: true }),
  },
  (table) => [
    index('device_trust_sessions_tenant_user_idx').on(
      table.tenantId,
      table.userId,
      table.trustStatus,
    ),
    uniqueIndex('device_trust_sessions_session_uidx').on(table.sessionId),
    check(
      'device_trust_kind_chk',
      sql`${table.deviceKind} IN ('mac_web', 'iphone_safari', 'desktop_tauri', 'mobile_rn')`,
    ),
    check(
      'device_trust_status_chk',
      sql`${table.trustStatus} IN ('trusted', 'unbound_revoked')`,
    ),
    check(
      'device_trust_unbind_epoch_chk',
      sql`${table.trustStatus} <> 'unbound_revoked' OR (${table.unboundAt} IS NOT NULL AND ${table.controlEpochAtRevoke} IS NOT NULL AND ${table.controlEpochAtRevoke} > ${table.controlEpochAtBind})`,
    ),
  ],
);

export const conversationMessages = pgTable(
  'conversation_messages',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    threadId: text('thread_id').notNull(),
    opportunityId: text('opportunity_id').references(() => opportunities.id, {
      onDelete: 'restrict',
    }),
    authorUserId: text('author_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    role: text('role').notNull(),
    turnIndex: integer('turn_index').notNull(),
    executionMode: text('execution_mode').notNull(),
    contentText: text('content_text').notNull(),
    contentSha256: text('content_sha256').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('conversation_messages_thread_turn_uidx').on(
      table.tenantId,
      table.threadId,
      table.turnIndex,
    ),
    index('conversation_messages_tenant_thread_idx').on(
      table.tenantId,
      table.threadId,
    ),
    check(
      'conversation_messages_role_chk',
      sql`${table.role} IN ('user', 'assistant', 'system_notice')`,
    ),
    check(
      'conversation_messages_exec_mode_chk',
      sql`${table.executionMode} IN ('byok', 'n1x_vllm', 'byos_internal_self_use')`,
    ),
  ],
);

export const evalRuns = pgTable(
  'eval_runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    track: text('track').notNull(),
    milestone: text('milestone').notNull(),
    triggeredByUserId: text('triggered_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    nCtrl: integer('n_ctrl').notNull(),
    nCand: integer('n_cand').notNull(),
    speedupLowerBoundX: text('speedup_lower_bound_x').notNull(),
    firstTryPassCount: integer('first_try_pass_count').notNull().default(0),
    firstDeliveryPassCount: integer('first_delivery_pass_count')
      .notNull()
      .default(0),
    totalTasks: integer('total_tasks').notNull().default(1),
    passed: boolean('passed').notNull().default(false),
    reportPayload: jsonb('report_payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('eval_runs_tenant_track_idx').on(table.tenantId, table.track),
    check('eval_runs_track_chk', sql`${table.track} IN ('L0_50x', 'L1_5x_to_15x')`),
    check('eval_runs_milestone_chk', sql`${table.milestone} IN ('M4', 'M5a', 'M5b')`),
    check(
      'eval_runs_pass_split_chk',
      sql`${table.firstTryPassCount} <= ${table.firstDeliveryPassCount} AND ${table.firstDeliveryPassCount} <= ${table.totalTasks}`,
    ),
  ],
);

export const conversations = pgTable(
  'conversations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    opportunityId: text('opportunity_id').references(() => opportunities.id, {
      onDelete: 'restrict',
    }),
    actorId: text('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    botId: text('bot_id').notNull(),
    title: text('title').notNull(),
    executionMode: text('execution_mode')
      .notNull()
      .default('byos_internal_self_use'),
    byosClient: text('byos_client'),
    selectedModelId: text('selected_model_id').notNull(),
    modePolicy: jsonb('mode_policy')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    modelCallCount: integer('model_call_count').notNull().default(0),
    version: integer('version').notNull().default(1),
    policyEpoch: bigint('policy_epoch', { mode: 'number' })
      .notNull()
      .default(1),
    controlEpoch: bigint('control_epoch', { mode: 'number' })
      .notNull()
      .default(1),
    switchHistory: jsonb('switch_history')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    leafReceipts: jsonb('leaf_receipts')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    preservedSnapshots: jsonb('preserved_snapshots')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('conversations_tenant_actor_idx').on(
      table.tenantId,
      table.actorId,
      table.projectId,
    ),
    check(
      'conversations_exec_mode_chk',
      sql`${table.executionMode} IN ('byok', 'n1x_vllm', 'byos_internal_self_use')`,
    ),
    check(
      'conversations_byos_client_chk',
      sql`${table.byosClient} IS NULL OR ${table.byosClient} IN ('agy', 'codex')`,
    ),
    check('conversations_version_positive_chk', sql`${table.version} >= 1`),
  ],
);

export const approvalReceipts = pgTable(
  'approval_receipts',
  {
    receiptId: text('receipt_id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    opportunityId: text('opportunity_id')
      .notNull()
      .references(() => opportunities.id, { onDelete: 'restrict' }),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    releaseId: text('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'restrict' }),
    version: integer('version').notNull(),
    expectedRenderedSha256: text('expected_rendered_sha256').notNull(),
    approverActorId: text('approver_actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    reviewerActorId: text('reviewer_actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    sodMode: text('sod_mode').notNull(),
    selfReviewMarker: boolean('self_review_marker').notNull().default(false),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
    operationId: text('operation_id'),
    idempotencyKey: text('idempotency_key'),
    recordedAt: timestamp('recorded_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('approval_receipts_tenant_resource_idx').on(
      table.tenantId,
      table.resourceType,
      table.resourceId,
    ),
    check(
      'approval_receipts_resource_type_chk',
      sql`${table.resourceType} IN ('deliverable_draft', 'release')`,
    ),
    check(
      'approval_receipts_sod_mode_chk',
      sql`${table.sodMode} IN ('two_person', 'single_person_self_review')`,
    ),
  ],
);

export const artifactDownloadReceipts = pgTable(
  'artifact_download_receipts',
  {
    serverReleaseReceiptId: text('server_release_receipt_id').primaryKey(),
    artifactId: text('artifact_id')
      .notNull()
      .references(() => artifacts.id, { onDelete: 'restrict' }),
    releaseId: text('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'restrict' }),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    requestedByActorId: text('requested_by_actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    serverReleasedSha256: text('server_released_sha256').notNull(),
    byteLength: integer('byte_length').notNull(),
    originalReleaseEpoch: bigint('original_release_epoch', { mode: 'number' })
      .notNull()
      .default(1),
    sessionId: text('session_id'),
    issuedAt: timestamp('issued_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('artifact_download_receipts_artifact_idx').on(
      table.tenantId,
      table.artifactId,
      table.requestedByActorId,
    ),
  ],
);

export const dualDeviceDecisionResources = pgTable(
  'dual_device_decision_resources',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    projectId: text('project_id').notNull(),
    opportunityId: text('opportunity_id').notNull(),
    version: integer('version').notNull().default(1),
    evidenceVersion: integer('evidence_version').notNull().default(1),
    policyEpoch: bigint('policy_epoch', { mode: 'number' })
      .notNull()
      .default(1),
    controlEpoch: bigint('control_epoch', { mode: 'number' })
      .notNull()
      .default(1),
    status: text('status').notNull().default('pending_review'),
    effectiveExecutorId: text('effective_executor_id'),
    dispatchCount: integer('dispatch_count').notNull().default(0),
    activeDecision: jsonb('active_decision').$type<Record<string, unknown> | null>(),
    decisionLog: jsonb('decision_log')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    conflicts: jsonb('conflicts')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    lateStaleResults: jsonb('late_stale_results')
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    opReplayCache: jsonb('op_replay_cache')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('dual_device_decision_resources_pk_uidx').on(
      table.tenantId,
      table.resourceType,
      table.resourceId,
    ),
    index('dual_device_decision_resources_tenant_project_idx').on(
      table.tenantId,
      table.projectId,
    ),
    check(
      'dual_device_decision_resource_type_chk',
      sql`${table.resourceType} IN ('release', 'deliverable_draft', 'work_item')`,
    ),
    check(
      'dual_device_decision_status_chk',
      sql`${table.status} IN ('pending_review', 'approved', 'returned_for_revision', 'revoked_invalidated', 'cancelled', 'reassigned', 'invalidated_by_evidence')`,
    ),
  ],
);
