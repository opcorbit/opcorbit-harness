import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import type { Pool } from 'pg';
import { sourceMatches } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/knowledge.ts';
import {
  cmd,
  digest,
  id,
  identity,
  isolated,
  issuer,
  isTimeTravelNoPg,
  start,
  success,
  type Identity,
} from './wb30-pg18-fixture';
import { coldRead, immutable, provision, race, services } from './wb30-pg18-cross-domain.test';

it('[pure] source identity includes exact version, revision and space, and revoked content is excluded', () => {
  const sourceRef = {
    space: { kind: 'personal' as const },
    botId: 'review',
    messageId: 'message',
    conversationId: 'thread',
    revision: 'rev-1',
  };
  const saved = { sourceRef, sourceVersion: 'version-1', state: 'confirmed' };
  expect(sourceMatches(saved, saved)).toBe(true);
  expect(sourceMatches(saved, { ...saved, sourceVersion: 'version-2' })).toBe(false);
  expect(sourceMatches(saved, { ...saved, sourceRef: { ...sourceRef, revision: 'rev-2' } })).toBe(false);
  expect(sourceMatches({ ...saved, state: 'revoked' }, saved)).toBe(false);
});

async function library(pool: Pool, p: Identity) {
  const libraryId = id(),
    revision = digest(libraryId),
    label = 'Approved library';
  await pool.query(
    `INSERT INTO knowledge_candidates(id,tenant_id,project_id,kind,title,source_ref,content_sha256,status)
    VALUES($1,$2,$3,'knowledge_snippet',$4,$5,$6,'approved_for_manual_enable')`,
    [libraryId, p.actor.tenantId, p.projectId, label, id(), revision],
  );
  return { libraryId, scope: p.space, revision, label };
}
describe.skipIf(isTimeTravelNoPg)('live PG18 knowledge', () => {
  it('EVAL-23 a secondary-only member reads and edits the assigned project but cannot access the home or personal space', () =>
    isolated(async (pool) => {
      const root = issuer(),
        owner = identity(root),
        p = identity({ ...root, projectId: id() }, 'member'),
        { actor, space } = p,
        t = actor.tenantId,
        botId = await provision(pool, owner),
        personal = { kind: 'personal' as const },
        assigned = [owner.space, space, personal];
      await provision(pool, p);
      await provision(pool, { ...p, space: personal });
      await pool.query(
        `INSERT INTO wb30_knowledge_heads(tenant_id,bot_id,owner_actor_id,allowed_spaces,knowledge_version,knowledge_revision,policy_epoch,updated_at)
        VALUES($1,$2,$3,$4,1,'kbrev-1',$5,now())`,
        [t, botId, owner.actor.actorId, JSON.stringify(assigned), actor.policyEpoch],
      );
      const s = await services(pool, p, id()),
        ref = await library(pool, p);
      success(await s.kb.getBotKnowledge(actor, { botId, space }));
      const patch = { ...cmd(p, 'kbrev-1'), botId, expectedKnowledgeRevision: 'kbrev-1', libraryRefs: [ref] };
      expect(success(await s.kb.patchBotKnowledge(actor, patch))).toMatchObject({ knowledgeRevision: 'kbrev-2' });
      expect(await s.knowledge.listLinksForBot(t, botId, space)).toMatchObject([{ libraryId: ref.libraryId }]);
      for (const forbidden of [owner.space, personal]) {
        expect(await s.kb.getBotKnowledge(actor, { botId, space: forbidden })).toMatchObject({ ok: false });
        expect(await s.knowledge.listLinksForBot(t, botId, forbidden)).toEqual([]);
        const write = await services(pool, p, id());
        expect(
          await write.kb.patchBotKnowledge(actor, {
            ...cmd(p, 'kbrev-2'),
            botId,
            expectedKnowledgeRevision: 'kbrev-2',
            space: forbidden,
            libraryRefs: [],
          }),
        ).toMatchObject({ ok: false });
      }
      expect(
        (await pool.query('SELECT allowed_spaces,knowledge_version FROM wb30_knowledge_heads WHERE bot_id=$1', [botId]))
          .rows,
      ).toEqual([{ allowed_spaces: assigned, knowledge_version: 2 }]);
      await pool.query("UPDATE users SET allowed_project_ids='[]' WHERE id=$1", [actor.actorId]);
      expect(await s.knowledge.getBot(t, botId)).toBeNull();
      expect(await s.knowledge.listLinksForBot(t, botId)).toEqual([]);
    }));

  it('EVAL-23 shared head preserves the other project, rechecks library access and binds exact revisions', () =>
    isolated(async (pool, schema) => {
      const root = issuer(),
        owner = identity(root),
        p = identity(root, 'member'),
        botId = await provision(pool, owner);
      await provision(pool, p);
      const second = { ...p, projectId: id() };
      second.space = { kind: 'project', projectId: second.projectId };
      await pool.query('UPDATE users SET allowed_project_ids=$2 WHERE id=$1', [
        p.actor.actorId,
        JSON.stringify([p.projectId, second.projectId]),
      ]);
      await provision(pool, second);
      await pool.query(
        `INSERT INTO wb30_knowledge_heads(tenant_id,bot_id,owner_actor_id,allowed_spaces,knowledge_version,knowledge_revision,policy_epoch,updated_at)
      VALUES($1,$2,$3,$4,1,'kbrev-1',$5,now())`,
        [p.actor.tenantId, botId, owner.actor.actorId, JSON.stringify([p.space, second.space]), p.actor.policyEpoch],
      );
      const first = await library(pool, p),
        other = await library(pool, second),
        fresh = await library(pool, p);
      const link = (who: Identity, n: number, ref: typeof first) => ({
        ...cmd(who, 'kbrev-' + n),
        botId,
        expectedKnowledgeRevision: 'kbrev-' + n,
        libraryRefs: [ref],
      });
      for (const [who, n, ref] of [
        [p, 1, first],
        [second, 2, other],
        [p, 3, fresh],
      ] as const) {
        const [result] = await race(schema, who, { action: 'patchBotKnowledge', input: link(who, n, ref) });
        expect(success(result!)).toMatchObject({ knowledgeRevision: 'kbrev-' + (n + 1) });
      }
      const s = await services(pool, p, id()),
        t = p.actor.tenantId;
      expect((await s.knowledge.listLinksForBot(t, botId, p.space)).map((r) => r.libraryId)).toEqual([fresh.libraryId]);
      expect((await s.knowledge.listLinksForBot(t, botId, second.space)).map((r) => r.libraryId)).toEqual([
        other.libraryId,
      ]);
      await pool.query(`UPDATE knowledge_candidates SET status='archived' WHERE id=$1`, [fresh.libraryId]);
      expect(await s.knowledge.listLinksForBot(t, botId, p.space)).toEqual([]);
      expect(await s.kb.patchBotKnowledge(p.actor, link(p, 4, fresh))).toMatchObject({ httpStatus: 404 });
      expect(await coldRead(schema, p, botId)).toMatchObject({
        bot: { knowledgeRevision: 'kbrev-4' },
        knowledge: { knowledgeRevision: 'kbrev-4', knowledgeVersion: 4 },
        links: [{ libraryId: other.libraryId }],
      });
      await pool.query('UPDATE users SET allowed_project_ids=$2 WHERE id=$1', [
        p.actor.actorId,
        JSON.stringify([p.projectId]),
      ]);
      expect(await s.knowledge.listLinksForBot(t, botId, second.space)).toEqual([]);
    }));

  it('EVAL-23 source revocation prevents confirmation but never withdrawal, immutable history survives cold reads', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        { actor, space } = p,
        botId = await provision(pool, p);
      const { message, conversationId } = await start(pool, p, botId);
      const sourceRef = message.ref,
        sourceVersion = sourceRef.revision;
      const base = (n: number) => ({ ...cmd(p, 'kbrev-' + n), botId, expectedKnowledgeRevision: 'kbrev-' + n });
      const create = (n: number) => ({ ...base(n), sourceRef, sourceVersion, excerpt: 'Use itemized summaries' });
      const kb = async () => (await services(pool, p, id())).kb;
      expect(await (await kb()).createPreference(actor, { ...create(1), sourceVersion: 'rev-2' })).toMatchObject({
        httpStatus: 404,
      });
      const make = async (n: number) => {
        const [answer] = await race(schema, p, { action: 'createPreference', input: create(n) });
        return z
          .object({ preference: z.object({ preferenceId: z.string(), state: z.literal('pending') }) })
          .parse(success(answer!)).preference.preferenceId;
      };
      const effective = async () => success(await (await kb()).listConfirmedKnowledge(actor, { space, botId }));
      const preferenceId = await make(1);
      expect(await effective()).toEqual([]);
      const confirmation = { ...base(2), preferenceId, scope: space },
        key = id();
      success((await race(schema, p, { action: 'confirmPreference', input: confirmation, key }))[0]!);
      expect(await effective()).toMatchObject([
        { kind: 'preference', sourceRef, knowledgeId: preferenceId, revision: 'prefrev-2' },
      ]);
      const pending = await make(3);
      const s = await services(pool, p, id());
      success(await s.thread.archive({ ...cmd(p, 'rev-1'), conversationId, expectedRevision: 'rev-1' }));
      expect(await effective()).toEqual([]);
      expect(await (await services(pool, p, key)).kb.confirmPreference(actor, confirmation)).toMatchObject({
        httpStatus: 404,
      });
      expect(
        await (await kb()).confirmPreference(actor, { ...base(4), scope: space, preferenceId: pending }),
      ).toMatchObject({ httpStatus: 404 });
      for (const [n, ref] of [
        [4, preferenceId],
        [5, pending],
      ] as const) {
        const input = { ...base(n), scope: space, preferenceId: ref };
        expect(success((await race(schema, p, { action: 'revokePreference', input }))[0]!)).toMatchObject({
          preference: { state: 'revoked', sourceRef, sourceVersion },
        });
      }
      expect(await (await kb()).revokePreference(actor, { ...base(6), scope: space, preferenceId })).toMatchObject({
        httpStatus: 409,
      });
      expect(await coldRead(schema, p, botId)).toMatchObject({
        knowledge: { knowledgeVersion: 6 },
        bot: { knowledgeRevision: 'kbrev-6' },
        prefs: [],
        changes: ['created', 'confirmed', 'created', 'revoked', 'revoked'].map((action, i) => ({
          action,
          sourceRef,
          sourceVersion,
          actorId: actor.actorId,
          knowledgeRevision: 'kbrev-' + (i + 2),
        })),
      });
      const entries = await s.knowledge.listPreferenceAudit(actor.tenantId, { botId, preferenceId });
      expect(entries.map((e) => [e.fromState, e.toState])).toEqual([
        [null, 'pending'],
        ['pending', 'confirmed'],
        ['confirmed', 'revoked'],
      ]);
      const { rows } = await pool.query(
        `SELECT preference_id,source_title,revoked_at,revoked_by_actor_id FROM wb30_bot_preferences
      JOIN wb30_preference_titles USING(tenant_id,preference_id) WHERE tenant_id=$1`,
        [actor.tenantId],
      );
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.source_title).toBe('Review');
        expect(r.revoked_by_actor_id).toBe(actor.actorId);
        if (r.preference_id === preferenceId) expect(r.revoked_at.toISOString()).toBe(entries[2]?.createdAt);
      }
      expect(await effective()).toEqual([]);
      await immutable(pool, 'wb30_bot_preference_audit');
    }));
});
