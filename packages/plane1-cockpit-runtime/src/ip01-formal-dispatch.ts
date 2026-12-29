import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  computeParamsHash,
  executeAtomicCommand,
  PENDING_DISPATCH_EVENT_TYPE,
} from '../../../src/commands/executor';
import type { Ip01ConversationScope, Ip01ConversationWork } from '../../../src/domain/conversations/service';
import type { DecisionCard } from '../../plane1-isolation-and-bots/src/decisions/index.js';
import type { RemoteRunnerCoordinator } from '../../plane1-remote-and-push/src/runner/coordinator.js';
import type { DecisionAttempt, FileBackedDecisionStore } from './decision-persistence.ts';
import { conversationWorkStore, loadIp01Conversations } from './ip01-conversations.ts';
import { encodeIp01RecoveryKey, parseIp01RecoveryKey, type T2MatterRevisionKey } from './ip01-contracts.ts';
import { IP01_INTERNAL_NOTICE } from './ip01-host-audit.ts';
import {
  Ip01DetachSessionManager, SqliteIp01DetachStore,
  type DetachAssignment, type DetachBinding, type DetachStopRequest,
} from './ip01-detach-session.ts';

export type Ip01Runner = {
  coordinator: RemoteRunnerCoordinator;
  nodeId: string;
  offlineNodeExecutable: string;
  stopThroughControl(request: DetachStopRequest): Promise<unknown>;
};

const identity = z.string().min(1).max(128);
const target = z.object({ botId: identity, conversationId: identity });
const authority = z.object({
  workItemId: identity,
  revision: z.number().int().positive(),
  authorizationId: identity,
});
const formalRequest = target.extend({
  authorization: authority,
  operationId: z.string().min(8).max(128),
  idempotencyKey: z.string().min(8).max(128),
  displayedNotice: z.literal(IP01_INTERNAL_NOTICE),
});
const payload = z.object({
  scope: target.extend({ tenantId: identity, actorId: identity, projectId: identity }),
  authorization: authority,
  binding: z.object({
    tenantId: identity, projectId: identity.optional(), actorId: identity, controlEpoch: z.number().int().nonnegative(),
    idempotencyKey: identity, operationId: identity, sourceId: identity,
    sourceRevision: identity, authorizationId: identity, recoveryKey: z.string().optional(),
  }),
});
type DispatchPayload = z.output<typeof payload>;
type Principal = Pick<Ip01ConversationScope, 'actorId' | 'tenantId' | 'projectId'>;

export async function loadIp01PendingDispatches(pool: Pool, principal: Principal, operationId?: string) {
  const result = await pool.query<{ dispatch: unknown }>(`
    SELECT payload->'dispatch'->'payload' AS dispatch FROM audit_events
    WHERE event_type = $1 AND tenant_id = $2 AND actor_id = $3
      AND payload->'dispatch'->>'kind' = 'ip01.offline_stub'
      AND ($4::text IS NULL OR payload->>'operationId' = $4)
    ORDER BY created_at, id`, [PENDING_DISPATCH_EVENT_TYPE, principal.tenantId, principal.actorId, operationId ?? null]);
  return result.rows.flatMap(({ dispatch }) => {
    const parsed = payload.safeParse(dispatch);
    return parsed.success && parsed.data.scope.projectId === principal.projectId ? [parsed.data] : [];
  });
}


export class Ip01FormalDispatch {
  private readonly store: SqliteIp01DetachStore;
  readonly manager: Ip01DetachSessionManager;
  private timer?: ReturnType<typeof setInterval>;
  private outstanding?: Promise<void>;
  private closed = false;

  constructor(
    private readonly pool: Pool,
    private readonly decisions: FileBackedDecisionStore,
    private readonly principal: Principal,
    dataDir: string,
    private readonly runner: Ip01Runner | undefined,
    private readonly assertLaunch: (callId: string, launch: (observe: () => void) => Promise<void>) => Promise<void>,
    private readonly assertReady: () => void,
    private readonly canAccessBot: (botId: string) => boolean,
  ) {
    this.store = new SqliteIp01DetachStore(join(dataDir, 'ip01-detached.sqlite'));
    this.manager = new Ip01DetachSessionManager({
      store: this.store,
      launch: (binding, assignment) => this.launch(binding, assignment),
      read: (assignment, operationId, afterSeq) => {
        if (!runner) throw new Error('Original runner unavailable');
        return runner.coordinator.readDetached(assignment.nodeId, operationId, afterSeq);
      },
      stopThroughControl: (request) => {
        if (!runner) throw new Error('Independent control unavailable');
        return runner.stopThroughControl(request);
      },
    });
  }

