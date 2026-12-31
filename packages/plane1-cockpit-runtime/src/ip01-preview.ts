import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createAppDb } from '../../../db/pools';
import { Ip01DraftError, Ip01DraftService, type Ip01DraftWorkWriter } from '../../../src/domain/drafts/ip01-draft-service';
import { ConversationDomainError, ConversationService } from '../../../src/domain/conversations/service';
import { Ip01ReviewError } from '../../../src/orchestration/ip01-two-seat-review';
import type { CockpitMessage, Ip01SourcePointer } from '../../plane1-cockpit-ui/src/types';
import { projectIp01ReportToCockpit, deliverIp01OfflineCall } from '../../plane1-integration-suite/src/bridges.ts';
import type { DecisionAttemptInput, FileBackedDecisionStore } from './decision-persistence.ts';
import {
  appendIp01Consultation, conversationWorkStore, loadIp01Conversations, runIp01OfflineStub,
} from './ip01-conversations.ts';
import { Ip01FormalDispatch, type Ip01Runner } from './ip01-formal-dispatch.ts';
import type { prepareIp01Host } from './ip01-isolation.ts';
import { Ip01LinkError, Ip01Reports } from './ip01-reports.ts';
import { encodeIp01RecoveryKey } from './ip01-contracts.ts';
import { PLANE1_SESSION_TOKEN_HEADER } from './client-types.ts';
import type { Wb30ActorContext, Wb30Runtime } from './wb30/index.ts';

export type Ip01Host = Awaited<ReturnType<typeof prepareIp01Host>>;
export interface Ip01PreviewOptions {
  host: Ip01Host;
  pool: Pool;
  projectId: string;
  reviewerTokens?: Readonly<Record<string, string>>;
  runner?: Ip01Runner;
}

type Principal = { tenantId: string; projectId: string; actorId: string; canManageInternalReports: boolean };
type Owner = Principal & { canManageInternalReports: true };
type RouteContext = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  actor: Principal;
  readJson(): Promise<unknown>;
  send(status: number, data: unknown): void;
};

const identifier = z.string().trim().min(1).max(128);
const bodyText = z.string().trim().min(1).max(1_048_576).refine((value) => !value.includes('\u0000'));
const targetSchema = z.object({ botId: identifier, conversationId: identifier });
const positiveRevision = z.number().int().positive().max(2_147_483_647);
const missing = { ok: false, code: 'ACCESS_LOST', message: '查看权限已失效。' };
const pending = { ok: false, code: 'IP01_PENDING_VERIFICATION', message: '状态待核。' };
const blocked = { ok: false, code: 'IP01_READ_ONLY', message: '宿主待核，已暂停新增操作。' };

function tokenDigest(token: string) {
  return createHash('sha256').update(token).digest();
}

export class Ip01Preview {
  readonly formal: Ip01FormalDispatch;
  private readonly reports: Ip01Reports;
  private readonly reviewerTokens: ReadonlyArray<readonly [string, Buffer]>;
  private readonly owner: Owner;

  constructor(
    readonly options: Ip01PreviewOptions,
    readonly tenantId: string,
    readonly ownerActorId: string,
    dataDir: string,
    readonly decisions: FileBackedDecisionStore,
    private readonly botExists: (botId: string) => boolean,
    private readonly wb30?: Wb30Runtime,
  ) {
    this.owner = { tenantId, actorId: ownerActorId, projectId: options.projectId, canManageInternalReports: true };
    this.reviewerTokens = Object.entries(options.reviewerTokens ?? {}).map(([actor, token]) => [actor, tokenDigest(token)]);
    this.formal = new Ip01FormalDispatch(options.pool, decisions, this.owner, dataDir, options.runner,
      (callId, launch) => this.auditLaunch(callId, launch), () => this.host.assertCanStart(), botExists);
    this.reports = new Ip01Reports(createAppDb(options.pool), decisions, (runId, target) =>
      this.formal.reportExecutionKey(runId, target));
  }

  get host() { return this.options.host; }

  private get pool() { return this.options.pool; }

