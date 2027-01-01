import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { executeIdempotentCommand } from '../../packages/plane1-cockpit-runtime/src/wb30/core/idempotency.ts';
import { canonicalBotName } from '../../packages/plane1-cockpit-runtime/src/wb30/directory/policy.ts';
import { parsePatchBotModelCmd } from '../../packages/plane1-cockpit-runtime/src/wb30/model/validation.ts';
import {
  cmd,
  digest,
  high,
  id,
  identity,
  isolated,
  issuer,
  isTimeTravelNoPg,
  seedUser,
  start,
  success,
  type Identity,
} from './wb30-pg18-fixture';
import { coldRead, provision, race, services } from './wb30-pg18-cross-domain.test';

function modelPatch(p: Identity, botId: string, defaultModelId: string, expectedModelRevision = 'modelrev-1') {
  return {
    ...cmd(p, expectedModelRevision),
    botId,
    expectedModelRevision,
    connectionId: botId,
    defaultModelId,
    budgetCents: 100,
    currency: 'USD',
    billingOwner: p.actor.actorId,
    unavailablePolicyId: 'fail_closed',
  };
}
const config = (name: string) => ({
  name,
  responsibility: 'Review orders',
  systemPrompt: 'Check each invoice',
  outputFormat: 'Table',
});
const draft = (instruction: string) => ({ instruction, roleLabel: 'Review' });
it('[pure] NFKC, invisible characters and whitespace collapse before comparing names, inconsistent model revisions fail', () => {
  expect(canonicalBotName(' Ａ\u200bB   c ')).toBe(canonicalBotName('ab c'));
  expect(
    parsePatchBotModelCmd({
      operationId: 'operation',
      space: { kind: 'personal' },
      expectedRevision: 'modelrev-2',
      expectedPolicyEpoch: 1,
      expectedModelRevision: 'modelrev-1',
      botId: 'review',
    }),
  ).toMatchObject({ ok: false, httpStatus: 400 });
});

