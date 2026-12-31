import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IP01_INTERNAL_NOTICE } from '../src/ip01-host-audit.ts';
import { prepareIp01Host } from '../src/ip01-isolation.ts';
import { HttpCockpitAdapter } from '../src/http-cockpit-adapter.ts';
import type { Ip01Runner } from '../src/ip01-formal-dispatch.ts';
import { Plane1RuntimeServer } from '../src/server.ts';
import { Ip01DetachSessionManager, SqliteIp01DetachStore } from '../src/ip01-detach-session.ts';
import { RemoteRunnerServer } from '../../plane1-remote-and-push/src/runner/server.js';
import { RemoteRunnerCoordinator } from '../../plane1-remote-and-push/src/runner/coordinator.js';

const noPgTimeTravel = process.env.OPCORBIT_TIME_TRAVEL_NO_PG === '1';
const pgUrl = noPgTimeTravel ? undefined : process.env.IP01_TEST_DATABASE_URL;
if (process.env.CI && !pgUrl && !noPgTimeTravel) {
  throw new Error('IP01_TEST_DATABASE_URL is required in CI');
}

describe.skipIf(!pgUrl)('IP01 · HTTP, durable work and two-store report recovery', () => {
  const schema = 'ip01_http_' + randomUUID().replaceAll('-', '');
  const tenantId = 'tenant_ip01_http';
  const projectId = 'proj_ip01_http';
  const owner = 'actor_ip01_author';
  const reviewers = { RV1: 'actor_ip01_rv1', RV2: 'actor_ip01_rv2' };
  const ownerToken = randomUUID();
  const seatTokens = { RV1: randomUUID(), RV2: randomUUID() };
  let admin: Pool;
  let pool: Pool;
  let root: string;
  let host: Awaited<ReturnType<typeof prepareIp01Host>>;
  let runtime: Plane1RuntimeServer;
  let reportRunner: RemoteRunnerServer | undefined;
  let url: string;
  let botId: string;

  const request = async (route: string, payload?: unknown, token = ownerToken) => {
    const response = await fetch(`${url}/api/plane1/${route}`, {
      method: payload ? 'POST' : 'GET',
      headers: { 'x-opcorbit-session-token': token, 'Content-Type': 'application/json', Origin: url },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const data = await response.json();
    return { status: response.status, data };
  };

  async function start(runner?: Ip01Runner) {
    runtime = new Plane1RuntimeServer({
      dataDir: root, tenantId, defaultActorId: owner, sessionToken: ownerToken,
      serveHostApp: false, ip01: {
        host, pool, projectId, runner, reviewerTokens: { [reviewers.RV1]: seatTokens.RV1, [reviewers.RV2]: seatTokens.RV2 },
      },
    });
    url = (await runtime.start()).url;
  }

  async function send(prompt: string, conversationId?: string) {
    const response = await fetch(`${url}/api/plane1/turns`, {
      method: 'POST', headers: { 'x-opcorbit-session-token': ownerToken, Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, botId, conversationId, driverId: 'offline-stub' }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.text()).toContain('turn_done');
    const projected = await request(`messages?${new URLSearchParams({ botId, ...(conversationId ? { conversationId } : {}) })}`);
    expect(projected.status, JSON.stringify(projected.data)).toBe(200);
    return projected.data;
  }

  async function startReportRunner(): Promise<Ip01Runner> {
    await runtime.stop();
    await reportRunner?.close();
    const sharedSecret = randomUUID();
    const nodeId = 'ip01-formal-report-fixture';
    reportRunner = new RemoteRunnerServer({ nodeId, sharedSecret,
      detachedEventJournalPath: path.join(root, 'formal-report-runner.sqlite'), allowedCommands: [process.execPath],
    });
    const address = await reportRunner.start();
    const coordinator = new RemoteRunnerCoordinator({ sharedSecret, dispatchLedgerDir: path.join(root, 'formal-report-ledger') });
    coordinator.registerNode({ nodeId, endpointUrl: address.url, plane: 'plane1',
      role: 'plane1_mac_runner', platform: 'linux' });
    const runner = { coordinator, nodeId, offlineNodeExecutable: process.execPath, stopThroughControl: async () => null };
    await start(runner);
    return runner;
  }

  async function seedReportArtifact(originalRef: string, bytes: Buffer) {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const sessionId = `session_${originalRef}`;
    const opportunityId = `opp_${originalRef}`;
    const releaseId = `release_${originalRef}`;
    await pool.query(`INSERT INTO sessions (id, tenant_id, user_id, device_id, device_type, expires_at)
      VALUES ($1, $2, $3, 'ip01_device', 'mac_web', now() + interval '1 hour')`, [sessionId, tenantId, owner]);
    await pool.query(`INSERT INTO opportunities (id, tenant_id, project_id, code_name, title)
      VALUES ($1, $2, $3, $1, 'Synthetic')`, [opportunityId, tenantId, projectId]);
    await pool.query(`INSERT INTO releases (id, tenant_id, project_id, opportunity_id, service_name, required_inputs,
      deliverable_scope, three_field_value_digest, approver_user_id, reviewer_user_id, purpose, evidence_version, policy_epoch, expires_at)
      VALUES ($1, $2, $3, $4, 'test', '[]', 'internal', $5, $6, $7, 'review', 1, 1, now() + interval '1 hour')`,
    [releaseId, tenantId, projectId, opportunityId, sha256, owner, reviewers.RV1]);
    await pool.query(`INSERT INTO artifacts (id, tenant_id, project_id, opportunity_id, release_id, artifact_kind,
      sha256_digest, byte_length, evidence_version, policy_epoch, session_id, content_base64)
      VALUES ($1, $2, $3, $4, $5, 'internal', $6, $7, 1, 1, $8, $9)`,
    [originalRef, tenantId, projectId, opportunityId, releaseId, sha256, bytes.length, sessionId, bytes.toString('base64')]);
    return sha256;
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: pgUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: pgUrl, options: `-c search_path=${schema}` });
    const dir = new URL('../../../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort()) {
      await pool.query(await readFile(new URL(file, dir), 'utf8'));
    }
    await pool.query('INSERT INTO tenants (id, display_name) VALUES ($1, $1)', [tenantId]);
    for (const id of [owner, ...Object.values(reviewers)]) {
      await pool.query(`INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids)
        VALUES ($1, $2, $1, 'sme_owner', $3)`, [id, tenantId, JSON.stringify([projectId])]);
    }
    root = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-ip01-http-'));
    const identity = {
      deploymentId: 'test-deployment', nodeId: 'test-node', hostId: os.hostname(), root,
      runtimeUrl: 'http://127.0.0.1:4310', pgIdentity: '18:opcorbit_ci',
    };
    host = await prepareIp01Host({ identity, port: 4310, pgUrl: pgUrl! }, async () => ({
      evidence: { pgIdentity: identity.pgIdentity, nodes: [identity] }, release: async () => {},
    }));
    await start();
    const adapter = new HttpCockpitAdapter({
      baseUrl: url, sessionToken: ownerToken,
      fetchImpl: (input, init) => fetch(input, { ...init, headers: { ...init?.headers, Origin: url } }),
    });
    const initial = await adapter.hydrateAll();
    expect(initial.ip01).toMatchObject({ state: 'ready', channels: ['offline-stub'] });
    expect(initial.bots.length).toBeGreaterThan(0);
    botId = initial.bots[0]!.id;
  });

  afterAll(async () => {
    await runtime?.stop();
    await reportRunner?.close();
    await host?.stop();
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('retains exact message IDs, isolates drafts and fences old revisions in formal dispatch across restart', async () => {
    const marker = 'IP01_PRIVATE_DRAFT_SYNTHETIC_' + randomUUID();
    const saved = await request('ip01/drafts', { botId, text: marker });
    expect(saved.status).toBe(201);
    const normal = await send('请整理合成证据');
    const source = { ...normal.sourceScope, messageId: normal.messages[0].id };
    const assigned = await request('ip01/work/assign', { ...source, title: '合成证据' });
    expect(assigned.status, JSON.stringify(assigned.data)).toBe(200);
    const workItemId = assigned.data.work.workItemId;
    const approved = await request('ip01/work/authorize', { ...source, workItemId, expectedRevision: 1 });
    expect(approved.status).toBe(200);
    const newer = await send('改为核对合成清单', source.conversationId);
    expect(newer.messages[0].id).toBe(source.messageId);
    const corrected = await request('ip01/work/correct', { ...source, messageId: newer.messages[2].id,
      title: '核对合成清单', workItemId, expectedRevision: 1 });
    expect(corrected.status).toBe(200);
    const operationId = randomUUID();
    const formal = { ...source, operationId, idempotencyKey: operationId,
      displayedNotice: IP01_INTERNAL_NOTICE, authorization: approved.data.authorization };
    expect((await request('ip01/formal', formal)).status).toBe(412);
    const approval2 = await request('ip01/work/authorize', { ...source, workItemId, expectedRevision: 2 });
    const current = { ...formal, authorization: approval2.data.authorization };
    const submitted = await request('ip01/formal', current);
    expect(submitted.status, JSON.stringify(submitted.data)).toBe(201);
    expect(await request('ip01/formal', current)).toEqual(submitted);
    const summaries = await request('ip01/work-summaries');
    expect(summaries.data.summaries).toEqual([{ workItemId, revision: 1, title: '合成证据' }]);
    const independentStop = await request(`ip01/formal/${operationId}/stop`, { stopOperationId: randomUUID() });
    expect(independentStop.data.operation.phase).toBe('stop_pending_verification');

    await runtime.stop();
    await start();
    expect((await request(`ip01/formal/${operationId}`)).data.operation.phase).toBe('stop_pending_verification');
    const reopened = await request('ip01/work/locate', source);
    expect(reopened.data.message.messageId).toBe(source.messageId);
    expect((await request(`ip01/drafts?botId=${botId}`)).data.drafts[0].body).toBe(marker);
    const pendingRows = await pool.query(`SELECT payload FROM audit_events WHERE event_type = 'dispatch.pending'`);
    const exposed = [normal, newer, summaries, submitted, reopened, pendingRows.rows, await request('ip01/today')];
    expect(JSON.stringify(exposed)).not.toContain(marker);
    expect(await request('ip01/work/locate', { ...source, botId: 'another-bot' })).toMatchObject({ status: 404 });
    expect(await request('ip01/work-summaries', undefined, seatTokens.RV1)).toMatchObject({ status: 401 });
  });

  it('T07 draft approval makes the returned work immediately queryable and authorizable', async () => {
    const normal = await send('Synthetic draft work scope');
    const draft = await request('ip01/drafts', { botId, text: 'T07_PRIVATE_DRAFT_MARKER' });
    const approved = await request(`ip01/drafts/${draft.data.draft.draftId}/approve`, {
      botId, expectedVersion: 1, approved: true,
    });
    expect(approved.status).toBe(201);
    const scope = { ...normal.sourceScope, workItemId: approved.data.source.workItemId, expectedRevision: 1 };
    const work = await request('ip01/work/get', scope);
    expect.soft(work.status).toBe(200);
    const authorization = await request('ip01/work/authorize', scope);
    expect(authorization).toMatchObject({ status: 200, data: { authorization: { workItemId: scope.workItemId } } });
    expect(JSON.stringify([work, authorization])).not.toContain('T07_PRIVATE_DRAFT_MARKER');
  });

  it('T07 mobile and cockpit answers both reach the authority and mobile approval requires B5', async () => {
    const setup = async (id: string) => {
      const created = await request('decisions', { id, botId, title: 'Synthetic decision', summary: 'Synthetic' });
      const mobile = await request('mobile/commute');
      expect(mobile).toMatchObject({ status: 200, data: { byosNotice: IP01_INTERNAL_NOTICE,
        snapshot: { authStatus: 'AUTHENTICATED', needsYouCards: expect.arrayContaining([
          expect.objectContaining({ cardId: id, version: created.data.card.version }),
        ]) },
      } });
      return created.data.card.version;
    };
    const missing = 't07-mobile-notice';
    await setup(missing);
    expect.soft((await request('mobile/commute/decision', { cardId: missing, decision: 'approve' })).status).toBe(412);
    const cardId = 't07-mobile-race';
    const expectedVersion = await setup(cardId);
    await Promise.all([
      request('mobile/commute/decision', { cardId, decision: 'approve', displayedNotice: IP01_INTERNAL_NOTICE, expectedVersion }),
      request('mobile/commute/decision', { cardId, decision: 'reject', expectedVersion }),
      request(`decisions/${cardId}/submit`, { action: 'reject', expectedVersion }),
    ]);
    const missingB5 = runtime.decisionStore.getDecisionAttempts(missing);
    expect(missingB5).toMatchObject([{ outcome: 'blocked', entry: 'mobile', newActions: [] }]);
    const attempts = runtime.decisionStore.getDecisionAttempts(cardId);
    expect(attempts.map(({ entry }) => entry).sort()).toEqual(['cockpit', 'mobile', 'mobile']);
    expect(attempts.filter(({ outcome }) => outcome === 'committed')).toHaveLength(1);
    expect(attempts.find(({ intent }) => intent === 'approve')?.byosEvidence?.displayedNotice).toBe(IP01_INTERNAL_NOTICE);
  });

  it('checks T4 receipt, original bytes and assigned seats before revealing or adopting T6', async () => {
    await startReportRunner();
    const consulted = await send('内部报告原话');
    const source = { ...consulted.sourceScope, messageId: consulted.messages.at(-1).id };
    const workSource = { ...source, messageId: consulted.messages.at(-2).id };
    const { data: assigned } = await request('ip01/work/assign', { ...workSource, title: '合成报告交办' });
    const { data: approved } = await request('ip01/work/authorize', {
      ...workSource, workItemId: assigned.work.workItemId, expectedRevision: assigned.work.revision,
    });
    const runId = randomUUID();
    expect((await request('ip01/formal', { ...workSource, authorization: approved.authorization,
      operationId: runId, idempotencyKey: runId, displayedNotice: IP01_INTERNAL_NOTICE })).status).toBe(201);
    await expect.poll(async () => (await request(`ip01/formal/${runId}`)).data.operation?.phase,
      { timeout: 10_000 }).toBe('completed');
    const formal = (await request(`ip01/formal/${runId}`)).data.operation;
    const execution = JSON.parse(formal.recoveryKey);
    expect(execution).toMatchObject({ kind: 'T5.attempt', attemptId: runId });
    expect(formal.progress.map(({ recoveryKey }: { recoveryKey: string }) => JSON.parse(recoveryKey))).toEqual(
      [expect.objectContaining({ kind: 'T5.sequence', execution })],
    );
    expect(host.audit.report(`dispatch_${runId}`)).toMatchObject({ integrity: 'verified', calls: [
      expect.objectContaining({ channel: 'offline-stub' }),
    ] });
    const cardId = 'decision_ip01_report_1';
    const originalRef = 'artifact_ip01_original_1';
    const reportId = 'report_ip01_original';
    const bytes = Buffer.from('Original synthetic internal report');
    const sha256 = await seedReportArtifact(originalRef, bytes);
    const created = await request('decisions', { id: cardId, botId, runId, title: '审阅报告', summary: '合成报告' });
    expect(created.status).toBe(201);
    const origin = await request('ip01/report-origin', { ...source, cardId, reportId, originalRef, version: 1 });
    expect(origin.status, JSON.stringify(origin.data)).toBe(201);
    const binding = { ...origin.data.origin, t4DecisionId: 'missing-decision' };
    expect((await request('ip01/reports', { action: 'create', binding, reviewers })).status).toBe(409);
    const early = await request(`decisions/${cardId}/submit`, { action: 'adopt_report', expectedVersion: created.data.card.version, reportBinding: binding });
    expect.soft(early.status).toBe(412);
    const decided = early.status === 200 ? early : await request(`decisions/${cardId}/submit`, {
      action: 'review_report', expectedVersion: created.data.card.version,
    });
    expect(decided.data).toMatchObject({ ok: true });
    binding.t4DecisionId = decided.data.receipt.receiptId;
    expect((await request('ip01/reports', { action: 'create', binding, reviewers })).status).toBe(201);
    const adoptionId = 'decision_ip01_explicit_adoption';
    const adoptionCard = await request('decisions', { id: adoptionId, botId, title: '采纳', summary: '合成报告' });
    const adopt = (reportBinding = binding) => request(`decisions/${adoptionId}/submit`, {
      action: 'adopt_report', expectedVersion: adoptionCard.data.card.version, reportBinding,
    });
    const adoption = { action: 'disposition', binding, operationId: randomUUID(),
      disposition: { seatId: 'RV1', findingId: 'f1', action: 'adopted', reason: '合成证据齐全' } };
    expect.soft((await adopt()).status, 'T4 with zero seats').toBe(412);
    expect.soft((await request('ip01/reports', adoption)).status, 'T6 with zero seats').toBe(412);
    expect((await request('ip01/reports', undefined, seatTokens.RV1)).data).toMatchObject({
      canManage: false, reports: [{ reportId, seatId: 'RV1' }],
    });
    const seatView = await request('ip01/reports', { action: 'seat', binding, seatId: 'RV1' }, seatTokens.RV1);
    expect(seatView.data.report).toMatchObject({ status: 'collecting', originalBase64: bytes.toString('base64'), receipts: null });
    expect(JSON.parse(seatView.data.recoveryKey)).toMatchObject({ kind: 'T6.US-079.seat', seat: 'seat-1' });
    const opinion = { verdict: 'request_changes', rationale: 'Sealed synthetic opinion',
      actualModel: 'synthetic-reviewer', usageTokens: 0, findings: [
        { findingId: 'f1', severity: 'P1', summary: 'Synthetic finding', evidenceRef: 'synthetic:evidence' },
      ] };
    expect((await request('ip01/reports', { action: 'submit', binding, seatId: 'RV1', opinion }, seatTokens.RV2)).status).toBe(403);
    expect((await request('ip01/reports', { action: 'submit', binding, seatId: 'RV1', opinion }, seatTokens.RV1)).status).toBe(200);
    expect(JSON.stringify((await request(`messages?botId=${botId}`)).data)).not.toContain(opinion.rationale);
    expect.soft((await adopt()).status, 'T4 with one seat').toBe(412);
    expect.soft((await request('ip01/reports', adoption)).status, 'T6 with one seat').toBe(412);
    expect((await request('ip01/reports', { action: 'submit', binding, seatId: 'RV2',
      opinion: { verdict: 'approve', rationale: 'Synthetic approval', findings: [] } }, seatTokens.RV2)).status).toBe(200);
    expect((await adopt({ ...binding, version: 2 })).status).toBe(412);
    expect((await adopt({ ...binding, sha256: sha256.slice(0, 8) })).status).toBe(412);
    expect((await adopt({ ...binding, sha256: '0'.repeat(64) })).status).toBe(412);
    expect((await adopt()).data).toMatchObject({ ok: true, state: 'report_adopted' });
    const accepted = await request('ip01/reports', adoption);
    expect(accepted.status).toBe(200);
    expect(await request('ip01/reports', adoption)).toEqual(accepted);
    const today = await request('ip01/today');
    expect(today.data).toMatchObject({ readOnly: true, reports: [{ reportId, version: 1, status: 'revealed' }] });
    expect.soft(JSON.parse(today.data.reports[0].recoveryKey)).toMatchObject({ kind: 'T7', readOnly: true,
      report: { reportId, version: 1, execution },
    });
    await pool.query('ALTER TABLE ip01_report_recovery_keys DISABLE TRIGGER USER');
    const { rows: [savedKey] } = await pool.query('DELETE FROM ip01_report_recovery_keys WHERE report_id = $1 RETURNING recovery_key', [reportId]);
    try {
      expect((await request('ip01/reports', { action: 'get', binding })).status).toBe(412);
      expect((await request('ip01/reports', adoption)).status).toBe(412);
      expect((await adopt()).status).toBe(412);
      expect((await request('ip01/today')).data.reports).toMatchObject([{ status: 'pending_verification' }]);
    } finally {
      await pool.query('INSERT INTO ip01_report_recovery_keys VALUES ($1, $2, $3, 1, $4)',
        [tenantId, projectId, reportId, savedKey.recovery_key]);
      await pool.query('ALTER TABLE ip01_report_recovery_keys ENABLE TRIGGER USER');
    }
    const mobileAdoption = async () => {
      const reopened = await request('mobile/commute');
      expect(reopened.status).toBe(200);
      return reopened.data.snapshot.needsYouCards.find(({ cardId }: { cardId: string }) => cardId === adoptionId);
    };
    const mobileBefore = await mobileAdoption();
    expect(mobileBefore).toMatchObject({ decisionState: 'report_adopted' });
    const tampered = Buffer.alloc(bytes.length, 0).toString('base64');
    await pool.query('UPDATE artifacts SET content_base64 = $2 WHERE id = $1', [originalRef, tampered]);
    expect((await request('ip01/reports', adoption)).status).toBe(412);
    expect((await adopt()).status).toBe(412);
    const [reopenedAdoption, mobileAfter, reopenedReport] = await Promise.all([
      request(`decisions/${adoptionId}`), mobileAdoption(), request('ip01/reports', { action: 'get', binding }),
    ]);
    expect(reopenedAdoption.data).toMatchObject({ state: 'recorded_execution_pending' });
    expect.soft(mobileAfter).toMatchObject({
      decisionState: 'recorded_execution_pending', version: mobileBefore.version, serverReceiptId: mobileBefore.serverReceiptId,
    });
    expect(reopenedReport).toMatchObject({ status: 412, data: { code: 'IP01_SOURCE_DIGEST_MISMATCH' } });
    expect((await request('ip01/today')).data.reports).toEqual([expect.objectContaining({ reportId, version: 1, status: 'pending_verification' })]);
    const midnight = new Date();
    midnight.setUTCHours(0, 0, 0, 0);
    const setCreated = (time: number) => pool.query('UPDATE ip01_internal_report_versions SET created_at = $1',
      [new Date(time).toISOString()]);
    await pool.query('ALTER TABLE ip01_internal_report_versions DISABLE TRIGGER USER');
    try {
      await setCreated(midnight.getTime() - 1);
      expect((await request('ip01/today')).data.reports).toEqual([]);
      await setCreated(midnight.getTime());
      expect((await request('ip01/today')).data.reports).toHaveLength(1);
      await setCreated(midnight.getTime() + 86_400_000);
      expect((await request('ip01/today')).data.reports).toEqual([]);
    } finally {
      await pool.query('ALTER TABLE ip01_internal_report_versions ENABLE TRIGGER USER');
    }

  });
  it('T07 v3 recovers an explicitly approved draft through formal execution, both report seats and adoption', async () => {
    const runner = await startReportRunner();
    const dispatched = vi.spyOn(runner.coordinator, 'dispatchDetached');
    const marker = `IP01_V3_PRIVATE_DRAFT_${randomUUID()}`;
    const saved = await request('ip01/drafts', { botId, text: marker });
    const { draftId, version } = saved.data.draft;
    const draftApproval = await request(`ip01/drafts/${draftId}/approve`, { botId, expectedVersion: version, approved: true });
    expect(draftApproval.status).toBe(201);
    const { conversationId, workItemId } = draftApproval.data.source;
    const approvedSource = { kind: 'T3.approved', draftId, version };
    const target = { botId, conversationId };
    const authorization = await request('ip01/work/authorize', { ...target, workItemId, expectedRevision: 1 });
    expect(authorization.status).toBe(200);
    const runId = randomUUID();
    const submitted = await request('ip01/formal', { ...target, authorization: authorization.data.authorization,
      operationId: runId, idempotencyKey: runId, displayedNotice: IP01_INTERNAL_NOTICE });
    expect(submitted.status).toBe(201);
    await expect.poll(async () => (await request(`ip01/formal/${runId}`)).data.operation?.phase, { timeout: 10_000 })
      .toBe('completed');
    const firstView = (await request(`ip01/formal/${runId}`)).data.operation;
    expect.soft(firstView.recoveryKey, 'completed draft dispatch recovery key').toEqual(expect.any(String));

    await runtime.stop();
    await start(runner);
    const consulted = await send('合成报告登记原话', conversationId);
    const reportId = 'draft_work_report';
    const originalRef = 'artifact_draft_work_report';
    const cardId = 'decision_draft_work_review';
    const reportBytes = Buffer.from('Synthetic offline report for the approved work item');
    await seedReportArtifact(originalRef, reportBytes);
    const intake = await request('decisions', { id: cardId, botId, runId, title: '草稿工作报告审阅', summary: '合成审阅' });
    expect(intake.status).toBe(201);
    const origin = await request('ip01/report-origin', {
      ...target, messageId: consulted.messages.at(-2).id, cardId, reportId, originalRef, version: 1,
    });
    expect(origin.status, JSON.stringify(origin.data)).toBe(201);
    const admitted = await request(`decisions/${cardId}/submit`, {
      action: 'review_report', expectedVersion: intake.data.card.version,
    });
    expect(admitted.data).toMatchObject({ ok: true, state: 'report_review_authorized' });
    const binding = { ...origin.data.origin, t4DecisionId: admitted.data.receipt.receiptId };
    const report = await request('ip01/reports', { action: 'create', binding, reviewers });
    expect(report.status).toBe(201);
    for (const seatId of ['RV1', 'RV2'] as const) {
      const sealed = await request('ip01/reports', { action: 'submit', binding, seatId,
        opinion: { verdict: 'approve', rationale: '合成原件通过', findings: [] },
      }, seatTokens[seatId]);
      expect(sealed.status).toBe(200);
    }
    const revealed = await request('ip01/reports', { action: 'get', binding });
    expect(revealed.data.report).toMatchObject({ status: 'revealed', receipts: [
      expect.objectContaining({ seatId: 'RV1' }), expect.objectContaining({ seatId: 'RV2' }),
    ] });
    const adoptedCard = await request('decisions', { id: 'decision_draft_work_adopt', botId, title: '采纳草稿工作报告', summary: '合成采纳' });
    const adoption = await request('decisions/decision_draft_work_adopt/submit', {
      action: 'adopt_report', expectedVersion: adoptedCard.data.card.version, reportBinding: binding,
    });
    expect(adoption.data).toMatchObject({ ok: true, state: 'report_adopted' });

    await runtime.stop();
    await start(runner);
    const reopened = await request(`ip01/formal/${runId}`);
    expect(reopened.data.operation).toMatchObject({ phase: 'completed', recoveryKey: firstView.recoveryKey });
    expect((await request('decisions/decision_draft_work_adopt')).data).toMatchObject({ state: 'report_adopted' });
    const execution = JSON.parse(firstView.recoveryKey);
    expect(execution).toMatchObject({ kind: 'T5.attempt', attemptId: runId,
      decision: { revision: { operation: { matterId: workItemId }, source: { kind: 'T3.approved', draftId, version } } },
    });
    expect(JSON.parse(draftApproval.data.recoveryKey)).toEqual(approvedSource);
    expect(execution.decision.revision.source).toEqual(approvedSource);
    expect(JSON.parse(report.data.recoveryKey)).toMatchObject({ kind: 'T6.report', reportId, execution });
    const today = await request('ip01/today');
    const projection = today.data.reports.find((item: { reportId: string }) => item.reportId === reportId);
    expect(projection).toMatchObject({ status: 'revealed' });
    expect(JSON.parse(projection.recoveryKey)).toMatchObject({ kind: 'T7', report: { reportId, execution } });
    const pendingDispatch = await pool.query(`SELECT payload FROM audit_events
      WHERE event_type = 'dispatch.pending' AND payload->>'operationId' = $1`, [runId]);
    expect(pendingDispatch.rows).toMatchObject([{
      payload: { dispatch: { payload: { binding: { recoveryKey: firstView.recoveryKey } } } },
    }]);
    expect(dispatched).toHaveBeenCalledTimes(1);
    const summaries = await request('ip01/work-summaries');
    const messages = await request(`messages?${new URLSearchParams(target)}`);
    expect(summaries.data.summaries).not.toEqual(expect.arrayContaining([expect.objectContaining({ workItemId })]));
    expect(JSON.stringify([
      draftApproval, authorization, submitted, reopened, report, revealed, adoption, today, summaries, messages,
      dispatched.mock.calls, pendingDispatch.rows,
    ])).not.toContain(marker);
  });

  it('T07 a rejected dispatch before delivery cannot verify the P3 audit', async () => {
    const normal = await send('Synthetic failed forwarding');
    const source = { ...normal.sourceScope, messageId: normal.messages.at(-2).id };
    const assigned = await request('ip01/work/assign', { ...source, title: 'Synthetic delivery' });
    const authorized = await request('ip01/work/authorize', { ...source, workItemId: assigned.data.work.workItemId, expectedRevision: 1 });
    const operationId = randomUUID();
    await runtime.stop();
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error('Unexpected transport'); });
    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: randomUUID(), dispatchLedgerDir: path.join(root, 'p3-ledger'), fetchImpl,
    });
    const nodeId = 'synthetic-p3-runner';
    const node = { nodeId, endpointUrl: 'http://127.0.0.1:1', plane: 'plane1', role: 'plane1_mac_runner', platform: 'linux' } as const;
    coordinator.registerNode(node);
    vi.spyOn(coordinator, 'listNodes').mockImplementation(() => [{ ...node, status: 'healthy',
      lastHeartbeatAt: Date.now(), consecutiveFailures: 0, lastHealth: null, quarantineReason: null }]);
    const rejected = vi.spyOn(coordinator, 'dispatchDetached').mockRejectedValue(new Error('Rejected before dispatch'));
    vi.spyOn(coordinator, 'checkNodeHealth').mockRejectedValue(new Error('Health fixture'));
    await start({ coordinator, nodeId, offlineNodeExecutable: process.execPath, stopThroughControl: async () => null });
    const result = await request('ip01/formal', { ...source, authorization: authorized.data.authorization,
      operationId, idempotencyKey: operationId, displayedNotice: IP01_INTERNAL_NOTICE });
    expect(result.status).toBe(201);
    await expect.poll(() => rejected.mock.calls.length).toBe(1);
    const audit = host.audit.report(`dispatch_${operationId}`);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(audit.calls).toHaveLength(0);
    expect(audit.integrity).toBe('failed');
    expect(host.status().state).toBe('readonly_pending_verification');
  });

});

