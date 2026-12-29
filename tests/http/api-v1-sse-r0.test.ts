import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  FrontendAuthorizedProjectionSchema,
  INTERNAL_SELF_USE_NOTICE,
  SseEventFrameSchema,
} from '@contracts/index';
import { createAppPool } from '@db/pools';
import { createAppStorageFromPool, seedSyntheticFixtures } from '@/storage';
import { SseCursorTracker } from '@/client-runtime/sse-client';
import { ScopedCacheStore } from '@/client-runtime/scoped-cache';
import { resetRuntimeState } from '@/http';
import { UNIFORM_NOT_FOUND_BODY } from '@/http/errors';
import {
  ensureControlPlaneStarted,
  stopRuntimeControlPlane,
} from '@/http/integrated-adapters';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { GET as getHealth } from '../../app/api/v1/health/route';
import {
  DELETE as deleteSession,
  GET as getSession,
  POST as postSession,
} from '../../app/api/v1/session/route';
import { GET as getToday } from '../../app/api/v1/today/route';
import { GET as getOpportunities } from '../../app/api/v1/opportunities/route';
import { GET as getOpportunityById } from '../../app/api/v1/opportunities/[id]/route';
import { POST as postEvidence } from '../../app/api/v1/opportunities/[id]/evidence/route';
import { POST as postInvalidate } from '../../app/api/v1/opportunities/[id]/invalidate/route';
import {
  GET as getConversations,
  POST as postConversations,
} from '../../app/api/v1/conversations/route';
import {
  GET as getConversationMessages,
  POST as postConversationMessages,
} from '../../app/api/v1/conversations/[id]/messages/route';
import {
  GET as getWorkItems,
  POST as postWorkItems,
} from '../../app/api/v1/work-items/route';
import {
  GET as getWorkItemById,
  PATCH as patchWorkItemById,
} from '../../app/api/v1/work-items/[id]/route';
import {
  GET as getHandoffs,
  POST as postHandoffs,
} from '../../app/api/v1/work-items/[id]/handoffs/route';
import { GET as getInbox } from '../../app/api/v1/inbox/route';
import { POST as postInboxRead } from '../../app/api/v1/inbox/[id]/read/route';
import { GET as getSseStream } from '../../app/api/v1/events/stream/route';

