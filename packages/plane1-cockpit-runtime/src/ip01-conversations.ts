import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ConversationService,
  type ConversationThread,
  type Ip01ConversationScope,
  type Ip01ConversationWorkState,
  type Ip01ConversationWorkStore,
} from '../../../src/domain/conversations/service';
import { pgLoadConversations, pgUpsertConversation } from '../../../src/storage/core-state-pg';
import type { Ip01CallObserver } from './ip01-host-audit.ts';

export async function ip01Transaction<T>(pool: Pool, action: (tx: PoolClient) => Promise<T>) {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const value = await action(tx);
    await tx.query('COMMIT');
    return value;
  } catch (error) {
    await tx.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    tx.release();
  }
}

export function conversationWorkStore(pool: Pool, existingTransaction?: PoolClient): Ip01ConversationWorkStore<PoolClient> {
  return {
    async transact(scope, action) {
      const params = [scope.tenantId, scope.actorId, scope.projectId, scope.botId, scope.conversationId];
      const key = 'tenant_id = $1 AND actor_id = $2 AND project_id = $3 AND bot_id = $4 AND conversation_id = $5';
      const run = async (tx: PoolClient) => {
        await tx.query(`INSERT INTO ip01_conversation_work (tenant_id, actor_id, project_id, bot_id, conversation_id)
          VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, params);
        const { rows: [locked] } = await tx.query<{ state: Ip01ConversationWorkState }>(
          `SELECT state FROM ip01_conversation_work WHERE ${key} FOR UPDATE`, params,
        );
        if (!locked) throw new Error('Missing IP01 scope lock');
        const original = JSON.stringify(locked.state);
        const result = await action(locked.state, tx);
        const state = JSON.stringify(locked.state);
        if (state !== original) {
          await tx.query(`UPDATE ip01_conversation_work SET state = $6::jsonb WHERE ${key}`, [...params, state]);
        }
        return result;
      };
      return existingTransaction ? run(existingTransaction) : ip01Transaction(pool, run);
    },
  };
}

export async function loadIp01Conversations(queryable: Pool | PoolClient, scope: Omit<Ip01ConversationScope, 'conversationId'>) {
  const bundles = await pgLoadConversations(queryable, scope.tenantId, scope);
  const threads = bundles.map(({ thread }) => thread);
  const conversations = new ConversationService();
  conversations.hydrateThreadsFromPersisted(threads);
  return { threads, conversations };
}

export function runIp01OfflineStub(observer: Ip01CallObserver, callId: string): string {
  observer.observeCall({ channel: 'offline-stub', callId });
  return '离线模拟已完成。';
}

export async function appendIp01Consultation(
  pool: Pool,
  scope: Omit<Ip01ConversationScope, 'conversationId'>,
  input: { conversationId?: string; prompt: string; policyEpoch: number; controlEpoch: number },
  dispatchStub: () => string,
  assertCanCommit: () => void,
): Promise<ConversationThread | null> {
  return ip01Transaction(pool, async (tx) => {
    const lock = JSON.stringify([scope.tenantId, scope.actorId, scope.projectId, scope.botId]);
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lock]);
    const { threads, conversations } = await loadIp01Conversations(tx, scope);
    const previous = input.conversationId
      ? threads.find((thread) => thread.conversationId === input.conversationId)
      : threads.at(-1);
    if (input.conversationId && !previous) return null;
    const createdAt = new Date().toISOString();
    const existing = previous ?? conversations.createConversation({
      ...scope, title: '内部预览', selectedModelId: 'offline-stub',
      policyEpoch: input.policyEpoch, controlEpoch: input.controlEpoch,
    }).thread;
    const response = dispatchStub();
    const thread: ConversationThread = {
      ...existing,
      updatedAt: createdAt,
      version: previous ? previous.version + 1 : existing.version,
      messages: [
        ...existing.messages,
        { messageId: randomUUID(), role: 'user', content: input.prompt, createdAt, receipt: null },
        { messageId: randomUUID(), role: 'assistant', content: response, createdAt, receipt: null },
      ],
    };
    assertCanCommit();
    await pgUpsertConversation(tx, { thread, switchHistory: [], leafReceipts: [] },
      previous ? { expectedPreviousVersion: previous.version } : { isCreate: true });
    assertCanCommit();
    return thread;
  });
}
