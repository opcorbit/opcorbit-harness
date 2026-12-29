import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { createAppDb } from '../../../db/pools';
import { computeParamsHash } from '../../../src/commands/executor';
import {
  Ip01TwoSeatReview,
  Ip01ReviewError,
  type Ip01ReportBinding,
  type Ip01ReviewManager,
  type Ip01ReviewPrincipal,
} from '../../../src/orchestration/ip01-two-seat-review';
import {
  encodeIp01RecoveryKey, parseIp01RecoveryKey, type T6InternalReportKey,
} from './ip01-contracts.ts';
import type { FileBackedDecisionStore, Ip01DecisionSourceEvidence } from './decision-persistence.ts';

export const reportBinding = z.object({
  reportId: z.string().min(1).max(128),
  version: z.number().int().positive().max(2_147_483_647),
  originalRef: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  t4DecisionId: z.string().min(1).max(128),
});

const reportMutation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), binding: reportBinding, reviewers: z.object({ RV1: z.string(), RV2: z.string() }) }),
  z.object({ action: z.literal('revise'), previous: reportBinding, binding: reportBinding, reviewers: z.object({ RV1: z.string(), RV2: z.string() }) }),
  z.object({ action: z.literal('get'), binding: reportBinding }),
  z.object({ action: z.literal('seat'), binding: reportBinding, seatId: z.enum(['RV1', 'RV2']) }),
  z.object({
    action: z.literal('submit'), binding: reportBinding, seatId: z.enum(['RV1', 'RV2']),
    opinion: z.object({
      verdict: z.enum(['approve', 'request_changes', 'p0_block']), rationale: z.string(),
      actualModel: z.string().nullable().optional(), usageTokens: z.number().nullable().optional(),
      usageCostCents: z.number().nullable().optional(),
      findings: z.array(z.object({
        findingId: z.string(), severity: z.enum(['P0', 'P1', 'P2']), summary: z.string(),
        evidenceRef: z.string().nullable(),
      })),
    }),
  }),
  z.object({
    action: z.literal('disposition'), binding: reportBinding, operationId: z.string().min(8).max(128),
    disposition: z.object({
      seatId: z.enum(['RV1', 'RV2']), findingId: z.string(),
      action: z.enum(['adopted', 'rejected', 'evidence_requested']), reason: z.string(),
    }),
  }),
]);

type Db = ReturnType<typeof createAppDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Principal = Ip01ReviewPrincipal & { canManageInternalReports: boolean };

type Origin = {
  card_id: string;
  bot_id: string;
  conversation_id: string;
  message_id: string;
  original_ref: string;
  sha256: string;
  author_actor_id: string;
  artifact_sha256: string;
  content_base64: string | null;
  byte_length: number;
  revoked_at: Date | null;
  execution_key: string | null;
};
type Locator = { report_id: string; version: number; original_ref: string | null; sha256: string | null; t4_decision_id: string | null; message_id: string | null; origin_author_id: string | null; report_author_id: string | null; recovery_key: string | null };

export class Ip01LinkError extends Error {
  constructor(readonly code: 'IP01_SOURCE_DIGEST_MISMATCH' | 'IP01_SOURCE_PENDING' | 'IP01_OPERATION_CONFLICT',
    readonly status: 409 | 412) { super(code); }
}

export class Ip01Reports {
  constructor(
    private readonly db: Db,
    private readonly decisions: FileBackedDecisionStore,
    private readonly executionKey: (runId: string, target: { botId: string; conversationId: string }) => Promise<string | null>,
  ) {}

