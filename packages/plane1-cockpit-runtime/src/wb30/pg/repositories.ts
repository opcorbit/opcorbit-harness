import type { Pool } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { wb30Err, wb30Ok } from '../core/contracts.ts';
import type { ClockPort, OperationStorePort, TransactionRunnerPort } from '../core/ports.ts';
import type { DirectoryBotRecord, DirectoryStorePort } from '../directory/store.ts';
import type { KnowledgeLibraryAclPort, KnowledgeSourceReadPort } from '../knowledge/store.ts';
import { openMatterPg } from './archive.ts';
import { directoryStore, lockBot, lockPlan } from './directory.ts';
import { roleStore } from './role.ts';
import { accessPorts } from './access.ts';
import { knowledgeStore, recheckKnowledge } from './knowledge.ts';
import { modelStore } from './model.ts';
import { publishBudget } from './ledger.ts';
import { threadStore } from './thread.ts';
import { evidenceStore } from './evidence.ts';
import { homeStore } from './home.ts';
import { referenceStore, recheckMatter } from './reference.ts';
import { hashedId, operationPorts } from './operations.ts';
import {
  answer,
  invariant,
  PgScope,
  requireOk,
  spaceFrom,
  type Tx,
  type MatterAuthority,
  type Request,
  type Transact,
  type Verify,
} from './transaction.ts';

export interface Authority extends MatterAuthority {
  library: KnowledgeLibraryAclPort;
  source: KnowledgeSourceReadPort;
  botRelations(
    tenantId: string,
    botId: string,
    tx?: Tx,
  ): Promise<Pick<DirectoryBotRecord, 'credentials' | 'activeDelegations' | 'grantIds'>>;
  work: DirectoryStorePort['listWorkForBot'];
}

function infrastructure(scope: PgScope, authority: Authority) {
  const base = operationPorts(scope, async (db, entry) => {
    await recheckMatter(db, entry);
    if (!isBotAction(entry.action)) return;
    requireOk(await db.checkPolicy(entry.space, false));
    if (entry.action.startsWith('wb30.knowledge.')) await recheckKnowledge(db, entry, authority);
    if (entry.action === 'wb30.directory.bot.copy') {
      const {
        rows: [target],
      } = await db.client.query(
        `SELECT space_kind,space_project_id,owner_actor_id FROM wb30_bots
        WHERE tenant_id=$1 AND bot_id=$2 AND (space_kind='project' OR owner_actor_id=$3)`,
        [entry.tenantId, entry.resourceId, entry.actorId],
      );
      if (!target || !(await scope.visible(spaceFrom(target), target.owner_actor_id)))
        requireOk(wb30Err('NOT_FOUND', 'Bot unavailable.'));
    }
  });
  const isBotAction = (action: string) => /^wb30\.(directory|role|model|knowledge|access)\./.test(action);
  const effects = new WeakMap<Tx, number>();
  const operationStore: OperationStorePort = {
    ...base.operationStore,
    async tryBegin(input, tx) {
      if (isBotAction(input.action)) {
        const allowed = await scope.read(tx, (db) => db.checkPolicy(input.space, false));
        if (!allowed.ok)
          return {
            status: 'existing',
            entry: {
              ...input,
              state: 'rejected',
              resourceId: null,
              revision: null,
              receipt: null,
              responseData: null,
              httpStatus: allowed.httpStatus,
              errorCode: allowed.error.code,
              errorMessage: allowed.error.message,
              retryable: allowed.error.retryable,
            },
          };
      }
      const result = await base.operationStore.tryBegin(input, tx);
      if (tx && result.status === 'acquired' && isBotAction(input.action))
        await scope.write(tx, async (db) => {
          await db.client.query('SAVEPOINT wb30_bot_effect');
          effects.set(tx, db.locks.size);
        });
      return result;
    },
    async markCommitted(key, update, tx) {
      if (tx && (await scope.read(tx, async (db) => db.pending?.type === 'wb30_budget'))) {
        await scope.write(tx, (db) => publishBudget(db, key, update));
        const entry = await base.operationStore.get(key, tx);
        invariant(entry?.receipt);
        return entry;
      }
      return base.operationStore.markCommitted(key, update, tx);
    },
  };
  const transactionRunner: TransactionRunnerPort = {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      return scope.runInTransaction(async (tx) => {
        const result = await answer(async () => wb30Ok(await fn(tx)));
        if (result.ok) return result.data;
        // Only executeIdempotentCommand reserves this scope. Keep its reservation
        // and refusal audit, while undoing all effects of a later failed CAS.
        const before = effects.get(tx);
        const op = await scope.read(tx, async (db) => {
          invariant(before !== undefined && db.pending && !db.pending.final && !db.failed);
          await db.client.query('ROLLBACK TO SAVEPOINT wb30_bot_effect');
          await db.restoreLocks(before);
          db.pending.changed = false;
          return db.pending;
        });
        const { actor } = scope,
          now = scope.clock.nowIso(),
          error = result.error;
        await base.operationStore.markRejected(
          op,
          {
            errorCode: error.code,
            errorMessage: error.message,
            httpStatus: error.httpStatus,
            retryable: error.retryable,
            revision: error.currentRevision,
            updatedAt: now,
          },
          tx,
        );
        await base.auditStore.append(
          {
            auditId: hashedId('aud', op.tenantId, op.actorId, op.operationId),
            tenantId: op.tenantId,
            actorId: op.actorId,
            actorRole: actor.role,
            deploymentId: actor.deploymentId,
            bootGeneration: actor.bootGeneration,
            policyEpoch: actor.policyEpoch,
            controlEpoch: actor.controlEpoch,
            operationId: op.operationId,
            action: op.action,
            space: op.space,
            resourceId: null,
            revision: error.currentRevision ?? null,
            outcome: 'rejected',
            errorCode: error.code,
            metadata: {},
            createdAt: now,
          },
          tx,
        );
        // T is the frozen executor's discriminated command result on this path.
        return { ...result, error: { ...error, operationId: op.operationId } } as T;
      });
    },
  };
  // Composite operations must announce any additional aggregates before the
  // first bot read. Acquiring a new entity midway through a write is rejected by L.
  const prelockBot = (tx: Tx, b: string, budget?: { billingOwner: string; currency: string; requestId: string }) =>
    scope.write(tx, async (db) => {
      const op = db.pending;
      invariant(op && op.type === 'wb30_role' && !op.entityId && !op.changed && !op.final);
      const issuer = scope.session.issuerFingerprint;
      const entities = [
        [issuer, op.type, b],
        [issuer, 'wb30_model', b],
      ];
      if (budget) entities.push([issuer, 'wb30_budget', hashedId('req', budget.requestId)]);
      await db.lock('entity', ...entities);
      await db.entity(op.type, b);
      const allowed = await db.checkPolicy(op.space, true);
      if (!allowed.ok) return allowed;
      if (!(await lockBot(db, b, 'role'))) return wb30Err('NOT_FOUND', 'Bot unavailable.');
      await db.lock('model', [b]);
      if (budget) {
        const { billingOwner, currency, requestId } = budget;
        for (const item of lockPlan({ owner: [[billingOwner, currency]], request: [[requestId]] }))
          await db.lock(item.domain, item.ids);
      }
      return wb30Ok(undefined);
    });
  const auditStore: typeof base.auditStore = {
    ...base.auditStore,
    append(record, tx) {
      if (record.outcome !== 'denied') return base.auditStore.append(record, tx);
      const metadata = { ...record.metadata };
      delete metadata.targetResourceId;
      delete metadata.reason;
      return base.auditStore.append({ ...record, metadata }, tx);
    },
  };
  return { ...base, operationStore, auditStore, transactionRunner: { ...transactionRunner, prelockBot } };
}