  private async authorize<T>(input: DispatchPayload, commit: (work: Ip01ConversationWork) => Promise<T>, tx?: PoolClient) {
    const { scope, authorization, binding } = input;
    const { conversations } = await loadIp01Conversations(tx ?? this.pool, scope);
    return conversations.withIp01WorkAuthorization(scope, authorization, (requested) =>
      requested.tenantId === this.principal.tenantId && requested.actorId === this.principal.actorId &&
      requested.projectId === this.principal.projectId && binding.controlEpoch === this.decisions.getCurrentControlEpoch(),
    conversationWorkStore(this.pool, tx), commit);
  }

  private async workSource(work: Ip01ConversationWork, scope: Ip01ConversationScope,
    tx: PoolClient): Promise<T2MatterRevisionKey['source'] | undefined> {
    if (!work.approvedDraft) {
      return work.recoverySource
        ? { kind: 'T1', sourceId: scope.conversationId, ...work.recoverySource }
        : undefined;
    }

    const { draftId, draftVersion } = work.approvedDraft;
    const { rowCount } = await tx.query(`SELECT 1 FROM ip01_approved_draft_sources
      WHERE work_item_id = $1 AND tenant_id = $2 AND user_id = $3 AND project_id = $4 AND bot_id = $5
        AND conversation_id = $6 AND draft_id = $7 AND draft_version = $8`,
    [work.workItemId, scope.tenantId, scope.actorId, scope.projectId, scope.botId, scope.conversationId, draftId, draftVersion]);
    if (rowCount !== 1) {
      throw Object.assign(new Error('Approved draft source could not be verified'), { code: 'IP01_SOURCE_PENDING', status: 412 });
    }
    return { kind: 'T3.approved', draftId, version: draftVersion };
  }

  async submit(raw: unknown, canAccessBot: (botId: string) => boolean, assertReady: () => void) {
    const input = formalRequest.parse(raw);
    if (!canAccessBot(input.botId)) return null;
    const scope = { ...this.principal, botId: input.botId, conversationId: input.conversationId };
    const controlEpoch = this.decisions.getCurrentControlEpoch();
    const { authorization } = input;
    const binding: DetachBinding = {
      tenantId: scope.tenantId, actorId: scope.actorId, controlEpoch,
      idempotencyKey: input.idempotencyKey, operationId: input.operationId, sourceId: authorization.workItemId,
      sourceRevision: String(authorization.revision), authorizationId: authorization.authorizationId,
    };
    const dispatch = { scope, authorization, binding };
    const result = await executeAtomicCommand({
      pool: this.pool,
      envelope: {
        tenantId: scope.tenantId, projectId: scope.projectId, actorId: scope.actorId,
        operationId: binding.operationId, idempotencyKey: binding.idempotencyKey,
        scope: 'ip01.formal_dispatch', intent: 'ip01.formal_dispatch',
        submittedAt: new Date().toISOString(), ifMatchVersion: authorization.revision,
        paramsHash: computeParamsHash(dispatch),
      },
      resourceType: 'ip01_work', resourceId: binding.sourceId,
      executionMode: 'byos_internal_self_use', policyEpoch: this.decisions.getCurrentPolicyEpoch(), controlEpoch,
      requirePendingDispatch: true,
      // The revision comparison is performed under the work-scope lock in mutate.
      loadCurrentVersion: async () => authorization.revision,
      mutate: async (_db, tx) => this.authorize(dispatch, async (work) => {
        const source = await this.workSource(work, scope, tx);
        const recoveryKey = source ? encodeIp01RecoveryKey({
          kind: 'T5.attempt', attemptId: binding.operationId,
          decision: { kind: 'T4', attemptId: authorization.authorizationId,
            revision: { kind: 'T2.revision', revision: authorization.revision,
              operation: { kind: 'T2.operation', matterId: binding.sourceId, operationId: binding.sourceId },
              source,
            },
          },
        }) : undefined;
        assertReady();
        const use = await tx.query(`INSERT INTO ip01_formal_authorization_uses (authorization_id, operation_id)
              VALUES ($1, $2) ON CONFLICT DO NOTHING`, [authorization.authorizationId, input.operationId]);
        if (use.rowCount !== 1) throw Object.assign(new Error('Authorization was already used'), { code: 'IP01_AUTHORIZATION_USED', status: 409 });
        return {
          responseStatus: 201, receipt: { operationId: binding.operationId, acceptedAt: new Date().toISOString() },
          pendingDispatch: {
            kind: 'ip01.offline_stub', dispatchId: binding.operationId,
            targetResourceId: binding.sourceId, payload: { ...dispatch, binding: { ...binding, projectId: scope.projectId, recoveryKey } },
          },
        };
      }, tx),
    });
    void this.consume();
    return result;
  }