it('binds the independent control listener, original Runner and zero-residual stop receipt', async () => {
  const root = await mkdtemp(path.join(process.cwd(), '.ip01-control-fixture-'));
  const nodeId = 'ip01-original-fixture';
  const secret = randomUUID();
  const stopToken = randomUUID();
  const operationId = randomUUID();
  const controlProbe = createServer();
  controlProbe.listen(0, '127.0.0.1');
  await once(controlProbe, 'listening');
  const controlAddress = controlProbe.address();
  if (!controlAddress || typeof controlAddress === 'string') throw new Error('Expected control TCP address');
  await new Promise<void>((resolve) => controlProbe.close(() => resolve()));
  const controlUrl = `http://127.0.0.1:${controlAddress.port}/control/v1/ip01/detached-stop`;
  const node = new RemoteRunnerServer({
    nodeId, sharedSecret: secret, detachedEventJournalPath: path.join(root, 'runner.sqlite'),
    allowedCommands: [process.execPath],
  });
  const runnerAddress = await node.start();
  const coordinator = new RemoteRunnerCoordinator({
    sharedSecret: secret, dispatchLedgerDir: path.join(root, 'runner-dispatch-ledger'),
  });
  coordinator.registerNode({
    nodeId, endpointUrl: runnerAddress.url, plane: 'plane1', role: 'plane1_mac_runner', platform: 'linux',
  });
  const binding = {
    tenantId: 'tenant_ip01_stop', projectId: 'proj_ip01_stop', actorId: 'actor_ip01_stop', controlEpoch: 1,
    operationId, idempotencyKey: randomUUID(), sourceId: 'source_ip01_stop', authorizationId: randomUUID(),
    sourceRevision: '1',
  };
  const assignment = { nodeId, endpointUrl: runnerAddress.url, leaseExpiresAt: Date.now() + 30_000 };
  const store = new SqliteIp01DetachStore(path.join(root, 'ip01-detached.sqlite'));
  const manager = new Ip01DetachSessionManager({
    store,
    launch: async () => coordinator.dispatchDetached(nodeId, {
      dispatchId: operationId, controlEpoch: binding.controlEpoch, command: process.execPath,
      args: ['-e', 'process.stdout.write("offline fixture ready");setInterval(() => {}, 1000)'],
    }, assignment.leaseExpiresAt, assignment.endpointUrl),
    read: (_node, id, seq) => coordinator.readDetached(nodeId, id, seq),
    stopThroughControl: async (stop) => {
      const response = await fetch(controlUrl, { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-opcorbit-control-token': stopToken,
      }, body: JSON.stringify({ ...stop, projectId: 'proj_ip01_stop' }) });
      return response.json();
    },
  });
  const child = spawn(process.execPath, ['--import', 'tsx',
    fileURLToPath(new URL('../scripts/start-ip01-control.ts', import.meta.url))], {
    env: {
      ...process.env, IP01_ROOT: root, IP01_DEPLOYMENT_ID: 'test-deployment', IP01_NODE: 'test-node',
      IP01_PG: '18:opcorbit_ci', IP01_PG_URL: 'postgresql://127.0.0.1/opcorbit_ci',
      PLANE1_PORT: controlAddress.port === 4310 ? '4311' : '4310',
      PLANE1_RUNTIME_URL: controlAddress.port === 4310 ? 'http://127.0.0.1:4311' : 'http://127.0.0.1:4310',
      IP01_RUNNER_URL: runnerAddress.url, IP01_RUNNER_NODE_ID: nodeId, IP01_RUNNER_SECRET: secret,
      IP01_STOP_CONTROL_URL: controlUrl, IP01_STOP_CONTROL_TOKEN: stopToken,
      IP01_PROJECT_ID: 'proj_ip01_stop', IP01_TENANT_ID: binding.tenantId, IP01_OWNER_ACTOR_ID: binding.actorId,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let startupOutput = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { startupOutput += chunk; });
  try {
    await expect.poll(async () => {
      try { return (await fetch(controlUrl, { method: 'POST' })).status; }
      catch { return startupOutput || 'waiting'; }
    }, { timeout: 10000 }).toBe(401);
    manager.submit(binding);
    manager.reserve(operationId, assignment);
    await manager.start(operationId);
    await expect.poll(async () => {
      await manager.poll(operationId);
      return manager.view(operationId).phase;
    }).toBe('taken_over');
    const stopOperationId = randomUUID();
    const stopResponse = await fetch(controlUrl, { method: 'POST', headers: {
      'Content-Type': 'application/json', 'x-opcorbit-control-token': stopToken,
    }, body: JSON.stringify({ binding, assignment, stopOperationId, projectId: 'proj_ip01_stop' }) });
    expect(stopResponse.status).toBe(200);
    expect(manager.view(operationId)).toMatchObject({ phase: 'stopped',
      stop: { operationId: stopOperationId, proof: { nodeId, verifiedZeroOrphans: true, sentinelPipeClosed: true } } });
    const pendingBinding = { ...binding, operationId: randomUUID(), idempotencyKey: randomUUID(), authorizationId: randomUUID() };
    manager.submit(pendingBinding);
    const pendingId = randomUUID();
    const stopPending = () => fetch(controlUrl, { method: 'POST', headers: {
      'Content-Type': 'application/json', 'x-opcorbit-control-token': stopToken,
    }, body: JSON.stringify({ binding: pendingBinding, stopOperationId: pendingId, projectId: 'proj_ip01_stop' }) });
    const pendingResponse = await stopPending();
    expect(pendingResponse.status).toBe(202);
    const waiting = await pendingResponse.json();
    expect(waiting).toMatchObject({
      phase: 'stop_pending_verification', stop: { operationId: pendingId, verifiedAt: null },
    });
    expect(await (await stopPending()).json()).toEqual(waiting);
    expect(manager.view(pendingBinding.operationId).stop).toEqual(waiting.stop);
  } finally {
    manager.dispose();
    store.close();
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      await done;
    }
    await node.close();
    await rm(root, { recursive: true, force: true });
  }
});
