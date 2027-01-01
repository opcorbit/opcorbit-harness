import { describe, it, expect } from 'vitest';
import {
  defaultSpaceGrantId,
  computeEffectiveIntersection,
  intersectToolAccessModes,
  normalizeToolAccessMode,
} from '../../packages/plane1-cockpit-runtime/src/wb30/access/policy.ts';
import { clock, cmd, id, identity, isolated, issuer, isTimeTravelNoPg, success } from './wb30-pg18-fixture';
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

  it('EVAL-21 project member patch cannot expand grants, one confirmation wins, reuses are audited with no target content', () =>
    isolated(async (pool, schema) => {
      const root = issuer(),
        owner = identity(root),
        p = identity(root, 'member'),
        b = await provision(pool, owner),
        { actor, space } = p;
      await provision(pool, p);
      await pool.query(`UPDATE wb30_subject_policies SET tool_modes='{"send":"confirm"}';
      UPDATE wb30_project_policies SET tool_modes='{"send":"allow"}'`);
      await pool.query(
        `UPDATE wb30_bot_access SET tools_json=$2,skills_json=$3,base_grant_ids_json='["dispatch"]' WHERE bot_id=$1`,
        [
          b,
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
        ],
      );
      const patch = {
        ...cmd(p, 'perm-1'),
        botId: b,
        expectedPermissionRevision: 'perm-1',
        skillChanges: [{ skillId: 'format', enabled: true }],
        toolChanges: [],
        locationSpaces: [space],
      };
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
        confirmation = {
          actionId: id(),
          confirmationId: id(),
          actorId: actor.actorId,
          botId: b,
          toolId: 'send',
          space,
          confirmed: true as const,
          permissionRevision: 'perm-v2',
          targetFingerprint: target,
          confirmedAt: clock.nowIso(),
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        };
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
