import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { createAppPool } from '../../db/pools';
import * as cloud from '../../src/cloud-protocol';
import { acquireLiveDbSuiteLock, resolveTestDatabaseUrl } from '../unit/w1-s1/pg-test-env';
import { ip01Transaction } from '../../packages/plane1-cockpit-runtime/src/ip01-conversations.ts';
import { SystemClock } from '../../packages/plane1-cockpit-runtime/src/wb30/core/system-clock.ts';
import {
  wb30Err,
  wb30Ok,
  type Wb30ActorContext,
  type Wb30Cmd,
  type Wb30Result,
  type Wb30Space,
} from '../../packages/plane1-cockpit-runtime/src/wb30/core/contracts.ts';
import { executeIdempotentCommand } from '../../packages/plane1-cockpit-runtime/src/wb30/core/idempotency.ts';
import type { Wb30TransactionContext } from '../../packages/plane1-cockpit-runtime/src/wb30/core/ports.ts';
import type { Wb30ThreadSnapshot } from '../../packages/plane1-cockpit-runtime/src/wb30/thread/service.ts';
import { createHomeService } from '../../packages/plane1-cockpit-runtime/src/wb30/home/service.ts';
import { openMatterPg } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/archive.ts';

const days = Number(process.env.OPCORBIT_TIME_TRAVEL_DAYS);
const noPg = process.env.OPCORBIT_TIME_TRAVEL_NO_PG === '1';
export const isTimeTravelNoPg = noPg && Number.isFinite(days) && days >= 399 && process.env.K1_REQUIRE_PG === undefined;
if ((noPg || days >= 399) && !isTimeTravelNoPg) throw new Error('inconsistent time-travel PG gate');

export const id = () => 'i' + randomUUID().replaceAll('-', '');
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const clock = new SystemClock();
export const high = 4_294_967_303;

export function success<T>(result: Wb30Result<T>) {
  if (!result.ok) throw Error(result.error.code + ' ' + result.error.message);
  return result.data;
}

function testUrl() {
  const url = resolveTestDatabaseUrl();
  if (!url || new URL(url).pathname !== '/opcorbit_harness_test') throw Error('Dedicated PG18 test database required');
  return url;
}

export function poolFor(schema: string) {
  assert.match(schema, /^wb30_pg18_[a-f0-9]{32}$/);
  return createAppPool({ DATABASE_URL: testUrl() }, { options: '-c search_path=' + schema });
}

// 0007 revokes writes for opcorbit_app. Other owners (including CI superusers)
// reach the append-only trigger if the command is allowed by the ACL.
export async function assertAuditImmutable(client: PoolClient, update: string) {
  const privileges = async () =>
    (
      await client.query(`SELECT current_user AS role, current_setting('is_superuser') = 'on' AS superuser,
        has_table_privilege('wb30_audit','UPDATE') AS update_allowed,
        has_table_privilege('wb30_audit','DELETE') AS delete_allowed,
        has_table_privilege('wb30_audit','TRUNCATE') AS truncate_allowed`)
    ).rows[0];
  const before = await privileges();
  const mutations = [
    [update, before.update_allowed],
    ['DELETE FROM wb30_audit', before.delete_allowed],
    ['TRUNCATE wb30_audit', before.truncate_allowed],
  ] as const;
  const size = async () => (await client.query('SELECT count(*) AS n FROM wb30_audit')).rows[0].n;
  const original = await size();
  assert.ok(Number(original) > 0);
  for (const [sql, allowed] of mutations) {
    if (before.role === 'opcorbit_app' && !before.superuser) assert.equal(allowed, false);
    if (before.superuser) assert.equal(allowed, true);
    await assert.rejects(client.query(sql), { code: allowed ? '23514' : '42501' });
  }
  if (mutations.some(([, allowed]) => !allowed)) {
    // Exercise the trigger too, without retaining any privilege after the test.
    await client.query('BEGIN');
    try {
      await client.query('GRANT UPDATE, DELETE, TRUNCATE ON wb30_audit TO CURRENT_USER');
      for (const [sql] of mutations) {
        await client.query('SAVEPOINT check_trigger');
        await assert.rejects(client.query(sql), { code: '23514' });
        await client.query('ROLLBACK TO SAVEPOINT check_trigger');
        await client.query('RELEASE SAVEPOINT check_trigger');
      }
    } finally {
      await client.query('ROLLBACK');
    }
    assert.deepEqual(await privileges(), before);
  }
  assert.equal(await size(), original);
}

