import type { Pool } from 'pg';
import { wb30Ok, type Wb30Result, type Wb30Space } from '../core/contracts.ts';
import type { ClockPort } from '../core/ports.ts';
import { evidenceStore } from './evidence.ts';
import { homeStore } from './home.ts';
import { command, operationPorts, type Infrastructure } from './operations.ts';
import { recheckMatter, referenceStore } from './reference.ts';
import { advance, conflict, lockedHead, threadStore, type Head, type Change } from './thread.ts';
import {
  PgScope,
  identifier,
  invariant,
  projectOf,
  requireOk,
  timestamp,
  type MatterAuthority,
  type Request,
  type Transact,
  type Verify,
} from './transaction.ts';

function archives(scope: PgScope, ports: Infrastructure) {
  const { actor, clock } = scope;
  const transition = (cmd: Change, archive: boolean) =>
    command<Head>(
      scope,
      ports,
      cmd,
      archive ? 'wb30.thread.archive' : 'wb30.thread.restore',
      { conversationId: cmd.conversationId },
      cmd.conversationId,
      async (db) => {
        const head = await lockedHead(db, cmd);
        if (!head.ok) return head;
        if ((head.data.archivedAt !== null) === archive) return conflict(head.data.revision);
        const now = clock.nowIso(),
          archivedAt = archive ? now : null;
        const next = await advance(db, cmd, archivedAt, now);
        invariant(
          (
            await db.client.query(
              `INSERT INTO wb30_thread_archive(tenant_id,conversation_id,archived_at,
        actor_id,operation_id,changed_at) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT (tenant_id,conversation_id) DO UPDATE SET archived_at=excluded.archived_at,
          actor_id=excluded.actor_id,operation_id=excluded.operation_id,changed_at=excluded.changed_at
        WHERE (wb30_thread_archive.archived_at IS NULL)<>(excluded.archived_at IS NULL)`,
              [actor.tenantId, cmd.conversationId, archivedAt, actor.actorId, cmd.operationId, now],
            )
          ).rowCount === 1,
        );
        return wb30Ok(next);
      },
    );
  return {
    archive: (cmd: Change) => transition(cmd, true),
    restore: (cmd: Change) => transition(cmd, false),
    list: (space: Wb30Space, includeArchived = false): Promise<Wb30Result<readonly Head[]>> =>
      scope.read(undefined, async (db) => {
        const allowed = await scope.authority.authorize(actor, space);
        if (!allowed.ok) return allowed;
        const active = `AND NOT EXISTS (SELECT FROM wb30_thread_archive x WHERE x.tenant_id=c.tenant_id
        AND x.conversation_id=c.conversation_id AND x.archived_at IS NOT NULL)`;
        const { rows } = await db.client.query(
          `SELECT c.conversation_id,c.revision,a.archived_at FROM wb30_conversations c
        LEFT JOIN wb30_thread_archive a USING(tenant_id,conversation_id)
        WHERE c.tenant_id=$1 AND c.space_kind=$2 AND c.space_project_id IS NOT DISTINCT FROM $3
          AND (c.space_kind='project' OR c.owner_actor_id=$4) ${includeArchived ? '' : active}
        ORDER BY c.updated_at DESC,c.conversation_id COLLATE "C"`,
          [actor.tenantId, space.kind, projectOf(space), actor.actorId],
        );
        return wb30Ok(
          rows.map((row) => ({
            conversationId: identifier.parse(row.conversation_id),
            revision: identifier.parse(row.revision),
            archivedAt: timestamp.nullable().parse(row.archived_at),
          })),
        );
      }),
  };
}

// Composition is explicit. This module owns no credentials, pool lifecycle, server wiring or fallback.
export async function openMatterPg(
  pool: Pool,
  transact: Transact,
  verify: Verify,
  authority: MatterAuthority,
  clock: ClockPort,
  request: Request,
) {
  invariant(
    request.scope === 'sync:read'
      ? request.idempotencyKey === undefined
      : request.scope === 'sync:write' && typeof request.idempotencyKey === 'string',
  );
  const verified = await verify(request.proof, request.scope);
  const session = Object.freeze({ ...verified, actor: Object.freeze({ ...verified.actor }) });
  const scope = new PgScope(pool, transact, session, authority, clock, request.idempotencyKey);
  await scope.live();
  requireOk(await authority.authorize(scope.actor, null));
  await scope.read(undefined, async (db) => {
    await db.client.query('SELECT entity_version FROM wb30_sync_mutations WHERE false');
  });
  const ports = operationPorts(scope, recheckMatter);
  const thread = { ...threadStore(scope, ports), ...archives(scope, ports), ...referenceStore(scope, ports) };
  const { transactionRunner, operationStore, auditStore, outboxStore } = ports;
  return {
    transactionRunner,
    operationStore,
    auditStore,
    outboxStore,
    thread,
    evidence: evidenceStore(scope, thread),
    home: homeStore(scope, thread),
  };
}
