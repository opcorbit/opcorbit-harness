import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { wb30Err } from '../core/contracts.ts';
import { sha256Hex } from '../core/schema.ts';
import { canonicalBotName } from '../directory/policy.ts';
import type { BotRoleRecord, BotRoleRevisionRecord, BotTrialRecord, RoleStorePort } from '../role/types.ts';
import { hashedId } from './operations.ts';
import { change, lockBot } from './directory.ts';
import {
  epochFromSql,
  identifier,
  invariant,
  projectOf,
  requireOk,
  spaceFrom,
  spaceSchema,
  timestamp,
  type Db,
  type PgScope,
} from './transaction.ts';

async function role(db: Db, t: string, b: string): Promise<BotRoleRecord | null> {
  const { scope, pending: op } = db;
  if (t !== scope.actor.tenantId) return null;
  const lock = op?.type === 'wb30_role' || op?.type === 'wb30_trial';
  if (lock) {
    if (op.type === 'wb30_role') await db.entity(op.type, b);
    else {
      const trialId = 'trial_' + sha256Hex([t, op.actorId, b, op.operationId, 'trial'].join(':')).slice(0, 24);
      await db.entity(op.type, trialId, hashedId('tri', b, op.actorId, trialId));
    }
    if (!(await db.checkPolicy(op.space, true)).ok || !(await lockBot(db, b, 'role'))) return null;
  }
  const {
    rows: [r],
  } = await db.client.query(
    `SELECT r.owner_actor_id,r.space_kind,r.space_project_id,r.allowed_spaces_json,
    r.manager_actor_ids_json,r.bot_version,r.bot_revision,r.name,r.description,r.instruction,r.role_label,r.trial_available,
    r.policy_epoch,r.created_by_actor_id,r.updated_by_actor_id,r.created_at,r.updated_at
    FROM wb30_bot_roles r JOIN wb30_bots d USING(tenant_id,bot_id,owner_actor_id,space_kind)
    WHERE r.tenant_id=$1 AND r.bot_id=$2 AND r.space_project_id IS NOT DISTINCT FROM d.space_project_id AND
    (r.space_kind='project' OR r.owner_actor_id=$3) AND r.policy_epoch=d.policy_epoch AND r.policy_epoch=$4::bigint
    ${lock ? 'FOR UPDATE OF r' : ''}`,
    [t, b, scope.actor.actorId, String(scope.actor.policyEpoch)],
  );
  if (!r) return null;
  const space = spaceFrom(r);
  if (!(await scope.visible(space, r.owner_actor_id))) return null;
  const allowed = z.array(spaceSchema).parse(r.allowed_spaces_json);
  return {
    tenantId: t,
    botId: b,
    space,
    ownerActorId: r.owner_actor_id,
    allowedSpaces: allowed.length ? allowed : [space],
    managerActorIds: z.array(identifier).parse(r.manager_actor_ids_json),
    botVersion: r.bot_version,
    botRevision: r.bot_revision,
    name: r.name,
    description: r.description,
    instruction: r.instruction,
    roleLabel: r.role_label,
    trialAvailable: r.trial_available,
    policyEpoch: epochFromSql(r.policy_epoch, 0),
    createdByActorId: r.created_by_actor_id,
    updatedByActorId: r.updated_by_actor_id,
    createdAt: timestamp.parse(r.created_at),
    updatedAt: timestamp.parse(r.updated_at),
  };
}

async function history(db: Db, t: string, b: string, id?: string): Promise<BotRoleRevisionRecord[]> {
  const current = await role(db, t, b);
  if (!current) return [];
  const { rows } = await db.client.query(
    `SELECT bot_revision,version,name,description,instruction,role_label,instruction_sha256,
    change_label,actor_id,operation_id,created_at FROM wb30_bot_role_revisions WHERE tenant_id=$1 AND bot_id=$2
    AND space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4 AND ($5::text IS NULL OR bot_revision=$5)
    ORDER BY version DESC`,
    [t, b, current.space.kind, projectOf(current.space), id],
  );
  return rows.map((r) => {
    invariant(sha256Hex(r.instruction) === r.instruction_sha256);
    return {
      tenantId: t,
      botId: b,
      space: current.space,
      botRevision: r.bot_revision,
      version: r.version,
      name: r.name,
      description: r.description,
      instruction: r.instruction,
      roleLabel: r.role_label,
      instructionSha256: r.instruction_sha256,
      changeLabel: r.change_label,
      actorId: r.actor_id,
      operationId: r.operation_id,
      createdAt: timestamp.parse(r.created_at),
    };
  });
}

