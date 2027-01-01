import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { wb30Err, wb30Ok, type Wb30Space, type Wb30ToolAccessMode } from '../core/contracts.ts';
import { isValidWb30Identifier } from '../core/schema.ts';
import {
  createAccessService,
  type AccessEvaluationCallContext,
  type AccessService,
  type AccessServicePorts,
} from '../access/service.ts';
import { sanitizeWb30AuditMetadata } from '../core/idempotency.ts';
import {
  defaultSpaceGrantId,
  computeEffectiveGrantIds,
  computeEffectiveIntersection,
  intersectToolAccessModes,
  normalizeToolAccessMode,
  sameWb30Space,
  wb30SpaceKey,
} from '../access/policy.ts';
import type {
  AccessStorePort,
  BotAccessRecord,
  ConsumedConfirmationRecord,
  ProjectPolicyRecord,
  StoredAccessAuditEntry,
  SubjectPolicyRecord,
} from '../access/store.ts';
import { command, hashedId, type Infrastructure } from './operations.ts';
import { change, lockBot, visibleSpaces } from './directory.ts';
import {
  answer,
  epochFromSql,
  identifier,
  invariant,
  jsonObject,
  projectOf,
  requireOk,
  spaceFrom,
  spaceSchema,
  timestamp,
  type Db,
  type PgScope,
  type Tx,
} from './transaction.ts';

const mode = z.unknown().transform(normalizeToolAccessMode);
const tools = z.array(
  z.object({
    toolId: identifier,
    label: z.string(),
    description: z.string(),
    mode,
    ceilingMode: mode,
    requiresWriteRole: z.boolean(),
    grantId: z.string().min(1),
  }),
);
const skills = z.array(
  z.object({
    skillId: identifier,
    label: z.string(),
    description: z.string(),
    enabled: z.boolean(),
    editable: z.boolean(),
  }),
);
const modes = z.record(z.string(), mode);

async function subject(db: Db, space: Wb30Space): Promise<SubjectPolicyRecord | null> {
  const { actor } = db.scope,
    { tenantId, actorId } = actor;
  if (!(await db.scope.authority.authorize(actor, space)).ok) return null;
  const key = wb30SpaceKey(space);
  const { rows } = await db.client.query(
    `SELECT space_key,tool_modes,grant_ids,policy_epoch FROM wb30_subject_policies
    WHERE tenant_id=$1 AND actor_id=$2 AND (space_key IS NULL OR space_key=$3) ORDER BY space_key NULLS FIRST`,
    [tenantId, actorId, key],
  );
  const merged = new Map<string, Wb30ToolAccessMode>();
  let grants: string[] | null = null;
  for (const row of rows) {
    if (epochFromSql(row.policy_epoch, 0) !== actor.policyEpoch) return null;
    for (const [tool, value] of Object.entries(modes.parse(row.tool_modes)))
      merged.set(tool, merged.has(tool) ? intersectToolAccessModes([merged.get(tool), value]) : value);
    const next = z.array(z.string()).nullable().parse(row.grant_ids);
    if (next !== null) grants = grants === null ? next : grants.filter((g) => next.includes(g));
  }
  return rows.length
    ? { tenantId, actorId, spaceKey: rows.at(-1).space_key, toolModes: Object.fromEntries(merged), grantIds: grants }
    : null;
}

async function project(db: Db, space: Wb30Space): Promise<ProjectPolicyRecord | null> {
  const { actor } = db.scope,
    spaceKey = wb30SpaceKey(space);
  if (!(await db.scope.authority.authorize(actor, space)).ok) return null;
  const {
    rows: [r],
  } = await db.client.query(
    `SELECT tool_modes,allowed_bot_ids,grant_ids,policy_epoch FROM wb30_project_policies
    WHERE tenant_id=$1 AND space_key=$2`,
    [actor.tenantId, spaceKey],
  );
  if (!r || epochFromSql(r.policy_epoch, 0) !== actor.policyEpoch) return null;
  return {
    tenantId: actor.tenantId,
    space,
    spaceKey,
    toolModes: modes.parse(r.tool_modes),
    allowedBotIds: r.allowed_bot_ids,
    grantIds: r.grant_ids,
  };
}

