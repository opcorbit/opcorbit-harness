/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Immutable Negative-Control & Projection Tests (E2-01 & E2-02) for PR-2A:
 * Non-IP01 WB30 Workspace Read Projections (HC-01) & `GET /api/plane1/messages` sourceScope.
 *
 * All tests use real loopback `Plane1RuntimeServer` HTTP requests, real `Wb30Runtime`,
 * `quotaCollectors: []` (zero CLI spawns), and live `SystemClock` (+400d time-travel safe).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PLANE1_SESSION_TOKEN_HEADER,
  type Plane1ClientHealthResponse,
  type Plane1MessagesResponse,
  type WorkspaceIndex,
} from '../../src/client-types.ts';
import { HttpCockpitAdapter } from '../../src/http-cockpit-adapter.ts';
import { Plane1RuntimeServer } from '../../src/server.ts';
import type { Wb30ActorContext } from '../../src/wb30/index.ts';

const TENANT_ID = 'tenant_plane1_local';
const PROJECT_ID = 'proj_default';
const OWNER_ACTOR_ID = 'operator_local';
const MEMBER_ACTOR_ID = 'member_non_owner';
const OWNER_TOKEN = 'tok-pr2a-owner';
const MEMBER_TOKEN = 'tok-pr2a-member';

const MEMBER_ACTOR: Wb30ActorContext = Object.freeze({
  tenantId: TENANT_ID,
  actorId: MEMBER_ACTOR_ID,
  role: 'member',
  deploymentId: 'plane1-local',
  bootGeneration: 1,
  policyEpoch: 1,
  controlEpoch: 1,
});

const serversToClose: Plane1RuntimeServer[] = [];
const tempDirsToRemove: string[] = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const srv = serversToClose.pop();
    if (srv) {
      await srv.stop();
    }
  }
  while (tempDirsToRemove.length > 0) {
    const dir = tempDirsToRemove.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDataDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirsToRemove.push(dir);
  return dir;
}

async function startNonIp01Server(opts: {
  enableWb30: boolean;
  dataDir: string;
  includeMemberToken?: boolean;
}) {
  const server = new Plane1RuntimeServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: opts.dataDir,
    tenantId: TENANT_ID,
    defaultActorId: OWNER_ACTOR_ID,
    sessionToken: OWNER_TOKEN,
    serveHostApp: false,
    quotaCollectors: [],
    enableWb30: opts.enableWb30,
    wb30ProjectId: PROJECT_ID,
    ...(opts.includeMemberToken
      ? {
          wb30ActorTokens: {
            [MEMBER_TOKEN]: {
              actor: MEMBER_ACTOR,
              allowedProjectIds: [PROJECT_ID],
            },
          },
        }
      : {}),
  });
  serversToClose.push(server);
  const addr = await server.start();
  return { server, addr };
}

