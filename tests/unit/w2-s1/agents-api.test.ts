import { beforeEach, describe, expect, it } from 'vitest';
import {
  GET as getAgents,
  POST as postAgents,
} from '../../../app/api/v1/agents/route';
import {
  GET as getAgentById,
  PATCH as patchAgentById,
} from '../../../app/api/v1/agents/[id]/route';
import { POST as postCloneAgent } from '../../../app/api/v1/agents/[id]/clone/route';
import {
  AgentLifecycleService,
  InMemoryAgentRepository,
  resetAgentLifecycleService,
} from '@/domain/agents';
import { resetRuntimeState } from '@/http';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

let AUTH_HEADERS_A: Record<string, string> = {};
let AUTH_HEADERS_OWNER: Record<string, string> = {};
let AUTH_HEADERS_CROSS_PROJECT: Record<string, string> = {};

describe('Wave 2 Slot 1 · /api/v1/agents/** REST API Handlers', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetAgentLifecycleService(
      new AgentLifecycleService(new InMemoryAgentRepository()),
    );
    AUTH_HEADERS_A = createSignedAuthHeaders('approver_a', {
      'x-opcorbit-tenant': 'tenant_synth_001',
    });
    AUTH_HEADERS_OWNER = createSignedAuthHeaders('single_sme_owner', {
      'x-opcorbit-tenant': 'tenant_synth_001',
    });
    AUTH_HEADERS_CROSS_PROJECT = createSignedAuthHeaders('unauthorized_c', {
      'x-opcorbit-tenant': 'tenant_synth_001',
    });
  });

  it('returns 401 with clearClientCache=true when unauthenticated', async () => {
    const res = await getAgents(new Request('http://localhost/api/v1/agents'));
    expect(res.status).toBe(401);
    const body = (await res.json()) as {
      ok: false;
      code: string;
      clearClientCache: boolean;
    };
    expect(body.ok).toBe(false);
    expect(body.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(body.clearClientCache).toBe(true);
  });

  it('supports GET /api/v1/agents and POST template, blank, and NL preview-only draft flows with idempotency', async () => {
    // 1. GET returns templates & channels
    const listRes = await getAgents(
      new Request('http://localhost/api/v1/agents', { headers: AUTH_HEADERS_A }),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: true;
      data: {
        bots: unknown[];
        templates: Array<{ templateId: string }>;
        channels: Array<{ channelId: string; autoConnectForbidden: boolean }>;
      };
    };
    expect(listBody.data.templates.length).toBe(4);
    expect(listBody.data.channels.every((c) => c.autoConnectForbidden)).toBe(
      true,
    );

    // 2. POST create_from_template with Idempotency-Key & operationId
    const createReqInit = {
      method: 'POST',
      headers: {
        ...AUTH_HEADERS_A,
        'idempotency-key': 'idem_tpl_001',
        'x-operation-id': 'op_tpl_create_001',
      },
      body: JSON.stringify({
        action: 'create_from_template',
        projectId: 'proj_synth_pilot_a',
        templateId: 'tpl_opp_03',
        displayName: 'API 模板查证助手',
      }),
    };

    const createRes1 = await postAgents(
      new Request('http://localhost/api/v1/agents', createReqInit),
    );
    expect(createRes1.status).toBe(201);
    expect(createRes1.headers.get('etag')).toBe('"v1"');

    // Replay same idempotency key returns cached response
    const createRes2 = await postAgents(
      new Request('http://localhost/api/v1/agents', createReqInit),
    );
    expect(createRes2.status).toBe(201);
    expect(createRes2.headers.get('x-idempotency-replayed')).toBe('true');

    // Same idempotency key with altered params returns 409
    const conflictRes = await postAgents(
      new Request('http://localhost/api/v1/agents', {
        method: 'POST',
        headers: {
          ...AUTH_HEADERS_A,
          'idempotency-key': 'idem_tpl_001',
        },
        body: JSON.stringify({
          action: 'create_from_template',
          projectId: 'proj_synth_pilot_a',
          templateId: 'tpl_opp_03',
          displayName: '被篡改的名称',
        }),
      }),
    );
    expect(conflictRes.status).toBe(409);

    // 3. POST draft_natural_language returns preview only (saved=false, autoAuthorized=false)
    const nlRes = await postAgents(
      new Request('http://localhost/api/v1/agents', {
        method: 'POST',
        headers: { ...AUTH_HEADERS_A, 'idempotency-key': 'idem_nl_draft_01' },
        body: JSON.stringify({
          action: 'draft_natural_language',
          projectId: 'proj_synth_pilot_a',
          naturalLanguagePrompt: '把培训笔记整理成三道复习题，每题附答案',
        }),
      }),
    );
    expect(nlRes.status).toBe(200);
    const nlBody = (await nlRes.json()) as {
      ok: true;
      data: {
        previewOnly: true;
        saved: false;
        autoAuthorized: false;
        draft: Record<string, unknown>;
      };
    };
    expect(nlBody.data.previewOnly).toBe(true);
    expect(nlBody.data.saved).toBe(false);
    expect(nlBody.data.autoAuthorized).toBe(false);
  });

  it('enforces G05 Uniform 404, If-Match 412, immutable revision publish, deactivate, and zero-inheritance clone via API', async () => {
    // Create blank bot in proj_synth_pilot_a
    const createRes = await postAgents(
      new Request('http://localhost/api/v1/agents', {
        method: 'POST',
        headers: { ...AUTH_HEADERS_OWNER, 'idempotency-key': 'idem_blank_bot_01' },
        body: JSON.stringify({
          action: 'create_blank',
          projectId: 'proj_synth_pilot_a',
          displayName: '项目甲通用助手',
          responsibility: '整理项目甲周报',
          outputFormat: '本周进展、风险、下周计划',
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      data: { bot: { bot: { botId: string; policyEpoch: number } } };
    };
    const botId = createdBody.data.bot.bot.botId;

    // Cross-project actor (unauthorized_c only has proj_synth_pilot_b) receives G05 Uniform 404
    const hiddenRes = await getAgentById(
      new Request(`http://localhost/api/v1/agents/${botId}`, {
        headers: AUTH_HEADERS_CROSS_PROJECT,
      }),
      { params: Promise.resolve({ id: botId }) },
    );
    expect(hiddenRes.status).toBe(404);
    const hiddenBody = (await hiddenRes.json()) as {
      code: string;
      message: string;
    };
    expect(hiddenBody.code).toBe('NOT_FOUND');
    expect(hiddenBody.message).toBe('Resource not found');

    // Authorize the bot first
    const authRes = await patchAgentById(
      new Request(`http://localhost/api/v1/agents/${botId}`, {
        method: 'PATCH',
        headers: {
          ...AUTH_HEADERS_OWNER,
          'if-match': '"v1"',
          'idempotency-key': 'idem_auth_001',
          'x-operation-id': 'op_auth_001',
        },
        body: JSON.stringify({
          action: 'authorize',
          grantIds: ['grt_api_source_001'],
        }),
      }),
      { params: Promise.resolve({ id: botId }) },
    );
    expect(authRes.status).toBe(200);

    // Publish revision with stale If-Match returns 412
    const stalePatchRes = await patchAgentById(
      new Request(`http://localhost/api/v1/agents/${botId}`, {
        method: 'PATCH',
        headers: {
          ...AUTH_HEADERS_OWNER,
          'if-match': '"v99"',
          'idempotency-key': 'idem-rev-stale-1',
          'x-operation-id': 'op_rev_stale_001',
        },
        body: JSON.stringify({
          action: 'publish_revision',
          changeSummary: '过期版本写入',
        }),
      }),
      { params: Promise.resolve({ id: botId }) },
    );
    expect(stalePatchRes.status).toBe(412);

    // Publish revision with valid If-Match succeeds & bumps ETag to "v2"
    const revRes = await patchAgentById(
      new Request(`http://localhost/api/v1/agents/${botId}`, {
        method: 'PATCH',
        headers: {
          ...AUTH_HEADERS_OWNER,
          'if-match': '"v1"',
          'idempotency-key': 'idem_rev_ok_001',
          'x-operation-id': 'op_rev_ok_001',
        },
        body: JSON.stringify({
          action: 'publish_revision',
          systemPrompt: '新版周报整理指令，严格列示风险责任人。',
          changeSummary: '发布 v2 周报格式',
        }),
      }),
      { params: Promise.resolve({ id: botId }) },
    );
    expect(revRes.status).toBe(200);
    expect(revRes.headers.get('etag')).toBe('"v2"');

    // Clone with same name rejected with 409 impersonation conflict (#05)
    const sameNameCloneRes = await postCloneAgent(
      new Request(`http://localhost/api/v1/agents/${botId}/clone`, {
        method: 'POST',
        headers: {
          ...AUTH_HEADERS_OWNER,
          'if-match': '"v2"',
          'idempotency-key': 'idem-clone-same-1',
        },
        body: JSON.stringify({
          targetProjectId: 'proj_synth_pilot_b',
          newDisplayName: '项目甲通用助手',
        }),
      }),
      { params: Promise.resolve({ id: botId }) },
    );
    expect(sameNameCloneRes.status).toBe(409);

    // Clone attempting to carry grants rejected with 422
    const leakedGrantCloneRes = await postCloneAgent(
      new Request(`http://localhost/api/v1/agents/${botId}/clone`, {
        method: 'POST',
        headers: {
          ...AUTH_HEADERS_OWNER,
          'if-match': '"v2"',
          'idempotency-key': 'idem-clone-leak-1',
        },
        body: JSON.stringify({
          targetProjectId: 'proj_synth_pilot_b',
          newDisplayName: '违规权限副本',
          copiedGrantIds: ['grt_api_source_001'],
        }),
      }),
      { params: Promise.resolve({ id: botId }) },
    );
    expect(leakedGrantCloneRes.status).toBe(422);

    // Clean zero-inheritance clone returns 201 with explicit zero counts & fresh auth requirement
    const cloneRes = await postCloneAgent(
      new Request(`http://localhost/api/v1/agents/${botId}/clone`, {
        method: 'POST',
        headers: {
          ...AUTH_HEADERS_OWNER,
          'if-match': '"v2"',
          'idempotency-key': 'idem-clone-ok-1',
          'x-operation-id': 'op_clone_ok_001',
        },
        body: JSON.stringify({
          targetProjectId: 'proj_synth_pilot_b',
          newDisplayName: '项目乙全新周报副本',
        }),
      }),
      { params: Promise.resolve({ id: botId }) },
    );
    expect(cloneRes.status).toBe(201);
    const cloneBody = (await cloneRes.json()) as {
      ok: true;
      data: {
        inheritedPermissionsCount: number;
        inheritedHistoryCount: number;
        inheritedCredentialsCount: number;
        inheritedCustomerInstructionsCount: number;
        inheritedLinkedOpportunitiesCount: number;
        requiresFreshAuthorization: boolean;
        provenanceBadge: string;
      };
    };
    expect(cloneBody.data.inheritedPermissionsCount).toBe(0);
    expect(cloneBody.data.inheritedHistoryCount).toBe(0);
    expect(cloneBody.data.inheritedCredentialsCount).toBe(0);
    expect(cloneBody.data.inheritedCustomerInstructionsCount).toBe(0);
    expect(cloneBody.data.inheritedLinkedOpportunitiesCount).toBe(0);
    expect(cloneBody.data.requiresFreshAuthorization).toBe(true);
    expect(cloneBody.data.provenanceBadge).toContain('零继承副本');

    // Deactivate source bot -> blocks runs while preserving audit
    const deactRes = await patchAgentById(
      new Request(`http://localhost/api/v1/agents/${botId}`, {
        method: 'PATCH',
        headers: {
          ...AUTH_HEADERS_OWNER,
          'if-match': `"v${createdBody.data.bot.bot.policyEpoch}"`,
          'idempotency-key': 'idem-deact-1',
          'x-operation-id': 'op_deact_001',
        },
        body: JSON.stringify({
          action: 'deactivate',
          reason: '项目甲已结项，正式停用并保留审计记录',
          ifMatchPolicyEpoch: createdBody.data.bot.bot.policyEpoch,
        }),
      }),
      { params: Promise.resolve({ id: botId }) },
    );
    expect(deactRes.status).toBe(200);
    const deactBody = (await deactRes.json()) as {
      data: {
        auditPreserved: boolean;
        dispatchGuard: { allowed: boolean };
        bot: { bot: { lifecycleStatus: string }; auditTrail: unknown[] };
      };
    };
    expect(deactBody.data.auditPreserved).toBe(true);
    expect(deactBody.data.dispatchGuard.allowed).toBe(false);
    expect(deactBody.data.bot.bot.lifecycleStatus).toBe('deactivated');
    expect(deactBody.data.bot.auditTrail.length).toBeGreaterThanOrEqual(2);
  });
});
