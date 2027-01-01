import type { Pool } from 'pg';
import { describe, it, expect } from 'vitest';
import {
  defaultSpaceGrantId,
  computeEffectiveIntersection,
  intersectToolAccessModes,
  normalizeToolAccessMode,
} from '../../packages/plane1-cockpit-runtime/src/wb30/access/policy.ts';
import {
  clock,
  cmd,
  id,
  identity,
  isolated,
  issuer,
  isTimeTravelNoPg,
  success,
  type Identity,
} from './wb30-pg18-fixture';
import { coldRead, immutable, provision, race, services } from './wb30-pg18-cross-domain.test';

const input = {
  actorRole: 'member',
  requiresWriteRole: true,
  subjectToolMode: 'allow',
  projectPolicyMode: 'allow',
  botToolMode: 'allow',
} as const;
it('[pure] access is closed on absent and unknown modes, confirm cannot become allow and deny absorbs', () => {
  expect(intersectToolAccessModes([])).toBe('deny');
  expect(normalizeToolAccessMode('write')).toBe('deny');
  expect(computeEffectiveIntersection({ ...input, subjectToolMode: 'confirm' }).effectiveMode).toBe('confirm');
  expect(
    computeEffectiveIntersection({ ...input, subjectToolMode: 'confirm', botCeilingMode: 'deny' }).effectiveMode,
  ).toBe('deny');
  expect(computeEffectiveIntersection({ ...input, actorRole: 'readonly' }).effectiveMode).toBe('deny');
});

async function enableConfirmation(pool: Pool, botId: string, grants = ['dispatch']) {
  await pool.query(`UPDATE wb30_subject_policies SET tool_modes='{"send":"confirm"}';
    UPDATE wb30_project_policies SET tool_modes='{"send":"allow"}'`);
  await pool.query(`UPDATE wb30_bot_access SET tools_json=$2,skills_json=$3,base_grant_ids_json=$4 WHERE bot_id=$1`, [
    botId,
    JSON.stringify([
      {
        toolId: 'send',
        label: 'Send',
        description: 'Send order',
        requiresWriteRole: true,
        grantId: 'dispatch',
        mode: 'confirm',
        ceilingMode: 'allow',
      },
    ]),
    JSON.stringify([
      { skillId: 'format', label: 'Format', description: 'Format order', enabled: false, editable: true },
    ]),
    JSON.stringify(grants),
  ]);
}