describe('PR-2A · Non-IP01 WB30 workspace read projections (HC-01)', () => {
  it('E2-01: enforces Flag OFF 404, owner-only auth (rejecting member wb30ActorTokens on HC-01), and accurate health flags', async () => {
    const prevLiveByosEnv = process.env.OPCORBIT_WB30_ENABLE_LIVE_BYOS;
    process.env.OPCORBIT_WB30_ENABLE_LIVE_BYOS = '1';
    try {
      const offDir = makeTempDataDir('opcorbit-pr2a-off-');
      const { addr: offAddr } = await startNonIp01Server({
        enableWb30: false,
        dataDir: offDir,
      });

      const offHealthRes = await fetch(`${offAddr.url}/api/plane1/health`, {
        headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
      });
      expect(offHealthRes.status).toBe(200);
      const offHealth = (await offHealthRes.json()) as Plane1ClientHealthResponse;
      expect(offHealth.wb30Enabled).toBe(false);
      expect(offHealth.wb30LiveByosEnabled).toBe(false);

      const offChecks: Array<Promise<Response>> = [
        fetch(`${offAddr.url}/api/plane1/ip01/workspace`, {
          headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
        }),
        fetch(`${offAddr.url}/api/plane1/ip01/reports`, {
          headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
        }),
        fetch(`${offAddr.url}/api/plane1/ip01/workspace/search`, {
          method: 'POST',
          headers: {
            [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ query: 'hello' }),
        }),
        fetch(`${offAddr.url}/api/plane1/ip01/drafts?botId=bot_cos`, {
          headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
        }),
      ];
      for (const res of await Promise.all(offChecks)) {
        expect(res.status).toBe(404);
        const json = (await res.json()) as { ok: boolean; code: string };
        expect(json.ok).toBe(false);
        expect(json.code).toBe('ERR_PLANE1_ROUTE_NOT_FOUND');
      }
      expect(fs.existsSync(path.join(offDir, 'wb30-state.json'))).toBe(false);
    } finally {
      if (prevLiveByosEnv === undefined) {
        delete process.env.OPCORBIT_WB30_ENABLE_LIVE_BYOS;
      } else {
        process.env.OPCORBIT_WB30_ENABLE_LIVE_BYOS = prevLiveByosEnv;
      }
    }

    const onDir = makeTempDataDir('opcorbit-pr2a-auth-');
    const { addr: onAddr } = await startNonIp01Server({
      enableWb30: true,
      dataDir: onDir,
      includeMemberToken: true,
    });

    const onHealthRes = await fetch(`${onAddr.url}/api/plane1/health`, {
      headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
    });
    expect(onHealthRes.status).toBe(200);
    const onHealth = (await onHealthRes.json()) as Plane1ClientHealthResponse;
    expect(onHealth.wb30Enabled).toBe(true);
    expect(onHealth.wb30LiveByosEnabled).toBe(false);

    // Seed a real project conversation as owner so messages projection target exists.
    const ownerAdapter = new HttpCockpitAdapter({
      baseUrl: onAddr.url,
      sessionToken: OWNER_TOKEN,
    });
    const created = await ownerAdapter.wb30.createConversation({
      operationId: 'op_e201_seed_conv',
      space: { kind: 'project', projectId: PROJECT_ID },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_e201',
      firstMessage: { text: 'Owner scoped project thread', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected owner conversation');
    const convId = created.data.conversationId;

    // Confirm member token is a genuine active wb30ActorTokens credential on WB30 routes...
    const memberWb30Res = await fetch(
      `${onAddr.url}/api/plane1/ip01/wb30/bots?space=project&projectId=${PROJECT_ID}`,
      { headers: { [PLANE1_SESSION_TOKEN_HEADER]: MEMBER_TOKEN } },
    );
    expect(memberWb30Res.status).toBe(200);

    // ...yet BOTH unauthenticated callers AND member wb30ActorTokens MUST be rejected 401 on all 4 HC-01 routes + GET /messages.
    for (const headers of [
      {} as Record<string, string>,
      { [PLANE1_SESSION_TOKEN_HEADER]: MEMBER_TOKEN },
    ]) {
      const wsRes = await fetch(`${onAddr.url}/api/plane1/ip01/workspace`, { headers });
      expect(wsRes.status).toBe(401);

      const repRes = await fetch(`${onAddr.url}/api/plane1/ip01/reports`, { headers });
      expect(repRes.status).toBe(401);

      const searchRes = await fetch(`${onAddr.url}/api/plane1/ip01/workspace/search`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Owner' }),
      });
      expect(searchRes.status).toBe(401);

      const draftsRes = await fetch(`${onAddr.url}/api/plane1/ip01/drafts?botId=bot_cos`, {
        headers,
      });
      expect(draftsRes.status).toBe(401);

      const msgsRes = await fetch(
        `${onAddr.url}/api/plane1/messages?botId=bot_cos&conversationId=${encodeURIComponent(convId)}`,
        { headers },
      );
      expect(msgsRes.status).toBe(401);
    }

    // Disallowed cross-origin POST to workspace/search MUST be rejected 403 by verifyWriteOrigin.
    const badOriginRes = await fetch(`${onAddr.url}/api/plane1/ip01/workspace/search`, {
      method: 'POST',
      headers: {
        [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: 'Owner' }),
    });
    expect(badOriginRes.status).toBe(403);
  });

  it('E2-02: serves zero-fixture workspace/reports/drafts (including B07 created bots), exact 5-field search hits, and WB30 GET /messages sourceScope projection', async () => {
    const dataDir = makeTempDataDir('opcorbit-pr2a-e202-');
    const { server, addr } = await startNonIp01Server({
      enableWb30: true,
      dataDir,
      includeMemberToken: true,
    });

    const runtime = server.getWb30Runtime()!;
    expect(runtime).toBeDefined();
    // ⑥ 47-route guard remains exact.
    expect(runtime.listRoutes()).toHaveLength(47);

    const ownerAdapter = new HttpCockpitAdapter({
      baseUrl: addr.url,
      sessionToken: OWNER_TOKEN,
    });
    const memberAdapter = new HttpCockpitAdapter({
      baseUrl: addr.url,
      sessionToken: MEMBER_TOKEN,
    });

    // ① Cold start: zero fake fixtures on workspace / reports / drafts.
    const coldWorkspace = await ownerAdapter.workspaceIndex();
    expect(coldWorkspace).toEqual({
      ok: true,
      projectId: PROJECT_ID,
      preferenceScope: JSON.stringify([TENANT_ID, OWNER_ACTOR_ID, PROJECT_ID]),
      threads: [],
      work: [],
    });

    const coldReportsRes = await fetch(`${addr.url}/api/plane1/ip01/reports`, {
      headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
    });
    expect(coldReportsRes.status).toBe(200);
    expect(await coldReportsRes.json()).toEqual({
      ok: true,
      canManage: true,
      reports: [],
    });

    const coldDraftsRes = await fetch(`${addr.url}/api/plane1/ip01/drafts?botId=bot_cos`, {
      headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
    });
    expect(coldDraftsRes.status).toBe(200);
    expect(await coldDraftsRes.json()).toEqual({ ok: true, drafts: [] });

    // Missing / invalid botId -> 422; unknown botId -> 404.
    for (const qs of ['', '?botId=', '?botId=../bad%20bot', '?botId=%20%20']) {
      const invalidRes = await fetch(`${addr.url}/api/plane1/ip01/drafts${qs}`, {
        headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
      });
      expect(invalidRes.status).toBe(422);
    }
    const missingBotRes = await fetch(
      `${addr.url}/api/plane1/ip01/drafts?botId=bot_unknown_does_not_exist`,
      { headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN } },
    );
    expect(missingBotRes.status).toBe(404);

    // ② B07 create custom bot -> GET /api/plane1/ip01/drafts?botId=<newBotId> returns 200 { ok: true, drafts: [] }.
    const b07Bot = await ownerAdapter.wb30.createBot({
      operationId: 'op_e202_create_b07_bot',
      space: { kind: 'project', projectId: PROJECT_ID },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      mode: 'blank',
      config: {
        name: '调研专员 B07',
        responsibility: '验证 B07 新建 Bot 在想法页不白屏',
        systemPrompt: '你是 B07 验证助手。',
        outputFormat: '要点列表',
      },
    });
    expect(b07Bot.ok).toBe(true);
    if (!b07Bot.ok) throw new Error('expected B07 bot creation');
    const customBotId = b07Bot.data.bot.botId;

    const customDraftsRes = await fetch(
      `${addr.url}/api/plane1/ip01/drafts?botId=${encodeURIComponent(customBotId)}`,
      { headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN } },
    );
    expect(customDraftsRes.status).toBe(200);
    expect(await customDraftsRes.json()).toEqual({ ok: true, drafts: [] });

    // ③ Create WB30 conversations across project space, owner personal space, and member personal space.
    const keyword = 'CobaltSignalToken';
    const longPrefix = 'A'.repeat(180);
    const longSuffix = 'Z'.repeat(300);
    const projectConv = await ownerAdapter.wb30.createConversation({
      operationId: 'op_e202_proj_conv',
      space: { kind: 'project', projectId: PROJECT_ID },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_e202_proj',
      firstMessage: {
        text: `${longPrefix} 项目公开记录 ${keyword} ${longSuffix}`,
        attachmentIds: [],
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    });
    expect(projectConv.ok).toBe(true);
    if (!projectConv.ok) throw new Error('expected projectConv');

    // Persist an assistant reply on the project conversation to verify sourceLinksByMessageId & multi-message projection.
    const ownerActor: Wb30ActorContext = {
      tenantId: TENANT_ID,
      actorId: OWNER_ACTOR_ID,
      role: 'owner',
      deploymentId: 'plane1-local',
      bootGeneration: 1,
      policyEpoch: 1,
      controlEpoch: 1,
    };
    const replyRes = await runtime.thread.recordAssistantReply(ownerActor, {
      conversationId: projectConv.data.conversationId,
      sourceMessageId: projectConv.data.messageId,
      runId: projectConv.data.runId,
      requestId: projectConv.data.requestId,
      text: `已核对 ${keyword} 摘要结论。`,
    });
    expect(replyRes.ok).toBe(true);
    if (!replyRes.ok) throw new Error('expected assistant reply');

    // Owner personal conversation containing same keyword (must stay isolated from project workspace/search).
    const ownerPersonalConv = await ownerAdapter.wb30.createConversation({
      operationId: 'op_e202_owner_personal',
      space: { kind: 'personal' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_e202_owner_personal',
      firstMessage: {
        text: `OWNER_PERSONAL_ONLY ${keyword}`,
        attachmentIds: [],
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    });
    expect(ownerPersonalConv.ok).toBe(true);
    if (!ownerPersonalConv.ok) throw new Error('expected ownerPersonalConv');

    // Member creates a private personal-space bot & conversation containing the same keyword.
    // Owner MUST NOT see member's personal bot on /drafts (404) nor leak its messages in search.
    const memberBot = await memberAdapter.wb30.createBot({
      operationId: 'op_e202_member_personal_bot',
      space: { kind: 'personal' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      mode: 'blank',
      config: {
        name: '成员私密个人助手',
        responsibility: '成员个人空间隔离校验',
        systemPrompt: '你是成员个人空间助手。',
        outputFormat: '简洁文本',
      },
    });
    expect(memberBot.ok).toBe(true);
    if (!memberBot.ok) throw new Error('expected memberBot');
    const memberPersonalBotId = memberBot.data.bot.botId;

    const ownerOnMemberPersonalBot = await fetch(
      `${addr.url}/api/plane1/ip01/drafts?botId=${encodeURIComponent(memberPersonalBotId)}`,
      { headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN } },
    );
    expect(ownerOnMemberPersonalBot.status).toBe(404);

    // Activate member's personal bot so member can start a real WB30 personal-space conversation.
    const rawMemberBot = await runtime.directoryStore.getBot(TENANT_ID, memberPersonalBotId);
    expect(rawMemberBot).not.toBeNull();
    await runtime.directoryStore.saveBot({ ...rawMemberBot!, lifecycle: 'active' });

    const memberBotModel = await memberAdapter.wb30.getBotModel(memberPersonalBotId, {
      kind: 'personal',
    });
    if (!memberBotModel.ok) throw new Error(`expected memberBotModel: ${memberBotModel.code} ${memberBotModel.message}`);

    const memberPersonalConv = await memberAdapter.wb30.createConversation({
      operationId: 'op_e202_member_personal',
      space: { kind: 'personal' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: memberPersonalBotId,
      draftId: 'draft_e202_member_personal',
      firstMessage: {
        text: `MEMBER_PRIVATE_SECRET ${keyword}`,
        attachmentIds: [],
        quoteRefs: [],
      },
      modelRevision: memberBotModel.data.modelRevision,
    });
    if (!memberPersonalConv.ok) {
      throw new Error(`expected memberPersonalConv: ${memberPersonalConv.code} ${memberPersonalConv.message}`);
    }

    // Verify GET /api/plane1/ip01/workspace projects ONLY project-space conversations.
    const workspaceRes = await fetch(`${addr.url}/api/plane1/ip01/workspace`, {
      headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
    });
    expect(workspaceRes.status).toBe(200);
    const workspaceJson = (await workspaceRes.json()) as WorkspaceIndex & { ok: true };
    expect(workspaceJson.ok).toBe(true);
    expect(workspaceJson.projectId).toBe(PROJECT_ID);
    expect(workspaceJson.work).toEqual([]);
    expect(workspaceJson.threads).toHaveLength(1);
    expect(workspaceJson.threads[0]?.conversationId).toBe(projectConv.data.conversationId);
    expect(workspaceJson.threads[0]?.botId).toBe('bot_cos');

    // Verify POST /api/plane1/ip01/workspace/search (case-insensitive, exact 5 fields, <=384 snippet, 0 personal leakage).
    const searchRes = await fetch(`${addr.url}/api/plane1/ip01/workspace/search`, {
      method: 'POST',
      headers: {
        [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: `  ${keyword.toLowerCase()}  ` }),
    });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      ok: true;
      hits: Array<Record<string, unknown>>;
    };
    expect(searchJson.ok).toBe(true);
    expect(searchJson.hits).toHaveLength(2);
    for (const hit of searchJson.hits) {
      expect(Object.keys(hit).sort()).toEqual([
        'botId',
        'content',
        'conversationId',
        'id',
        'timestamp',
      ]);
      expect(hit.conversationId).toBe(projectConv.data.conversationId);
      expect(hit.botId).toBe('bot_cos');
      expect(typeof hit.content).toBe('string');
      expect((hit.content as string).length).toBeLessThanOrEqual(384);
      expect((hit.content as string).toLowerCase()).toContain(keyword.toLowerCase());
      expect(hit.content as string).not.toContain('MEMBER_PRIVATE_SECRET');
      expect(hit.content as string).not.toContain('OWNER_PERSONAL_ONLY');
    }
    expect((searchJson.hits[0]!.timestamp as string) >= (searchJson.hits[1]!.timestamp as string)).toBe(
      true,
    );

    // Direct personal-space isolation & limit check on ThreadService.searchAuthorizedMessages:
    // Owner searching personal space sees ONLY owner's personal message, ZERO member personal leakage.
    const ownerPersonalSearch = await runtime.thread.searchAuthorizedMessages(ownerActor, {
      space: { kind: 'personal' },
      query: keyword.toLowerCase(),
    });
    expect(ownerPersonalSearch.ok).toBe(true);
    if (!ownerPersonalSearch.ok) throw new Error('expected ownerPersonalSearch');
    expect(ownerPersonalSearch.data).toHaveLength(1);
    expect(ownerPersonalSearch.data[0]?.conversationId).toBe(ownerPersonalConv.data.conversationId);
    expect(ownerPersonalSearch.data[0]?.content).toContain('OWNER_PERSONAL_ONLY');
    expect(ownerPersonalSearch.data[0]?.content).not.toContain('MEMBER_PRIVATE_SECRET');

    const limitedSearch = await runtime.thread.searchAuthorizedMessages(ownerActor, {
      space: { kind: 'project', projectId: PROJECT_ID },
      query: keyword.toLowerCase(),
      limit: 1,
    });
    expect(limitedSearch.ok).toBe(true);
    if (!limitedSearch.ok) throw new Error('expected limitedSearch');
    expect(limitedSearch.data).toHaveLength(1);
    expect(limitedSearch.data[0]?.id).toBe(searchJson.hits[0]?.id);

    // Invalid queries on POST /workspace/search -> 422.
    for (const badBody of [{ query: '' }, { query: '   ' }, { query: 'x'.repeat(257) }, {}]) {
      const badSearch = await fetch(`${addr.url}/api/plane1/ip01/workspace/search`, {
        method: 'POST',
        headers: {
          [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(badBody),
      });
      expect(badSearch.status).toBe(422);
    }

    // ④ GET /api/plane1/messages?botId=...&conversationId=... returns 200 with exact sourceScope + real messages.
    const adapterHits = await ownerAdapter.searchWorkspace(keyword);
    expect(adapterHits).toHaveLength(2);
    const firstHit = adapterHits[0]!;

    const threadProjection: Plane1MessagesResponse = await ownerAdapter.readThread(
      firstHit.botId,
      firstHit.conversationId,
    );
    expect(threadProjection.ok).toBe(true);
    expect(threadProjection.botId).toBe('bot_cos');
    expect(threadProjection.sourceScope).toEqual({
      projectId: PROJECT_ID,
      botId: 'bot_cos',
      conversationId: projectConv.data.conversationId,
    });
    expect(threadProjection.messages).toHaveLength(2);
    expect(threadProjection.messages[0]?.id).toBe(projectConv.data.messageId);
    expect(threadProjection.messages[0]?.role).toBe('user');
    expect(threadProjection.messages[1]?.id).toBe(replyRes.data.ref.messageId);
    expect(threadProjection.messages[1]?.role).toBe('assistant');
    expect(threadProjection.messages[1]?.content).toContain(keyword);
    expect(threadProjection.sourceLinksByMessageId).toEqual([
      [
        replyRes.data.ref.messageId,
        {
          projectId: PROJECT_ID,
          botId: 'bot_cos',
          conversationId: projectConv.data.conversationId,
          messageId: projectConv.data.messageId,
        },
      ],
    ]);
    expect(threadProjection.sessions.some((s) => s.id === projectConv.data.conversationId)).toBe(
      true,
    );

    // Unknown or personal-space conversationId on project GET /api/plane1/messages -> 404.
    for (const badCid of [
      'conv_missing_does_not_exist',
      ownerPersonalConv.data.conversationId,
      memberPersonalConv.data.conversationId,
    ]) {
      const notFoundMsg = await fetch(
        `${addr.url}/api/plane1/messages?botId=bot_cos&conversationId=${encodeURIComponent(badCid)}`,
        { headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN } },
      );
      expect(notFoundMsg.status).toBe(404);
    }

    // Zero regression: GET /api/plane1/messages?botId=bot_cos WITHOUT conversationId stays on legacy path.
    const legacyMsgsRes = await fetch(`${addr.url}/api/plane1/messages?botId=bot_cos`, {
      headers: { [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN },
    });
    expect(legacyMsgsRes.status).toBe(200);
    const legacyMsgs = (await legacyMsgsRes.json()) as Plane1MessagesResponse;
    expect(legacyMsgs.ok).toBe(true);
    expect(legacyMsgs.botId).toBe('bot_cos');
    expect(legacyMsgs.sourceScope).toBeUndefined();

    // ⑤ Fail-closed writes on reports & drafts remain 404.
    const postReports = await fetch(`${addr.url}/api/plane1/ip01/reports`, {
      method: 'POST',
      headers: {
        [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ botId: 'bot_cos' }),
    });
    expect(postReports.status).toBe(404);

    const postDrafts = await fetch(`${addr.url}/api/plane1/ip01/drafts`, {
      method: 'POST',
      headers: {
        [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ botId: 'bot_cos', text: 'should reject' }),
    });
    expect(postDrafts.status).toBe(404);

    const patchDrafts = await fetch(`${addr.url}/api/plane1/ip01/drafts/draft_1`, {
      method: 'PATCH',
      headers: {
        [PLANE1_SESSION_TOKEN_HEADER]: OWNER_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ botId: 'bot_cos', text: 'should reject', expectedVersion: 1 }),
    });
    expect(patchDrafts.status).toBe(404);
  });
});