  isReviewerToken(req: IncomingMessage): boolean {
    const token = req.headers[PLANE1_SESSION_TOKEN_HEADER];
    if (typeof token !== 'string' || token.length === 0) return false;
    const candidate = tokenDigest(token);
    return this.reviewerTokens.some(([, digest]) => timingSafeEqual(candidate, digest));
  }

  async authorize(req: IncomingMessage, isOwner: boolean, reportsOnly: boolean): Promise<Principal | null> {
    const token = req.headers[PLANE1_SESSION_TOKEN_HEADER];
    const candidate = typeof token === 'string' ? tokenDigest(token) : undefined;
    const actorId = isOwner ? this.owner.actorId : reportsOnly && candidate
      ? this.reviewerTokens.find(([, digest]) => timingSafeEqual(candidate, digest))?.[0]
      : undefined;
    if (!actorId) return null;
    const { rowCount } = await this.pool.query(`SELECT 1 FROM users
      WHERE tenant_id = $1 AND id = $2 AND active AND allowed_project_ids ? $3`,
    [this.tenantId, actorId, this.owner.projectId]);
    return rowCount === 1 ? { ...this.owner, actorId, canManageInternalReports: isOwner } : null;
  }

  private async auditLaunch(operationId: string, launch: (observe: () => void) => Promise<void>) {
    this.host.assertChannel('offline-stub');
    const callId = `call_${randomUUID()}`;
    const attempt = this.host.beginGroup({
      attemptId: `dispatch_${operationId}`, expectedCalls: [{ channel: 'offline-stub', callId }], expectedRejections: [],
    });
    try {
      await launch(() => {
        deliverIp01OfflineCall(attempt.observer, callId);
        attempt.observer.close();
      });
      attempt.finish();
    } catch (error) {
      if (this.host.status().state === 'ready') attempt.observer.invalidate();
      throw error;
    }
  }

  decisionSource(cardId: string) {
    return this.reports.decisionSource(this.owner, cardId);
  }

  verifyAdoption<T>(botId: string, binding: unknown,
    commit: (proof: NonNullable<DecisionAttemptInput['reportAdoption']>) => T) {
    return this.reports.withVerifiedAdoption<T>(this.owner, botId, binding, commit);
  }

  auditDecision<T>(write: () => T): T {
    const attempt = this.host.beginGroup({ attemptId: randomUUID(), expectedCalls: [], expectedRejections: [] });
    try {
      return write();
    } finally {
      attempt.observer.close();
      attempt.finish();
    }
  }

  async consultation(raw: unknown) {
    const input = z.object({
      botId: identifier, conversationId: identifier.optional(), prompt: bodyText,
      driverId: z.string().optional(),
    }).parse(raw);
    if (!this.botExists(input.botId)) return null;
    this.host.assertCanStart();
    if (input.driverId !== 'offline-stub') {
      const rejectionId = 'P1_CHANNEL_REJECTED';
      const audit = this.host.beginGroup({
        attemptId: randomUUID(), expectedCalls: [], expectedRejections: [rejectionId],
      });
      try {
        this.host.assertChannel(input.driverId);
      } catch {
        audit.recorder.recordRejection(rejectionId);
      } finally {
        audit.observer.close();
        audit.finish();
      }
      return { rejected: true as const };
    }
    const runId = `ip01_${randomUUID()}`;
    const thread = await appendIp01Consultation(this.pool, { ...this.owner, botId: input.botId }, {
      ...input, policyEpoch: this.decisions.getCurrentPolicyEpoch(), controlEpoch: this.decisions.getCurrentControlEpoch(),
    }, () => {
      const audit = this.host.beginGroup({
        attemptId: runId, expectedCalls: [{ channel: 'offline-stub', callId: runId }], expectedRejections: [],
      });
      try {
        return runIp01OfflineStub(audit.observer, runId);
      } finally {
        audit.observer.close();
        audit.finish();
      }
    }, this.host.assertCanStart);
    return thread ? { thread, runId } : null;
  }