async function access(
  db: Db,
  b: string,
  lock = false,
  target?: Wb30Space,
): Promise<{ bot: BotAccessRecord; hidden: Wb30Space[] } | null> {
  const { scope } = db,
    { tenantId, actorId } = scope.actor;
  const {
    rows: [r],
  } = await db.client.query(
    `SELECT d.space_kind,d.space_project_id,a.owner_actor_id,a.permission_version,
    a.permission_revision,a.policy_epoch,a.skills_json,a.tools_json,a.locations_json,a.base_grant_ids_json,a.copied_from_bot_id,
    a.updated_by_actor_id,a.created_at,a.updated_at FROM wb30_bot_access a JOIN wb30_bots d USING(tenant_id,bot_id,owner_actor_id)
    WHERE a.tenant_id=$1 AND a.bot_id=$2 AND a.policy_epoch=$3::bigint AND d.policy_epoch=a.policy_epoch ${lock ? 'FOR UPDATE OF a' : ''}`,
    [tenantId, b, String(scope.actor.policyEpoch)],
  );
  if (!r) return null;
  const all = z.array(spaceSchema).parse(r.locations_json);
  const locations = await visibleSpaces(scope, r.owner_actor_id, all);
  const readback = db.pending?.type === 'wb30_access' && db.pending.changed && db.pending.resource === b;
  // An unassigned structure-only copy can be configured by its owner. A patch may also detach its last location.
  if (!readback) {
    if (!all.length) {
      if (r.owner_actor_id !== actorId || !(await scope.visible(target ?? spaceFrom(r), actorId))) return null;
    } else if (!locations.length || (target && !locations.some((s) => sameWb30Space(s, target)))) return null;
  }
  const hidden = all.filter((s) => !locations.includes(s));
  const hiddenGrants = new Set(hidden.map(defaultSpaceGrantId));
  return {
    hidden,
    bot: {
      tenantId,
      botId: b,
      ownerActorId: r.owner_actor_id,
      permissionVersion: r.permission_version,
      permissionRevision: r.permission_revision,
      policyEpoch: epochFromSql(r.policy_epoch, 0),
      skills: skills.parse(r.skills_json),
      tools: tools.parse(r.tools_json),
      locations,
      baseGrantIds: z
        .array(z.string())
        .parse(r.base_grant_ids_json)
        .filter((id) => !hiddenGrants.has(id)),
      copiedFromBotId: r.copied_from_bot_id,
      updatedByActorId: r.updated_by_actor_id,
      createdAt: timestamp.parse(r.created_at),
      updatedAt: timestamp.parse(r.updated_at),
    },
  };
}

async function projection(db: Db, bot: BotAccessRecord, space: Wb30Space) {
  const s = await subject(db, space),
    p = await project(db, space);
  const located =
    bot.locations.some((loc) => sameWb30Space(loc, space)) &&
    (space.kind === 'project' || bot.ownerActorId === db.scope.actor.actorId);
  const allowed = located && s && p && (p.allowedBotIds === null || p.allowedBotIds.includes(bot.botId));
  const effectiveTools = bot.tools.map((tool) => ({
    ...tool,
    effectiveMode: computeEffectiveIntersection({
      actorRole: db.scope.actor.role,
      requiresWriteRole: tool.requiresWriteRole,
      subjectToolMode: s?.toolModes[tool.toolId],
      projectPolicyMode: allowed ? p.toolModes[tool.toolId] : null,
      botToolMode: tool.mode,
      botCeilingMode: tool.ceilingMode,
    }).effectiveMode,
  }));
  return {
    effectiveTools,
    grants: computeEffectiveGrantIds({
      baseGrantIds: bot.baseGrantIds,
      authorizedLocations: allowed ? [space] : [],
      effectiveTools,
      subjectGrantIds: s?.grantIds,
      projectGrantIds: p?.grantIds,
    }),
  };
}

