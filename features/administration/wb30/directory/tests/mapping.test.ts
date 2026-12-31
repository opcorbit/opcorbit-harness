import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentLifecycleService, InMemoryAgentRepository } from '@/domain/agents';
import {
  computeDirectoryCounts,
  formatBotStatusBadge,
  formatUnavailableReason,
  resolveBotDirectoryState,
} from '../directory-utils';
import {
  mapAdminDirectory,
  mapAdminDraft,
  mapWb30BotPreview,
  mapWb30Directory,
} from '../mapping';
import type { BotDirectoryLifecycle, BotDirectoryRuntime } from '../types';
import {
  groupProfileConversationsBySpace,
  groupProfileWorkBySpace,
  mapWb30BotOverview,
} from '../../profile/mapping';

const tenantId = 'synthetic_tenant';
const projectId = 'synthetic_authorized';
const actorId = 'synthetic_actor';
const scope = { tenantId, projectId, createdByActorId: actorId };

test('projects an authorized admin catalog and two independent template save/readbacks', async () => {
  const service = new AgentLifecycleService(new InMemoryAgentRepository());
  const templateId = 'tpl_meeting_minutes';
  const first = await service.createIndependentInstanceFromTemplate({
    ...scope, templateId, displayName: 'Synthetic first', systemPromptOverride: 'First instruction',
  });
  const second = await service.createIndependentInstanceFromTemplate({
    ...scope, templateId, displayName: 'Synthetic second', systemPromptOverride: 'Second instruction',
  });
  await service.createIndependentInstanceFromTemplate({
    ...scope, projectId: 'synthetic_hidden', templateId, displayName: 'Out of scope',
  });
  const rows = await service.listBots(tenantId, [projectId]);
  const output = mapAdminDirectory({ bots: rows, templates: service.listTemplates() }, (ref) => ({
    responsibility: ref.botId === first.instance.bot.botId ? 'Synthetic responsibility' : undefined,
    canChat: true, canCopy: true, canResume: true,
  }));
  assert.deepEqual(rows.map((record) => record.activeRevision.systemPrompt).sort(), ['First instruction', 'Second instruction']);
  assert.equal(output.bots.items.length, 2);
  const projected = output.bots.items.find((bot) => bot.botId === first.instance.bot.botId);
  assert.ok(projected);
  const { revision, status, responsibility, canChat, canCopy, canResume } = projected;
  assert.deepEqual({ projectId: projected.projectId, revision, status, responsibility, canChat, canCopy, canResume },
    { projectId, revision: 1, status: 'draft', responsibility: 'Synthetic responsibility', canChat: false,
      canCopy: true, canResume: false });
  assert.equal(output.bots.items.find((bot) => bot.botId === second.instance.bot.botId)?.name, 'Synthetic second');
  assert.equal(output.templates.items.find((item) => item.id === templateId)?.revision, first.templateVersion);
  await assert.rejects(service.createIndependentInstanceFromTemplate({
    ...scope, templateId, displayName: 'Ｓｙｎｔｈｅｔｉｃ first',
  }), { code: 'BOT_IMPERSONATION_REJECTED' });
});

test('maps safe fields from a configuration draft and leaves the catalog untouched until explicit confirmation', async () => {
  const service = new AgentLifecycleService(new InMemoryAgentRepository());
  const draft = service.draftBotFromNaturalLanguage({
    ...scope, naturalLanguagePrompt: '把合成会议笔记整理成纪要和待办。',
  });
  const preview = mapAdminDraft(draft);
  assert.deepEqual(preview, {
    id: draft.draftId,
    config: { name: draft.suggestedDisplayName, responsibility: '', systemPrompt: draft.suggestedSystemPrompt,
      outputFormat: draft.suggestedOutputFormat },
    outputExample: draft.suggestedOutputExample, estimatedCostLabel: '配置生成费用预估 ¥0.00',
    notice: draft.internalSelfUseNotice,
  });
  assert.deepEqual(await service.listBots(tenantId, [projectId]), []);
  const saved = await service.confirmNaturalLanguageDraft({
    draft, confirmedByActorId: actorId, displayName: 'Synthetic edited draft',
    systemPrompt: 'Read only the synthetic input.', outputFormat: 'Follow-up items',
  });
  const readback = await service.getBot(tenantId, saved.bot.botId);
  assert.ok(readback);
  assert.equal(readback.bot.displayName, 'Synthetic edited draft');
  assert.equal(readback.bot.lifecycleStatus, 'draft');
  assert.equal(readback.activeRevision.systemPrompt, 'Read only the synthetic input.');
  assert.deepEqual(readback.activeRevision.allowedTools, []);
  assert.equal(service.canDispatchRun(saved).allowed, false);
});