  async messages(botId: string, conversationId: string | null) {
    if (!this.botExists(botId)) return null;
    const scope = { ...this.owner, botId };
    const { threads } = await loadIp01Conversations(this.pool, scope);
    const thread = conversationId ? threads.find((item) => item.conversationId === conversationId) : threads.at(-1);
    if (conversationId && !thread) return null;
    const messages: CockpitMessage[] = thread?.messages.map((message) => ({
      id: message.messageId, role: message.role, senderName: message.role === 'user' ? '操作员' : '离线模拟',
      timestamp: message.createdAt, content: message.content,
    })) ?? [];
    const sourceLinksByMessageId: Array<[string, Ip01SourcePointer]> = [];
    const sourceScope = thread ? { projectId: this.owner.projectId, botId, conversationId: thread.conversationId } : null;
    if (thread?.messages.length && sourceScope) {
      const { rows } = await this.pool.query<{ current: string; original: string }>(`
        SELECT item->>'currentMessageId' AS current, item->>'originalMessageId' AS original
        FROM ip01_conversation_work CROSS JOIN LATERAL jsonb_array_elements(state->'items') item
        WHERE tenant_id = $1 AND actor_id = $2 AND project_id = $3 AND bot_id = $4 AND conversation_id = $5
        ORDER BY item->>'revision', item->>'workItemId'`,
      [scope.tenantId, scope.actorId, scope.projectId, botId, thread.conversationId]);
      const links = new Map<string, Ip01SourcePointer>();
      for (const { current, original } of rows) {
        const index = messages.findIndex(({ id }) => id === current);
        if (index < 0 || !messages.some(({ id }) => id === original)) continue;
        const pointer = { ...sourceScope, messageId: original };
        if (current !== original) links.set(current, pointer);
        const reply = messages[index + 1];
        if (reply?.role === 'assistant') links.set(reply.id, pointer);
      }
      sourceLinksByMessageId.push(...links);
      const reports = await this.reports.today(this.owner, thread);
      for (const report of reports) {
        const message = messages.find(({ id }) => id === report.messageId);
        if (message && 'review' in report && report.review) {
          message.blindReview = projectIp01ReportToCockpit(report.review, message.timestamp);
        }
      }
    }
    return {
      ok: true as const, botId, messages,
      sessions: threads.map((item) => ({
        id: item.conversationId, botId, title: item.title, updatedAt: item.updatedAt,
        status: 'idle' as const,
      })),
      sourceScope, sourceLinksByMessageId,
    };
  }

  private draftView<T extends { draftId: string; version: number; body: string }>(draft: T) {
    const { draftId, version, body } = draft;
    const recoveryKey = encodeIp01RecoveryKey({
      kind: 'T3', draftId, version,
      source: { kind: 'T1', sourceId: draftId, sourceVersion: String(version),
        messageId: draftId, startOffset: 0, endOffset: body.length },
    });
    return { ...draft, recoveryKey };
  }