async function used(db: Db, id: string): Promise<ConsumedConfirmationRecord | null> {
  const { tenantId, actorId } = db.scope.actor;
  const {
    rows: [r],
  } = await db.client.query(
    `SELECT action_id,bot_id,tool_id,space_kind,space_project_id,permission_revision,consumed_at
    FROM wb30_bot_access_confirmations WHERE tenant_id=$1 AND actor_id=$2 AND confirmation_id=$3`,
    [tenantId, actorId, id],
  );
  if (!r || !(await db.scope.visible(spaceFrom(r), actorId))) return null;
  return {
    tenantId,
    actorId,
    confirmationId: id,
    actionId: r.action_id,
    botId: r.bot_id,
    toolId: r.tool_id,
    space: spaceFrom(r),
    permissionRevision: r.permission_revision,
    consumedAt: timestamp.parse(r.consumed_at),
  };
}

async function consume(db: Db, r: ConsumedConfirmationRecord) {
  const { tenantId: t, actorId: a, confirmationId: id, space } = r;
  const op = db.pending;
  if (op && !sameWb30Space(op.space, space)) return wb30Err('FORBIDDEN', 'Confirmation space mismatch.');
  if (op?.type === 'wb30_confirmation') await db.entity(op.type, id, hashedId('cfm', a, id));
  const allowed = await db.checkPolicy(space, true);
  if (!allowed.ok) return allowed;
  await db.lock('confirmation', [a, id]);
  const bot = (await lockBot(db, r.botId, 'access')) ? (await access(db, r.botId, true, space))?.bot : null;
  if (!bot || bot.permissionRevision !== r.permissionRevision) return wb30Err('FORBIDDEN', 'Permission changed.');
  const { effectiveTools, grants } = await projection(db, bot, space);
  const tool = effectiveTools.find((item) => item.toolId === r.toolId);
  if (!tool || tool.effectiveMode !== 'confirm' || !grants.includes(tool.grantId))
    return wb30Err('FORBIDDEN', 'Confirmation unavailable.');
  const result = await db.client.query(
    `INSERT INTO wb30_bot_access_confirmations(tenant_id,actor_id,confirmation_id,
    action_id,bot_id,tool_id,space_kind,space_project_id,permission_revision,consumed_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT ON CONSTRAINT wb30_bot_access_confirmations_pkey DO NOTHING RETURNING confirmation_id`,
    [t, a, id, r.actionId, r.botId, r.toolId, space.kind, projectOf(space), r.permissionRevision, r.consumedAt],
  );
  if (!result.rowCount) return wb30Err('FORBIDDEN', 'Confirmation already consumed.');
  if (op?.type === 'wb30_confirmation') {
    op.changed = true;
    op.resultRevision = r.permissionRevision;
  }
  return wb30Ok({ revision: r.permissionRevision });
}