const usage = z.object({
  state: z.literal('confirmed'),
  requestId: identifier,
  receiptId: identifier,
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  totalTokens: z.int().nonnegative(),
  costCents: z.int().nonnegative().nullable(),
  currency: z.string().nullable(),
});

export function roleStore(scope: PgScope): RoleStorePort {
  const { actorId } = scope.actor;
  return {
    getRole: (t, b, tx) => scope.read(tx, (db) => role(db, t, b)),
    compareAndSwapRole: ({ tenantId: t, botId: b, expectedBotRevision: old, nextRole: n, revisionEntry: h }, tx) =>
      change(scope, tx, async (db) => {
        const current = await role(db, t, b);
        if (!current) return { status: 'not_found' } as const;
        const conflict = { status: 'conflict', currentBotRevision: current.botRevision } as const;
        if (old !== current.botRevision) return conflict;
        const op = db.pending;
        invariant(
          op?.type === 'wb30_role' &&
            h.operationId === op.operationId &&
            n.botId === b &&
            n.tenantId === t &&
            n.updatedByActorId === actorId &&
            n.botVersion === current.botVersion + 1 &&
            n.botRevision === 'botrev-' + n.botVersion &&
            n.ownerActorId === current.ownerActorId &&
            isDeepStrictEqual(n.space, current.space) &&
            isDeepStrictEqual(h.space, n.space) &&
            h.botId === b &&
            h.tenantId === t &&
            h.botRevision === n.botRevision &&
            h.version === n.botVersion &&
            h.actorId === actorId &&
            h.instruction === n.instruction &&
            h.name === n.name &&
            h.description === n.description &&
            h.roleLabel === n.roleLabel &&
            h.instructionSha256 === sha256Hex(n.instruction),
        );
        if (
          scope.actor.role !== 'owner' &&
          current.ownerActorId !== actorId &&
          !current.managerActorIds.includes(actorId)
        )
          return { status: 'not_found' } as const;
        const ids = [t, b, n.space.kind, projectOf(n.space)];
        const result = await db.client.query(
          `UPDATE wb30_bot_roles SET bot_version=bot_version+1,bot_revision=$6,name=$7,
        description=$8,instruction=$9,role_label=$10,updated_by_actor_id=$11,updated_at=$12
        WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4 AND bot_revision=$5
        AND (space_kind='project' OR owner_actor_id=$11) RETURNING bot_version`,
          [...ids, old, n.botRevision, n.name, n.description, n.instruction, n.roleLabel, actorId, n.updatedAt],
        );
        if (!result.rowCount) {
          const now = await role(db, t, b);
          return now
            ? ({ status: 'conflict', currentBotRevision: now.botRevision } as const)
            : ({ status: 'not_found' } as const);
        }
        invariant(result.rows[0].bot_version === n.botVersion);
        await db.client.query(
          `INSERT INTO wb30_bot_role_revisions(tenant_id,bot_id,space_kind,space_project_id,
        bot_revision,version,name,description,instruction,role_label,instruction_sha256,change_label,actor_id,operation_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            ...ids,
            h.botRevision,
            h.version,
            h.name,
            h.description,
            h.instruction,
            h.roleLabel,
            h.instructionSha256,
            h.changeLabel,
            actorId,
            h.operationId,
            h.createdAt,
          ],
        );
        await db.client.query('SAVEPOINT role_name');
        try {
          invariant(
            (
              await db.client.query(
                `UPDATE wb30_bots SET bot_version=$5,bot_revision=$6,name=$7,canonical_name=$8,
          responsibility=COALESCE(NULLIF($9,''),responsibility),system_prompt=$10,updated_at=$11 WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3
          AND space_project_id IS NOT DISTINCT FROM $4 AND bot_revision=$12 AND (space_kind='project' OR owner_actor_id=$13)`,
                [
                  ...ids,
                  n.botVersion,
                  n.botRevision,
                  n.name,
                  canonicalBotName(n.name),
                  n.description,
                  n.instruction,
                  n.updatedAt,
                  old,
                  actorId,
                ],
              )
            ).rowCount === 1,
          );
        } catch (error) {
          if (
            !z
              .object({
                code: z.literal('23505'),
                constraint: z.enum(['wb30_bots_personal_name_uniq', 'wb30_bots_project_name_uniq']),
              })
              .safeParse(error).success
          )
            throw error;
          await db.client.query('ROLLBACK TO SAVEPOINT role_name');
          requireOk(wb30Err('REVISION_CONFLICT', 'Bot name already in use.', { currentRevision: old }));
        }
        await db.client.query('RELEASE SAVEPOINT role_name');
        op.changed = true;
        op.version = n.botVersion;
        op.resultRevision = n.botRevision;
        return { status: 'updated', role: n, revisionEntry: h } as const;
      }),
    listRevisions: (t, b, tx) => scope.read(tx, (db) => history(db, t, b)),
    getRevision: (t, b, id, tx) => scope.read(tx, async (db) => (await history(db, t, b, id))[0] ?? null),
    saveTrial: (r, tx) =>
      change(scope, tx, async (db) => {
        const op = db.pending;
        invariant(
          op?.type === 'wb30_trial' &&
            op.resource === r.trialId &&
            r.tenantId === op.tenantId &&
            r.actorId === op.actorId &&
            op.operationId === r.operationId &&
            isDeepStrictEqual(r.space, op.space) &&
            r.actualExecutionChannel === 'offline-stub' &&
            r.formalMessageCountImpact === 0 &&
            r.realModelCalls === 0 &&
            r.externalDispatchCount === 0,
        );
        await db.client.query(
          `INSERT INTO wb30_bot_trials(trial_id,tenant_id,actor_id,bot_id,operation_id,space_kind,
        space_project_id,trial_namespace,isolation_mode,base_bot_revision,draft_revision,draft_sha256,run_id,request_id,
        input_length,actual_execution_channel,actual_model_version,usage_json,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [
            r.trialId,
            r.tenantId,
            actorId,
            r.botId,
            r.operationId,
            r.space.kind,
            projectOf(r.space),
            r.trialNamespace,
            r.isolation,
            r.baseBotRevision,
            r.draftRevision,
            r.draftSha256,
            r.runId,
            r.requestId,
            r.inputLength,
            r.actualExecutionChannel,
            r.actualModelVersion,
            usage.parse(r.usage),
            r.createdAt,
          ],
        );
        await db.client.query('INSERT INTO wb30_role_trial_replies(tenant_id,trial_id,reply) VALUES($1,$2,$3)', [
          r.tenantId,
          r.trialId,
          r.reply,
        ]);
        op.changed = true;
        op.resultRevision = r.draftRevision;
        return r;
      }),
    listTrialsByBot: (t, b, a, tx) =>
      scope.read(tx, async (db) => {
        const current = await role(db, t, b);
        if (!current || (a !== undefined && a !== actorId)) return [];
        const { rows } = await db.client.query(
          `SELECT trial_id,operation_id,trial_namespace,isolation_mode,base_bot_revision,draft_revision,
        draft_sha256,run_id,request_id,input_length,reply,actual_execution_channel,actual_model_version,usage_json,
        formal_message_count_impact,external_dispatch_count,real_model_calls,created_at FROM wb30_bot_trials
        JOIN wb30_role_trial_replies USING(tenant_id,trial_id) WHERE tenant_id=$1 AND bot_id=$2 AND actor_id=$3
        AND space_kind=$4 AND space_project_id IS NOT DISTINCT FROM $5 ORDER BY created_at DESC`,
          [t, b, actorId, current.space.kind, projectOf(current.space)],
        );
        return rows.map((r): BotTrialRecord => ({
          tenantId: t,
          botId: b,
          space: current.space,
          actorId,
          trialId: r.trial_id,
          operationId: r.operation_id,
          trialNamespace: r.trial_namespace,
          isolation: r.isolation_mode,
          baseBotRevision: r.base_bot_revision,
          draftRevision: r.draft_revision,
          draftSha256: r.draft_sha256,
          runId: r.run_id,
          requestId: r.request_id,
          inputLength: r.input_length,
          reply: r.reply,
          actualExecutionChannel: r.actual_execution_channel,
          actualModelVersion: r.actual_model_version,
          usage: usage.parse(r.usage_json),
          formalMessageCountImpact: r.formal_message_count_impact,
          externalDispatchCount: r.external_dispatch_count,
          realModelCalls: r.real_model_calls,
          createdAt: timestamp.parse(r.created_at),
        }));
      }),
  } satisfies RoleStorePort;
}