  private async drafts(ctx: RouteContext, parts: string[]) {
    const { url, req, actor, send } = ctx;
    const method = req.method;
    const raw = method === 'GET' ? { botId: url.searchParams.get('botId') } : await ctx.readJson();
    const input = z.object({ botId: identifier, text: z.string().max(1_048_576).optional(),
      expectedVersion: positiveRevision.optional(), approved: z.literal(true).optional() }).parse(raw);
    const scope = { tenantId: actor.tenantId, userId: actor.actorId, projectId: actor.projectId, botId: input.botId };
    const drafts = new Ip01DraftService(this.pool, (target) => this.botExists(target.botId));
    if (!this.botExists(scope.botId)) return send(404, missing);
    const [id, operation] = parts;
    if (method === 'GET' && parts.length === 0) {
      const { rows } = await this.pool.query<{ work_item_id: string; conversation_id: string | null }>(
        `SELECT work_item_id, conversation_id FROM ip01_approved_draft_sources
          WHERE tenant_id = $1 AND user_id = $2 AND project_id = $3 AND bot_id = $4`,
        [scope.tenantId, scope.userId, scope.projectId, scope.botId],
      );
      const conversations = new Map(rows.map(({ work_item_id, conversation_id }) => [work_item_id, conversation_id]));
      return send(200, { ok: true, drafts: (await drafts.list(scope)).map((draft) => ({
        ...this.draftView(draft), conversationId: draft.workItemId ? conversations.get(draft.workItemId) : undefined,
      })) });
    }
    if (method === 'GET' && id && !operation) {
      const draft = await drafts.get(scope, id);
      return draft ? send(200, { ok: true, draft: this.draftView(draft) }) : send(404, missing);
    }
    if (method === 'POST' && !id) {
      const draft = await drafts.save(scope, z.string().min(1).parse(input.text));
      return send(201, { ok: true, draft: this.draftView(draft) });
    }
    if (method === 'PATCH' && id && !operation) {
      const draft = await drafts.edit(scope, id, positiveRevision.parse(input.expectedVersion), z.string().min(1).parse(input.text));
      return send(200, { ok: true, draft: this.draftView(draft) });
    }
    if (method === 'POST' && id && operation === 'approve' && parts.length === 2) {
      const writeWork: Ip01DraftWorkWriter = async (tx, work) => {
        this.host.assertCanStart();
        const { rows: [prior] } = await tx.execute<{ conversation_id: string | null }>(sql`
          SELECT conversation_id FROM ip01_approved_draft_sources WHERE work_item_id = ${work.workItemId}
            AND tenant_id = ${work.tenantId} AND user_id = ${work.userId} AND project_id = ${work.projectId}
            AND bot_id = ${work.botId} AND draft_id = ${work.draftId} AND draft_version = ${work.draftVersion}`);
        if (prior?.conversation_id) return;
        const { rows: [thread] } = await tx.execute<{ id: string }>(sql`
          SELECT id FROM conversations WHERE tenant_id = ${work.tenantId} AND actor_id = ${work.userId}
            AND project_id = ${work.projectId} AND bot_id = ${work.botId}
            ORDER BY created_at DESC, id DESC LIMIT 1`);
        const conversationId = thread?.id ?? `conv_${randomUUID()}`;
        if (!thread) {
          const { thread: empty } = new ConversationService().createConversation({
            conversationId, tenantId: work.tenantId, actorId: work.userId, projectId: work.projectId,
            botId: work.botId, title: '内部预览', selectedModelId: 'offline-stub',
            policyEpoch: this.decisions.getCurrentPolicyEpoch(), controlEpoch: this.decisions.getCurrentControlEpoch(),
          });
          await tx.execute(sql`INSERT INTO conversations (id, tenant_id, actor_id, project_id, bot_id,
            title, execution_mode, byos_client, selected_model_id, mode_policy, policy_epoch, control_epoch)
            VALUES (${conversationId}, ${work.tenantId}, ${work.userId}, ${work.projectId}, ${work.botId},
              ${empty.title}, ${empty.executionMode}, ${empty.byosClient}, ${empty.selectedModelId},
              ${JSON.stringify(empty.modePolicy)}::jsonb, ${empty.policyEpoch}, ${empty.controlEpoch})`);
        }
        const item = { workItemId: work.workItemId, revision: 1, title: '已批准草稿工作项',
          originalMessageId: work.draftId, currentMessageId: work.draftId, sourceMessageIds: [], authorizationId: null,
          approvedDraft: { draftId: work.draftId, draftVersion: work.draftVersion } };
        await tx.execute(sql`INSERT INTO ip01_conversation_work (tenant_id, actor_id, project_id, bot_id, conversation_id, state)
          VALUES (${work.tenantId}, ${work.userId}, ${work.projectId}, ${work.botId}, ${conversationId},
            ${JSON.stringify({ items: [item] })}::jsonb)
          ON CONFLICT (tenant_id, actor_id, project_id, bot_id, conversation_id)
          DO UPDATE SET state = jsonb_set(ip01_conversation_work.state, '{items}',
            (ip01_conversation_work.state->'items') || (EXCLUDED.state->'items'))`);
        await tx.execute(sql`INSERT INTO ip01_approved_draft_sources
          (work_item_id, tenant_id, user_id, project_id, bot_id, draft_id, draft_version, conversation_id)
          VALUES (${work.workItemId}, ${work.tenantId}, ${work.userId}, ${work.projectId}, ${work.botId},
            ${work.draftId}, ${work.draftVersion}, ${conversationId})
          ON CONFLICT (work_item_id) DO UPDATE SET conversation_id = EXCLUDED.conversation_id
          WHERE ip01_approved_draft_sources.conversation_id IS NULL
            AND ip01_approved_draft_sources.draft_id = EXCLUDED.draft_id`);
        this.host.assertCanStart();
      };
      const source = await drafts.approveAsWork(scope, {
        draftId: id, expectedVersion: positiveRevision.parse(input.expectedVersion), approved: z.literal(true).parse(input.approved),
      }, writeWork, writeWork);
      const { rows: [work] } = await this.pool.query<{ conversation_id: string }>(
        'SELECT conversation_id FROM ip01_approved_draft_sources WHERE work_item_id = $1 AND tenant_id = $2 AND user_id = $3 AND project_id = $4 AND bot_id = $5',
        [source.workItemId, scope.tenantId, scope.userId, scope.projectId, scope.botId],
      );
      if (!work?.conversation_id) return send(409, pending);
      const recoveryKey = encodeIp01RecoveryKey({
        kind: 'T3.approved', draftId: source.draftId, version: source.draftVersion,
      });
      return send(201, { ok: true, source: { ...source, conversationId: work.conversation_id }, recoveryKey });
    }
    return send(404, missing);
  }