function makeRequest(
  path: string,
  options: {
    method?: string;
    baseUrl?: string;
    cookie?: string;
    actorId?: string;
    tenantId?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers(options.headers);
  if (options.cookie) {
    headers.set('cookie', options.cookie);
  }
  if (options.actorId) {
    headers.set('x-opcorbit-actor', options.actorId);
  }
  if (options.tenantId) {
    headers.set('x-opcorbit-tenant', options.tenantId);
  }
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  const baseUrl = options.baseUrl ?? 'http://localhost:3000';
  return new Request(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

async function loginSignedCookie(
  actorId: string,
  opts?: { https?: boolean },
): Promise<{ cookiePair: string; setCookieHeader: string }> {
  const res = await postSession(
    makeRequest('/api/v1/session', {
      method: 'POST',
      baseUrl: opts?.https ? 'https://opcorbit.local' : 'http://localhost:3000',
      headers: opts?.https ? { 'x-forwarded-proto': 'https' } : undefined,
      body: {
        actorId,
        passcode: getSyntheticActorTestPasscode(actorId),
      },
    }),
  );
  expect(res.status).toBe(201);
  const setCookieHeader = res.headers.get('set-cookie') ?? '';
  const cookiePair = setCookieHeader.split(';')[0]!;
  return { cookiePair, setCookieHeader };
}

function parseSseText(raw: string): Array<{
  id?: string;
  event?: string;
  data: unknown;
}> {
  const blocks = raw
    .split('\n\n')
    .map((b) => b.trim())
    .filter(Boolean);
  return blocks.map((block) => {
    const lines = block.split('\n');
    let id: string | undefined;
    let event: string | undefined;
    let dataLine = '';
    for (const line of lines) {
      if (line.startsWith('id: ')) id = line.slice(4);
      if (line.startsWith('event: ')) event = line.slice(7);
      if (line.startsWith('data: ')) dataLine += line.slice(6);
    }
    return { id, event, data: dataLine ? JSON.parse(dataLine) : null };
  });
}

function makeMockByokSseBytes(toolName: string, args: Record<string, unknown>): Uint8Array {
  const events = [
    JSON.stringify({
      seq: 0,
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_http_byok_01',
                function: { name: toolName, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    }),
    '[DONE]',
  ];
  return Buffer.from(events.map((e) => `data: ${e}\n\n`).join(''), 'utf8');
}

function makeMockVllmJsonBytes(toolName: string, args: Record<string, unknown>): Uint8Array {
  return Buffer.from(
    JSON.stringify({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            tool_calls: [
              {
                id: 'call_http_vllm_01',
                function: { name: toolName, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    }),
    'utf8',
  );
}

describe('Role U + Y-R0 — Hardened /api/v1 Auth, C01 Control Plane, G05 404, Mandatory Preconditions, SSE & R0 Handoff', () => {
  beforeEach(async () => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
    if (process.env.DATABASE_URL_TEST) {
      const pool = createAppPool({ DATABASE_URL: process.env.DATABASE_URL_TEST });
      try {
        const storage = createAppStorageFromPool(pool);
        await seedSyntheticFixtures(storage.db, { resetMutableState: true });
      } finally {
        await pool.end();
      }
    }
    resetRuntimeState();
  });

  afterAll(async () => {
    await stopRuntimeControlPlane();
  });

  it('enforces spoof-proof auth (rejects bare actorId login & x-opcorbit-actor bypass), sets Secure HMAC cookie on HTTPS, and reports truthful live health', async () => {
    await stopRuntimeControlPlane();

    // Before startControlPlane -> health MUST report degraded and NOT advertise /control/v1/revoke
    const healthBefore = await getHealth(makeRequest('/api/v1/health'));
    expect(healthBefore.status).toBe(200);
    const healthBeforeJson = await healthBefore.json();
    expect(healthBeforeJson.data.status).toBe('degraded');
    expect(healthBeforeJson.data.controlPlaneListening).toBe(false);
    expect(healthBeforeJson.data.controlRevokePath).toBeNull();

    // After ensureControlPlaneStarted -> health truthfully reports healthy + live listening endpoint
    await ensureControlPlaneStarted();
    const healthAfter = await getHealth(makeRequest('/api/v1/health'));
    expect(healthAfter.status).toBe(200);
    const healthAfterJson = await healthAfter.json();
    expect(healthAfterJson.ok).toBe(true);
    expect(healthAfterJson.data.status).toBe('healthy');
    expect(healthAfterJson.data.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
    expect(healthAfterJson.data.controlPlaneListening).toBe(true);
    expect(healthAfterJson.data.controlRevokePath).toBe('/control/v1/revoke');

    // (a) Bare {"actorId":"approver_a"} login MUST return 401 UNAUTHORIZED (P0-1)
    const bareLoginRes = await postSession(
      makeRequest('/api/v1/session', {
        method: 'POST',
        body: { actorId: 'approver_a' },
      }),
    );
    expect(bareLoginRes.status).toBe(401);
    const bareLoginJson = await bareLoginRes.json();
    expect(bareLoginJson.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(bareLoginJson.clearClientCache).toBe(true);

    // Wrong passcode MUST return 401
    const badPassRes = await postSession(
      makeRequest('/api/v1/session', {
        method: 'POST',
        body: { actorId: 'approver_a', passcode: 'invalid-passcode' },
      }),
    );
    expect(badPassRes.status).toBe(401);

    // (b) x-opcorbit-actor header bypass MUST return 401 when OPCORBIT_ALLOW_TEST_ACTOR_HEADER !== '1'
    const spoofedHeaderRes = await getSession(
      makeRequest('/api/v1/session', { actorId: 'approver_a' }),
    );
    expect(spoofedHeaderRes.status).toBe(401);
    expect((await spoofedHeaderRes.json()).clearClientCache).toBe(true);

    // (c) Real credential login over HTTPS -> issues HMAC-signed HttpOnly; Secure cookie
    const { cookiePair, setCookieHeader } = await loginSignedCookie('approver_a', {
      https: true,
    });
    expect(cookiePair).toMatch(/^opcorbit_session=sess_[a-f0-9]+\.[A-Za-z0-9_-]+$/);
    expect(setCookieHeader.toLowerCase()).toContain('httponly');
    expect(setCookieHeader.toLowerCase()).toContain('secure');

    // Tampered cookie signature -> 401
    const tamperedCookie = `${cookiePair.slice(0, -2)}XX`;
    const tamperedRes = await getSession(
      makeRequest('/api/v1/session', { cookie: tamperedCookie }),
    );
    expect(tamperedRes.status).toBe(401);

    // Valid signed cookie authenticates cleanly
    const activeRes = await getSession(
      makeRequest('/api/v1/session', { cookie: cookiePair }),
    );
    expect(activeRes.status).toBe(200);
    const activeJson = await activeRes.json();
    expect(activeJson.data.actor.actorId).toBe('approver_a');

    // Logout revokes session -> subsequent request returns 401 + clearClientCache=true
    const logoutRes = await deleteSession(
      makeRequest('/api/v1/session', {
        method: 'DELETE',
        cookie: cookiePair,
        headers: { 'idempotency-key': 'idem-logout-sse-1', 'if-match': '"v1"' },
      }),
    );
    expect(logoutRes.status).toBe(200);
    const revokedRes = await getSession(
      makeRequest('/api/v1/session', { cookie: cookiePair }),
    );
    expect(revokedRes.status).toBe(401);
    expect((await revokedRes.json()).clearClientCache).toBe(true);
  });

  it('enforces G05 100% byte-identical 404 body (even with different requestIds) with requestId strictly in x-request-id header (P2-6)', async () => {
    const { cookiePair: unauthCookie } = await loginSignedCookie('unauthorized_c');
    const { cookiePair: approverCookie } = await loginSignedCookie('approver_a');

    // Different x-request-id headers MUST STILL produce 100% byte-identical 404 JSON body!
    const unauthAlphaRes = await getOpportunityById(
      makeRequest('/api/v1/opportunities/opp_alpha_001', {
        cookie: unauthCookie,
        headers: { 'x-request-id': 'req_g05_probe_alpha_01' },
      }),
      { params: Promise.resolve({ id: 'opp_alpha_001' }) },
    );
    const nonexistentRes = await getOpportunityById(
      makeRequest('/api/v1/opportunities/opp_does_not_exist_999', {
        cookie: unauthCookie,
        headers: { 'x-request-id': 'req_g05_probe_missing_02' },
      }),
      { params: Promise.resolve({ id: 'opp_does_not_exist_999' }) },
    );

    expect(unauthAlphaRes.status).toBe(404);
    expect(nonexistentRes.status).toBe(404);
    expect(unauthAlphaRes.headers.get('x-request-id')).toBe('req_g05_probe_alpha_01');
    expect(nonexistentRes.headers.get('x-request-id')).toBe('req_g05_probe_missing_02');

    const rawUnauthAlpha = await unauthAlphaRes.text();
    const rawNonexistent = await nonexistentRes.text();
    expect(rawUnauthAlpha).toBe(UNIFORM_NOT_FOUND_BODY);
    expect(rawUnauthAlpha).toBe(rawNonexistent);

    // approver_a accessing opp_beta_002 -> exact same byte-identical 404 body
    const approverBetaRes = await getOpportunityById(
      makeRequest('/api/v1/opportunities/opp_beta_002', {
        cookie: approverCookie,
        headers: { 'x-request-id': 'req_g05_probe_beta_03' },
      }),
      { params: Promise.resolve({ id: 'opp_beta_002' }) },
    );
    expect(approverBetaRes.status).toBe(404);
    expect(await approverBetaRes.text()).toBe(UNIFORM_NOT_FOUND_BODY);

    // Scoped search on /api/v1/today never leaks unauthorized canary or counts
    const todaySearch = await getToday(
      makeRequest('/api/v1/today?q=SYNTH_ALPHA_CANARY_901A', {
        cookie: unauthCookie,
      }),
    );
    expect(todaySearch.status).toBe(200);
    const todayJson = await todaySearch.json();
    expect(todayJson.data.opportunities).toHaveLength(0);
    expect(JSON.stringify(todayJson)).not.toContain('opp_alpha_001');

    // Scoped /api/v1/today?opportunityId=opp_alpha_001 for unauthorized_c -> byte-identical 404
    const todayScopedUnauth = await getToday(
      makeRequest('/api/v1/today?opportunityId=opp_alpha_001', {
        cookie: unauthCookie,
      }),
    );
    expect(todayScopedUnauth.status).toBe(404);
    expect(await todayScopedUnauth.text()).toBe(UNIFORM_NOT_FOUND_BODY);
  });

  it('enforces mandatory If-Match (412 PRECONDITION_REQUIRED) and Idempotency-Key (400 IDEMPOTENCY_KEY_REQUIRED) on mutations + US-038 isolation (P1-7)', async () => {
    const { cookiePair: approverCookie } = await loginSignedCookie('approver_a');
    const { cookiePair: unauthCookie } = await loginSignedCookie('unauthorized_c');

    // Missing Idempotency-Key on /invalidate -> 400 IDEMPOTENCY_KEY_REQUIRED
    const missingIdemInv = await postInvalidate(
      makeRequest('/api/v1/opportunities/opp_alpha_001/invalidate', {
        method: 'POST',
        cookie: approverCookie,
        headers: { 'if-match': '"v1"' },
        body: { triggerReason: 'evidence_revised' },
      }),
      { params: Promise.resolve({ id: 'opp_alpha_001' }) },
    );
    expect(missingIdemInv.status).toBe(400);
    expect((await missingIdemInv.json()).code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // Missing If-Match on /invalidate -> 412 PRECONDITION_REQUIRED
    const missingIfMatchInv = await postInvalidate(
      makeRequest('/api/v1/opportunities/opp_alpha_001/invalidate', {
        method: 'POST',
        cookie: approverCookie,
        headers: { 'idempotency-key': 'idem_inv_missing_etag_01' },
        body: { triggerReason: 'evidence_revised' },
      }),
      { params: Promise.resolve({ id: 'opp_alpha_001' }) },
    );
    expect(missingIfMatchInv.status).toBe(412);
    expect((await missingIfMatchInv.json()).code).toBe('PRECONDITION_REQUIRED');

    // Mismatched If-Match on /evidence -> 412 PRECONDITION_VERSION_MISMATCH
    const mismatchRes = await postEvidence(
      makeRequest('/api/v1/opportunities/opp_alpha_001/evidence', {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v99"',
          'idempotency-key': 'idem_ev_001',
          'x-operation-id': 'op_ev_000001',
        },
        body: {
          sourceTitle: '买单人预算确认函',
          excerpt: '已补充买单人书面预算核认。',
        },
      }),
      { params: Promise.resolve({ id: 'opp_alpha_001' }) },
    );
    expect(mismatchRes.status).toBe(412);
    expect((await mismatchRes.json()).code).toBe('PRECONDITION_VERSION_MISMATCH');

    // Valid If-Match "v1" -> 201 + bumps version to 2 + invalidates Opp A ONLY
    const evidencePayload = {
      sourceTitle: '买单人预算确认函',
      excerpt: '已补充买单人书面预算核认。',
    };
    const okRes = await postEvidence(
      makeRequest('/api/v1/opportunities/opp_alpha_001/evidence', {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_ev_002',
          'x-operation-id': 'op_ev_000002',
        },
        body: evidencePayload,
      }),
      { params: Promise.resolve({ id: 'opp_alpha_001' }) },
    );
    expect(okRes.status).toBe(201);
    const okJson = await okRes.json();
    expect(okJson.data.opportunity.evidenceVersion).toBe(2);

    const projection = FrontendAuthorizedProjectionSchema.parse(
      okJson.data.authorizedProjection,
    );
    expect(projection.authorizedInvalidatedReleaseIds).toEqual([
      'rel_alpha_visible_001',
    ]);
    expect(projection.authorizedInvalidatedArtifactIds).toEqual([
      'art_alpha_visible_001',
    ]);
    expect(projection.authorizedVisibleInvalidatedCount).toBe(2);
    expect(projection.hiddenDependencyMetadataPresent).toBe(false);

    // Exact replay with same Idempotency-Key + same body returns cached 201
    const replayRes = await postEvidence(
      makeRequest('/api/v1/opportunities/opp_alpha_001/evidence', {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_ev_002',
          'x-operation-id': 'op_ev_000002',
        },
        body: evidencePayload,
      }),
      { params: Promise.resolve({ id: 'opp_alpha_001' }) },
    );
    expect(replayRes.status).toBe(201);
    expect(replayRes.headers.get('x-idempotency-replayed')).toBe('true');

    // Same Idempotency-Key + altered params -> 409 CONFLICT
    const conflictRes = await postEvidence(
      makeRequest('/api/v1/opportunities/opp_alpha_001/evidence', {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'idem_ev_002',
          'x-operation-id': 'op_ev_000002',
        },
        body: {
          sourceTitle: '篡改后的证据标题',
          excerpt: '参数被修改，必须报 409 冲突。',
        },
      }),
      { params: Promise.resolve({ id: 'opp_alpha_001' }) },
    );
    expect(conflictRes.status).toBe(409);

    // Verify Opp B is 100% untouched
    const oppBRes = await getOpportunityById(
      makeRequest('/api/v1/opportunities/opp_beta_002', {
        cookie: unauthCookie,
      }),
      { params: Promise.resolve({ id: 'opp_beta_002' }) },
    );
    expect(oppBRes.status).toBe(200);
    const oppBJson = await oppBRes.json();
    expect(oppBJson.data.opportunity.evidenceVersion).toBe(1);
    expect(oppBJson.data.opportunity.releases[0].status).toBe('active');
  });

  it('streams strictly authorized SSE projections (zero hidden leaks) and detects Last-Event-ID gaps', async () => {
    resetRuntimeState({ maxSseHistoryPerActor: 2 });
    const { cookiePair: approverCookie } = await loginSignedCookie('approver_a');
    const { cookiePair: unauthCookie } = await loginSignedCookie('unauthorized_c');

    for (let i = 1; i <= 4; i += 1) {
      const invRes = await postInvalidate(
        makeRequest('/api/v1/opportunities/opp_alpha_001/invalidate', {
          method: 'POST',
          cookie: approverCookie,
          headers: {
            'if-match': `"v${i}"`,
            'idempotency-key': `idem_sse_inv_${i}`,
          },
          body: {
            triggerReason:
              i === 4 ? 'policy_epoch_bumped' : 'evidence_revised',
          },
        }),
        { params: Promise.resolve({ id: 'opp_alpha_001' }) },
      );
      expect(invRes.status).toBe(200);
    }

    // unauthorized_c must see ZERO SSE events from opp_alpha_001
    const unauthStreamRes = await getSseStream(
      makeRequest('/api/v1/events/stream?once=1', { cookie: unauthCookie }),
    );
    expect(unauthStreamRes.status).toBe(200);
    expect(parseSseText(await unauthStreamRes.text())).toHaveLength(0);

    // approver_a reconnecting from Last-Event-ID: 1 hits gap (retained are [3, 4])
    const gapStreamRes = await getSseStream(
      makeRequest('/api/v1/events/stream?once=1', {
        cookie: approverCookie,
        headers: { 'last-event-id': 'cur_tenant_synth_001_approver_a_1' },
      }),
    );
    expect(gapStreamRes.status).toBe(200);
    const gapEvents = parseSseText(await gapStreamRes.text());
    expect(gapEvents[0]?.event).toBe('resync');
    expect((gapEvents[0]?.data as { gapDetected: boolean }).gapDetected).toBe(true);

    const tracker = new SseCursorTracker(new ScopedCacheStore());
    const dataFrames = gapEvents.filter((e) => e.event !== 'resync');
    expect(dataFrames).toHaveLength(2);
    for (const item of dataFrames) {
      const frame = SseEventFrameSchema.parse(item.data);
      expect(frame.authorizedVisibleCount).toBe(2);
      expect(frame.projectionScope).toBe('caller_authorized_only');
      expect(tracker.ingestRaw(frame).action).toBe('applied');
    }
  });

  it('fails closed on unconfigured conversation turns (zero fake receipts) and executes real raw-capture + ticket + OS sandbox when configured (P0-3)', async () => {
    const runtime = resetRuntimeState();
    const { cookiePair: approverCookie } = await loginSignedCookie('approver_a');
    const { cookiePair: reviewerCookie } = await loginSignedCookie('reviewer_b');

    const createRes = await postConversations(
      makeRequest('/api/v1/conversations', {
        method: 'POST',
        cookie: approverCookie,
        headers: { 'idempotency-key': 'idem_conv_create_01' },
        body: {
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          botId: 'bot_main',
          title: '商机 A 查证对话',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
        },
      }),
    );
    expect(createRes.status).toBe(201);
    const createJson = await createRes.json();
    expect(createJson.data.preSelectZeroCall).toBe(true);
    expect(createJson.data.modelCallsExecuted).toBe(0);
    const conversationId = createJson.data.conversation.conversationId as string;

    // Without configured upstream/BYOS transport -> MUST FAIL CLOSED with 503 (never 422 or fake 201!)
    const unconfiguredTurn = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_conv_unconf_01',
        },
        body: { content: '未配置上游时必须失败关闭' },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(unconfiguredTurn.status).toBe(503);
    expect((await unconfiguredTurn.json()).message).toContain(
      'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
    );

    // Configure real mock raw transports (flowing through parseStrictJson + TicketEgressGuard + darwin Seatbelt!)
    runtime.conversations.configureExecution({
      byos: {
        syncTransport: ({ client, content }) => ({
          exitCode: 0,
          stdout: `sandboxed-${client}-verified:${content}`,
          stderr: '',
        }),
      },
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-byok-placeholder',
        transport: async () =>
          makeMockByokSseBytes('verify_opportunity', {
            opportunityId: 'opp_alpha_001',
          }),
      },
      n1xVllm: {
        endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
        serverToolParserName: 'qwen3_hermes_tool_parser',
        responseFormat: 'json',
        transport: async () =>
          makeMockVllmJsonBytes('verify_opportunity', {
            opportunityId: 'opp_alpha_001',
          }),
      },
    });

    // Pre-selecting codex executes 0 model calls (v1 -> v2)
    const preselectRes = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'test-key-1',
        },
        body: {
          action: 'preselect_mode',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
        },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(preselectRes.status).toBe(200);
    expect((await preselectRes.json()).data.modelCallsExecuted).toBe(0);

    // BYOS turn with configured sandboxed transport -> stamps verbatim INTERNAL_SELF_USE_NOTICE (v2 -> v3)
    const turnRes = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'test-key-2',
        },
        body: { content: '请汇总商机 A 报价冲突证据' },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    if (process.platform === 'linux' && turnRes.status === 503) {
      expect(await turnRes.json()).toMatchObject({ ok: false, code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK' });
      expect(runtime.conversations.getConversation('tenant_synth_001', 'approver_a', conversationId)?.messages).toEqual([]);
      return;
    }
    expect(turnRes.status, await turnRes.clone().text()).toBe(201);
    const turnJson = await turnRes.json();
    expect(turnJson.data.receipt.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );
    expect(turnJson.data.receipt.retryInterceptionGuaranteed).toBe(false);
    expect(turnJson.data.receipt.externalCustomerDeliveryBlocked).toBe(true);
    expect(turnJson.data.receipt.sandboxMechanism).toBe(process.platform === 'linux' ? 'seccomp_bpf' : 'seatbelt_profile');

    // Switching to BYOK without explicit reauthConfirmed must fail (409)
    const switchBlocked = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v3"',
          'idempotency-key': 'idem_conv_sw_blocked',
        },
        body: { action: 'preselect_mode', executionMode: 'byok' },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(switchBlocked.status).toBe(409);

    // Explicit reauthConfirmed switches cleanly to BYOK & executes real SSE raw-capture + ticket + sandbox (v3 -> v4)
    const switchOk = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v3"',
          'idempotency-key': 'idem_conv_sw_byok',
        },
        body: {
          action: 'preselect_mode',
          executionMode: 'byok',
          reauthConfirmed: true,
        },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(switchOk.status).toBe(200);

    // BYOK turn (v4 -> v5)
    const byokTurn = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v4"',
          'idempotency-key': 'test-key-4',
        },
        body: { content: '使用企业 BYOK 核查' },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(byokTurn.status).toBe(201);
    const byokTurnJson = await byokTurn.json();
    expect(byokTurnJson.data.receipt.rawCaptureSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(byokTurnJson.data.receipt.ticketId).toMatch(/^tkt_/);
    if (process.platform === 'darwin') expect(byokTurnJson.data.receipt.sandboxProfileDigest).toMatch(/^[a-f0-9]{64}$/);

    // Explain-existing-only turn executes 0 model calls (v5 -> v6)
    const explainRes = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v5"',
          'idempotency-key': 'test-key-5',
        },
        body: { content: '解释已有依据来源', explainExistingOnly: true },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(explainRes.status).toBe(201);
    expect((await explainRes.json()).data.receipt.modelCallsExecuted).toBe(0);

    // Switch to N1X vLLM and execute real vLLM raw capture + ticket + sandbox (v6 -> v7 -> v8)
    const switchN1x = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v6"',
          'idempotency-key': 'test-key-6',
        },
        body: {
          action: 'preselect_mode',
          executionMode: 'n1x_vllm',
          reauthConfirmed: true,
        },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(switchN1x.status).toBe(200);
    const n1xTurn = await postConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v7"',
          'idempotency-key': 'test-key-7',
        },
        body: { content: '使用 N1X 私有化通道复核' },
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(n1xTurn.status).toBe(201);
    const n1xTurnJson = await n1xTurn.json();
    expect(n1xTurnJson.data.receipt.executionMode).toBe('n1x_vllm');
    expect(n1xTurnJson.data.receipt.rawCaptureSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(n1xTurnJson.data.receipt.ticketId).toMatch(/^tkt_/);
    expect(n1xTurnJson.data.receipt.internalSelfUseNotice).toBeNull();

    // Scoped actor isolation on conversations
    const listRes = await getConversations(
      makeRequest('/api/v1/conversations', { cookie: approverCookie }),
    );
    expect((await listRes.json()).data.count).toBe(1);
    const otherActorRes = await getConversationMessages(
      makeRequest(`/api/v1/conversations/${conversationId}/messages`, {
        cookie: reviewerCookie,
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    expect(otherActorRes.status).toBe(404);
    expect(await otherActorRes.text()).toBe(UNIFORM_NOT_FOUND_BODY);
  });

  it('supports work-items API with mandatory If-Match/Idempotency-Key, R0 dual-target handoff receipts, and inbox read-does-not-close guard', async () => {
    const { cookiePair: approverCookie } = await loginSignedCookie('approver_a');
    const { cookiePair: unauthCookie } = await loginSignedCookie('unauthorized_c');

    const listOpps = await getOpportunities(
      makeRequest('/api/v1/opportunities', { cookie: approverCookie }),
    );
    expect((await listOpps.json()).data.authorizedTotalCount).toBe(1);

    const listWi = await getWorkItems(
      makeRequest('/api/v1/work-items', { cookie: approverCookie }),
    );
    expect((await listWi.json()).data.authorizedTotalCount).toBe(1);

    // Reject creating >8 node work graph via API
    const tooManyRes = await postWorkItems(
      makeRequest('/api/v1/work-items', {
        method: 'POST',
        cookie: approverCookie,
        headers: { 'idempotency-key': 'idem_wi_over_limit_01' },
        body: {
          workItemId: 'wi_over_limit',
          nodes: Array.from({ length: 9 }, (_, i) => ({
            nodeId: `n_${i + 1}`,
            kind: 'branch_execution',
            title: `Node ${i + 1}`,
            dependsOnNodeIds: [],
            requiredForClosure: true,
            budgetCapCents: 100,
            status: 'queued',
            executionId: null,
          })),
        },
      }),
    );
    expect(tooManyRes.status).toBe(422);

    const wiRes = await getWorkItemById(
      makeRequest('/api/v1/work-items/wi_alpha_001', { cookie: approverCookie }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(wiRes.status).toBe(200);

    // P1-7: Missing Idempotency-Key on PATCH work-item -> 400 IDEMPOTENCY_KEY_REQUIRED
    const missingIdemWi = await patchWorkItemById(
      makeRequest('/api/v1/work-items/wi_alpha_001', {
        method: 'PATCH',
        cookie: approverCookie,
        headers: { 'if-match': '"v1"' },
        body: {
          action: 'dispatch',
          nodeId: 'n2_branch_quote',
          executionId: 'exec_quote_001',
        },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(missingIdemWi.status).toBe(400);
    expect((await missingIdemWi.json()).code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // P1-7: Missing If-Match on PATCH work-item -> 412 PRECONDITION_REQUIRED
    const missingIfMatchWi = await patchWorkItemById(
      makeRequest('/api/v1/work-items/wi_alpha_001', {
        method: 'PATCH',
        cookie: approverCookie,
        headers: { 'idempotency-key': 'idem_wi_no_etag' },
        body: {
          action: 'dispatch',
          nodeId: 'n2_branch_quote',
          executionId: 'exec_quote_001',
        },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(missingIfMatchWi.status).toBe(412);
    expect((await missingIfMatchWi.json()).code).toBe('PRECONDITION_REQUIRED');

    // Valid dispatch 1 -> 200; second concurrent dispatch -> 409
    const dispatch1 = await patchWorkItemById(
      makeRequest('/api/v1/work-items/wi_alpha_001', {
        method: 'PATCH',
        cookie: approverCookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_wi_dispatch_1',
        },
        body: {
          action: 'dispatch',
          nodeId: 'n2_branch_quote',
          executionId: 'exec_quote_001',
        },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(dispatch1.status).toBe(200);

    const dispatch2 = await patchWorkItemById(
      makeRequest('/api/v1/work-items/wi_alpha_001', {
        method: 'PATCH',
        cookie: approverCookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'idem_wi_dispatch_2',
        },
        body: {
          action: 'dispatch',
          nodeId: 'n3_branch_device',
          executionId: 'exec_device_001',
        },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(dispatch2.status).toBe(409);

    // R0 Dual-Target Handoff
    const handoffRes = await postHandoffs(
      makeRequest('/api/v1/work-items/wi_alpha_001/handoffs', {
        method: 'POST',
        cookie: approverCookie,
        headers: { 'idempotency-key': 'idem-handoff-create-1', 'if-match': '"v2"' },
        body: {
          handoffGroupId: 'hgrp_alpha_r0_01',
          sourceThreadId: 'thr_root_alpha_01',
          sourceVersion: 1,
          approvalVersion: 1,
          sharedExcerptDigest: 'a'.repeat(64),
          targets: [
            {
              targetRoleLabel: 'UI 交互复核',
              targetKind: 'in_product_thread',
              targetThreadId: 'thr_ui_target_01',
              gateId: 'gate_ui_review',
              returnLocation: 'workboard/wi_alpha_001/ui',
              requiredReturnFields: ['ui_diff_digest'],
            },
            {
              targetRoleLabel: '架构边界复核',
              targetKind: 'in_product_thread',
              targetThreadId: 'thr_arch_target_02',
              gateId: 'gate_arch_review',
              returnLocation: 'workboard/wi_alpha_001/arch',
              requiredReturnFields: ['contract_boundary_ok'],
            },
          ],
        },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(handoffRes.status).toBe(201);
    const handoff = (await handoffRes.json()).data.handoff;
    const uiHandoffId = handoff.handoffIdsByTarget['thr_ui_target_01'] as string;
    const archHandoffId = handoff.handoffIdsByTarget['thr_arch_target_02'] as string;
    expect(uiHandoffId).not.toBe(archHandoffId);

    const replyOk = await postHandoffs(
      makeRequest('/api/v1/work-items/wi_alpha_001/handoffs', {
        method: 'POST',
        cookie: approverCookie,
        headers: { 'idempotency-key': 'key-r1', 'if-match': '"v2"' },
        body: {
          action: 'reply',
          handoffId: uiHandoffId,
          gateId: 'gate_ui_review',
          targetThreadId: 'thr_ui_target_01',
          returnedForSourceVersion: 1,
          returnPayloadDigest: 'b'.repeat(64),
          returnLocation: 'workboard/wi_alpha_001/ui',
        },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(replyOk.status).toBe(200);
    expect((await replyOk.json()).data.handoffReturn.unlocksGate).toBe(true);

    // Tighten/revoke bumps workRev to 2 (requires If-Match + Idempotency-Key)
    const tightenRes = await patchWorkItemById(
      makeRequest('/api/v1/work-items/wi_alpha_001', {
        method: 'PATCH',
        cookie: approverCookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'idem_wi_tighten_01',
        },
        body: { action: 'tighten', reason: 'user_stop_or_plan_only' },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(tightenRes.status).toBe(200);

    const staleReply = await postHandoffs(
      makeRequest('/api/v1/work-items/wi_alpha_001/handoffs', {
        method: 'POST',
        cookie: approverCookie,
        headers: { 'idempotency-key': 'key-s1', 'if-match': '"v3"' },
        body: {
          action: 'reply',
          handoffId: archHandoffId,
          gateId: 'gate_arch_review',
          targetThreadId: 'thr_arch_target_02',
          returnedForSourceVersion: 1,
          returnPayloadDigest: 'c'.repeat(64),
          returnLocation: 'workboard/wi_alpha_001/arch',
        },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(staleReply.status).toBe(200);
    expect((await staleReply.json()).data.handoffReturn.unlocksGate).toBe(false);

    const listHandoffs = await getHandoffs(
      makeRequest('/api/v1/work-items/wi_alpha_001/handoffs', {
        cookie: approverCookie,
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect((await listHandoffs.json()).data.count).toBe(1);

    // Re-authenticate after tighten C01 control-epoch bump before testing inbox read-does-not-close guard ("已读不代签")
    const freshApproverCookie = (await loginSignedCookie('approver_a')).cookiePair;
    const inboxRes = await getInbox(
      makeRequest('/api/v1/inbox', { cookie: freshApproverCookie }),
    );
    const inboxJson = await inboxRes.json();
    expect(inboxJson.data.items).toHaveLength(1);
    const inboxId = inboxJson.data.items[0].inboxId as string;

    const readRes = await postInboxRead(
      makeRequest(`/api/v1/inbox/${inboxId}/read`, {
        method: 'POST',
        cookie: freshApproverCookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_inbox_read_01',
        },
      }),
      { params: Promise.resolve({ id: inboxId }) },
    );
    expect(readRes.status).toBe(200);
    const readJson = await readRes.json();
    expect(readJson.data.item.isRead).toBe(true);
    expect(readJson.data.readDoesNotClose).toBe(true);
    expect(readJson.data.closed).toBe(false);
    expect(readJson.data.approvalSigned).toBe(false);

    // Unauthorized actor trying to mark another actor's inbox item read -> uniform byte-identical 404
    const unauthRead = await postInboxRead(
      makeRequest(`/api/v1/inbox/${inboxId}/read`, {
        method: 'POST',
        cookie: unauthCookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_inbox_read_unauth',
        },
      }),
      { params: Promise.resolve({ id: inboxId }) },
    );
    expect(unauthRead.status).toBe(404);
    expect(await unauthRead.text()).toBe(UNIFORM_NOT_FOUND_BODY);
  });
});
