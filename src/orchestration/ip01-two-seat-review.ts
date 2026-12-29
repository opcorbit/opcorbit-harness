import { and, asc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { Sha256HexSchema } from '../../contracts/identity';
import {
  ip01InternalReportVersions as versions,
  ip01ReviewFindingHistory as history,
  ip01ReviewReceipts as receipts,
} from '../../db/schema/ip01-internal-reports';

export const IP01_REVIEW_SEATS = ['RV1', 'RV2'] as const;
export type Ip01ReviewSeatId = (typeof IP01_REVIEW_SEATS)[number];

// 由控制端从已认证会话与项目权限构造。
export interface Ip01ReviewPrincipal {
  tenantId: string;
  projectId: string;
  actorId: string;
}

export interface Ip01ReviewManager extends Ip01ReviewPrincipal {
  canManageInternalReports: true;
}

export interface Ip01ReportBinding {
  reportId: string;
  version: number;
  originalRef: string;
  sha256: string;
  t4DecisionId: string;
}

const positiveVersion = z.number().int().min(1).max(2_147_483_647);
const identifier = z.string().trim().min(1).max(128);
const revisionSchema = z.object({
  originalRef: z.string().trim().min(1).max(1024),
  sha256: Sha256HexSchema,
  t4DecisionId: identifier,
  authorActorId: identifier,
  reviewers: z.object({ RV1: identifier, RV2: identifier }),
});
const usage = z.number().int().min(0).max(2_147_483_647).nullable().optional();
const opinionSchema = z.object({
  verdict: z.enum(['approve', 'request_changes', 'p0_block']),
  rationale: z.string().trim().min(1).max(4000),
  actualModel: z.string().trim().min(1).max(160).nullable().optional(),
  usageTokens: usage,
  usageCostCents: usage,
  findings: z.array(z.object({
    findingId: identifier,
    severity: z.enum(['P0', 'P1', 'P2']),
    summary: z.string().trim().min(1).max(1000),
    evidenceRef: z.string().trim().min(1).max(1024).nullable(),
  })).max(100),
});
const dispositionSchema = z.object({
  seatId: z.enum(IP01_REVIEW_SEATS),
  findingId: identifier,
  action: z.enum(['adopted', 'rejected', 'evidence_requested']),
  reason: z.string().trim().min(1).max(2000),
});

export type Ip01ReportRevision = z.input<typeof revisionSchema>;
export type Ip01ReviewOpinion = z.input<typeof opinionSchema>;
export type Ip01FindingDisposition = z.input<typeof dispositionSchema>;

type ReportRow = typeof versions.$inferSelect;
type ReceiptRow = typeof receipts.$inferSelect;
type HistoryRow = typeof history.$inferSelect;
type ReviewQueries = Pick<NodePgDatabase, 'select' | 'insert' | 'update'>;
type ReviewDatabase = ReviewQueries & {
  transaction<T>(run: (tx: ReviewQueries) => Promise<T>, config?: PgTransactionConfig): Promise<T>;
};

type ReviewErrorCode =
  | 'MANAGEMENT_FORBIDDEN' | 'SEAT_FORBIDDEN' | 'AUTHOR_CANNOT_REVIEW' | 'DISTINCT_REVIEWERS_REQUIRED'
  | 'REPORT_NOT_FOUND' | 'REPORT_BINDING_MISMATCH' | 'REPORT_ALREADY_EXISTS' | 'REPORT_SUPERSEDED'
  | 'INVALID_REPORT' | 'REVISION_REQUIRES_NEW_ORIGINAL' | 'SEAT_NOT_ACTIVE' | 'SEAT_ALREADY_SUBMITTED'
  | 'INVALID_OPINION' | 'REVIEW_INCOMPLETE' | 'INVALID_DISPOSITION' | 'FINDING_NOT_FOUND'
  | 'FINDING_EVIDENCE_REQUIRED';

export class Ip01ReviewError extends Error {
  constructor(readonly code: ReviewErrorCode, readonly httpStatus: 403 | 404 | 409 | 412 | 422) {
    super(code);
    this.name = 'Ip01ReviewError';
  }
}

function requireManager(actor: Ip01ReviewManager) {
  if (actor.canManageInternalReports !== true) {
    throw new Ip01ReviewError('MANAGEMENT_FORBIDDEN', 403);
  }
}

function validateRevision(input: Ip01ReportRevision) {
  const parsed = revisionSchema.safeParse(input);
  if (!parsed.success) throw new Ip01ReviewError('INVALID_REPORT', 422);

  const { RV1, RV2 } = parsed.data.reviewers;
  if (RV1 === parsed.data.authorActorId || RV2 === parsed.data.authorActorId) {
    throw new Ip01ReviewError('AUTHOR_CANNOT_REVIEW', 403);
  }
  if (RV1 === RV2) throw new Ip01ReviewError('DISTINCT_REVIEWERS_REQUIRED', 422);
  return parsed.data;
}

function bind(version: ReportRow): Ip01ReportBinding {
  return {
    reportId: version.reportId,
    version: version.version,
    originalRef: version.originalRef,
    sha256: version.sha256,
    t4DecisionId: version.t4DecisionId,
  };
}

function requireCurrent(version: ReportRow) {
  if (version.supersededAt !== null) throw new Ip01ReviewError('REPORT_SUPERSEDED', 409);
}

function requireSeat(actor: Ip01ReviewPrincipal, report: ReportRow, seatId: Ip01ReviewSeatId) {
  const reviewer = { RV1: report.rv1ActorId, RV2: report.rv2ActorId }[seatId];
  if (!reviewer || reviewer !== actor.actorId || actor.actorId === report.authorActorId) {
    throw new Ip01ReviewError('SEAT_FORBIDDEN', 403);
  }
}

function receiptView(receipt: ReceiptRow, sealed: boolean) {
  return {
    seatId: receipt.seatId,
    version: receipt.version,
    sha256: receipt.sha256,
    t4DecisionId: receipt.t4DecisionId,
    sealedAt: receipt.sealedAt,
    sealed,
    actualModel: receipt.actualModel,
    usageTokens: receipt.usageTokens,
    usageCostCents: receipt.usageCostCents,
    verdict: receipt.verdict,
    rationale: receipt.rationale,
    findings: receipt.findings,
  };
}

function findingEventView(event: HistoryRow, t4DecisionId: string) {
  return {
    eventId: event.eventId,
    seatId: event.seatId,
    findingId: event.findingId,
    action: event.action,
    reason: event.reason,
    actorId: event.actorId,
    decidedAt: event.decidedAt,
    t4DecisionId,
  };
}

type ReportScope = Pick<ReportRow, 'tenantId' | 'projectId' | 'reportId' | 'version'>;
type ScopedTable = typeof versions | typeof receipts | typeof history;

function inScope(table: ScopedTable, scope: ReportScope) {
  return and(
    eq(table.tenantId, scope.tenantId), eq(table.projectId, scope.projectId),
    eq(table.reportId, scope.reportId), eq(table.version, scope.version),
  );
}

async function loadVersion(
  db: ReviewQueries, actor: Ip01ReviewPrincipal, binding: Ip01ReportBinding, lock = false,
): Promise<ReportRow> {
  if (
    !positiveVersion.safeParse(binding.version).success ||
    !Sha256HexSchema.safeParse(binding.sha256).success
  ) {
    throw new Ip01ReviewError('REPORT_BINDING_MISMATCH', 412);
  }
  const query = db.select().from(versions).where(inScope(versions, {
    tenantId: actor.tenantId,
    projectId: actor.projectId,
    reportId: binding.reportId,
    version: binding.version,
  }));
  const [version] = await (lock ? query.for('update') : query);
  if (!version) throw new Ip01ReviewError('REPORT_NOT_FOUND', 404);
  if (
    version.sha256 !== binding.sha256 || version.originalRef !== binding.originalRef ||
    version.t4DecisionId !== binding.t4DecisionId
  ) {
    throw new Ip01ReviewError('REPORT_BINDING_MISMATCH', 412);
  }
  return version;
}

async function insertVersion(
  db: ReviewQueries,
  scope: ReportScope,
  revision: z.output<typeof revisionSchema>,
) {
  const [version] = await db.insert(versions).values({
    ...scope,
    authorActorId: revision.authorActorId,
    originalRef: revision.originalRef,
    sha256: revision.sha256,
    t4DecisionId: revision.t4DecisionId,
    rv1ActorId: revision.reviewers.RV1,
    rv2ActorId: revision.reviewers.RV2,
  }).onConflictDoNothing().returning();

  return version;
}

async function submittedSeats(db: ReviewQueries, version: ReportRow) {
  const rows = await db.select({ seatId: receipts.seatId }).from(receipts).where(inScope(receipts, version));
  return rows.map(({ seatId }) => seatId);
}

function activeSeat(version: ReportRow, submitted: Ip01ReviewSeatId[]) {
  if (version.supersededAt !== null || version.revealedAt !== null) return null;
  return IP01_REVIEW_SEATS.find((seatId) => !submitted.includes(seatId)) ?? null;
}

function reviewState(version: ReportRow, submitted: Ip01ReviewSeatId[]) {
  const { revealedAt, supersededAt } = version;
  const status = supersededAt ? 'superseded' : revealedAt ? 'revealed' : 'collecting';
  return {
    binding: bind(version),
    status,
    revealedAt,
    activeSeat: activeSeat(version, submitted),
    submittedCount: submitted.length,
    effectiveOpinionCount: supersededAt || !revealedAt ? 0 : submitted.length,
    seats: IP01_REVIEW_SEATS.map((seatId) => ({
      seatId,
      submitted: submitted.includes(seatId),
      sealed: revealedAt === null,
    })),
  };
}

async function revealedReceipts(db: ReviewQueries, version: ReportRow) {
  if (version.revealedAt === null) return null;
  const rows = await db.select().from(receipts).where(inScope(receipts, version)).orderBy(asc(receipts.seatId));
  return rows.map((row) => receiptView(row, false));
}

/** 报告版本行串行化提交、换版及采纳。读操作用同一快照生成投影。 */
export class Ip01TwoSeatReview {
  constructor(private readonly db: ReviewDatabase) {}

  async create(actor: Ip01ReviewManager, input: Ip01ReportRevision & { reportId: string }) {
    requireManager(actor);
    const revision = validateRevision(input);
    const reportId = identifier.safeParse(input.reportId);
    if (!reportId.success) throw new Ip01ReviewError('INVALID_REPORT', 422);

    const inserted = await insertVersion(this.db, {
      tenantId: actor.tenantId, projectId: actor.projectId, reportId: reportId.data, version: 1,
    }, revision);
    if (!inserted) throw new Ip01ReviewError('REPORT_ALREADY_EXISTS', 409);
    return bind(inserted);
  }

  async revise(actor: Ip01ReviewManager, previous: Ip01ReportBinding, input: Ip01ReportRevision) {
    requireManager(actor);
    return this.db.transaction(async (tx) => {
      const version = await loadVersion(tx, actor, previous, true);
      requireCurrent(version);
      const revision = validateRevision(input);
      if (revision.originalRef === version.originalRef || revision.sha256 === version.sha256) {
        throw new Ip01ReviewError('REVISION_REQUIRES_NEW_ORIGINAL', 409);
      }
      const nextVersion = version.version + 1;
      if (!positiveVersion.safeParse(nextVersion).success) throw new Ip01ReviewError('INVALID_REPORT', 422);

      await tx.update(versions).set({ supersededAt: new Date() }).where(inScope(versions, version));
      const inserted = await insertVersion(tx, {
        tenantId: version.tenantId, projectId: version.projectId, reportId: version.reportId, version: nextVersion,
      }, revision);
      if (!inserted) throw new Ip01ReviewError('REVISION_REQUIRES_NEW_ORIGINAL', 409);
      return bind(inserted);
    });
  }

  async submit(actor: Ip01ReviewPrincipal, binding: Ip01ReportBinding, seatId: Ip01ReviewSeatId, input: Ip01ReviewOpinion) {
    return this.db.transaction(async (tx) => {
      const version = await loadVersion(tx, actor, binding, true);
      requireSeat(actor, version, seatId);
      requireCurrent(version);
      const submitted = await submittedSeats(tx, version);
      if (submitted.includes(seatId)) throw new Ip01ReviewError('SEAT_ALREADY_SUBMITTED', 409);
      if (activeSeat(version, submitted) !== seatId) throw new Ip01ReviewError('SEAT_NOT_ACTIVE', 409);

      const parsed = opinionSchema.safeParse(input);
      if (!parsed.success) throw new Ip01ReviewError('INVALID_OPINION', 422);
      const opinion = parsed.data;
      if (
        new Set(opinion.findings.map((finding) => finding.findingId)).size !== opinion.findings.length ||
        (opinion.verdict === 'p0_block' && !opinion.findings.some((finding) => finding.severity === 'P0'))
      ) {
        throw new Ip01ReviewError('INVALID_OPINION', 422);
      }

      const sealedAt = new Date();
      await tx.insert(receipts).values({
        tenantId: version.tenantId,
        projectId: version.projectId,
        reportId: version.reportId,
        version: version.version,
        sha256: version.sha256,
        t4DecisionId: version.t4DecisionId,
        seatId,
        reviewerActorId: actor.actorId,
        ...opinion,
        sealedAt,
      });
      const sealed = submitted.length + 1 < IP01_REVIEW_SEATS.length;
      if (!sealed) {
        await tx.update(versions).set({ revealedAt: sealedAt }).where(inScope(versions, version));
      }
      return { binding: bind(version), seatId, sealedAt, sealed };
    });
  }

  async getSeatView(actor: Ip01ReviewPrincipal, binding: Ip01ReportBinding, seatId: Ip01ReviewSeatId) {
    return this.db.transaction(async (tx) => {
      const version = await loadVersion(tx, actor, binding);
      requireSeat(actor, version, seatId);
      const [own] = await tx.select().from(receipts).where(and(
        inScope(receipts, version), eq(receipts.seatId, seatId),
      ));
      return {
        ...reviewState(version, await submittedSeats(tx, version)),
        ownReceipt: own ? receiptView(own, version.revealedAt === null) : null,
        receipts: await revealedReceipts(tx, version),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async getReview(actor: Ip01ReviewManager, binding: Ip01ReportBinding) {
    requireManager(actor);
    return this.db.transaction(async (tx) => {
      const version = await loadVersion(tx, actor, binding);
      const state = reviewState(version, await submittedSeats(tx, version));
      const revealed = await revealedReceipts(tx, version);
      if (!revealed) {
        return { ...state, receipts: null, verdictsDiffer: null, missingEvidence: null, findingHistory: null };
      }

      const events = await tx.select().from(history).where(inScope(history, version)).orderBy(asc(history.eventId));
      return {
        ...state,
        receipts: revealed,
        verdictsDiffer: new Set(revealed.map((receipt) => receipt.verdict)).size > 1,
        missingEvidence: revealed.flatMap((receipt) => receipt.findings
          .filter((finding) => finding.evidenceRef === null)
          .map(({ findingId }) => ({ seatId: receipt.seatId, findingId }))),
        findingHistory: events.map((event) => findingEventView(event, version.t4DecisionId)),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async recordDisposition(actor: Ip01ReviewManager, binding: Ip01ReportBinding, input: Ip01FindingDisposition) {
    requireManager(actor);
    const parsed = dispositionSchema.safeParse(input);
    if (!parsed.success) throw new Ip01ReviewError('INVALID_DISPOSITION', 422);
    const disposition = parsed.data;

    return this.db.transaction(async (tx) => {
      const version = await loadVersion(tx, actor, binding, true);
      requireCurrent(version);
      if (version.revealedAt === null) throw new Ip01ReviewError('REVIEW_INCOMPLETE', 412);

      const [receipt] = await tx.select({ findings: receipts.findings }).from(receipts).where(and(
        inScope(receipts, version), eq(receipts.seatId, disposition.seatId),
      ));
      const finding = receipt?.findings.find((item) => item.findingId === disposition.findingId);
      if (!finding) throw new Ip01ReviewError('FINDING_NOT_FOUND', 404);
      if (disposition.action === 'adopted' && finding.evidenceRef === null) {
        throw new Ip01ReviewError('FINDING_EVIDENCE_REQUIRED', 422);
      }
      const [event] = await tx.insert(history).values({
        tenantId: version.tenantId,
        projectId: version.projectId,
        reportId: version.reportId,
        version: version.version,
        ...disposition,
        actorId: actor.actorId,
      }).returning();
      return findingEventView(event!, version.t4DecisionId);
    });
  }
}