  private async work(ctx: RouteContext, action: string) {
    const raw = await ctx.readJson();
    const target = targetSchema.parse(raw);
    const scope = { ...this.owner, ...target };
    const { conversations } = await loadIp01Conversations(this.pool, scope);
    const canAccess = () => this.botExists(scope.botId);
    if (action === 'locate') {
      const source = { ...scope, messageId: z.object({ messageId: identifier }).parse(raw).messageId };
      const found = conversations.locateIp01Source(source, canAccess);
      return found ? ctx.send(200, { ok: true, ...found, recoveryKey: encodeIp01RecoveryKey({
        kind: 'T1', sourceId: scope.conversationId, sourceVersion: source.messageId,
        messageId: source.messageId, startOffset: 0, endOffset: found.message.content.length,
      }) }) : ctx.send(404, missing);
    }
    const ensureReady = () => this.host.assertCanStart();
    const store = conversationWorkStore(this.pool);
    const guardedStore: typeof store = {
      transact: (targetScope, apply) => store.transact(targetScope, async (state, tx) => {
        ensureReady();
        const result = await apply(state, tx);
        if (action === 'assign' && result && typeof result === 'object' && 'cosSummary' in result && result.cosSummary) {
          const summary = result.cosSummary as { workItemId: string; revision: number; title: string };
          await tx.query(`INSERT INTO ip01_work_summary_outbox (work_item_id, tenant_id, actor_id, project_id, revision, title)
            VALUES ($1, $2, $3, $4, $5, $6)`,
          [summary.workItemId, scope.tenantId, scope.actorId, scope.projectId, summary.revision, summary.title]);
        }
        ensureReady();
        return result;
      }),
    };
    if (action === 'get') {
      const { workItemId } = z.object({ workItemId: identifier }).parse(raw);
      if (!canAccess()) return ctx.send(404, missing);
      const { rows: [row] } = await this.pool.query<{ work: { workItemId: string; revision: number; title: string; approvedDraft?: unknown } }>(`
        SELECT item AS work FROM ip01_conversation_work
          CROSS JOIN LATERAL jsonb_array_elements(state->'items') item
         WHERE tenant_id = $1 AND actor_id = $2 AND project_id = $3 AND bot_id = $4
           AND conversation_id = $5 AND item->>'workItemId' = $6`,
      [scope.tenantId, scope.actorId, scope.projectId, scope.botId, scope.conversationId, workItemId]);
      if (!row) return ctx.send(404, missing);
      const { revision, title, approvedDraft } = row.work;
      return ctx.send(200, { ok: true, work: { workItemId, revision, title, approvedDraft } });
    }
    if (action === 'authorize') {
      const input = z.object({ workItemId: identifier, expectedRevision: positiveRevision }).parse(raw);
      const authorization = await conversations.authorizeIp01Work(scope,
        input.workItemId, input.expectedRevision, canAccess, guardedStore);
      return ctx.send(200, { ok: true, authorization });
    }
    if (action === 'assign' || action === 'correct') {
      const common = z.object({ messageId: identifier, title: identifier }).parse(raw);
      const intent = action === 'assign' ? { kind: 'assign' as const, title: common.title } : {
        kind: 'correct' as const, title: common.title,
        ...z.object({ workItemId: identifier, expectedRevision: positiveRevision }).parse(raw),
      };
      const result = await conversations.recordIp01WorkIntent({ ...scope, messageId: common.messageId }, intent, canAccess, guardedStore);
      return ctx.send(200, { ok: true, ...result });
    }
    return ctx.send(404, missing);
  }