  private readPending(operationId?: string) {
    return loadIp01PendingDispatches(this.pool, this.principal, operationId);
  }

  private async launch(binding: DetachBinding, assignment: DetachAssignment) {
    const runner = this.runner;
    if (!runner) return;
    const [pending] = await this.readPending(binding.operationId);
    if (!pending || !this.canAccessBot(pending.scope.botId)) return;
    await this.authorize(pending, () => this.assertLaunch(binding.operationId, async (observe) => {
      await runner.coordinator.dispatchDetached(assignment.nodeId, {
        dispatchId: binding.operationId, controlEpoch: binding.controlEpoch,
        command: runner.offlineNodeExecutable, args: ['-e', 'process.stdout.write("IP01 offline stub completed\\n")'],
      }, assignment.leaseExpiresAt, assignment.endpointUrl, observe);
    }));
  }

  private async consumePending() {
    const runner = this.runner;
    if (!runner) return;
    await runner.coordinator.checkNodeHealth(runner.nodeId).catch(() => {});
    for (const { binding, scope } of await this.readPending()) {
      if (!this.timer) return;
      this.assertReady();
      if (!this.canAccessBot(scope.botId)) continue;
      const receipt = this.manager.submit(binding);
      const view = this.manager.view(receipt.operationId);
      if (view.phase !== 'accepted' && view.phase !== 'reserved') continue;
      const recorded = this.decisions.listCards().find((card) => card.runId === binding.operationId && card.serverReceiptId);
      const key = recorded && this.decisionKey(recorded);
      if (key && recorded?.status === 'approved_persisted') {
        this.manager.reconcileRecordedDecision(key.operationId, key.transition);
        continue;
      }
      if (recorded?.status === 'revoked' || recorded?.status === 'rejected') continue;
      if (!view.assignment) this.reserve(binding.operationId);
      await this.manager.start(binding.operationId);
    }
  }

  private reserve(operationId: string) {
    const runner = this.runner;
    const node = runner?.coordinator.listNodes().find(({ nodeId }) => nodeId === runner.nodeId);
    if (!node || node.status !== 'healthy') return;
    const expiry = Date.parse(this.manager.view(operationId).receipt.acceptedAt) + 120_000;
    if (expiry <= Date.now()) return;
    this.manager.reserve(operationId, { nodeId: node.nodeId, endpointUrl: node.endpointUrl, leaseExpiresAt: expiry });
  }

  async scopedOperation(operationId: string, createForStop = false) {
    const [pending] = await this.readPending(operationId);
    if (!pending || !this.canAccessBot(pending.scope.botId)) return 'missing';
    const existing = this.hasSession(operationId);
    if (!existing && !createForStop) return 'pending';
    if (!existing) this.manager.submit(pending.binding);
    const current = this.store.get(operationId);
    if (computeParamsHash(current.binding) !== computeParamsHash(pending.binding)) return 'pending';
    if (createForStop && !current.assignment) this.reserve(operationId);
    return 'ready';
  }

  async reportExecutionKey(runId: string, target: { botId: string; conversationId: string }): Promise<string | null> {
    const [pending] = await this.readPending(runId);
    if (!pending || pending.scope.botId !== target.botId || pending.scope.conversationId !== target.conversationId ||
        !this.canAccessBot(target.botId) || !this.hasSession(runId)) return null;
    const view = this.manager.view(runId);
    if (!view.recoveryKey || view.recoveryKey !== pending.binding.recoveryKey || view.phase !== 'completed') return null;
    const key = parseIp01RecoveryKey(view.recoveryKey);
    return key.kind === 'T5.attempt' && key.attemptId === runId ? view.recoveryKey : null;
  }