/** Use permissions for tool evaluations. It binds the frozen service to write
 * scope, confirmation refusal handling and durable denial audits. */
export async function openPg(
  pool: Pool,
  transact: Transact,
  verify: Verify,
  authority: Authority,
  clock: ClockPort,
  request: Request,
) {
  // Archive/list/restore are self-contained commands private to the A1 composition.
  // All tx-taking adapters below share one scope, including A1 reads and writes.
  let session: Awaited<ReturnType<Verify>> | undefined;
  const opened = await answer(async () =>
    wb30Ok(
      await openMatterPg(
        pool,
        transact,
        async (proof, permission) => {
          const verified = await verify(proof, permission);
          session = Object.freeze({ ...verified, actor: Object.freeze({ ...verified.actor }) });
          return session;
        },
        authority,
        clock,
        request,
      ),
    ),
  );
  if (!opened.ok) throw new Error(opened.error.code);
  invariant(session);
  const scope = new PgScope(pool, transact, session, authority, clock, request.idempotencyKey);
  const ports = infrastructure(scope, authority);
  const { archive, restore, list } = opened.data.thread;
  const thread = { ...threadStore(scope, ports), ...referenceStore(scope, ports), archive, restore, list };
  const authorize: Authority['authorize'] = async (actor, space) => {
    if (!isDeepStrictEqual(actor, scope.actor)) return wb30Err('UNAUTHENTICATED', 'Session mismatch.');
    return authority.authorize(scope.actor, space);
  };
  return {
    ...ports,
    authorize,
    thread,
    evidence: evidenceStore(scope, thread),
    home: homeStore(scope, thread),
    directory: directoryStore(scope, authority),
    role: roleStore(scope),
    ...accessPorts(scope, ports, authorize),
    model: modelStore(scope),
    knowledge: knowledgeStore(scope, authority),
  };
}