export function migrations() {
  const root = fileURLToPath(new URL('../../db/migrations/', import.meta.url));
  const files = readdirSync(root)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(files.length, 9);
  assert.equal(files[8], '0008_wb30_archive_reference.sql');
  return files.map((name) => readFileSync(root + name, 'utf8'));
}

export async function apply(c: PoolClient, sql: string, schema: string) {
  try {
    await c.query(sql);
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  } finally {
    assert.equal((await c.query('SELECT current_schema() s')).rows[0].s, schema);
  }
}

export async function isolated(fn: (pool: Pool, schema: string) => Promise<void>, count = 9) {
  const url = testUrl();
  const release = await acquireLiveDbSuiteLock(url);
  const schema = 'wb30_pg18_' + randomUUID().replaceAll('-', '');
  const cleanup = createAppPool({ DATABASE_URL: url });
  const pool = poolFor(schema);
  let created = false;
  try {
    assert.equal((await cleanup.query('SELECT current_database() db')).rows[0].db, 'opcorbit_harness_test');
    await cleanup.query('CREATE SCHEMA ' + schema);
    created = true;
    const c = await pool.connect();
    try {
      const {
        rows: [env],
      } = await c.query(`SELECT current_schema() s,
        current_setting('server_version_num')::int v, current_setting('fsync') fs,
        current_setting('synchronous_commit') sync`);
      assert.equal(env.s, schema);
      assert.ok(env.v >= 180000 && env.v < 190000);
      assert.equal(env.fs, 'on');
      assert.equal(env.sync, 'on');
      for (const sql of migrations().slice(0, count)) await apply(c, sql, schema);
    } finally {
      c.release();
    }
    await fn(pool, schema);
  } finally {
    try {
      await pool.end();
      if (created) await cleanup.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await Promise.all([cleanup.end(), release()]);
    }
  }
}

type Role = Wb30ActorContext['role'];
export function issuer() {
  const deploymentId = id();
  const origin = 'https://' + id() + '.test';
  const keys = generateKeyPairSync('ed25519');
  return { keys, tenantId: id(), deploymentId, origin, keyId: id(), projectId: id() };
}