function confirm(p: Identity, botId: string, permissionRevision = 'perm-1') {
  return {
    actionId: id(),
    confirmationId: id(),
    actorId: p.actor.actorId,
    botId,
    toolId: 'send',
    space: p.space,
    confirmed: true as const,
    permissionRevision,
    confirmedAt: clock.nowIso(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
}
function edit(p: Identity, botId: string, expectedPermissionRevision: string, enabled: boolean) {
  return {
    ...cmd(p, expectedPermissionRevision),
    botId,
    expectedPermissionRevision,
    skillChanges: [{ skillId: 'format', enabled }],
    toolChanges: [],
  };
}
describe.skipIf(isTimeTravelNoPg)('live PG18 four-layer access', () => {
  it('EVAL-21 tests 27 combinations, defaults, ceilings, bot eligibility and NULL vs empty grants on PostgreSQL', () =>
    isolated(async (pool) => {
      const p = identity(),
        b = await provision(pool, p),
        { actor, space } = p,
        t = actor.tenantId;
      const tools = async (mode: string, ceilingMode = 'allow') => {
        await pool.query(
          `UPDATE wb30_bot_access SET tools_json=$2,base_grant_ids_json='["dispatch"]' WHERE bot_id=$1`,
          [
            b,
            JSON.stringify([
              {
                toolId: 'send',
                label: 'Send',
                description: 'Send order',
                requiresWriteRole: true,
                grantId: 'dispatch',
                mode,
                ceilingMode,
              },
            ]),
          ],
        );
      };
      const modes = ['deny', 'confirm', 'allow'];
      const s = await services(pool, p, id());
      const evaluate = () => s.permissions.evaluateEffectiveToolAccess({ actor, space, operationId: id() }, b, 'send');
      let count = 0;
      for (const subject of modes)
        for (const project of modes)
          for (const bot of modes) {
            await pool.query('UPDATE wb30_subject_policies SET tool_modes=$1', [{ send: subject }]);
            await pool.query('UPDATE wb30_project_policies SET tool_modes=$1', [{ send: project }]);
            await tools(bot);
            const expected = [subject, project, bot].includes('deny')
              ? 'deny'
              : [subject, project, bot].includes('confirm')
                ? 'confirm'
                : 'allow';
            const result = await evaluate();
            expect(result.ok ? result.data.effectiveMode : result.error.details?.effectiveMode).toBe(expected);
            expect(result.httpStatus).toBe(expected === 'allow' ? 200 : 403);
            count++;
          }
      expect(count).toBe(27);
      for (const mode of ['deny', 'confirm']) {
        await tools('allow', mode);
        expect(await evaluate()).toMatchObject({ httpStatus: 403, error: { details: { effectiveMode: mode } } });
      }
      await tools('allow');
      await pool.query(
        `INSERT INTO wb30_subject_policies(tenant_id,actor_id,space_key,tool_modes,grant_ids,policy_epoch)
      VALUES($1,$2,NULL,'{"send":"deny"}',NULL,$3)`,
        [t, actor.actorId, actor.policyEpoch],
      );
      expect(await evaluate()).toMatchObject({ httpStatus: 403 });
      await pool.query(`UPDATE wb30_subject_policies SET tool_modes='{"send":"allow"}' WHERE space_key IS NULL`);
      expect((await s.access.getSubjectPolicy(t, actor.actorId, space))?.grantIds).toBeNull();
      expect(success(await evaluate()).effectiveGrantIds).toEqual(['dispatch']);
      await pool.query(`UPDATE wb30_subject_policies SET grant_ids='{}' WHERE space_key IS NOT NULL`);
      expect((await s.access.getSubjectPolicy(t, actor.actorId, space))?.grantIds).toEqual([]);
      expect(await evaluate()).toMatchObject({ httpStatus: 403 });
      await pool.query(
        `UPDATE wb30_subject_policies SET grant_ids=NULL; UPDATE wb30_project_policies SET grant_ids='{}'`,
      );
      expect((await s.access.getProjectPolicy(t, space))?.grantIds).toEqual([]);
      expect(await evaluate()).toMatchObject({ httpStatus: 403 });
      await pool.query(`UPDATE wb30_project_policies SET grant_ids=NULL,allowed_bot_ids='{}'`);
      expect(await evaluate()).toMatchObject({ httpStatus: 403 });
      for (const value of [{}, { send: 'unknown' }]) {
        await pool.query('UPDATE wb30_project_policies SET allowed_bot_ids=NULL,tool_modes=$1', [value]);
        expect(await evaluate()).toMatchObject({ httpStatus: 403 });
      }
      expect((await s.access.listAudits(t, { botId: b, outcome: 'denied' })).length).toBeGreaterThanOrEqual(34);
    }));

  it('EVAL-21 secondary-only project members can confirm and patch without access to the home or personal space', () =>
    isolated(async (pool) => {
      const root = issuer(),
        owner = identity(root),
        p = identity({ ...root, projectId: id() }, 'member'),
        { actor, space } = p,
        t = actor.tenantId,
        botId = await provision(pool, owner),
        second = { ...owner, space, projectId: p.projectId },
        personal = { kind: 'personal' as const };
      await provision(pool, p);
      await provision(pool, { ...p, space: personal });
      await provision(pool, second);
      await pool.query('UPDATE users SET allowed_project_ids=$2 WHERE id=$1', [
        owner.actor.actorId,
        JSON.stringify([owner.projectId, p.projectId]),
      ]);
      const locations = [owner.space, space];
      await enableConfirmation(pool, botId, ['dispatch', ...locations.map(defaultSpaceGrantId)]);
      const write = async (who: Identity) => (await services(pool, who, id())).permissions;
      const attached = await (
        await write(owner)
      ).patchBotAccess(owner.actor, { ...edit(owner, botId, 'perm-1', true), locationSpaces: locations });
      expect(success(attached)).toMatchObject({ permissionRevision: 'perm-v2' });
      const read = await services(pool, p);
      expect((await read.access.getBotAccess(t, botId))?.baseGrantIds).toEqual([
        'dispatch',
        defaultSpaceGrantId(space),
      ]);
      expect(success(await read.permissions.getBotAccess(actor, { botId, space }))).toMatchObject({
        locations: [space],
      });
      expect(await read.permissions.getBotAccess(actor, { botId, space: owner.space })).toMatchObject({
        httpStatus: 403,
      });
      expect(await read.permissions.getBotAccess(actor, { botId, space: personal })).toMatchObject({ httpStatus: 404 });
      expect(
        success(
          await (
            await write(p)
          ).evaluateEffectiveToolAccess(
            { actor, space, operationId: id() },
            botId,
            'send',
            confirm(p, botId, 'perm-v2'),
          ),
        ),
      ).toMatchObject({ confirmationConsumed: true });
      const patch = { ...edit(p, botId, 'perm-v2', false), locationSpaces: [space] };
      expect(success(await (await write(p)).patchBotAccess(actor, patch))).toMatchObject({
        permissionRevision: 'perm-v3',
      });
      const rows = await pool.query('SELECT locations_json FROM wb30_bot_access WHERE bot_id=$1', [botId]);
      expect(rows.rows[0].locations_json).toEqual(locations);
      expect(await read.access.listAudits(t, { botId })).toHaveLength(1);
      expect(
        await (await write(p)).patchBotAccess(actor, { ...edit(p, botId, 'perm-v3', true), space: owner.space }),
      ).toMatchObject({ httpStatus: 403 });
      expect(
        await (
          await write(p)
        ).evaluateEffectiveToolAccess(
          { actor, space: personal, operationId: id() },
          botId,
          'send',
          confirm({ ...p, space: personal }, botId, 'perm-v3'),
        ),
      ).toMatchObject({ ok: false });
      await pool.query("UPDATE users SET allowed_project_ids='[]' WHERE id=$1", [actor.actorId]);
      expect(await read.access.getBotAccess(t, botId)).toBeNull();
      expect(await read.access.listAudits(t, { botId })).toEqual([]);
    }));

  it('EVAL-21 a project assignment does not give a member access to the personal origin', () =>
    isolated(async (pool) => {
      const root = issuer(),
        owner = identity(root),
        p = identity(root, 'member'),
        { actor, space } = p,
        personal = { kind: 'personal' as const },
        botId = await provision(pool, { ...owner, space: personal });
      await provision(pool, p);
      await provision(pool, { ...p, space: personal });
      await enableConfirmation(pool, botId);
      await pool.query('UPDATE wb30_bot_access SET locations_json=$2 WHERE bot_id=$1', [
        botId,
        JSON.stringify([personal, space]),
      ]);
      const s = await services(pool, p, id());
      expect(success(await s.permissions.getBotAccess(actor, { botId })).locations).toEqual([space]);
      expect(await s.permissions.getBotAccess(actor, { botId, space: personal })).toMatchObject({ httpStatus: 404 });
      success(
        await s.permissions.evaluateEffectiveToolAccess(
          { actor, space, operationId: id() },
          botId,
          'send',
          confirm(p, botId),
        ),
      );
      const write = await services(pool, p, id());
      success(await write.permissions.patchBotAccess(actor, edit(p, botId, 'perm-1', true)));
      expect((await pool.query('SELECT locations_json FROM wb30_bot_access WHERE bot_id=$1', [botId])).rows).toEqual([
        { locations_json: [personal, space] },
      ]);
    }));

  it('EVAL-21 a fresh confirmation cannot reuse an action or outrun a concurrent revision change', () =>
    isolated(async (pool) => {
      const p = identity(),
        { actor, space } = p,
        botId = await provision(pool, p);
      await enableConfirmation(pool, botId);
      const attempt = async (input: ReturnType<typeof confirm>, operationId: string) => {
        const s = await services(pool, p, id());
        return s.permissions.evaluateEffectiveToolAccess(
          { actor, space, operationId, targetResourceId: id() },
          botId,
          'send',
          input,
        );
      };
      const winner = confirm(p, botId);
      success(await attempt(winner, id()));
      const refusal = async (input: ReturnType<typeof confirm>, concurrent?: () => Promise<void>) => {
        const operationId = id();
        // Stop after the frozen service's initial projection, before the locked policy read.
        const blocker = await pool.connect();
        let decision: ReturnType<typeof attempt>;
        try {
          await blocker.query('BEGIN');
          const {
            rows: [{ pid }],
          } = await blocker.query('SELECT pg_backend_pid() AS pid,pg_advisory_xact_lock(hashtextextended($1,0))', [
            JSON.stringify(['operation', actor.tenantId, actor.actorId, input.actionId]),
          ]);
          decision = attempt(input, operationId);
          if (concurrent) {
            await expect
              .poll(
                async () =>
                  (await pool.query('SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]))
                    .rowCount,
                { timeout: 5000 },
              )
              .toBe(1);
            await concurrent();
          }
        } finally {
          await blocker.query('ROLLBACK');
          blocker.release();
        }
        const result = await decision;
        expect(result).toMatchObject({
          httpStatus: 403,
          error: {
            code: 'FORBIDDEN',
            details: { confirmationRefused: true, denialAuditId: expect.any(String), deniedHttpStatus: 403 },
          },
        });
        if (result.ok) throw new Error('Expected a refusal');
        expect(result.error.details?.confirmationAlreadyConsumed).toBeUndefined();
        const denied = await pool.query(
          `SELECT a.audit_id FROM wb30_audit a JOIN wb30_bot_access_audit b USING(tenant_id,audit_id,operation_id)
          WHERE a.operation_id=$1 AND a.outcome='denied' AND b.http_status=403 AND b.event_kind='tool_access_denied'`,
          [operationId],
        );
        expect(denied.rows).toEqual([{ audit_id: result.error.details?.denialAuditId }]);
      };
      await refusal({ ...confirm(p, botId), actionId: winner.actionId });
      const raced = confirm(p, botId);
      await refusal(raced, async () => {
        const s = await services(pool, p, id());
        success(await s.permissions.patchBotAccess(actor, edit(p, botId, 'perm-1', true)));
      });
      await refusal(confirm(p, botId, 'perm-v2'), async () => {
        await pool.query(`UPDATE wb30_subject_policies SET tool_modes='{"send":"deny"}'`);
      });
      expect(
        (await pool.query(`SELECT outcome,error_code FROM wb30_audit WHERE operation_id=$1`, [raced.actionId])).rows,
      ).toEqual([{ outcome: 'rejected', error_code: 'FORBIDDEN' }]);
      expect((await pool.query('SELECT confirmation_id FROM wb30_bot_access_confirmations')).rows).toEqual([
        { confirmation_id: winner.confirmationId },
      ]);
    }));

  it('EVAL-21 keyless access reads work but audited evaluations require write scope and never claim a phantom audit', () =>
    isolated(async (pool) => {
      const p = identity(),
        { actor, space } = p,
        botId = await provision(pool, p),
        s = await services(pool, p);
      await enableConfirmation(pool, botId);
      success(await s.permissions.getBotAccess(actor, { botId, space }));
      for (const conf of [undefined, confirm(p, botId)]) {
        const denied = await s.permissions.evaluateEffectiveToolAccess(
          { actor, space, operationId: id() },
          botId,
          'send',
          conf,
        );
        expect(denied).toMatchObject({
          httpStatus: 403,
          error: { code: 'FORBIDDEN', details: { writeScopeRequired: true, auditRecorded: false } },
        });
        if (!denied.ok) expect(denied.error.details?.denialAuditId).toBeUndefined();
      }
      for (const table of ['wb30_audit', 'wb30_bot_access_audit', 'wb30_bot_access_confirmations'])
        expect((await pool.query('SELECT FROM ' + table)).rowCount).toBe(0);
    }));

  it('EVAL-21 failure of either denial audit aborts both writes and reaches the caller', () =>
    isolated(async (pool) => {
      const p = identity(),
        { actor, space } = p,
        botId = await provision(pool, p);
      await enableConfirmation(pool, botId);
      await pool.query(`CREATE FUNCTION reject_denial() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'audit unavailable' USING ERRCODE = '23514'; END $$`);
      for (const table of ['wb30_bot_access_audit', 'wb30_audit']) {
        await pool.query(
          'CREATE TRIGGER reject BEFORE INSERT ON ' + table + ' FOR EACH ROW EXECUTE FUNCTION reject_denial()',
        );
        const s = await services(pool, p, id());
        await expect(
          s.permissions.evaluateEffectiveToolAccess({ actor, space, operationId: id() }, botId, 'send'),
        ).rejects.toMatchObject({ name: 'PgUnavailable', sqlState: '23514' });
        await pool.query('DROP TRIGGER reject ON ' + table);
        expect((await pool.query('SELECT FROM wb30_audit')).rowCount).toBe(0);
        expect((await pool.query('SELECT FROM wb30_bot_access_audit')).rowCount).toBe(0);
      }
    }));

  it('EVAL-21 project member patch cannot expand grants, one confirmation wins, reuses are audited with no target content', () =>
    isolated(async (pool, schema) => {
      const root = issuer(),
        owner = identity(root),
        p = identity(root, 'member'),
        b = await provision(pool, owner),
        { actor, space } = p;
      await provision(pool, p);
      await enableConfirmation(pool, b);
      const patch = { ...edit(p, b, 'perm-1', true), locationSpaces: [space] };
      const [forbidden] = await race(schema, p, { action: 'patchBotAccess', input: patch });
      expect(forbidden).toMatchObject({ httpStatus: 403, error: { code: 'FORBIDDEN' } });
      const grants = ['dispatch', defaultSpaceGrantId(space)];
      await pool.query('UPDATE wb30_bot_access SET base_grant_ids_json=$2 WHERE bot_id=$1', [
        b,
        JSON.stringify(grants),
      ]);
      const [result] = await race(schema, p, { action: 'patchBotAccess', input: { ...patch, operationId: id() } });
      expect(success(result!)).toMatchObject({
        permissionRevision: 'perm-v2',
        addedGrantIds: [],
        effectiveGrantIds: grants,
      });
      const target = id(),
        confirmation = { ...confirm(p, b, 'perm-v2'), targetFingerprint: target };
      const service = await services(pool, p, id());
      for (const changes of [
        { targetFingerprint: id() },
        { expiresAt: new Date(Date.now() - 1000).toISOString() },
        { permissionRevision: 'perm-1' },
        { actorId: id() },
        { toolId: id() },
        { botId: id() },
      ]) {
        expect(
          await service.permissions.evaluateEffectiveToolAccess(
            { actor, space, operationId: id(), targetResourceId: target },
            b,
            'send',
            { ...confirmation, ...changes },
          ),
        ).toMatchObject({ httpStatus: 403 });
      }
      expect((await pool.query('SELECT FROM wb30_bot_access_confirmations')).rowCount).toBe(0);
      const results = await race(
        schema,
        p,
        { action: 'confirm', input: confirmation, target },
        { action: 'confirm', input: { ...confirmation, actionId: id() }, target },
      );
      expect(results.map((r) => r.httpStatus).sort()).toEqual([200, 403]);
      expect(results.find((r) => !r.ok)).toMatchObject({
        error: { code: 'FORBIDDEN', details: { confirmationAlreadyConsumed: true } },
      });
      expect((await pool.query('SELECT confirmation_id FROM wb30_bot_access_confirmations')).rows).toEqual([
        { confirmation_id: confirmation.confirmationId },
      ]);
      const winner = (await pool.query(`SELECT action_id FROM wb30_bot_access_confirmations`)).rows[0];
      expect(
        await service.access.tryConsumeConfirmation({
          ...confirmation,
          tenantId: actor.tenantId,
          consumedAt: clock.nowIso(),
        }),
      ).toMatchObject({
        consumed: false,
        existing: { actionId: winner.action_id },
      });
      const audits = await service.access.listAudits(actor.tenantId, { botId: b, eventKind: 'tool_access_denied' });
      expect(audits).toHaveLength(7);
      expect(JSON.stringify(audits)).not.toContain(target);
      const general = await service.auditStore.listByTenant(actor.tenantId, { actorId: actor.actorId });
      expect(general.filter((r) => r.outcome === 'denied')).toHaveLength(7);
      expect(JSON.stringify(general)).not.toContain(target);
      expect(await coldRead(schema, p, b)).toMatchObject({
        bot: { permissionRevision: 'perm-v2' },
        access: { baseGrantIds: grants, permissionRevision: 'perm-v2', skills: [{ enabled: true }] },
      });
      await immutable(pool, 'wb30_bot_access_audit');
    }));
});
