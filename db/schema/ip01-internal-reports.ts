import { sql } from 'drizzle-orm';
import {
  check, foreignKey, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex,
} from 'drizzle-orm/pg-core';

export interface Ip01ReviewFinding {
  findingId: string;
  severity: 'P0' | 'P1' | 'P2';
  summary: string;
  evidenceRef: string | null;
}

const reportScope = () => ({
  tenantId: text('tenant_id').notNull(),
  projectId: text('project_id').notNull(),
  reportId: text('report_id').notNull(),
  version: integer('version').notNull(),
});

const timestampWithZone = (name: string) => timestamp(name, { withTimezone: true });

export const ip01InternalReportVersions = pgTable('ip01_internal_report_versions', {
  ...reportScope(),
  originalRef: text('original_ref').notNull(),
  sha256: text('sha256').notNull(),
  t4DecisionId: text('t4_decision_id').notNull(),
  authorActorId: text('author_actor_id').notNull(),
  rv1ActorId: text('rv1_actor_id').notNull(),
  rv2ActorId: text('rv2_actor_id').notNull(),
  createdAt: timestampWithZone('created_at').notNull().defaultNow(),
  supersededAt: timestampWithZone('superseded_at'),
  revealedAt: timestampWithZone('revealed_at'),
}, (table) => [
  primaryKey({
    name: 'ip01_versions_pk',
    columns: [table.tenantId, table.projectId, table.reportId, table.version],
  }),
  unique('ip01_versions_binding_uq').on(
    table.tenantId, table.projectId, table.reportId, table.version, table.sha256, table.t4DecisionId,
  ),
  unique('ip01_versions_original_uq').on(table.tenantId, table.projectId, table.reportId, table.originalRef),
  uniqueIndex('ip01_versions_one_current')
    .on(table.tenantId, table.projectId, table.reportId)
    .where(sql`${table.supersededAt} IS NULL`),
  check('ip01_versions_positive', sql`${table.version} > 0`),
  check('ip01_versions_sha256', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
  check('ip01_versions_original', sql`btrim(${table.originalRef}) <> '' AND btrim(${table.t4DecisionId}) <> ''`),
  check('ip01_versions_distinct_reviewers', sql`
    ${table.rv1ActorId} <> ${table.rv2ActorId}
    AND ${table.authorActorId} NOT IN (${table.rv1ActorId}, ${table.rv2ActorId})
  `),
]);

export const ip01ReviewReceipts = pgTable('ip01_review_receipts', {
  ...reportScope(),
  seatId: text('seat_id', { enum: ['RV1', 'RV2'] }).notNull(),
  sha256: text('sha256').notNull(),
  t4DecisionId: text('t4_decision_id').notNull(),
  reviewerActorId: text('reviewer_actor_id').notNull(),
  verdict: text('verdict', { enum: ['approve', 'request_changes', 'p0_block'] }).notNull(),
  rationale: text('rationale').notNull(),
  actualModel: text('actual_model'),
  usageTokens: integer('usage_tokens'),
  usageCostCents: integer('usage_cost_cents'),
  findings: jsonb('findings').$type<Ip01ReviewFinding[]>().notNull(),
  sealedAt: timestampWithZone('sealed_at').notNull().defaultNow(),
}, (table) => [
  primaryKey({
    name: 'ip01_receipts_pk',
    columns: [table.tenantId, table.projectId, table.reportId, table.version, table.seatId],
  }),
  unique('ip01_receipts_reviewer_uq').on(
    table.tenantId, table.projectId, table.reportId, table.version, table.reviewerActorId,
  ),
  foreignKey({
    name: 'ip01_receipts_version_fk',
    columns: [table.tenantId, table.projectId, table.reportId, table.version, table.sha256, table.t4DecisionId],
    foreignColumns: [
      ip01InternalReportVersions.tenantId, ip01InternalReportVersions.projectId,
      ip01InternalReportVersions.reportId, ip01InternalReportVersions.version,
      ip01InternalReportVersions.sha256, ip01InternalReportVersions.t4DecisionId,
    ],
  }).onDelete('restrict'),
  check('ip01_receipts_seat', sql`${table.seatId} IN ('RV1', 'RV2')`),
  check('ip01_receipts_verdict', sql`${table.verdict} IN ('approve', 'request_changes', 'p0_block')`),
  check('ip01_receipts_usage', sql`${table.usageTokens} >= 0 AND ${table.usageCostCents} >= 0`),
  check('ip01_receipts_payload', sql`btrim(${table.rationale}) <> '' AND jsonb_typeof(${table.findings}) = 'array'`),
]);

export const ip01ReviewFindingHistory = pgTable('ip01_review_finding_history', {
  ...reportScope(),
  eventId: integer('event_id').generatedAlwaysAsIdentity().primaryKey(),
  seatId: text('seat_id', { enum: ['RV1', 'RV2'] }).notNull(),
  findingId: text('finding_id').notNull(),
  action: text('action', { enum: ['adopted', 'rejected', 'evidence_requested'] }).notNull(),
  reason: text('reason').notNull(),
  actorId: text('actor_id').notNull(),
  decidedAt: timestampWithZone('decided_at').notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: 'ip01_history_receipt_fk',
    columns: [table.tenantId, table.projectId, table.reportId, table.version, table.seatId],
    foreignColumns: [
      ip01ReviewReceipts.tenantId, ip01ReviewReceipts.projectId,
      ip01ReviewReceipts.reportId, ip01ReviewReceipts.version, ip01ReviewReceipts.seatId,
    ],
  }).onDelete('restrict'),
  check('ip01_history_action', sql`${table.action} IN ('adopted', 'rejected', 'evidence_requested')`),
  check('ip01_history_item', sql`btrim(${table.findingId}) <> '' AND btrim(${table.reason}) <> ''`),
]);