test('F4 closure: separates lifecycle, runtime, capabilities and counts across all 5x7 combinations without mislabeling offline/blocked as disabled', () => {
  const lifecycles: readonly BotDirectoryLifecycle[] = [
    'active', 'draft', 'paused', 'deactivated', 'unknown',
  ];
  const runtimes: readonly BotDirectoryRuntime[] = [
    'idle', 'running', 'waiting_human', 'offline', 'error', 'blocked', 'unknown',
  ];
  const startableRuntimes = new Set<BotDirectoryRuntime>(['idle', 'running', 'waiting_human']);

  const mapped = mapWb30Directory({
    bots: lifecycles.flatMap((lifecycle) =>
      runtimes.map((runtime) => {
        const canStart = lifecycle === 'active' && startableRuntimes.has(runtime);
        return {
          botId: `bot-${lifecycle}-${runtime}`,
          space: { kind: 'project' as const, projectId: 'proj-buycn' },
          name: `${lifecycle}-${runtime}`,
          responsibility: 'F4 test',
          botRevision: 'botrev-1',
          policyEpoch: 1,
          lifecycle,
          runtime,
          capabilities: {
            canStart,
            canEdit: lifecycle !== 'deactivated' && lifecycle !== 'unknown',
            canPause: lifecycle === 'active',
            canResume: lifecycle === 'paused',
            canCopy: lifecycle !== 'unknown',
            unavailableReason: canStart ? null : `${lifecycle}_${runtime}`,
          },
          updatedAt: '2026-12-31T01:00:00.000Z',
        };
      }),
    ),
  });

  const counts = computeDirectoryCounts(mapped.bots.items);
  assert.deepEqual(counts, {
    active: 7,
    draft: 7,
    paused: 7,
    deactivated: 7,
    unknown: 7,
    startable: 3,
  });

  // Active + offline / blocked stay active, NOT disabled, and cannot start.
  for (const rt of ['offline', 'blocked', 'error', 'unknown'] as const) {
    const bot = mapped.bots.items.find((b) => b.botId === `bot-active-${rt}`);
    assert.ok(bot);
    const resolved = resolveBotDirectoryState(bot);
    assert.equal(resolved.lifecycle, 'active');
    assert.equal(resolved.runtime, rt);
    assert.equal(resolved.canStart, false);
    assert.equal(resolved.canPause, true);
    assert.equal(resolved.canResume, false);
    const badge = formatBotStatusBadge(resolved.lifecycle, resolved.runtime);
    assert.ok(!badge.includes('已停用'), `Active+${rt} must never be labeled 已停用: ${badge}`);
  }

  // Unknown lifecycle fails closed on all 5 capabilities and gets explicit 待核 badge.
  const unknownBot = mapped.bots.items.find((b) => b.botId === 'bot-unknown-idle');
  assert.ok(unknownBot);
  const unknownState = resolveBotDirectoryState(unknownBot);
  assert.equal(unknownState.lifecycle, 'unknown');
  assert.equal(unknownState.canStart, false);
  assert.equal(unknownState.canEdit, false);
  assert.equal(unknownState.canPause, false);
  assert.equal(unknownState.canResume, false);
  assert.equal(unknownState.canCopy, false);
  assert.equal(formatBotStatusBadge(unknownState.lifecycle, unknownState.runtime), '状态待核');

  // Preview mapper preserves previewId and configGeneration notice.
  const preview = mapWb30BotPreview({
    previewId: 'prev_abc',
    mode: 'description',
    config: {
      name: '合成预览',
      responsibility: '汇总',
      systemPrompt: '仅汇总提供材料',
      outputFormat: '清单',
    },
    configGenerationRequested: true,
    configGenerationRequestId: 'cfgreq_123',
  });
  assert.equal(preview.id, 'prev_abc');
  assert.ok(preview.notice?.includes('取消创建不持久化'));
});