  async registerOrigin(actor: Ip01ReviewManager, input: {
    reportId: string; version: number; cardId: string; originalRef: string;
    botId: string; conversationId: string; messageId: string;
  }) {
    const runId = this.decisions.getCard(input.cardId).runId;
    const executionKey = runId ? await this.executionKey(runId, input) : null;
    if (runId && !executionKey) throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
    return this.db.transaction(async (tx) => {
      const { rows: [artifact] } = await tx.execute<{
        sha256_digest: string; content_base64: string | null; byte_length: number; user_id: string;
      }>(sql`
        SELECT a.sha256_digest, a.content_base64, a.byte_length, s.user_id
          FROM artifacts a JOIN sessions s ON s.id = a.session_id AND s.tenant_id = a.tenant_id
          JOIN conversations c ON c.id = ${input.conversationId} AND c.tenant_id = a.tenant_id
                             AND c.project_id = a.project_id AND c.actor_id = s.user_id
          JOIN conversation_messages m ON m.thread_id = c.id AND m.id = ${input.messageId}
         WHERE a.id = ${input.originalRef} AND a.tenant_id = ${actor.tenantId} AND a.project_id = ${actor.projectId}
           AND a.revoked_at IS NULL AND s.user_id = ${actor.actorId} AND c.bot_id = ${input.botId}
      `);
      if (!artifact || artifact.content_base64 === null) throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
      const bytes = Buffer.from(artifact.content_base64, 'base64');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== artifact.byte_length || sha256 !== artifact.sha256_digest) {
        throw new Ip01LinkError('IP01_SOURCE_DIGEST_MISMATCH', 412);
      }
      const values = [actor.tenantId, actor.projectId, input.reportId, input.version, input.cardId,
        input.originalRef, sha256, artifact.user_id, input.botId, input.conversationId, input.messageId, executionKey];
      const statement = sql`INSERT INTO ip01_report_origins (tenant_id, project_id, report_id, version, card_id,
          original_ref, sha256, author_actor_id, bot_id, conversation_id, message_id, execution_key)
          VALUES (${sql.join(values.map((value) => sql`${value}`), sql`, `)})
          ON CONFLICT (tenant_id, project_id, report_id, version) DO NOTHING`;
      if (!this.decisions.getCard(input.cardId).serverReceiptId) await tx.execute(statement);
      const { rows: [exact] } = await tx.execute(sql`SELECT 1 FROM ip01_report_origins WHERE tenant_id = ${actor.tenantId}
        AND project_id = ${actor.projectId} AND report_id = ${input.reportId} AND version = ${input.version}
        AND card_id = ${input.cardId} AND original_ref = ${input.originalRef} AND sha256 = ${sha256}
        AND author_actor_id = ${artifact.user_id} AND bot_id = ${input.botId}
        AND conversation_id = ${input.conversationId} AND message_id = ${input.messageId}
        AND execution_key IS NOT DISTINCT FROM ${executionKey}`);
      if (!exact) throw new Ip01LinkError('IP01_OPERATION_CONFLICT', 409);
      return { reportId: input.reportId, version: input.version, originalRef: input.originalRef, sha256 };
    });
  }

  async decisionSource(actor: Principal, cardId: string): Promise<Ip01DecisionSourceEvidence | undefined> {
    const { rows: [origin] } = await this.db.execute<Ip01DecisionSourceEvidence>(sql`
      SELECT tenant_id AS "tenantId", project_id AS "projectId", report_id AS "reportId", version,
             original_ref AS "originalRef", sha256, author_actor_id AS "authorActorId"
        FROM ip01_report_origins
       WHERE tenant_id = ${actor.tenantId} AND project_id = ${actor.projectId} AND card_id = ${cardId}
    `);
    return origin;
  }

  private assertDecision(cardId: string, decisionId: string, evidence: Ip01DecisionSourceEvidence): void {
    const decision = this.decisions.hasCard(cardId) && this.decisions.lookupDecision(cardId, {
      cardId, canView: true, canDecide: false, checkedAt: new Date().toISOString(),
      policyEpoch: this.decisions.getCurrentPolicyEpoch(), controlEpoch: this.decisions.getCurrentControlEpoch(),
    });
    if (!decision || decision.access !== 'visible' || decision.decision?.decisionId !== decisionId ||
        decision.decision.freezeReason ||
        decision.card.serverReceiptId !== decisionId || decision.card.status !== 'approved_persisted' ||
        (decision.decision.intent !== 'approve' && decision.decision.intent !== 'review_report')) {
      throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
    }
    const attempt = this.decisions.getDecisionAttempts(cardId).find(
      (item) => item.outcome === 'committed' && item.decisionId === decisionId,
    );
    if (!attempt?.reportSource || computeParamsHash(attempt.reportSource) !== computeParamsHash(evidence)) {
      throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
    }
  }

  private async getOrigin(tx: Tx, actor: Principal, binding: Ip01ReportBinding, lockArtifact = false): Promise<Origin> {
    const { rows: [origin] } = await tx.execute<Origin>(sql`
      SELECT o.card_id, o.bot_id, o.conversation_id, o.message_id, o.original_ref, o.sha256, o.author_actor_id,
             a.sha256_digest AS artifact_sha256, a.content_base64, a.byte_length, a.revoked_at, o.execution_key
        FROM ip01_report_origins o
        JOIN artifacts a ON a.id = o.original_ref AND a.tenant_id = o.tenant_id
                       AND a.project_id = o.project_id
       WHERE o.tenant_id = ${actor.tenantId} AND o.project_id = ${actor.projectId}
         AND o.report_id = ${binding.reportId} AND o.version = ${binding.version}
       ${lockArtifact ? sql`FOR SHARE OF a` : sql``}
    `);
    if (!origin || origin.revoked_at || origin.content_base64 === null) {
      throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
    }
    this.assertDecision(origin.card_id, binding.t4DecisionId, {
      tenantId: actor.tenantId, projectId: actor.projectId, reportId: binding.reportId, version: binding.version,
      originalRef: origin.original_ref, sha256: origin.sha256, authorActorId: origin.author_actor_id,
    });
    const runId = this.decisions.getCard(origin.card_id).runId;
    if (runId && (!origin.execution_key || origin.execution_key !== await this.executionKey(runId,
      { botId: origin.bot_id, conversationId: origin.conversation_id }))) {
      throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
    }
    const bytes = Buffer.from(origin.content_base64, 'base64');
    if (origin.original_ref !== binding.originalRef || origin.sha256 !== binding.sha256 ||
        origin.artifact_sha256 !== binding.sha256 || bytes.length !== origin.byte_length ||
        createHash('sha256').update(bytes).digest('hex') !== binding.sha256) {
      throw new Ip01LinkError('IP01_SOURCE_DIGEST_MISMATCH', 412);
    }
    return origin;
  }

  private async assertReportAuthor(tx: Tx, actor: Principal, binding: Ip01ReportBinding, origin: Origin) {
    const { rows: [version] } = await tx.execute<{ author_actor_id: string }>(sql`
      SELECT author_actor_id FROM ip01_internal_report_versions WHERE tenant_id = ${actor.tenantId}
        AND project_id = ${actor.projectId} AND report_id = ${binding.reportId} AND version = ${binding.version}
    `);
    if (!version || version.author_actor_id !== origin.author_actor_id) throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
  }

  async withVerifiedAdoption<T>(actor: Ip01ReviewManager, botId: string, raw: unknown,
    commit: (proof: Ip01DecisionSourceEvidence & { t4DecisionId: string }) => T) {
    const parsed = reportBinding.safeParse(raw);
    if (!parsed.success) throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
    const binding = parsed.data;
    return this.db.transaction(async (tx) => {
      try {
        const origin = await this.getOrigin(tx, actor, binding, true);
        if (origin.bot_id !== botId) throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
        const { rowCount } = await tx.execute(sql`SELECT 1 FROM ip01_internal_report_versions
          WHERE tenant_id = ${actor.tenantId} AND project_id = ${actor.projectId}
            AND report_id = ${binding.reportId} AND version = ${binding.version}
            AND revealed_at IS NOT NULL AND superseded_at IS NULL FOR SHARE`);
        if (rowCount !== 1) throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
        await this.assertReportAuthor(tx, actor, binding, origin);
        await this.requireRecoveryKey(tx, actor, binding, origin);
        const review = await new Ip01TwoSeatReview(tx).getReview(actor, binding);
        if (review.status !== 'revealed' || review.receipts?.length !== 2 ||
            review.receipts[0]?.seatId !== 'RV1' || review.receipts[1]?.seatId !== 'RV2' ||
            review.receipts.some(({ sha256, t4DecisionId }) => sha256 !== binding.sha256 || t4DecisionId !== binding.t4DecisionId)) {
          throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
        }
        await this.getOrigin(tx, actor, binding);
        return commit({ ...binding, tenantId: actor.tenantId, projectId: actor.projectId, authorActorId: origin.author_actor_id });
      } catch (error) {
        if (error instanceof Ip01LinkError) throw new Ip01LinkError(error.code, 412);
        if (error instanceof Ip01ReviewError) throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
        throw error;
      }
    });
  }

  async request(actor: Principal, raw: unknown, assertWrite: () => void) {
    const input = reportMutation.parse(raw);
    const read = input.action === 'get' || input.action === 'seat';
    if (input.action !== 'seat' && input.action !== 'submit' && !actor.canManageInternalReports) {
      return { status: 403, data: { ok: false, code: 'MANAGEMENT_FORBIDDEN' } };
    }
    if (!read) assertWrite();
    return this.db.transaction(async (tx) => {
      const engine = new Ip01TwoSeatReview(tx);
      if (input.action === 'seat' || input.action === 'submit') {
        const seatColumn = input.seatId === 'RV1' ? sql`rv1_actor_id` : sql`rv2_actor_id`;
        const { rows: [assigned] } = await tx.execute(sql`SELECT 1 FROM ip01_internal_report_versions
          WHERE tenant_id = ${actor.tenantId} AND project_id = ${actor.projectId}
            AND report_id = ${input.binding.reportId} AND version = ${input.binding.version}
            AND ${seatColumn} = ${actor.actorId}`);
        if (!assigned) throw new Ip01ReviewError('SEAT_FORBIDDEN', 403);
      }
      const origin = await this.getOrigin(tx, actor, input.binding, !read);
      const manager: Ip01ReviewManager = { ...actor, canManageInternalReports: true };
      let encoded: string | undefined;
      if (input.action !== 'create' && input.action !== 'revise') {
        await this.assertReportAuthor(tx, actor, input.binding, origin);
        encoded = await this.requireRecoveryKey(tx, actor, input.binding, origin);
      }
      let data;
      switch (input.action) {
        case 'create':
          if (input.binding.version !== 1) throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
          data = await engine.create(manager, { ...input.binding, reviewers: input.reviewers, authorActorId: origin.author_actor_id });
          encoded = await this.persistRecoveryKey(tx, actor, input.binding, origin);
          break;
        case 'revise':
          if (input.binding.reportId !== input.previous.reportId || input.binding.version !== input.previous.version + 1) {
            throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
          }
          const previous = await this.getOrigin(tx, actor, input.previous);
          await this.assertReportAuthor(tx, actor, input.previous, previous);
          await this.requireRecoveryKey(tx, actor, input.previous, previous);
          data = await engine.revise(manager, input.previous, {
            ...input.binding, reviewers: input.reviewers, authorActorId: origin.author_actor_id,
          });
          encoded = await this.persistRecoveryKey(tx, actor, input.binding, origin);
          break;
        case 'get':
          data = await engine.getReview(manager, input.binding);
          break;
        case 'seat':
          data = { ...await engine.getSeatView(actor, input.binding, input.seatId), originalBase64: origin.content_base64 };
          break;
        case 'submit':
          data = await engine.submit(actor, input.binding, input.seatId, input.opinion);
          break;
        case 'disposition':
          data = await this.disposition(tx, engine, manager, input);
          break;
      }
      await this.getOrigin(tx, actor, input.binding);
      if (!encoded) throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
      const key = parseIp01RecoveryKey(encoded);
      const round = key?.kind === 'T6.report'
        ? { kind: 'T6.US-079.round' as const, report: key, round: 1 } : undefined;
      const recoveryKey = round && (input.action === 'seat' || input.action === 'submit')
        ? encodeIp01RecoveryKey({ kind: 'T6.US-079.seat', round, seat: input.seatId === 'RV1' ? 'seat-1' : 'seat-2' })
        : encoded;
      if (!read) assertWrite();
      return { status: input.action === 'create' ? 201 : 200, data: { ok: true, report: data, recoveryKey } };
    });
  }

  private async requireRecoveryKey(tx: Tx, actor: Principal, binding: Ip01ReportBinding, origin: Origin) {
    const { rows: [row] } = await tx.execute<{ recovery_key: string }>(sql`
      SELECT recovery_key FROM ip01_report_recovery_keys WHERE tenant_id = ${actor.tenantId}
        AND project_id = ${actor.projectId} AND report_id = ${binding.reportId} AND version = ${binding.version}`);
    const key = row && this.readReportKey(row.recovery_key, binding.reportId, binding.version);
    if (!key || !this.matchesOrigin(key, origin, binding.t4DecisionId)) {
      throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
    }
    return row.recovery_key;
  }

  private matchesOrigin(key: T6InternalReportKey, origin: Origin, decisionId: string) {
    if (origin.execution_key) return encodeIp01RecoveryKey(key.execution) === origin.execution_key;
    const { decision, attemptId } = key.execution;
    const { operation, source } = decision.revision;
    const committed = this.decisions.getDecisionAttempts(origin.card_id).find(
      (attempt) => attempt.outcome === 'committed' && attempt.decisionId === decisionId,
    );
    return attemptId === origin.original_ref && decision.attemptId === committed?.attemptId &&
      operation.operationId === origin.card_id && source.kind === 'T1' && source.sourceId === origin.conversation_id &&
      source.messageId === origin.message_id;
  }

  private async persistRecoveryKey(tx: Tx, actor: Principal, binding: Ip01ReportBinding, origin: Origin) {
    const { rows: [message] } = await tx.execute<{ content: string }>(sql`
      SELECT m.content_text AS content FROM conversation_messages m
      JOIN conversations c ON c.id = m.thread_id
      WHERE c.id = ${origin.conversation_id} AND m.id = ${origin.message_id}
        AND c.tenant_id = ${actor.tenantId} AND c.project_id = ${actor.projectId}
        AND c.actor_id = ${origin.author_actor_id} AND c.bot_id = ${origin.bot_id}`);
    const attempt = this.decisions.getDecisionAttempts(origin.card_id).find(
      (item) => item.outcome === 'committed' && item.decisionId === binding.t4DecisionId,
    );
    if (!message?.content.length || !attempt) throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
    const run = origin.execution_key ? parseIp01RecoveryKey(origin.execution_key) : null;
    if (run && run.kind !== 'T5.attempt') throw new Ip01LinkError('IP01_SOURCE_PENDING', 409);
    const key: T6InternalReportKey = {
      kind: 'T6.report', reportId: binding.reportId, version: binding.version,
      // Standalone originals use the persisted artifact capture, while formal reports reuse the execution's own key.
      execution: run ?? {
        kind: 'T5.attempt', attemptId: origin.original_ref,
        decision: {
          kind: 'T4', attemptId: attempt.attemptId,
          revision: {
            kind: 'T2.revision', revision: binding.version,
            operation: { kind: 'T2.operation', operationId: origin.card_id, matterId: binding.reportId },
            source: {
              kind: 'T1', sourceId: origin.conversation_id, sourceVersion: origin.message_id,
              messageId: origin.message_id, startOffset: 0, endOffset: message.content.length,
            },
          },
        },
      },
    };
    const encoded = encodeIp01RecoveryKey(key);
    await tx.execute(sql`INSERT INTO ip01_report_recovery_keys
      (tenant_id, project_id, report_id, version, recovery_key)
      VALUES (${actor.tenantId}, ${actor.projectId}, ${binding.reportId}, ${binding.version}, ${encoded})
      ON CONFLICT DO NOTHING`);
    return encoded;
  }

  async assignments(actor: Principal) {
    const { rows } = await this.db.execute(sql`
      SELECT v.report_id AS "reportId", v.version, v.original_ref AS "originalRef", v.sha256, o.bot_id AS "botId",
             t4_decision_id AS "t4DecisionId",
             CASE WHEN rv1_actor_id = ${actor.actorId} THEN 'RV1'
                  WHEN rv2_actor_id = ${actor.actorId} THEN 'RV2' END AS "seatId"
      FROM ip01_internal_report_versions v
      JOIN ip01_report_origins o USING (tenant_id, project_id, report_id, version)
      WHERE tenant_id = ${actor.tenantId} AND project_id = ${actor.projectId} AND superseded_at IS NULL
        AND (${actor.canManageInternalReports} OR rv1_actor_id = ${actor.actorId} OR rv2_actor_id = ${actor.actorId})
      ORDER BY v.report_id, v.version`);
    return rows;
  }

  private async disposition(tx: Tx, engine: Ip01TwoSeatReview, actor: Ip01ReviewManager,
    input: Extract<z.output<typeof reportMutation>, { action: 'disposition' }>) {
    const key = sql`tenant_id = ${actor.tenantId} AND project_id = ${actor.projectId}
                    AND actor_id = ${actor.actorId} AND operation_id = ${input.operationId}`;
    const params = computeParamsHash(input);
    await tx.execute(sql`INSERT INTO ip01_report_disposition_commands
      (tenant_id, project_id, actor_id, operation_id, params_sha256)
      VALUES (${actor.tenantId}, ${actor.projectId}, ${actor.actorId}, ${input.operationId}, ${params})
      ON CONFLICT DO NOTHING`);
    const { rows: [prior] } = await tx.execute<{ params_sha256: string; receipt: unknown }>(sql`
      SELECT params_sha256, receipt FROM ip01_report_disposition_commands WHERE ${key} FOR UPDATE`);
    if (!prior || prior.params_sha256 !== params) throw new Ip01LinkError('IP01_OPERATION_CONFLICT', 409);
    if (prior.receipt !== null) return prior.receipt;
    const receipt = await engine.recordDisposition(actor, input.binding, input.disposition);
    await tx.execute(sql`UPDATE ip01_report_disposition_commands SET receipt = ${JSON.stringify(receipt)}::jsonb WHERE ${key}`);
    return receipt;
  }

  private readReportKey(encoded: string, reportId: string, version: number): T6InternalReportKey | undefined {
    try {
      const key = parseIp01RecoveryKey(encoded);
      if (key.kind === 'T6.report' && key.reportId === reportId && key.version === version) return key;
    } catch {
      // Recovery evidence is unavailable if persisted data cannot be decoded.
    }
  }

  async today(actor: Ip01ReviewManager, thread?: { botId: string; conversationId: string }) {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<Locator>(sql`
        SELECT COALESCE(o.report_id, v.report_id) AS report_id, COALESCE(o.version, v.version) AS version, v.original_ref, v.sha256, v.t4_decision_id, o.message_id,
               o.author_actor_id AS origin_author_id, v.author_actor_id AS report_author_id, k.recovery_key
          FROM ip01_report_origins o
          FULL JOIN ip01_internal_report_versions v USING (tenant_id, project_id, report_id, version)
         LEFT JOIN ip01_report_recovery_keys k
            ON k.tenant_id = v.tenant_id AND k.project_id = v.project_id
           AND k.report_id = v.report_id AND k.version = v.version
         WHERE COALESCE(o.tenant_id, v.tenant_id) = ${actor.tenantId}
           AND COALESCE(o.project_id, v.project_id) = ${actor.projectId}
           AND v.superseded_at IS NULL
           ${thread ? sql`AND o.bot_id = ${thread.botId} AND o.conversation_id = ${thread.conversationId}` : sql`
             AND COALESCE(v.created_at, o.created_at) >= ${dayStart.toISOString()}::timestamptz
             AND COALESCE(v.created_at, o.created_at) < ${dayEnd.toISOString()}::timestamptz`}
         ORDER BY report_id, version DESC
      `);
      const engine = new Ip01TwoSeatReview(tx);
      const project = async (row: Locator) => {
        const key = row.recovery_key ? this.readReportKey(row.recovery_key, row.report_id, row.version) : undefined;
        const recoveryKey = key ? encodeIp01RecoveryKey({
          kind: 'T7', report: key, projectionId: row.report_id, version: row.version, readOnly: true,
        }) : undefined;
        const base = { reportId: row.report_id, version: row.version, readOnly: true as const,
          messageId: row.message_id, recoveryKey };
        const binding = reportBinding.safeParse({
          reportId: row.report_id, version: row.version, originalRef: row.original_ref,
          sha256: row.sha256, t4DecisionId: row.t4_decision_id,
        });
        if (!binding.success || !key || row.origin_author_id !== row.report_author_id) {
          return { ...base, status: 'pending_verification' as const };
        }
        try {
          const origin = await this.getOrigin(tx, actor, binding.data);
          if (!this.matchesOrigin(key, origin, binding.data.t4DecisionId)) {
            throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
          }
          const review = await engine.getReview(actor, binding.data);
          await this.getOrigin(tx, actor, binding.data);
          return { ...base, status: review.status, review };
        } catch (error) {
          if (!(error instanceof Ip01LinkError)) throw error;
          return { ...base, status: 'pending_verification' as const };
        }
      };
      const views: Awaited<ReturnType<typeof project>>[] = [];
      for (const row of rows) views.push(await project(row));
      return views;
    });
  }
}