// 在建表之后逐条加入正式迁移。Drizzle 表声明不会自动生成这些触发器。
export const ip01InternalReportIntegrityDdl = [
  `CREATE FUNCTION ip01_guard_report_version() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.revealed_at IS NOT NULL OR NEW.superseded_at IS NOT NULL THEN
        RAISE EXCEPTION 'IP01 versions must start sealed and current' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'IP01 report versions cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF (to_jsonb(NEW) - ARRAY['revealed_at', 'superseded_at']) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['revealed_at', 'superseded_at']) OR OLD.superseded_at IS NOT NULL OR
       (OLD.revealed_at IS NOT NULL AND NEW.revealed_at IS DISTINCT FROM OLD.revealed_at) THEN
      RAISE EXCEPTION 'IP01 original, assignments and completed transitions are immutable'
        USING ERRCODE = '23514';
    END IF;
    IF OLD.revealed_at IS NULL AND NEW.revealed_at IS NOT NULL THEN
      IF NEW.superseded_at IS NOT NULL OR (SELECT count(*) FROM ip01_review_receipts r
        WHERE (r.tenant_id, r.project_id, r.report_id, r.version) =
              (NEW.tenant_id, NEW.project_id, NEW.report_id, NEW.version)
          AND ((r.seat_id = 'RV1' AND r.reviewer_actor_id = NEW.rv1_actor_id)
            OR (r.seat_id = 'RV2' AND r.reviewer_actor_id = NEW.rv2_actor_id))) <> 2 THEN
        RAISE EXCEPTION 'IP01 reveal requires two independently assigned receipts' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END;
  $$`,
  `CREATE TRIGGER ip01_guard_report_version
    BEFORE INSERT OR UPDATE OR DELETE ON ip01_internal_report_versions
    FOR EACH ROW EXECUTE FUNCTION ip01_guard_report_version()`,
  `CREATE FUNCTION ip01_reject_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'IP01 sealed receipts and finding history are append-only' USING ERRCODE = '23514';
  END;
  $$`,
  `CREATE TRIGGER ip01_guard_review_receipt
    BEFORE UPDATE OR DELETE ON ip01_review_receipts
    FOR EACH ROW EXECUTE FUNCTION ip01_reject_history_mutation()`,
  `CREATE TRIGGER ip01_guard_review_history
    BEFORE UPDATE OR DELETE ON ip01_review_finding_history
    FOR EACH ROW EXECUTE FUNCTION ip01_reject_history_mutation()`,
] as const;