  async route(ctx: RouteContext): Promise<void> {
    const { req, res, url, actor, send } = ctx;
    const [resource, ...parts] = url.pathname.slice('/api/plane1/ip01/'.length).split('/').map(decodeURIComponent);
    const method = req.method;
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (resource === 'reports' && parts.length === 0 && method === 'GET') {
        return send(200, { ok: true, canManage: actor.canManageInternalReports, reports: await this.reports.assignments(actor) });
      }
      if (resource === 'reports' && parts.length === 0 && method === 'POST') {
        const result = await this.reports.request(actor, await ctx.readJson(), this.host.assertCanStart);
        return send(result.status, result.data);
      }
      if (!actor.canManageInternalReports) return send(404, missing);
      if (resource === 'wb30') {
        if (!this.wb30) return send(404, missing);
        const hostStatus = this.host.status();
        const isIndependentWb30Stop =
          method === 'POST' &&
          parts.length === 3 &&
          parts[0] === 'runs' &&
          parts[2] === 'stop';
        if (method !== 'GET' && !isIndependentWb30Stop && hostStatus.state !== 'ready') {
          return send(423, blocked);
        }
        const wb30Actor: Wb30ActorContext = {
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          role: 'owner',
          deploymentId: hostStatus.deploymentId,
          bootGeneration: hostStatus.bootGeneration,
          policyEpoch: this.decisions.getCurrentPolicyEpoch(),
          controlEpoch: this.decisions.getCurrentControlEpoch(),
        };
        if (!this.wb30.host.isActorRevoked(wb30Actor.tenantId, wb30Actor.actorId)) {
          const existingGrant = await this.wb30.host.authorizeActor(wb30Actor, {
            kind: 'project',
            projectId: actor.projectId,
          });
          if (!existingGrant.ok && existingGrant.error.code !== 'ACTOR_REVOKED') {
            this.wb30.host.grantActor(wb30Actor, {
              allowedProjectIds: [actor.projectId],
            });
          }
        }
        let body: unknown = undefined;
        if (method && method !== 'GET' && method !== 'HEAD') {
          try {
            body = await ctx.readJson();
          } catch {
            return send(400, {
              ok: false,
              status: 400,
              code: 'VALIDATION_ERROR',
              message: 'Request body must be valid JSON object.',
              retryable: false,
              error: {
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: 'Request body must be valid JSON object.',
                retryable: false,
              },
            });
          }
        }
        const result = await this.wb30.dispatch({
          method: method ?? 'GET',
          pathname: url.pathname,
          query: url.searchParams,
          body,
          actor: wb30Actor,
        });
        if (result.ok) {
          return send(result.httpStatus, {
            ok: true,
            status: result.httpStatus,
            code: 'OK',
            replayed: Boolean(result.replayed),
            data: result.data,
          });
        }
        return send(result.httpStatus, {
          ok: false,
          status: result.httpStatus,
          code: result.error.code,
          message: result.error.message,
          retryable: result.error.retryable,
          error: result.error,
        });
      }
      // Keep private search text out of URLs. Reading a match never changes the active thread.
      if (resource === 'workspace' && method === 'POST' && parts.length === 1 && parts[0] === 'search') {
        const { query } = z.object({ query: z.string().trim().min(1).max(256) }).parse(await ctx.readJson());
        const { rows } = await this.pool.query<{ botId: string }>(
          `SELECT c.id AS "conversationId", c.bot_id AS "botId", m.id, m.created_at AS "timestamp",
                  substring(m.content_text FROM greatest(1, strpos(lower(m.content_text), lower($4)) - 48)
                            FOR 384) AS content
             FROM conversations c JOIN conversation_messages m
               ON c.tenant_id = m.tenant_id AND c.id = m.thread_id
            WHERE c.tenant_id = $1 AND c.actor_id = $2 AND c.project_id = $3
              AND strpos(lower(m.content_text), lower($4)) > 0
            ORDER BY m.created_at DESC, m.id LIMIT 100`,
          [actor.tenantId, actor.actorId, actor.projectId, query],
        );
        return send(200, { ok: true, hits: rows.filter((row) => this.botExists(row.botId)) });
      }
      if (resource === 'workspace' && method === 'GET' && !parts.length) {
        // Only scoped headings and stable pointers. No message bodies or drafts on Today.
        const scope = [actor.tenantId, actor.actorId, actor.projectId];
        const { rows } = await this.pool.query<{
          conversationId: string; botId: string; title: string; updatedAt: Date;
          items: Array<{ workItemId: string; title: string; revision: number; originalMessageId: string; currentMessageId: string }>;
        }>(`SELECT c.id AS "conversationId", c.bot_id AS "botId", c.title, c.updated_at AS "updatedAt",
              COALESCE(w.state->'items', '[]'::jsonb) AS items
           FROM conversations c LEFT JOIN ip01_conversation_work w
             ON (w.tenant_id,w.actor_id,w.project_id,w.bot_id,w.conversation_id)
              = (c.tenant_id,c.actor_id,c.project_id,c.bot_id,c.id)
           WHERE c.tenant_id = $1 AND c.actor_id = $2 AND c.project_id = $3
           ORDER BY c.updated_at DESC, c.id`, scope);
        const visible = rows.filter((row) => this.botExists(row.botId));
        return send(200, {
          ok: true, projectId: actor.projectId, preferenceScope: JSON.stringify(scope),
          threads: visible.map(({ items: _items, ...heading }) => heading),
          work: visible.flatMap(({ conversationId, botId, updatedAt, items }) =>
            items.map(({ workItemId, title, revision, originalMessageId, currentMessageId }) =>
              ({ conversationId, botId, updatedAt, workItemId, title, revision, originalMessageId, currentMessageId }))),
        });
      }
      const isIndependentStop = resource === 'formal' && parts[1] === 'stop';
      const isLookup = resource === 'work' && (parts[0] === 'locate' || parts[0] === 'get');
      if (method !== 'GET' && !isIndependentStop && !isLookup && this.host.status().state !== 'ready') return send(423, blocked);
      if (resource === 'report-origin' && method === 'POST' && parts.length === 0) {
        const input = targetSchema.extend({
          reportId: identifier, version: positiveRevision, cardId: identifier,
          originalRef: identifier, messageId: identifier,
        }).parse(await ctx.readJson());
        if (!this.botExists(input.botId) || !this.decisions.hasCard(input.cardId)) return send(404, missing);
        const card = this.decisions.getCard(input.cardId);
        if (card.botId !== input.botId) return send(409, pending);
        const origin = await this.reports.registerOrigin(this.owner, input);
        return send(201, { ok: true, origin });
      }
      if (resource === 'work-summaries' && method === 'GET' && parts.length === 0) {
        const { rows } = await this.pool.query(`SELECT work_item_id AS "workItemId", revision, title
          FROM ip01_work_summary_outbox WHERE tenant_id = $1 AND actor_id = $2 AND project_id = $3
          ORDER BY work_item_id`, [actor.tenantId, actor.actorId, actor.projectId]);
        return send(200, { ok: true, summaries: rows });
      }
      if (resource === 'drafts') return await this.drafts(ctx, parts);
      if (resource === 'work' && method === 'POST' && parts.length === 1) return await this.work(ctx, parts[0]!);
      if (resource === 'today' && method === 'GET' && parts.length === 0) {
        const reports = await this.reports.today(this.owner);
        return send(200, { ok: true, readOnly: true, reports: reports.map(({ reportId, version, status, recoveryKey }) => ({ reportId, version, status, recoveryKey })) });
      }
      if (resource === 'formal') return await this.formalRoute(ctx, parts);
      return send(404, missing);
    } catch (error) {
      if (error instanceof z.ZodError) return send(422, { ok: false, code: 'IP01_INVALID_REQUEST' });
      if (error instanceof Ip01DraftError || error instanceof ConversationDomainError || error instanceof Ip01LinkError) {
        return send(error.status, { ok: false, code: error.code });
      }
      if (error instanceof Ip01ReviewError) return send(error.httpStatus, { ok: false, code: error.code });
      if (this.host.status().state !== 'ready') return send(423, blocked);
      if (typeof error === 'object' && error && 'status' in error && (error.status === 409 || error.status === 412)) {
        return send(error.status, { ...pending, code: 'code' in error ? error.code : pending.code });
      }
      return send(503, pending);
    }
  }

  private async formalRoute(ctx: RouteContext, parts: string[]) {
    const { req, res, send } = ctx;
    const [operationId, action] = parts;
    if (parts.length === 0 && req.method === 'POST') {
      const result = await this.formal.submit(await ctx.readJson(), this.botExists, this.host.assertCanStart);
      return result ? send(result.status, { ok: true, ...result.receipt }) : send(404, missing);
    }
    if (parts.length === 0 && req.method === 'GET') {
      return send(200, { ok: true, operations: await this.formal.list() });
    }
    if (!operationId) return send(404, missing);
    const stop = action === 'stop' && req.method === 'POST' && parts.length === 2
      ? z.object({ stopOperationId: z.string().min(8).max(128).optional() }).parse(await ctx.readJson()) : null;
    if (stop?.stopOperationId === operationId) return send(422, { ok: false, code: 'IP01_INVALID_STOP_OPERATION' });
    const access = await this.formal.scopedOperation(operationId, !!stop);
    if (access !== 'ready') return send(access === 'pending' ? 409 : 404, access === 'pending' ? pending : missing);
    const manager = this.formal.manager;
    if (!action && req.method === 'GET') return send(200, { ok: true, operation: manager.view(operationId) });
    if (action === 'late-output' && req.method === 'GET' && parts.length === 2) {
      await manager.poll(operationId);
      const view = manager.view(operationId);
      return send(200, { ok: true, readOnly: true, phase: view.phase, output: manager.readLateOutput(operationId) });
    }
    if (action === 'events' && req.method === 'GET' && parts.length === 2) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      let projection = 0;
      const unsubscribe = manager.subscribe(operationId, (view) => {
        const version = ++projection;
        void this.authorize(req, true, false).then((actor) => {
          if (res.destroyed || version !== projection) return;
          if (!actor) return res.end();
          res.write(`data: ${JSON.stringify(view)}\n\n`);
        }).catch(() => res.end());
      });
      res.once('close', () => manager.closePage({ kind: 'formal', unsubscribe }));
      return;
    }
    if (stop) {
      const recordedStop = manager.view(operationId).stop;
      const stopOperationId = stop.stopOperationId ?? recordedStop?.operationId ??
        `stop_${createHash('sha256').update(operationId).digest('hex')}`;
      if (recordedStop && recordedStop.operationId !== stopOperationId) {
        return send(409, { ...pending, code: 'STOP_OPERATION_CONFLICT' });
      }
      await manager.stop(operationId, stopOperationId);
      return send(200, { ok: true, operation: manager.view(operationId) });
    }
    return send(404, missing);
  }
}