export function identity(
  root = issuer(),
  role: Role = 'owner',
  epoch = high,
  actorId = id(),
  deviceId = id(),
  controlEpoch = epoch,
) {
  const { tenantId, deploymentId, projectId, origin, keyId } = root;
  const issuerFingerprint = cloud.computeIssuerFingerprint(origin, deploymentId);
  const device = generateKeyPairSync('ed25519');
  const base = {
    protocolVersion: 1,
    issuerFingerprint,
    tenantId,
    deviceId,
    actorId,
    actorRole: role,
    ownership: 'dedicated_personal',
    deviceKind: 'desktop_tauri',
    roleScope: cloud.defaultRoleScopesForDevice('desktop_tauri', 'dedicated_personal', role),
  } as const;
  const registration = {
    ...base,
    registeredAt: clock.nowIso(),
    devicePublicKey: device.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url'),
  };
  const session = {
    ...base,
    sessionId: id(),
    policyEpoch: epoch,
    controlEpoch,
    issuedAt: clock.nowIso(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const local = { issuerFingerprint, deviceId, tenantId, policyEpoch: epoch, controlEpoch };
  const signed = { protocolVersion: 1, issuerFingerprint, tenantId, keyId, signatureAlg: 'Ed25519' } as const;
  const nonce = id();
  const proof = {
    ...signed,
    receiptId: 'epoch_' + id(),
    deviceId,
    nonce,
    observedPolicyEpoch: epoch,
    observedControlEpoch: controlEpoch,
    derivedLocally: false,
    serverHttpStatus: 200,
    checkedAt: clock.nowIso(),
  } as const;
  const broadcast = {
    ...signed,
    revokeOperationId: 'revop_' + randomUUID().replaceAll('-', ''),
    partitionKey: tenantId + ':*',
    targetDeviceId: deviceId,
    reasonCode: 'emergency_revoke',
    policyEpoch: epoch,
    controlEpoch,
    requireScreenClear: true,
    issuedAt: clock.nowIso(),
  } as const;
  const signature = (bytes: Buffer) => sign(null, bytes, root.keys.privateKey).toString('base64url');
  const actor = { actorId, tenantId, role, deploymentId, bootGeneration: 1, policyEpoch: epoch, controlEpoch };
  return {
    actor,
    origin,
    heartbeatAt: Date.now(),
    space: { kind: 'project', projectId } as Wb30Space,
    projectId,
    registration,
    session,
    local,
    issuerPublicKey: root.keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    expectedNonce: nonce,
    signedSession: signature(Buffer.from(JSON.stringify(session))),
    deviceSignature: sign(null, Buffer.from(nonce), device.privateKey).toString('base64url'),
    deviceKey: device.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    reconnect: { ...proof, signature: signature(cloud.serializeReconnectEpochProofSigningPayload(proof)) },
    revoke: { ...broadcast, signature: signature(cloud.serializeCloudRevokeBroadcastSigningPayload(broadcast)) },
  };
}

export type Identity = ReturnType<typeof identity>;
export function authenticate(p: Identity, proof: unknown, scope: 'sync:read' | 'sync:write') {
  const reg = cloud.validateDeviceTrustRegistration(p.registration);
  assert.ok(reg.ok);
  const { actor, issuerPublicKey, expectedNonce } = p;
  const fingerprint = cloud.computeIssuerFingerprint(p.origin, actor.deploymentId);
  const session = cloud.validateCloudAuthSession(proof, {
    boundRegistration: reg.data,
    expectedIssuerFingerprint: fingerprint,
    nowMs: Date.now(),
    minPolicyEpoch: p.local.policyEpoch,
    minControlEpoch: p.local.controlEpoch,
  });
  assert.ok(session.ok && session.data.roleScope.includes(scope));
  assert.ok(verify(null, Buffer.from(JSON.stringify(proof)), issuerPublicKey, Buffer.from(p.signedSession, 'base64url')));
  assert.equal(
    createPublicKey(p.deviceKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url'),
    reg.data.devicePublicKey,
  );
  assert.ok(verify(null, Buffer.from(expectedNonce), p.deviceKey, Buffer.from(p.deviceSignature, 'base64url')));
  const gate = cloud.evaluateOfflineReconnectGate(p.reconnect, p.local, {
    issuerPublicKey,
    expectedNonce,
    nowMs: Date.now(),
  });
  assert.ok(gate.ok && gate.data.action === 'resume_sync');
  const { actorId, tenantId, actorRole, policyEpoch, controlEpoch, deviceId } = session.data;
  assert.deepEqual(actor, {
    actorId,
    tenantId,
    role: actorRole,
    policyEpoch,
    controlEpoch,
    deploymentId: actor.deploymentId,
    bootGeneration: 1,
  });
  return { actor, deviceId, protocolVersion: 1 as const, issuerFingerprint: fingerprint };
}

const sqlRole = { owner: 'sme_owner', member: 'operator', reviewer: 'deliverable_reviewer', readonly: 'auditor_readonly' };
export async function seedUser(pool: Pool, p: Identity) {
  const { tenantId: t, actorId: a, role } = p.actor;
  await pool.query('INSERT INTO tenants(id,display_name) VALUES($1,$1) ON CONFLICT DO NOTHING', [t]);
  await pool.query(
    `INSERT INTO users(id,tenant_id,display_name,role,allowed_project_ids)
    VALUES($1,$2,$1,$3,$4) ON CONFLICT DO NOTHING`,
    [a, t, sqlRole[role], JSON.stringify([p.projectId])],
  );
}

export async function seed(pool: Pool, p: Identity, botId = id()) {
  await seedUser(pool, p);
  const { tenantId: t, actorId: a, policyEpoch } = p.actor;
  const project = p.space.kind === 'project' ? p.projectId : null;
  const args = [botId, t, a, p.space.kind, project, policyEpoch];
  await pool.query(
    `INSERT INTO wb30_bots(bot_id,tenant_id,owner_actor_id,space_kind,space_project_id,
    name,canonical_name,lifecycle,runtime,bot_revision,permission_revision,model_revision,knowledge_revision,
    policy_epoch,default_model_id,source_mode,created_by_actor_id)
    VALUES($1,$2,$3,$4,$5,$1,$1,'active','idle','botrev-1','perm-1','modelrev-1','kbrev-1',$6,'model-a','seeded',$3)`,
    args,
  );
  await pool.query(
    `INSERT INTO wb30_bot_roles(bot_id,tenant_id,owner_actor_id,space_kind,space_project_id,
    bot_revision,name,instruction,role_label,policy_epoch,created_by_actor_id,updated_by_actor_id)
    VALUES($1,$2,$3,$4,$5,'botrev-1',$1,'Review invoices','Review',$6,$3,$3)`,
    args,
  );
  await pool.query(
    `INSERT INTO wb30_bot_access(bot_id,tenant_id,owner_actor_id,permission_revision,policy_epoch,updated_by_actor_id)
    VALUES($1,$2,$3,'perm-1',$4,$3)`,
    [botId, t, a, policyEpoch],
  );
  await pool.query(
    `INSERT INTO wb30_bot_models(bot_id,tenant_id,owner_actor_id,space_kind,space_project_id,
    model_revision,policy_epoch,default_model_id,connection_id,connection_status,currency,billing_owner,unavailable_policy_id,updated_by_actor_id)
    VALUES($1,$2,$3,$4,$5,'modelrev-1',$6,'model-a',$1,'available','USD',$3,'fail_closed',$3)`,
    args,
  );
  await pool.query(
    `INSERT INTO wb30_subject_policies(tenant_id,actor_id,space_key,tool_modes,policy_epoch)
    VALUES($1,$2,$3,'{}',$4) ON CONFLICT DO NOTHING`,
    [t, a, project ? 'project:' + project : 'personal', policyEpoch],
  );
  await pool.query(
    `INSERT INTO wb30_project_policies(tenant_id,space_key,tool_modes,policy_epoch)
    VALUES($1,$2,'{}',$3) ON CONFLICT DO NOTHING`,
    [t, project ? 'project:' + project : 'personal', policyEpoch],
  );
  return botId;
}

export function authorityFor(pool: Pool, p: Identity) {
  const { actor, session } = p;
  const { tenantId, actorId } = actor;
  const authority: Parameters<typeof openMatterPg>[3] = {
    async assertLive(bound, scope) {
      assert.ok(p.heartbeatAt <= Date.now() && Date.now() - p.heartbeatAt < 120_000);
      assert.deepEqual(bound, authenticate(p, session, scope));
      assert.ok(!('lastAppliedRevokeOperationId' in p.local));
    },
    async authorize(subject, space) {
      assert.deepEqual(subject, actor);
      if (!space) {
        const { rowCount } = await pool.query('SELECT FROM users WHERE tenant_id=$1 AND id=$2 AND active AND role=$3', [
          tenantId,
          actorId,
          sqlRole[actor.role],
        ]);
        return rowCount ? wb30Ok(undefined) : wb30Err('FORBIDDEN', 'Membership required');
      }
      const { rowCount } = await pool.query(
        `SELECT 1 FROM users u WHERE u.tenant_id=$1 AND u.id=$2 AND u.active
        AND u.role=$3 AND ($4::text IS NULL OR u.allowed_project_ids ? $4) AND EXISTS (
          SELECT FROM wb30_subject_policies s JOIN wb30_project_policies p USING(tenant_id,space_key)
          WHERE s.tenant_id=u.tenant_id AND s.actor_id=u.id AND s.space_key=$5 AND s.policy_epoch=$6 AND p.policy_epoch=$6)`,
        [
          tenantId,
          actorId,
          sqlRole[actor.role],
          space.kind === 'project' ? space.projectId : null,
          space.kind === 'project' ? 'project:' + space.projectId : 'personal',
          actor.policyEpoch,
        ],
      );
      return rowCount ? wb30Ok(undefined) : wb30Err('FORBIDDEN', 'Membership required');
    },
    async canReadApproval(subject, projectId, receiptId) {
      const auth = await authority.authorize(subject, { kind: 'project', projectId });
      if (!auth.ok || subject.role === 'readonly') return false;
      return (
        (
          await pool.query(`SELECT FROM approval_receipts WHERE tenant_id=$1 AND project_id=$2 AND receipt_id=$3`, [
            tenantId,
            projectId,
            receiptId,
          ])
        ).rowCount === 1
      );
    },
    knowledgeRefs: {
      async listConfirmedKnowledge(subject, { botId, space }) {
        const auth = await authority.authorize(subject, space);
        if (!auth.ok) return auth;
        const { rows } = await pool.query(
          `SELECT library_id,library_revision,library_label FROM wb30_bot_knowledge_links
          WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4`,
          [tenantId, botId, space.kind, space.kind === 'project' ? space.projectId : null],
        );
        return wb30Ok(
          rows.map((row) => ({
            knowledgeId: row.library_id,
            revision: row.library_revision,
            kind: 'library' as const,
            label: row.library_label,
            scope: space,
            excerpt: row.library_label,
          })),
        );
      },
    },
  };
  return authority;
}

export async function open(pool: Pool, p: Identity, key?: string, transact = ip01Transaction) {
  const { session } = p;
  const authority = authorityFor(pool, p);
  const ports = await openMatterPg(
    pool,
    transact,
    async (input, scope) => authenticate(p, input, scope),
    authority,
    clock,
    key === undefined ? { proof: session, scope: 'sync:read' } : { proof: session, scope: 'sync:write', idempotencyKey: key },
  );
  const homeService = createHomeService({
    ...ports,
    store: ports.home,
    threadReadPort: ports.thread,
    authorize: authority.authorize,
    clock,
  });
  return { ...ports, homeService, authorize: authority.authorize };
}

export function cmd(p: Identity, expectedRevision: string | null = null, operationId = id()): Wb30Cmd {
  return { space: p.space, expectedPolicyEpoch: p.actor.policyEpoch, expectedRevision, operationId };
}

type Conv = Wb30ThreadSnapshot['conversations'][number];
export function turn(p: Identity, botId: string, conversationId = id(), version = 1) {
  const now = clock.nowIso();
  const { tenantId, actorId: ownerActorId } = p.actor;
  const space = p.space;
  const ids = { tenantId, ownerActorId, conversationId, space, botId };
  const revision = 'rev-' + version;
  const ref = { space, botId, conversationId, messageId: id(), revision };
  const model = { botRevision: 'botrev-1', modelRevision: 'modelrev-1' };
  const runId = id(),
    requestId = id();
  const message: Conv['messages'][number] = {
    ref,
    role: 'user',
    authorId: ownerActorId,
    text: 'Check order ' + version,
    createdAt: now,
    requestId,
    runId,
    seq: version,
    sourceLinkKey: null,
    sourceMessageId: null,
    attachmentIds: [],
    contextRevision: null,
    quoteRefs: [],
  };
  const run: Wb30ThreadSnapshot['runs'][number] = {
    ...ids,
    ...model,
    ref,
    runId,
    requestId,
    messageId: ref.messageId,
    revision: 'run-rev-1',
    versionSeq: 1,
    state: 'queued',
    configuredModelId: 'model-a',
    actualExecutionChannel: 'byok',
    actualModelVersion: 'model-a',
    steps: [],
    startedAt: now,
    endedAt: null,
    stopReceiptId: null,
    stopOperationId: null,
    failureReason: null,
    usage: { state: 'pending', reason: 'Awaiting execution' },
    updatedAt: now,
  };
  const conversation: Conv = {
    ...ids,
    ...model,
    revision,
    versionSeq: version,
    title: 'Review',
    parentConversationId: null,
    messages: [message],
    artifactRefs: [],
    createdAt: now,
    updatedAt: now,
  };
  return { conversation, message, run };
}

export function execute(
  ports: Awaited<ReturnType<typeof open>>,
  p: Identity,
  command: Wb30Cmd,
  action: string,
  payload: unknown,
  resourceId: string,
  revision: string,
  fn: (tx: Wb30TransactionContext) => Promise<Wb30Result<unknown>>,
) {
  return executeIdempotentCommand({
    ...ports,
    actor: p.actor,
    cmd: command,
    clock,
    action,
    payload,
    execute: async (tx) => {
      const result = await fn(tx);
      if (!result.ok) return result;
      return {
        ok: true,
        resourceId,
        revision,
        httpStatus: 201,
        buildData: (receipt) => ({ receipt }),
        outboxEvents: [{ eventType: action, payload: { resourceId } }],
      };
    },
  });
}

export async function start(pool: Pool, p: Identity, botId: string, conversationId = id(), key = id(), operationId = id()) {
  const first = turn(p, botId, conversationId);
  const ports = await open(pool, p, key);
  const create = cmd(p, null, operationId);
  const result = await execute(
    ports,
    p,
    create,
    'wb30.thread.conversation.create',
    { botId, conversationId, text: first.message.text },
    conversationId,
    'rev-1',
    (tx) => ports.thread.insert(first.conversation, first, create, tx),
  );
  success(result);
  return { ...first, result, conversationId, key, operationId };
}

export async function append(
  pool: Pool,
  p: Identity,
  botId: string,
  conversationId: string,
  expected = 'rev-1',
  modelRevision = 'modelrev-1',
  key = id(),
  operationId = id(),
) {
  const next = turn(p, botId, conversationId, Number(expected.slice(4)) + 1);
  const ports = await open(pool, p, key);
  const command = cmd(p, expected, operationId);
  return execute(
    ports,
    p,
    command,
    'wb30.thread.turn.create',
    { conversationId, botId, modelRevision, text: next.message.text },
    conversationId,
    next.message.ref.revision,
    (tx) =>
      ports.thread.append(
        { ...command, conversationId, expectedRevision: expected },
        { ...next, run: { ...next.run, modelRevision } },
        tx,
      ),
  );
}