  async hasVerifiedDecision(card: DecisionCard) {
    const key = this.decisionKey(card);
    if (!key || !this.hasSession(key.operationId) || card.controlEpoch !== this.decisions.getCurrentControlEpoch()) return false;
    const view = this.manager.view(key.operationId);
    const applied = view.decisions.some((decision) => decision.applied &&
      decision.decisionId === key.transition.decisionId && decision.stage === key.transition.stage);
    if (!applied) return false;
    try {
      const verified = await this.pool.query(`SELECT 1 FROM ip01_execution_decisions
        WHERE operation_id = $1 AND decision_id = $2 AND stage = $3 AND control_epoch = $4
          AND confirmed_sequence <= $5`,
      [key.operationId, key.transition.decisionId, key.transition.stage, card.controlEpoch, view.lastConfirmedSeq]);
      return verified.rowCount === 1;
    } catch {
      return false;
    }
  }

  private consume() {
    return this.outstanding ??= this.consumePending().catch(() => {}).finally(() => { this.outstanding = undefined; });
  }

  private decisionKey(card: DecisionCard) {
    if (!card.runId || !card.serverReceiptId) return null;
    const attempt = this.decisions.getDecisionAttempts(card.id).find(
      (entry) => entry.outcome === 'committed' && entry.decisionId === card.serverReceiptId,
    );
    if (attempt && attempt.intent !== 'approve') return null;
    return { operationId: card.runId, transition: {
      stage: card.taskId === 'T5' ? 'T5' as const : 'T4' as const, decisionId: card.serverReceiptId,
    } };
  }

  async applyDecision(card: DecisionCard, attempt: DecisionAttempt) {
    const key = this.decisionKey(card);
    if (!key || !this.hasSession(key.operationId)) return;
    if (attempt.outcome === 'committed' && attempt.newActions.some(({ decisionId }) => decisionId === key.transition.decisionId)) {
      await this.manager.applyRecordedDecision(key.operationId, key.transition, async () => {
        const view = this.manager.view(key.operationId);
        const [pending] = await this.readPending(key.operationId);
        if (!view.takenOverAt || !view.lastConfirmedAt || !pending ||
            pending.binding.controlEpoch !== this.decisions.getCurrentControlEpoch()) return false;
        this.assertReady();
        const marker = await this.pool.query(`INSERT INTO ip01_execution_decisions
          (operation_id, decision_id, stage, control_epoch, confirmed_sequence)
          VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING decision_id`,
        [key.operationId, key.transition.decisionId, key.transition.stage, pending.binding.controlEpoch, view.lastConfirmedSeq]);
        return marker.rowCount === 1;
      });
    } else if (attempt.intent === 'approve') {
      this.manager.reconcileRecordedDecision(key.operationId, key.transition);
    }
  }

  start() {
    if (this.closed || this.timer) return;
    for (const card of this.decisions.listCards()) {
      const key = this.decisionKey(card);
      if (key && card.status === 'approved_persisted' && this.hasSession(key.operationId)) {
        this.manager.reconcileRecordedDecision(key.operationId, key.transition);
      }
    }
    this.manager.resume();
    this.timer = setInterval(() => { void this.consume(); }, 1000);
    this.timer.unref();
    void this.consume();
  }

  hasSession(operationId: string) {
    return this.store.all().some((row) => row.binding.operationId === operationId &&
      row.binding.tenantId === this.principal.tenantId && row.binding.actorId === this.principal.actorId);
  }

  async list() {
    const pending = await this.readPending();
    return pending.filter(({ scope }) => this.canAccessBot(scope.botId)).map(({ binding }) => this.hasSession(binding.operationId)
      ? { operationId: binding.operationId, phase: this.manager.view(binding.operationId).phase }
      : { operationId: binding.operationId, phase: 'accepted' as const });
  }

  async stop() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
    this.manager.dispose();
    await this.outstanding;
    this.store.close();
  }
}