test('Profile Overview mapping strictly partitions conversations and work by Space with zero cross-space or unauthorized leakage', () => {
  const personal = { kind: 'personal' as const };
  const buycn = { kind: 'project' as const, projectId: 'proj-buycn' };
  const orbit = { kind: 'project' as const, projectId: 'proj-orbit' };
  const unauthorized = { kind: 'project' as const, projectId: 'proj-unauth' };

  const mapped = mapWb30BotOverview(
    {
      bot: {
        botId: 'bot-research',
        name: '研究员',
        responsibility: '调研与证据核查',
        lifecycle: 'active',
        runtime: 'offline',
        capabilities: { canStart: false, unavailableReason: 'runtime_offline' },
      },
      spaces: [personal, buycn, orbit],
      conversationsBySpace: [
        {
          space: personal,
          conversations: [
            {
              conversationId: 'c-personal',
              botId: 'bot-research',
              space: personal,
              title: '个人试用方案',
              updatedAt: '2026-12-31T01:00:00.000Z',
            },
            {
              conversationId: 'c-wrong-space-injected',
              botId: 'bot-research',
              space: buycn,
              title: '跨空间注入必须被过滤',
              updatedAt: '2026-12-31T01:00:00.000Z',
            },
          ],
        },
        {
          space: buycn,
          conversations: [
            {
              conversationId: 'c-buycn',
              botId: 'bot-research',
              space: buycn,
              title: 'BuyCN 渠道调研',
              updatedAt: '2026-12-31T01:05:00.000Z',
            },
          ],
        },
        {
          space: unauthorized,
          conversations: [
            {
              conversationId: 'c-secret',
              botId: 'bot-research',
              space: unauthorized,
              title: '未授权项目对话',
              updatedAt: '2026-12-31T01:10:00.000Z',
            },
          ],
        },
      ],
      workBySpace: [
        {
          space: personal,
          items: [
            {
              workItemId: 'w-personal',
              conversationId: 'c-personal',
              messageId: 'm-1',
              botId: 'bot-research',
              space: personal,
              title: '个人整理任务',
              revision: 'rev-2',
              updatedAt: '2026-12-31T01:02:00.000Z',
            },
          ],
        },
        {
          space: buycn,
          items: [
            {
              workItemId: 'w-buycn',
              conversationId: 'c-buycn',
              messageId: 'm-2',
              botId: 'bot-research',
              space: buycn,
              title: 'BuyCN 报价核对',
              revision: 'rev-3',
              updatedAt: '2026-12-31T01:06:00.000Z',
            },
          ],
        },
      ],
      defaultModelId: 'offline-stub-default',
    },
    {
      resolveLocationLabel: (scope) =>
        scope.kind === 'personal' ? '个人空间' : scope.projectId === 'proj-buycn' ? 'BuyCN' : 'OpcOrbit',
    },
  );

  // Active + offline stays 'enabled' on profile (never mislabeled 'disabled').
  assert.equal(mapped.bot.status, 'enabled');

  const convGroups = groupProfileConversationsBySpace(
    mapped.overview.locations,
    mapped.overview.conversations,
    mapped.bot.botId,
  );
  assert.deepEqual(
    convGroups.map((g) => [g.key, g.conversations.map((c) => c.conversationId)]),
    [
      ['personal', ['c-personal']],
      ['project:proj-buycn', ['c-buycn']],
    ],
  );

  const workGroups = groupProfileWorkBySpace(
    mapped.overview.locations,
    mapped.overview.work,
    mapped.bot.botId,
  );
  assert.deepEqual(
    workGroups.map((g) => [g.key, g.items.map((w) => w.workItemId)]),
    [
      ['personal', ['w-personal']],
      ['project:proj-buycn', ['w-buycn']],
    ],
  );
});

test('2B: paused and deactivated bots expose native disabled start state with visible backend or localized reason', () => {
  assert.equal(
    formatUnavailableReason('lifecycle_paused'),
    '该 Bot 已停用，需恢复启用后才能发起对话',
  );
  assert.equal(
    formatUnavailableReason('lifecycle_deactivated'),
    '该 Bot 已停用留档，不可发起新对话',
  );
  assert.equal(
    formatUnavailableReason('该 Bot 已停用，需管理员复核后启用'),
    '该 Bot 已停用，需管理员复核后启用',
  );

  const pausedOverview = mapWb30BotOverview({
    bot: {
      botId: 'bot-paused',
      name: '旧版纪要 Bot',
      responsibility: '停用测试',
      lifecycle: 'paused',
      runtime: 'idle',
      capabilities: { canStart: false, unavailableReason: 'lifecycle_paused' },
    },
    spaces: [{ kind: 'personal' }],
    conversationsBySpace: [],
    workBySpace: [],
  });
  assert.equal(pausedOverview.bot.status, 'disabled');
  assert.equal(pausedOverview.bot.unavailableReason, '该 Bot 已停用，需恢复启用后才能发起对话');

  const activeOverview = mapWb30BotOverview({
    bot: {
      botId: 'bot-active',
      name: '研究员',
      responsibility: '核查',
      lifecycle: 'active',
      runtime: 'idle',
      capabilities: { canStart: true, unavailableReason: null },
    },
    spaces: [{ kind: 'personal' }],
    conversationsBySpace: [],
    workBySpace: [],
  });
  assert.equal(activeOverview.bot.status, 'enabled');
  assert.equal(activeOverview.bot.unavailableReason, null);
});