describe.skipIf(isTimeTravelNoPg)('live PG18 directory and revisions', () => {
  it('EVAL-18 races canonical names, isolates owners and projects, consumes previews once and copies only structure', () =>
    isolated(async (pool, schema) => {
      const root = issuer(),
        p = identity(root),
        t = p.actor.tenantId,
        b = await provision(pool, p),
        templateId = id();
      await pool.query(
        `INSERT INTO wb30_bot_templates(tenant_id,template_id,template_revision,name)
      VALUES('*',$1,'tpl-1','Default'),($2,$1,'tpl-2','Local'),($3,$1,'tpl-3','Foreign')`,
        [templateId, t, id()],
      );
      const read = await services(pool, p);
      expect(await read.directory.listTemplates(t)).toMatchObject([{ name: 'Local' }]);
      expect(await read.directory.getTemplate(t, templateId)).toMatchObject({ templateRevision: 'tpl-2' });
      const create = (who: Identity, name: string) => ({ ...cmd(who), mode: 'blank' as const, config: config(name) });
      const names = await race(
        schema,
        p,
        ...['ＡＢ  c', 'ab c'].map((name) => ({ action: 'createBot' as const, input: create(p, name) })),
      );
      expect(names.map((x) => x.httpStatus).sort()).toEqual([201, 409]);
      expect(
        (await pool.query(`SELECT FROM wb30_bots WHERE tenant_id=$1 AND canonical_name='ab c'`, [t])).rowCount,
      ).toBe(1);
      const second = identity({ ...root, projectId: id() });
      for (const who of [
        second,
        { ...p, space: { kind: 'personal' } as const },
        { ...second, space: { kind: 'personal' } as const },
      ]) {
        await provision(pool, who);
        success(await (await services(pool, who, id())).dir.createBot(who.actor, create(who, 'ab c')));
      }
      const key = id(),
        input = {
          ...cmd(p),
          mode: 'description' as const,
          description: 'Review orders',
          draft: { name: 'Review' },
          requestOfflineConfigGeneration: true,
        };
      const preview = z
        .object({ previewId: z.string(), configGenerationRequestId: z.string() })
        .parse(success((await race(schema, p, { action: 'createBotPreview', input, key }))[0]!));
      const jobs = ['one', 'two'].map((name) => ({
        action: 'createBot' as const,
        input: { ...create(p, name), mode: 'description' as const, previewId: preview.previewId },
      }));
      const used = await race(schema, p, ...jobs);
      expect(used.map((r) => r.httpStatus).sort()).toEqual([201, 409]);
      expect((await pool.query('SELECT FROM wb30_bots WHERE source_preview_id=$1', [preview.previewId])).rowCount).toBe(
        1,
      );
      expect(await (await services(pool, p, key)).dir.createBotPreview(p.actor, input)).toMatchObject({
        ok: true,
        replayed: true,
      });
      const grant = id();
      await pool.query('UPDATE wb30_bot_access SET base_grant_ids_json=$2 WHERE bot_id=$1', [
        b,
        JSON.stringify([grant]),
      ]);
      const copy = success(
        (
          await race(schema, p, {
            action: 'copyBot',
            input: {
              ...cmd(p, 'botrev-1'),
              sourceBotId: b,
              targetSpace: p.space,
              name: 'Archive review',
              inheritance: 'structure_only',
            },
          })
        )[0]!,
      );
      const copied = z.object({ bot: z.object({ botId: z.string() }) }).parse(copy).bot.botId;
      expect(copy).toMatchObject({
        copiedCredentialsCount: 0,
        copiedGrantsCount: 0,
        copiedDelegationsCount: 0,
        copiedHistoryCount: 0,
      });
      expect(await coldRead(schema, p, copied)).toMatchObject({
        bot: { copiedFromBotId: b, credentials: [], grantIds: [], activeDelegations: [] },
        generations: [
          {
            requestId: preview.configGenerationRequestId,
            previewId: preview.previewId,
            actorId: p.actor.actorId,
            operationId: input.operationId,
          },
        ],
      });
      expect((await read.directory.getBot(t, b))?.grantIds).toEqual([grant]);
      const updated = success(
        await (
          await services(pool, p, id())
        ).dir.updateBotDraftConfig(p.actor, { ...cmd(p, 'botrev-1'), botId: copied, config: { name: 'Updated' } }),
      );
      expect(updated.bot).toMatchObject({ name: 'Updated', botRevision: 'botrev-2' });
      success(
        await (
          await services(pool, p, id())
        ).dir.pauseBot(p.actor, { ...cmd(p, 'botrev-1'), botId: b, reason: 'Review' }),
      );
      success(
        await (
          await services(pool, p, id())
        ).dir.resumeBot(p.actor, { ...cmd(p, 'botrev-2'), botId: b, authorizationConfirmed: true }),
      );
      expect((await read.directory.getBot(t, b))?.botRevision).toBe('botrev-3');
      const role = success(
        await (
          await services(pool, p, id())
        ).roles.patchBotRole(p.actor, { ...cmd(p, 'botrev-3'), botId: b, draft: draft('After resume') }),
      );
      expect(role.botRevision).toBe('botrev-4');
      expect((await read.role.listRevisions(t, b)).map((r) => r.version)).toEqual([4, 3, 2]);
    }));

  it('EVAL-19 botRevision CAS has one winner, verified history, strict expectations and an isolated offline trial', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        botId = await provision(pool, p);
      const requests = ['Check totals', 'Check rounding'].map((text) => ({
        action: 'patchBotRole' as const,
        key: id(),
        input: { ...cmd(p, 'botrev-1'), botId, expectedBotRevision: 'botrev-1', draft: draft(text) },
      }));
      const results = await race(schema, p, ...requests);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toMatchObject({
        httpStatus: 409,
        error: { code: 'REVISION_CONFLICT', currentRevision: 'botrev-2' },
      });
      const winner = requests[results.findIndex((r) => r.ok)]!,
        instruction = winner.input.draft.instruction;
      expect((await race(schema, p, winner))[0]).toMatchObject({ ok: true, replayed: true });
      for (const invalid of [
        { ...cmd(p), botId, draft: draft('New') },
        { ...cmd(p, 'botrev-2'), botId, expectedBotRevision: 'botrev-1', draft: draft('New') },
      ]) {
        expect(await (await services(pool, p, id())).roles.patchBotRole(p.actor, invalid)).toMatchObject({
          ok: false,
          httpStatus: 400,
        });
      }
      const trial = success(
        (
          await race(schema, p, {
            action: 'createBotTrial',
            input: {
              ...cmd(p, 'botrev-2'),
              botId,
              draft: draft('Try new instructions'),
              input: 'Check this order',
              isolation: 'profile-trial-only',
            },
          })
        )[0]!,
      );
      const { reply } = z.object({ reply: z.string().min(1) }).parse(trial);
      expect(await coldRead(schema, p, botId)).toMatchObject({
        role: { instruction, botRevision: 'botrev-2', policyEpoch: high },
        history: [
          { instruction, instructionSha256: digest(instruction), version: 2, operationId: winner.input.operationId },
        ],
        trials: [
          {
            reply,
            actualExecutionChannel: 'offline-stub',
            formalMessageCountImpact: 0,
            realModelCalls: 0,
            externalDispatchCount: 0,
          },
        ],
      });
      for (const table of ['wb30_messages', 'wb30_runs', 'wb30_usage_ledger', 'wb30_conversations'])
        expect((await pool.query('SELECT FROM ' + table)).rowCount).toBe(0);
    }));

  it('EVAL-20 model CAS and independent role/model writers pin old runs and apply only to future runs', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        botId = await provision(pool, p);
      const reserve = async (rev: string) => {
        const input = {
          ...cmd(p, rev),
          botId,
          runId: id(),
          requestId: id(),
          estimatedCostCents: 3,
          currency: 'USD',
          actualExecutionChannel: 'byok' as const,
          actualModelVersion: 'provider-v2',
        };
        success(await (await services(pool, p, id())).models.reserveBudget(p.actor, input));
        return input;
      };
      const before = await reserve('modelrev-1');
      const results = await race(
        schema,
        p,
        ...['model-b', 'model-c'].map((name) => ({
          action: 'patchBotModel' as const,
          input: modelPatch(p, botId, name),
        })),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toMatchObject({
        httpStatus: 409,
        error: { code: 'REVISION_CONFLICT', currentRevision: 'modelrev-2' },
      });
      const next = await race(
        schema,
        p,
        { action: 'patchBotModel', input: modelPatch(p, botId, 'model-b', 'modelrev-2') },
        { action: 'patchBotRole', input: { ...cmd(p, 'botrev-1'), botId, draft: draft('Check compliance') } },
      );
      next.forEach(success);
      const after = await reserve('modelrev-3');
      expect(await coldRead(schema, p, botId, before.requestId, before.runId)).toMatchObject({
        run: { modelRevisionSnapshot: 'modelrev-1', configuredModelId: 'model-a' },
        model: { modelRevision: 'modelrev-3', policyEpoch: high },
        bot: {
          botRevision: 'botrev-2',
          modelRevision: 'modelrev-3',
          defaultModelId: 'model-b',
          systemPrompt: 'Check compliance',
          policyEpoch: high,
        },
        access: { policyEpoch: high },
        knowledge: { policyEpoch: high },
      });
      expect(await coldRead(schema, p, botId, after.requestId, after.runId)).toMatchObject({
        run: { modelRevisionSnapshot: 'modelrev-3', configuredModelId: 'model-b' },
      });
    }));

  it('EVAL-18 directory operations follow assigned spaces and conversation and work lists recheck their own space', () =>
    isolated(async (pool) => {
      const root = issuer(),
        owner = identity(root),
        p = identity({ ...root, projectId: id() }, 'member'),
        t = owner.actor.tenantId,
        botId = await provision(pool, owner),
        { conversationId, message } = await start(pool, owner, botId),
        planId = id(),
        workItemId = id();
      await provision(pool, p);
      await pool.query(`UPDATE wb30_bots SET allowed_spaces_json=$2 WHERE bot_id=$1`, [
        botId,
        JSON.stringify([owner.space, p.space]),
      ]);
      await pool.query(
        `INSERT INTO wb30_plans(plan_id,tenant_id,plan_revision,artifact_id,artifact_revision,source_space_kind,
        source_space_project_id,source_bot_id,source_conversation_id,source_message_id,source_revision,created_by)
        VALUES($1,$2,'plan-1',$3,'artifact-1','project',$4,$5,$6,$7,$8,$9)`,
        [
          planId,
          t,
          id(),
          owner.projectId,
          botId,
          conversationId,
          message.ref.messageId,
          message.ref.revision,
          owner.actor.actorId,
        ],
      );
      await pool.query(
        `INSERT INTO wb30_plan_tasks(tenant_id,plan_id,task_id,idempotency_key,title,status,work_item_id,receipt_id)
        VALUES($1,$2,$3,$4,'Review invoice','created',$5,$6)`,
        [t, planId, id(), id(), workItemId, id()],
      );
      const { directory } = await services(pool, owner);
      expect(await directory.listConversationsForBot(t, botId)).toMatchObject([{ conversationId, space: owner.space }]);
      expect(await directory.listWorkForBot(t, botId)).toMatchObject([
        { conversationId, workItemId, space: owner.space },
      ]);
      const s = await services(pool, p, id());
      expect((await s.directory.getBot(t, botId))?.allowedSpaces).toEqual([p.space]);
      expect(await s.directory.listConversationsForBot(t, botId)).toEqual([]);
      expect(await s.directory.listWorkForBot(t, botId)).toEqual([]);
      success(await s.dir.pauseBot(p.actor, { ...cmd(p, 'botrev-1'), botId, reason: 'Review' }));
      expect(await directory.getBot(t, botId)).toMatchObject({ botRevision: 'botrev-2', lifecycle: 'paused' });
      await pool.query("UPDATE users SET allowed_project_ids='[]' WHERE id=$1", [p.actor.actorId]);
      expect(await s.directory.getBot(t, botId)).toBeNull();
    }));

  it('EVAL-20 SQL rejects a connection that lost the bot space after the initial model read', () =>
    isolated(async (pool) => {
      const p = identity(),
        botId = await provision(pool, p),
        s = await services(pool, p, id());
      const result = await executeIdempotentCommand({
        ...s,
        actor: p.actor,
        cmd: cmd(p, 'modelrev-1'),
        action: 'wb30.model.patch',
        payload: { botId },
        execute: async (tx) => {
          const prior = await s.model.getBotModel(p.actor.tenantId, botId, tx);
          if (!prior) throw new Error('Missing model');
          await pool.query(`UPDATE wb30_model_connections SET allowed_spaces=$2 WHERE connection_id=$1`, [
            botId,
            JSON.stringify([{ kind: 'project', projectId: id() }]),
          ]);
          await s.model.saveBotModel(
            { ...prior, modelRevision: 'modelrev-2', modelVersion: 2, defaultModelId: 'model-b' },
            tx,
          );
          throw new Error('Unassigned connection accepted');
        },
      });
      expect(result).toMatchObject({ httpStatus: 409, error: { code: 'REVISION_CONFLICT' } });
      expect(await s.model.getBotModel(p.actor.tenantId, botId)).toMatchObject({
        modelRevision: 'modelrev-1',
        defaultModelId: 'model-a',
      });
    }));

  it('EVAL-18..20 authorizes another project manager without exposing personal, foreign or revoked rows', () =>
    isolated(async (pool) => {
      const root = issuer(),
        p = identity(root),
        member = identity(root, 'member'),
        t = p.actor.tenantId,
        b = await provision(pool, p);
      const personal = await provision(pool, { ...p, space: { kind: 'personal' } });
      await seedUser(pool, member);
      await provision(pool, member);
      await provision(pool, { ...member, space: { kind: 'personal' } });
      await pool.query('UPDATE wb30_bot_roles SET manager_actor_ids_json=$2 WHERE bot_id=$1', [
        b,
        JSON.stringify([member.actor.actorId]),
      ]);
      const s = await services(pool, member, id());
      const check = async (bot: string, tenant = t) =>
        Promise.all([
          s.directory.getBot(tenant, bot),
          s.role.getRole(tenant, bot),
          s.access.getBotAccess(tenant, bot),
          s.model.getBotModel(tenant, bot),
          s.knowledge.getBot(tenant, bot),
        ]);
      expect((await check(b)).every(Boolean)).toBe(true);
      expect((await check(personal)).every((v) => v === null)).toBe(true);
      expect((await check(b, id())).every((v) => v === null)).toBe(true);
      success(
        await s.roles.patchBotRole(member.actor, {
          ...cmd(member, 'botrev-1'),
          botId: b,
          draft: draft('Shared review'),
        }),
      );
      success(
        await (await services(pool, member, id())).models.patchBotModel(member.actor, modelPatch(p, b, 'model-b')),
      );
      await pool.query(`UPDATE users SET allowed_project_ids='[]' WHERE id=$1`, [member.actor.actorId]);
      expect((await check(b)).every((v) => v === null)).toBe(true);
      expect(
        await s.roles.patchBotRole(member.actor, { ...cmd(member, 'botrev-2'), botId: b, draft: draft('Blocked') }),
      ).toMatchObject({ ok: false, httpStatus: 403 });
    }));
});