function accessStore(scope: PgScope, ports: Infrastructure): AccessStorePort {
  const { tenantId, actorId } = scope.actor;
  return {
    getBotAccess: (t, b, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId) return null;
        const op = db.pending;
        if (op?.type === 'wb30_access') {
          await db.entity(op.type, b);
          if (!(await db.checkPolicy(op.space, true)).ok || !(await lockBot(db, b, 'access'))) return null;
        }
        const patch = op?.type === 'wb30_access';
        return (await access(db, b, patch, patch ? op.space : undefined))?.bot ?? null;
      }),
    getSubjectPolicy: (t, a, s, tx) =>
      scope.read(tx, async (db) => (t === tenantId && a === actorId ? subject(db, s) : null)),
    getProjectPolicy: (t, s, tx) => scope.read(tx, async (db) => (t === tenantId ? project(db, s) : null)),
    saveBotAccess: (r, tx) =>
      change(scope, tx, async (db) => {
        const op = db.pending;
        invariant(
          r.tenantId === tenantId && r.updatedByActorId === actorId && r.policyEpoch === scope.actor.policyEpoch,
        );
        if (!op && r.copiedFromBotId) {
          invariant(
            r.ownerActorId === actorId &&
              r.permissionVersion === 1 &&
              !r.locations.length &&
              !r.baseGrantIds.length &&
              r.skills.every((s) => !s.enabled) &&
              r.tools.every((tool) => tool.mode === 'deny' && tool.ceilingMode === 'deny'),
          );
          invariant((await access(db, r.copiedFromBotId)) && (await lockBot(db, r.botId, 'access')));
          invariant(
            (
              await db.client.query(
                `INSERT INTO wb30_bot_access(tenant_id,bot_id,owner_actor_id,permission_revision,policy_epoch,
          skills_json,tools_json,copied_from_bot_id,updated_by_actor_id,created_at,updated_at)
          SELECT tenant_id,bot_id,owner_actor_id,$4,policy_epoch,$5,$6,$7,$3,$8,$8 FROM wb30_bots
          WHERE tenant_id=$1 AND bot_id=$2 AND owner_actor_id=$3 AND copied_from_bot_id=$7`,
                [
                  tenantId,
                  r.botId,
                  actorId,
                  r.permissionRevision,
                  JSON.stringify(r.skills),
                  JSON.stringify(r.tools),
                  r.copiedFromBotId,
                  r.createdAt,
                ],
              )
            ).rowCount === 1,
          );
          return r;
        }
        invariant(op?.type === 'wb30_access' && op.resource === r.botId);
        const prior = await access(db, r.botId, true, op.space);
        if (!prior) return requireOk(wb30Err('FORBIDDEN', 'Access changed.'));
        const { bot: previous, hidden } = prior;
        invariant(
          previous.ownerActorId === r.ownerActorId &&
            isDeepStrictEqual(previous.baseGrantIds, r.baseGrantIds) &&
            previous.permissionVersion + 1 === r.permissionVersion,
        );
        if ((await visibleSpaces(scope, r.ownerActorId, r.locations)).length !== r.locations.length)
          return requireOk(wb30Err('FORBIDDEN', 'Location unavailable.'));
        const { grants } = await projection(db, r, op.space);
        invariant(
          (
            await db.client.query(
              `UPDATE wb30_bot_access SET permission_version=permission_version+1,permission_revision=$4,
        skills_json=$5,tools_json=$6,locations_json=$7,effective_grant_ids_json=$8,updated_by_actor_id=$9,updated_at=$10
        WHERE tenant_id=$1 AND bot_id=$2 AND permission_revision=$3 AND owner_actor_id=$11`,
              [
                tenantId,
                r.botId,
                previous.permissionRevision,
                r.permissionRevision,
                JSON.stringify(r.skills),
                JSON.stringify(r.tools),
                JSON.stringify([...hidden, ...r.locations]),
                JSON.stringify(grants),
                actorId,
                r.updatedAt,
                r.ownerActorId,
              ],
            )
          ).rowCount === 1,
        );
        invariant(
          (
            await db.client.query(
              `UPDATE wb30_bots SET permission_revision=$3,updated_at=$4 WHERE tenant_id=$1 AND bot_id=$2
        AND owner_actor_id=$5`,
              [tenantId, r.botId, r.permissionRevision, r.updatedAt, previous.ownerActorId],
            )
          ).rowCount === 1,
        );
        op.changed = true;
        op.version = r.permissionVersion;
        op.resultRevision = r.permissionRevision;
        return r;
      }),
    tryConsumeConfirmation: async (r, tx) => {
      scope.check(r.tenantId, r.actorId);
      const embedded = await scope.read(tx, async (db) => !!db.pending);
      const result = embedded
        ? await scope.write(tx, (db) => consume(db, r))
        : await command(
            scope,
            ports,
            {
              operationId: r.actionId,
              space: r.space,
              expectedPolicyEpoch: scope.actor.policyEpoch,
              expectedRevision: r.permissionRevision,
            },
            'wb30.access.tool.' + r.toolId,
            { botId: r.botId, confirmationId: r.confirmationId, toolId: r.toolId },
            r.confirmationId,
            (db) => consume(db, r),
          );
      if (result.ok && !result.replayed) return { consumed: true, record: r };
      const existing = await scope.read(tx, (db) => used(db, r.confirmationId));
      // Only a real, visible prior use satisfies the frozen port's duplicate branch.
      if (!existing)
        return requireOk(
          wb30Err('FORBIDDEN', 'Confirmation refused.', {
            details: { confirmationRefused: true, permissionRevision: r.permissionRevision },
          }),
        );
      return { consumed: false, existing };
    },
    appendAudit: (e, tx) =>
      change(scope, tx, async (db) => {
        invariant(e.tenantId === tenantId && e.actorId === actorId && e.actorRole === scope.actor.role);
        await db.lock('audit', [actorId, e.operationId]);
        const clean = (data: StoredAccessAuditEntry['before']) => {
          const safe = { ...sanitizeWb30AuditMetadata(data) };
          delete safe.targetResourceId;
          delete safe.reason;
          return safe;
        };
        await db.client.query(
          `INSERT INTO wb30_bot_access_audit(audit_id,tenant_id,bot_id,actor_id,actor_role,operation_id,event_kind,
        space_kind,space_project_id,tool_id,action_name,outcome,http_status,error_code,permission_revision,summary,before_json,after_json,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [
            e.auditId,
            tenantId,
            e.botId,
            actorId,
            e.actorRole,
            e.operationId,
            e.eventKind,
            e.space.kind,
            projectOf(e.space),
            e.toolId,
            e.actionName,
            e.outcome,
            e.httpStatus,
            e.errorCode,
            e.permissionRevision,
            e.summary,
            clean(e.before),
            clean(e.after),
            e.at,
          ],
        );
      }),
    listAudits: (t, f, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId) return [];
        const { rows } = await db.client.query(
          `SELECT a.audit_id,a.bot_id,a.actor_id,a.actor_role,a.operation_id,a.event_kind,
        a.space_kind,a.space_project_id,a.tool_id,a.action_name,a.outcome,a.http_status,a.error_code,a.permission_revision,
        a.summary,a.before_json,a.after_json,a.created_at,b.owner_actor_id,b.locations_json
        FROM wb30_bot_access_audit a JOIN wb30_bot_access b USING(tenant_id,bot_id) WHERE a.tenant_id=$1 AND ($2::text IS NULL OR a.bot_id=$2)
        AND ($3::text IS NULL OR a.actor_id=$3) AND ($4::text IS NULL OR a.event_kind=$4) AND ($5::text IS NULL OR a.outcome=$5)
        AND ($6::text IS NULL OR a.tool_id=$6) AND (a.space_kind='project' OR b.owner_actor_id=$7) ORDER BY a.created_at DESC`,
          [t, f?.botId, f?.actorId, f?.eventKind, f?.outcome, f?.toolId, actorId],
        );
        const result: StoredAccessAuditEntry[] = [];
        for (const r of rows) {
          const space = spaceFrom(r);
          if (
            (f?.space && !sameWb30Space(space, f.space)) ||
            !(await scope.visible(space, r.owner_actor_id)) ||
            (r.owner_actor_id !== actorId &&
              !z
                .array(spaceSchema)
                .parse(r.locations_json)
                .some((s) => sameWb30Space(s, space)))
          )
            continue;
          result.push({
            tenantId: t,
            space,
            auditId: r.audit_id,
            botId: r.bot_id,
            actorId: r.actor_id,
            actorRole: r.actor_role,
            operationId: r.operation_id,
            eventKind: r.event_kind,
            toolId: r.tool_id,
            actionName: r.action_name,
            outcome: r.outcome,
            httpStatus: r.http_status,
            errorCode: r.error_code,
            permissionRevision: r.permission_revision,
            summary: r.summary,
            before: jsonObject.parse(r.before_json),
            after: jsonObject.parse(r.after_json),
            at: timestamp.parse(r.created_at),
          });
        }
        return result;
      }),
  } satisfies AccessStorePort;
}

// A pre-insert refusal has no prior action to attribute to a duplicate. Keep
// the same audit pair and public 403 shape as a frozen-service confirmation denial.
async function recordRefusal(
  scope: PgScope,
  ports: Infrastructure,
  access: AccessStorePort,
  ctx: AccessEvaluationCallContext,
  botId: string,
  toolId: string,
  permissionRevision: string,
) {
  const { actor } = scope,
    { space } = ctx;
  const operationId = isValidWb30Identifier(ctx.operationId) ? ctx.operationId : hashedId('eval', randomUUID());
  const auditId = hashedId('aud_deny', randomUUID()),
    actionName = ctx.actionName ?? 'wb30.access.tool.' + toolId,
    now = scope.clock.nowIso();
  const denied = {
    auditId,
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    actorRole: actor.role,
    operationId,
    space,
    outcome: 'denied' as const,
    errorCode: 'FORBIDDEN' as const,
  };
  const details = {
    botId,
    toolId,
    actionName,
    permissionRevision,
    confirmationRefused: true,
    effectiveMode: 'confirm',
    deniedByLayers: ['confirmation'],
    deniedHttpStatus: 403,
    ...(space.kind === 'project' ? { deniedProjectId: space.projectId } : {}),
  };
  await scope.runInTransaction(async (tx) => {
    await ports.auditStore.append(
      {
        ...denied,
        deploymentId: actor.deploymentId,
        bootGeneration: actor.bootGeneration,
        policyEpoch: actor.policyEpoch,
        controlEpoch: actor.controlEpoch,
        action: actionName,
        resourceId: botId,
        revision: permissionRevision,
        metadata: { ...details, httpStatus: 403 },
        createdAt: now,
      },
      tx,
    );
    await access.appendAudit(
      {
        ...denied,
        botId,
        toolId,
        actionName,
        eventKind: 'tool_access_denied',
        httpStatus: 403,
        permissionRevision,
        summary: 'Confirmation refused.',
        before: { botId, toolId, actionName, permissionRevision, space: wb30SpaceKey(space) },
        after: {
          outcome: 'denied',
          httpStatus: 403,
          errorCode: 'FORBIDDEN',
          effectiveMode: 'confirm',
          deniedByLayers: ['confirmation'],
          sideEffects: 0,
        },
        at: now,
      },
      tx,
    );
  });
  return wb30Err('FORBIDDEN', 'Confirmation refused.', { details: { ...details, space, denialAuditId: auditId } });
}

export function accessPorts(scope: PgScope, ports: Infrastructure, authorize: AccessServicePorts['authorize']) {
  const access = accessStore(scope, ports);
  const deps = { ...ports, authorize, store: access };
  const permissions: AccessService = {
    ...createAccessService(deps),
    async evaluateEffectiveToolAccess(ctx, botId, toolId, confirmation) {
      // Even an evaluation without a confirmation can write two denial audits.
      if (scope.key === undefined)
        return wb30Err('FORBIDDEN', 'Tool evaluation requires sync:write and an idempotency key.', {
          details: { writeScopeRequired: true, auditRecorded: false },
        });
      if (!isDeepStrictEqual(ctx.actor, scope.actor)) return wb30Err('UNAUTHENTICATED', 'Session mismatch.');
      // The frozen service treats audit appends as best-effort. Stage this call's
      // records and persist them together outside its catch blocks before returning.
      const writes: ((tx: Tx) => Promise<void>)[] = [];
      const evaluate = createAccessService({
        ...deps,
        auditStore: {
          ...ports.auditStore,
          async append(e) {
            writes.push((tx) => ports.auditStore.append(e, tx));
          },
        },
        store: {
          ...access,
          async appendAudit(e) {
            writes.push((tx) => access.appendAudit(e, tx));
          },
        },
        transactionRunner: {
          async runInTransaction<T>(fn: (tx: Tx) => Promise<T>) {
            // The port can only return a win or a previous consumption. Commit
            // the command's rejected operation and audit before surfacing a refusal.
            const result = await scope.runInTransaction((tx) => answer(async () => wb30Ok(await fn(tx))));
            return requireOk(result);
          },
        },
      });
      const result = await answer(() => evaluate.evaluateEffectiveToolAccess(ctx, botId, toolId, confirmation));
      if (!result.ok && result.error.details?.confirmationRefused === true)
        return recordRefusal(
          scope,
          ports,
          access,
          ctx,
          botId,
          toolId,
          identifier.parse(result.error.details.permissionRevision),
        );
      if (writes.length)
        await scope.runInTransaction(async (tx) => {
          for (const write of writes) await write(tx);
        });
      return result;
    },
  };
  return { access, permissions };
}
