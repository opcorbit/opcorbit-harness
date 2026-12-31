'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Copy,
  GitCommitHorizontal,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';
import { z } from 'zod';
import {
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
} from '@contracts/identity';
import {
  AgentDomainError,
  AgentLifecycleService,
  InMemoryAgentRepository,
  type BotInstanceAggregate,
  type NaturalLanguageBotDraft,
} from '@/domain/agents';
import { defaultScopedCache, opcorbitFetch } from '@/client-runtime';
import { Badge, Button, Card, Drawer } from '@/ui/harness';
import {
  AUTH_STATUS_LABELS,
  CHANNEL_STATUS_LABELS,
  EXECUTION_MODE_LABELS,
  LIFECYCLE_LABELS,
  READINESS_LABELS,
  TEMPLATE_CATEGORY_LABELS,
  formatIsoShort,
  shortDigest,
  summarizeAdminStats,
  type AdminInitialData,
} from './model';
import styles from './administration.module.css';
import { KnowledgeSkillsPanel } from './KnowledgeSkillsPanel';
import { PersonalAutomationPanel } from './PersonalAutomationPanel';

export interface AdminConsoleProps {
  initialTab?: AdminTab;
  initialData: AdminInitialData;
  hasLiveSession?: boolean;
}

type AdminTab = 'my-bots' | 'templates-create' | 'channels';

type NlDraftRequest = Readonly<{ prompt: string }>;

type NlDraftEdits = {
  displayName: string;
  systemPrompt: string;
  outputFormat: string;
};

type NlDraftPreview = NlDraftEdits & {
  request: NlDraftRequest;
  draft: NaturalLanguageBotDraft;
};

const LooseEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.record(z.string(), z.unknown()),
});

const ByosCliItemSchema = z.object({
  client: z.enum(['agy', 'codex']),
  installed: z.boolean(),
  binaryResolved: z.boolean().optional(),
  publisherVerified: z.boolean().optional(),
  versionVerified: z.boolean().optional(),
  binaryPath: z.string().nullable(),
  resolvedRealPath: z.string().nullable(),
  source: z.string(),
  version: z.string().nullable(),
  authState: z.string().optional(),
  ready: z.boolean(),
  sandboxProfile: z.string(),
  sandboxSupported: z.boolean(),
  sandboxCompatFlags: z.array(z.string()).optional(),
  lowPrivUserActive: z.boolean().optional(),
  executionEnabled: z.boolean().optional(),
  officialConfigDirPresent: z.boolean(),
  loginReadinessHint: z.string(),
  errorCode: z.string().nullable().optional(),
  probeExitCode: z.number().nullable(),
  probeSkipped: z.boolean().optional(),
  probedAt: z.string(),
  zeroQuotaProbe: z.literal(true),
});

const ByosStatusEnvelopeSchema = z.object({
  ok: z.literal(true),
  requestId: z.string(),
  data: z.object({
    enabled: z.boolean(),
    flagName: z.string(),
    loopbackBindProven: z.boolean().optional(),
    lowPrivUserActive: z.boolean().optional(),
    sandboxProfile: z.string(),
    sandboxSupported: z.boolean(),
    sandboxReason: z.string().nullable(),
    internalSelfUseNotice: z.string(),
    runtimeExecutorActive: z.boolean().optional(),
    clients: z.object({
      agy: ByosCliItemSchema,
      codex: ByosCliItemSchema,
    }),
    checkedAt: z.string(),
  }),
});

type ByosStatusData = z.infer<typeof ByosStatusEnvelopeSchema>['data'];

function WrappableBadge({
  tone = 'neutral',
  children,
}: {
  tone?: 'neutral' | 'info' | 'good' | 'warn' | 'bad' | 'ai' | 'extra';
  children: ReactNode;
}) {
  const toneClass = tone === 'neutral' ? '' : ` tone-${tone}`;
  return (
    <span
      className={`chip${toneClass} whitespace-normal`}
      style={{
        whiteSpace: 'normal',
        overflowWrap: 'anywhere',
        width: 'fit-content',
        maxWidth: '100%',
        textAlign: 'left',
        lineHeight: 1.4,
      }}
    >
      {children}
    </span>
  );
}

function createClientOperationId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function AdminConsole({
  initialTab = 'my-bots',
  initialData,
  hasLiveSession = false,
}: AdminConsoleProps) {
  // Local domain service mirror for instant preview when no live cookie session is active
  const localServiceRef = useRef<AgentLifecycleService | null>(null);
  if (!localServiceRef.current) {
    const repo = new InMemoryAgentRepository();
    for (const bot of initialData.bots) {
      void repo.saveNewBot(bot);
    }
    localServiceRef.current = new AgentLifecycleService(repo);
  }

  const [activeTab, setActiveTab] = useState<AdminTab>(initialTab);
  const [bots, setBots] = useState<BotInstanceAggregate[]>(initialData.bots);
  const [selectedBotId, setSelectedBotId] = useState<string>(
    initialData.bots[0]?.bot.botId ?? '',
  );
  const [revokedCleared, setRevokedCleared] = useState(false);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    tone: 'info' | 'warn';
    title: string;
    detail: string;
    nlPreviewRequest?: NlDraftRequest;
  } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Template instantiation state
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    initialData.templates[0]?.templateId ?? 'tpl_opp_03',
  );
  const [templateInstanceName, setTemplateInstanceName] = useState<string>('');
  const [templateProjectId, setTemplateProjectId] = useState<string>(
    initialData.allowedProjects[0]?.projectId ?? 'proj_synth_pilot_a',
  );
  const [templateOutputFormat, setTemplateOutputFormat] = useState<string>('');
  const [templateEligibilityNote, setTemplateEligibilityNote] =
    useState<string>('');

  // Blank bot creation state
  const [blankName, setBlankName] = useState<string>('');
  const [blankResponsibility, setBlankResponsibility] = useState<string>('');
  const [blankOutputFormat, setBlankOutputFormat] =
    useState<string>('事项、负责人、日期');
  const [blankChannelConfigured, setBlankChannelConfigured] =
    useState<boolean>(true);
  const [blankFieldErrors, setBlankFieldErrors] = useState<
    Record<string, string>
  >({});

  // Natural language drafting state (preview first -> edit -> explicit save)
  const [nlPrompt, setNlPrompt] = useState<string>(
    '把培训笔记整理成三道复习题，每题附答案',
  );
  const nlDraftRequestRef = useRef<NlDraftRequest>({ prompt: nlPrompt });
  const [nlPreview, setNlPreview] = useState<NlDraftPreview | null>(null);

  // Revision publish form
  const [revPrompt, setRevPrompt] = useState<string>('');
  const [revOutputFormat, setRevOutputFormat] = useState<string>('');
  const [revChangeSummary, setRevChangeSummary] = useState<string>('');
  const [revExecutionMode, setRevExecutionMode] = useState<ExecutionMode>(
    'byos_internal_self_use',
  );

  // Deactivate confirmation state
  const [deactivateDrawerOpen, setDeactivateDrawerOpen] = useState(false);
  const [deactivateReason, setDeactivateReason] = useState<string>(
    '项目阶段结束，停用旧助手并保留全部历史审计记录。',
  );

  // Zero-inheritance clone drawer state
  const [cloneDrawerOpen, setCloneDrawerOpen] = useState(false);
  const [cloneNewName, setCloneNewName] = useState<string>('');
  const [cloneTargetProjectId, setCloneTargetProjectId] = useState<string>(
    initialData.allowedProjects[0]?.projectId ?? 'proj_synth_pilot_a',
  );
  const [cloneReauthAlert, setCloneReauthAlert] = useState<{
    clonedBotId: string;
    displayName: string;
    provenanceBadge: string;
  } | null>(null);

  // Preferred execution channel state
  const [preferredChannelDraft, setPreferredChannelDraft] =
    useState<ExecutionMode>('byos_internal_self_use');

  // Restricted reference guard check state
  const [guardCheckResult, setGuardCheckResult] = useState<{
    allowed: boolean;
    reasons: string[];
    notice: string | null;
  } | null>(null);

  // Local official CLI (Orca-style BYOS) readiness status state
  const [byosStatus, setByosStatus] = useState<ByosStatusData | null>(null);
  const [byosStatusLoading, setByosStatusLoading] = useState(false);
  const [byosStatusError, setByosStatusError] = useState<string | null>(null);

  async function refreshByosStatus() {
    setByosStatusLoading(true);
    setByosStatusError(null);
    try {
      const res = await opcorbitFetch(
        '/api/v1/byos/status',
        ByosStatusEnvelopeSchema,
        { method: 'GET' },
      );
      if (!res.ok) {
        setByosStatusError(
          res.status === 401
            ? '需先完成服务端凭证登录（GET /api/v1/byos/status 受 401 鉴权保护）'
            : `探测本机 CLI 状态失败（HTTP ${res.status}）：${res.error.message}`,
        );
        return;
      }
      setByosStatus(res.data.data);
    } catch (err) {
      setByosStatusError(
        err instanceof Error ? err.message : '无法连接本机 CLI 就绪态接口',
      );
    } finally {
      setByosStatusLoading(false);
    }
  }

  useEffect(() => {
    if (hasLiveSession) {
      void refreshByosStatus();
    }
  }, [hasLiveSession]);

  useEffect(() => {
    return defaultScopedCache.subscribeRevocation(() => {
      setRevokedCleared(true);
      setBots([]);
      resetNlDraft();
      setCloneReauthAlert(null);
    });
  }, []);

  const selectedBot = useMemo(
    () => bots.find((item) => item.bot.botId === selectedBotId) ?? bots[0] ?? null,
    [bots, selectedBotId],
  );

  useEffect(() => {
    if (!selectedBot) return;
    setRevPrompt(selectedBot.activeRevision.systemPrompt);
    setRevOutputFormat(selectedBot.outputFormat);
    setRevExecutionMode(selectedBot.activeRevision.defaultExecutionMode);
    setPreferredChannelDraft(selectedBot.preferredExecutionMode);
    setGuardCheckResult(null);
  }, [selectedBot]);

  const stats = useMemo(() => summarizeAdminStats(bots), [bots]);

  async function refreshFromLocal() {
    const updated = await localServiceRef.current!.listBots(
      initialData.tenantId,
    );
    setBots(updated);
  }

  function upsertBotState(nextBot: BotInstanceAggregate, select = true) {
    setBots((prev) => {
      const exists = prev.some((item) => item.bot.botId === nextBot.bot.botId);
      if (!exists) return [nextBot, ...prev];
      return prev.map((item) =>
        item.bot.botId === nextBot.bot.botId ? nextBot : item,
      );
    });
    if (select) setSelectedBotId(nextBot.bot.botId);
  }

  async function handleCreateFromTemplate(isIndependent: boolean) {
    setErrorMessage(null);
    const tpl = initialData.templates.find(
      (item) => item.templateId === selectedTemplateId,
    );
    const displayName =
      templateInstanceName.trim() ||
      `${tpl?.name ?? '模板助手'} · ${templateProjectId.slice(-6)}`;

    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch('/api/v1/agents', LooseEnvelopeSchema, {
          method: 'POST',
          operationId: createClientOperationId('op_tpl'),
          body: {
            action: isIndependent
              ? 'create_independent_instance'
              : 'create_from_template',
            projectId: templateProjectId,
            templateId: selectedTemplateId,
            displayName,
            outputFormat: templateOutputFormat.trim() || undefined,
            eligibilityMissingReason:
              templateEligibilityNote.trim() || undefined,
          },
        });
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        const created = res.data.data.bot as BotInstanceAggregate;
        upsertBotState(created);
      } else {
        const svc = localServiceRef.current!;
        const result = isIndependent
          ? await svc.createIndependentInstanceFromTemplate({
              tenantId: initialData.tenantId,
              projectId: templateProjectId,
              createdByActorId: initialData.actorId,
              templateId: selectedTemplateId,
              displayName,
              outputFormat: templateOutputFormat.trim() || undefined,
              eligibilityMissingReason:
                templateEligibilityNote.trim() || undefined,
            })
          : await svc.createBotFromTemplate({
              tenantId: initialData.tenantId,
              projectId: templateProjectId,
              createdByActorId: initialData.actorId,
              templateId: selectedTemplateId,
              displayName,
              outputFormat: templateOutputFormat.trim() || undefined,
              eligibilityMissingReason:
                templateEligibilityNote.trim() || undefined,
            });
        await refreshFromLocal();
        setSelectedBotId(result.instance.bot.botId);
      }

      setTemplateInstanceName('');
      setTemplateOutputFormat('');
      setTemplateEligibilityNote('');
      setActiveTab('my-bots');
      setFeedbackBanner({
        tone: 'info',
        title: `已从模板创建「${displayName}」`,
        detail:
          '添加动作未读取客户数据、未发起模型请求；实例已独立生成，请在确认范围后显式授权启用。',
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : '从模板创建助手失败。',
      );
    }
  }

  async function handleCreateBlankBot() {
    setErrorMessage(null);
    setBlankFieldErrors({});

    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch('/api/v1/agents', LooseEnvelopeSchema, {
          method: 'POST',
          operationId: createClientOperationId('op_blank'),
          body: {
            action: 'create_blank',
            projectId: templateProjectId,
            displayName: blankName,
            responsibility: blankResponsibility,
            outputFormat: blankOutputFormat,
            allowedTools: [],
            channelConfigured: blankChannelConfigured,
          },
        });
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        const created = res.data.data.bot as BotInstanceAggregate;
        upsertBotState(created);
      } else {
        const created = await localServiceRef.current!.createBlankBot({
          tenantId: initialData.tenantId,
          projectId: templateProjectId,
          createdByActorId: initialData.actorId,
          displayName: blankName,
          responsibility: blankResponsibility,
          outputFormat: blankOutputFormat,
          allowedTools: [],
          channelConfigured: blankChannelConfigured,
        });
        await refreshFromLocal();
        setSelectedBotId(created.bot.botId);
      }

      const savedName = blankName.trim();
      setBlankName('');
      setBlankResponsibility('');
      setActiveTab('my-bots');
      setFeedbackBanner({
        tone: 'info',
        title: `已空白创建「${savedName}」`,
        detail: blankChannelConfigured
          ? '默认业务工具为空，无需商机即可在获准模型上开启新对话；请先显式授权。'
          : '配置草稿已保存；因尚未配置运行路径，系统不会假装生成结果，请先在运行路径页完成配置。',
      });
    } catch (err) {
      if (err instanceof AgentDomainError && err.fieldErrors) {
        setBlankFieldErrors(err.fieldErrors);
      }
      setErrorMessage(err instanceof Error ? err.message : '空白创建失败。');
    }
  }

  function resetNlDraft(prompt = nlDraftRequestRef.current.prompt) {
    // Replace the request identity synchronously so old handlers and responses
    // are invalid even before React has removed the preview.
    const request: NlDraftRequest = { prompt };
    nlDraftRequestRef.current = request;
    setNlPreview(null);
    setFeedbackBanner((banner) => (banner?.nlPreviewRequest ? null : banner));
    return request;
  }

  function handleNlPromptChange(prompt: string) {
    if (prompt === nlDraftRequestRef.current.prompt) return;
    resetNlDraft(prompt);
    setNlPrompt(prompt);
  }

  function editNlPreview(edits: Partial<NlDraftEdits>) {
    const request = nlPreview?.request;
    setNlPreview((preview) =>
      preview && preview.request === request ? { ...preview, ...edits } : preview,
    );
  }

  async function handleGenerateNlDraft() {
    const request = resetNlDraft();
    setErrorMessage(null);
    try {
      let draft: NaturalLanguageBotDraft;
      if (hasLiveSession) {
        const res = await opcorbitFetch('/api/v1/agents', LooseEnvelopeSchema, {
          method: 'POST',
          operationId: createClientOperationId('op_nldraft'),
          body: {
            action: 'draft_natural_language',
            projectId: templateProjectId,
            naturalLanguagePrompt: request.prompt,
          },
        });
        if (nlDraftRequestRef.current !== request) return;
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        draft = res.data.data.draft as NaturalLanguageBotDraft;
      } else {
        draft = localServiceRef.current!.draftBotFromNaturalLanguage({
          tenantId: initialData.tenantId,
          projectId: templateProjectId,
          createdByActorId: initialData.actorId,
          naturalLanguagePrompt: request.prompt,
        });
      }

      setNlPreview({
        request,
        draft,
        displayName: draft.suggestedDisplayName,
        systemPrompt: draft.suggestedSystemPrompt,
        outputFormat: draft.suggestedOutputFormat,
      });
      setFeedbackBanner({
        tone: 'info',
        nlPreviewRequest: request,
        title: '已生成自然语言预览草稿（尚未保存、未自动授权）',
        detail:
          '请逐项检查指令、工具边界与输出示例；修改满意后点击「确认并保存草稿」才会入库。',
      });
    } catch (err) {
      if (nlDraftRequestRef.current !== request) return;
      setErrorMessage(
        err instanceof Error ? err.message : '生成自然语言草稿失败。',
      );
    }
  }

  async function handleConfirmNlDraft() {
    if (!nlPreview || nlDraftRequestRef.current !== nlPreview.request) return;
    const { request, draft, displayName, systemPrompt, outputFormat } = nlPreview;
    const draftInput = { draft, displayName, systemPrompt, outputFormat };
    setErrorMessage(null);
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch('/api/v1/agents', LooseEnvelopeSchema, {
          method: 'POST',
          operationId: createClientOperationId('op_nlconfirm'),
          body: {
            action: 'confirm_natural_language_draft',
            ...draftInput,
          },
        });
        const isCurrent = nlDraftRequestRef.current === request;
        if (!res.ok) {
          if (isCurrent) setErrorMessage(res.error.message);
          return;
        }
        const savedBot = res.data.data.bot as BotInstanceAggregate;
        upsertBotState(savedBot, isCurrent);
      } else {
        const savedBot =
          await localServiceRef.current!.confirmNaturalLanguageDraft({
            ...draftInput,
            confirmedByActorId: initialData.actorId,
          });
        await refreshFromLocal();
        if (nlDraftRequestRef.current === request) {
          setSelectedBotId(savedBot.bot.botId);
        }
      }

      if (nlDraftRequestRef.current !== request) return;
      resetNlDraft();
      setActiveTab('my-bots');
      setFeedbackBanner({
        tone: 'info',
        title: `草稿已确认保存为「${displayName}」`,
        detail:
          '配置生成费用与后续工作调用费用已分账记录；新助手仍处于待授权状态，需显式授权后方可运行。',
      });
    } catch (err) {
      if (nlDraftRequestRef.current !== request) return;
      setErrorMessage(err instanceof Error ? err.message : '保存草稿失败。');
    }
  }

  async function handlePublishRevision() {
    if (!selectedBot) return;
    setErrorMessage(null);
    const summary = revChangeSummary.trim() || '更新助手指令与输出规范';
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/agents/${selectedBot.bot.botId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            ifMatchVersion: selectedBot.bot.activeVersionNumber,
            operationId: createClientOperationId('op_rev'),
            body: {
              action: 'publish_revision',
              systemPrompt: revPrompt,
              outputFormat: revOutputFormat,
              defaultExecutionMode: revExecutionMode,
              changeSummary: summary,
            },
          },
        );
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        upsertBotState(res.data.data.bot as BotInstanceAggregate);
      } else {
        const updated = await localServiceRef.current!.publishRevision({
          tenantId: initialData.tenantId,
          botId: selectedBot.bot.botId,
          actorId: initialData.actorId,
          systemPrompt: revPrompt,
          outputFormat: revOutputFormat,
          defaultExecutionMode: revExecutionMode,
          changeSummary: summary,
          ifMatchVersion: selectedBot.bot.activeVersionNumber,
        });
        await refreshFromLocal();
        setSelectedBotId(updated.bot.botId);
      }

      setRevChangeSummary('');
      setFeedbackBanner({
        tone: 'info',
        title: '已发布新的不可变配置版本',
        detail:
          '旧版本配置与摘要保持原样可回查；若调整了运行路径或工具范围，授权状态已自动转为「待重新授权」。',
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '发布新版本失败。');
    }
  }

  async function handleAuthorizeBot() {
    if (!selectedBot) return;
    setErrorMessage(null);
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/agents/${selectedBot.bot.botId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            ifMatchVersion: selectedBot.bot.activeVersionNumber,
            operationId: createClientOperationId('op_auth'),
            body: {
              action: 'authorize',
              clearEligibilityReason: true,
              channelConfigured: true,
            },
          },
        );
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        upsertBotState(res.data.data.bot as BotInstanceAggregate);
      } else {
        const updated = await localServiceRef.current!.authorizeBotInstance({
          tenantId: initialData.tenantId,
          botId: selectedBot.bot.botId,
          actorId: initialData.actorId,
          clearEligibilityReason: true,
          channelConfigured: true,
        });
        await refreshFromLocal();
        setSelectedBotId(updated.bot.botId);
      }

      if (cloneReauthAlert?.clonedBotId === selectedBot.bot.botId) {
        setCloneReauthAlert(null);
      }
      setFeedbackBanner({
        tone: 'info',
        title: `已完成「${selectedBot.bot.displayName}」的显式授权`,
        detail: '已签发独立实例委托并更新运行就绪状态，不继承创建人或原助手权限。',
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '显式授权失败。');
    }
  }

  async function handlePauseBot() {
    if (!selectedBot) return;
    setErrorMessage(null);
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/agents/${selectedBot.bot.botId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            ifMatchVersion: selectedBot.bot.activeVersionNumber,
            operationId: createClientOperationId('op_pause'),
            body: {
              action: 'pause',
              reason: '管理员在控制台主动暂停，撤销当前活动委托。',
            },
          },
        );
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        upsertBotState(res.data.data.bot as BotInstanceAggregate);
      } else {
        const res = await localServiceRef.current!.pauseBot({
          tenantId: initialData.tenantId,
          botId: selectedBot.bot.botId,
          actorId: initialData.actorId,
          reason: '管理员在控制台主动暂停，撤销当前活动委托。',
        });
        await refreshFromLocal();
        setSelectedBotId(res.instance.bot.botId);
      }

      setFeedbackBanner({
        tone: 'warn',
        title: `已暂停「${selectedBot.bot.displayName}」`,
        detail:
          '未完委托已立即失效，迟到结果将拒绝写入；其他助手实例不受影响。',
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '暂停助手失败。');
    }
  }

  async function handleResumeBot() {
    if (!selectedBot) return;
    setErrorMessage(null);
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/agents/${selectedBot.bot.botId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            ifMatchVersion: selectedBot.bot.activeVersionNumber,
            operationId: createClientOperationId('op_resume'),
            body: {
              action: 'resume',
              authorizationConfirmed: true,
            },
          },
        );
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        upsertBotState(res.data.data.bot as BotInstanceAggregate);
      } else {
        const res = await localServiceRef.current!.resumeBot({
          tenantId: initialData.tenantId,
          botId: selectedBot.bot.botId,
          actorId: initialData.actorId,
          authorizationConfirmed: true,
        });
        await refreshFromLocal();
        setSelectedBotId(res.instance.bot.botId);
      }

      setFeedbackBanner({
        tone: 'info',
        title: `已恢复「${selectedBot.bot.displayName}」`,
        detail: '恢复后不会自动延续旧委托，需重新派工才会产生新运行。',
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '恢复助手失败。');
    }
  }

  async function handleDeactivateBot() {
    if (!selectedBot) return;
    setErrorMessage(null);
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/agents/${selectedBot.bot.botId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            ifMatchVersion: selectedBot.bot.policyEpoch,
            operationId: createClientOperationId('op_deact'),
            body: {
              action: 'deactivate',
              reason: deactivateReason,
              ifMatchPolicyEpoch: selectedBot.bot.policyEpoch,
            },
          },
        );
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        upsertBotState(res.data.data.bot as BotInstanceAggregate);
      } else {
        const res = await localServiceRef.current!.deactivateBot({
          tenantId: initialData.tenantId,
          botId: selectedBot.bot.botId,
          actorId: initialData.actorId,
          reason: deactivateReason,
          ifMatchPolicyEpoch: selectedBot.bot.policyEpoch,
        });
        await refreshFromLocal();
        setSelectedBotId(res.instance.bot.botId);
      }

      setDeactivateDrawerOpen(false);
      setFeedbackBanner({
        tone: 'warn',
        title: `已停用「${selectedBot.bot.displayName}」`,
        detail:
          '已撤销全部活动委托并阻断后续新运行；历史不可变版本与审计记录已完整留档。',
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '停用助手失败。');
    }
  }

  async function handleZeroInheritanceClone() {
    if (!selectedBot) return;
    setErrorMessage(null);
    try {
      let clonedBot: BotInstanceAggregate;
      let provenanceBadge: string;

      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/agents/${selectedBot.bot.botId}/clone`,
          LooseEnvelopeSchema,
          {
            method: 'POST',
            ifMatchVersion: selectedBot.bot.activeVersionNumber,
            operationId: createClientOperationId('op_clone'),
            body: {
              targetProjectId: cloneTargetProjectId,
              newDisplayName: cloneNewName,
              stripPermissions: true,
              stripConversationHistory: true,
              stripCredentialsAndTokens: true,
              copiedGrantIds: [],
              copiedHistoryTurnIds: [],
              copiedCredentialRefs: [],
            },
          },
        );
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        clonedBot = res.data.data.clonedBot as BotInstanceAggregate;
        provenanceBadge = String(res.data.data.provenanceBadge ?? '');
        upsertBotState(clonedBot);
      } else {
        const res = await localServiceRef.current!.cloneBotZeroInheritance({
          sourceBotId: selectedBot.bot.botId,
          sourceTenantId: initialData.tenantId,
          targetTenantId: initialData.tenantId,
          targetProjectId: cloneTargetProjectId,
          requestedByActorId: initialData.actorId,
          newDisplayName: cloneNewName,
        });
        clonedBot = res.clonedBot;
        provenanceBadge = res.provenanceBadge;
        await refreshFromLocal();
        setSelectedBotId(clonedBot.bot.botId);
      }

      setCloneDrawerOpen(false);
      setCloneNewName('');
      setCloneReauthAlert({
        clonedBotId: clonedBot.bot.botId,
        displayName: clonedBot.bot.displayName,
        provenanceBadge,
      });
      setFeedbackBanner({
        tone: 'warn',
        title: `零继承副本「${clonedBot.bot.displayName}」已创建，须重新授权`,
        detail:
          '已严格清零权限委托（0）、历史对话（0）、凭据令牌（0）、客户指令与关联商机；请核对目标项目后显式授权。',
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : '零继承复制失败。',
      );
    }
  }

  async function handleSavePreferredChannel() {
    if (!selectedBot) return;
    setErrorMessage(null);
    try {
      if (hasLiveSession) {
        const res = await opcorbitFetch(
          `/api/v1/agents/${selectedBot.bot.botId}`,
          LooseEnvelopeSchema,
          {
            method: 'PATCH',
            ifMatchVersion: selectedBot.bot.activeVersionNumber,
            operationId: createClientOperationId('op_pref'),
            body: {
              action: 'save_preferred_channel',
              preferredExecutionMode: preferredChannelDraft,
            },
          },
        );
        if (!res.ok) {
          setErrorMessage(res.error.message);
          return;
        }
        upsertBotState(res.data.data.bot as BotInstanceAggregate);
      } else {
        const res =
          await localServiceRef.current!.savePreferredExecutionChannel({
            tenantId: initialData.tenantId,
            botId: selectedBot.bot.botId,
            actorId: initialData.actorId,
            preferredExecutionMode: preferredChannelDraft,
          });
        await refreshFromLocal();
        setSelectedBotId(res.instance.bot.botId);
      }

      setFeedbackBanner({
        tone: 'info',
        title: `已保存首选路径：${EXECUTION_MODE_LABELS[preferredChannelDraft]}`,
        detail:
          '仅对后续新建任务生效（未自动授权、未发起请求）；已有任务保持原绑定路径不变。',
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : '保存首选路径失败。',
      );
    }
  }

  function handleRunReferenceGuardSelfCheck() {
    if (!selectedBot) return;
    const decision = localServiceRef.current!.evaluateBotReferenceGuard(
      selectedBot,
      [
        { referenceId: 'ref_public_outline', kind: 'public_note' },
        {
          referenceId: 'ref_brand_only_asset',
          kind: 'stage04_only_asset',
          internalTitle: '敏感未公开品牌资产标题',
        },
        {
          referenceId: 'ref_restricted_summary',
          kind: 'restricted_summary',
          internalTitle: '机密商机报价摘要',
        },
        {
          referenceId: 'ref_expired_file_link',
          kind: 'stale_file_link',
          internalTitle: '过期旧文件链接',
        },
      ],
    );
    setGuardCheckResult({
      allowed: decision.allowed,
      reasons: decision.blockedReasons,
      notice: decision.recommendedWorkflowNotice,
    });
  }

  if (revokedCleared) {
    return (
      <div className={styles.root} data-testid="admin-revoked-cleared">
        <Card title="会话权限已变更" subtitle="安全清屏保护">
          <p>
            当前终端已清空助手配置与运行缓存，请重新验证身份后再访问管理控制台。
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className={styles.root} data-testid="admin-console-root">
      {/* KPI Summary */}
      <div className={styles.kpiGrid} data-testid="admin-kpi-grid">
        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>企业助手实例</span>
          <span className={styles.kpiValue} data-testid="kpi-total-bots">
            {stats.totalBots}
          </span>
        </div>
        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>已授权可用</span>
          <span className={styles.kpiValue} data-testid="kpi-active-bots">
            {stats.activeAuthorized}
          </span>
        </div>
        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>待补授权 / 待复核</span>
          <span className={styles.kpiValue} data-testid="kpi-pending-auth">
            {stats.pendingAuth}
          </span>
        </div>
        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>已暂停 / 停用留档</span>
          <span className={styles.kpiValue} data-testid="kpi-paused-deactivated">
            {stats.pausedOrDeactivated}
          </span>
        </div>
      </div>

      {/* Local Official CLI (Orca-style BYOS) Readiness Card */}
      <div data-testid="byos-local-cli-status-card" style={{ marginBottom: 14 }}>
        <Card
          title="本机官方 CLI（Orca 式 BYOS）就绪态"
          subtitle="零 Token 读取 · 仅非侵入式 --version 自检 · 专属 official_cli_byos 白名单沙箱"
        >
          <div className={styles.formGrid}>
            <div className="between wrap" style={{ gap: 8 }}>
              <div className={styles.badgeRow} data-testid="byos-flag-summary">
                <WrappableBadge
                  tone={byosStatus?.enabled ? 'good' : 'warn'}
                >
                  <Terminal size={13} aria-hidden="true" style={{ marginRight: 4 }} />
                  {byosStatus
                    ? byosStatus.enabled
                      ? 'OPCORBIT_BYOS_LOCAL_CLI=1 · 本机实跑已开启'
                      : 'OPCORBIT_BYOS_LOCAL_CLI 未开启（默认 Fail-Closed · HTTP 503）'
                    : hasLiveSession
                      ? '正在读取本机官方 CLI 就绪态…'
                      : '未检测到实时会话（点击「刷新就绪态」将校验登录态）'}
                </WrappableBadge>
                <WrappableBadge
                  tone={byosStatus?.sandboxSupported ? 'info' : 'neutral'}
                >
                  沙箱档位：{byosStatus?.sandboxProfile ?? 'official_cli_byos'}
                  {byosStatus
                    ? byosStatus.sandboxSupported
                      ? ' · macOS Seatbelt 已就绪'
                      : ' · Fail-Closed（非 macOS）'
                    : ''}
                </WrappableBadge>
                <WrappableBadge tone="good">
                  严守零放开 · 仅保留 codex 严格沙箱（0 bind / 0 keychain / 0 sh · agy 已禁行）
                </WrappableBadge>
                {byosStatus?.lowPrivUserActive === false && (
                  <WrappableBadge tone="neutral">
                    单用户自用模式（lowPrivUserActive: false）
                  </WrappableBadge>
                )}
                {byosStatus?.checkedAt && (
                  <small className="mono">
                    最近自检：{formatIsoShort(byosStatus.checkedAt)}
                  </small>
                )}
              </div>
              <Button
                data-testid="byos-status-refresh-btn"
                disabled={byosStatusLoading}
                onClick={() => void refreshByosStatus()}
              >
                <RefreshCw size={14} aria-hidden="true" />
                <span>{byosStatusLoading ? '自检中…' : '刷新就绪态'}</span>
              </Button>
            </div>

            <div className="notice warn" data-testid="byos-card-self-use-notice">
              <ShieldAlert size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span>{byosStatus?.internalSelfUseNotice ?? INTERNAL_SELF_USE_NOTICE}</span>
            </div>

            {byosStatusError && (
              <div className="notice soft" role="status" data-testid="byos-status-error">
                <AlertTriangle size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
                <span>{byosStatusError}</span>
              </div>
            )}

            {byosStatus && (
              <div className={styles.channelGrid} data-testid="byos-cli-clients-grid">
                {(['codex', 'agy'] as const).map((clientKey) => {
                  const info = byosStatus.clients[clientKey];
                  const isAgyDisabled =
                    clientKey === 'agy' &&
                    info.errorCode === 'AGY_STRICT_SANDBOX_DISABLED';
                  return (
                    <div
                      key={clientKey}
                      className={styles.stateBox}
                      data-testid={`byos-cli-card-${clientKey}`}
                      style={{ gap: 6 }}
                    >
                      <div className="between wrap" style={{ gap: 6 }}>
                        <strong>
                          {clientKey === 'codex'
                            ? 'Codex (codex) 官方 CLI · 唯一保留严格沙箱'
                            : 'Antigravity (agy) 官方 CLI · 零放开已禁行'}
                        </strong>
                        <WrappableBadge
                          tone={
                            info.ready
                              ? 'good'
                              : isAgyDisabled
                                ? 'neutral'
                                : info.installed
                                  ? 'warn'
                                  : 'bad'
                          }
                        >
                          {info.ready
                            ? '官方签名已核验 · 就绪'
                            : isAgyDisabled
                              ? '已按零放开策略禁行 (0 spawn)'
                              : info.installed
                                ? '已安装 · 待检查'
                                : '未安装'}
                        </WrappableBadge>
                      </div>
                      <div style={{ fontSize: 12.5 }}>
                        <span style={{ color: 'var(--mut)' }}>二进制状态：</span>
                        <code className="mono" style={{ overflowWrap: 'anywhere' }}>
                          {isAgyDisabled
                            ? '已禁行（AGY_STRICT_SANDBOX_DISABLED · 0 外部进程探测/启动）'
                            : info.binaryResolved
                              ? `已解析并通过信任链与发布者签名校验（source=${info.source}，宿主绝对路径已脱敏）`
                              : info.binaryPath ?? '未找到可执行文件'}
                        </code>
                      </div>
                      <div style={{ fontSize: 12.5 }}>
                        <span style={{ color: 'var(--mut)' }}>版本号：</span>
                        <code className="mono">{info.version ?? '—'}</code>
                      </div>
                      <small>{info.loginReadinessHint}</small>
                      <div className={styles.badgeRow}>
                        <Badge tone={info.publisherVerified ? 'good' : 'neutral'}>
                          {info.publisherVerified
                            ? 'Apple Developer ID / 固定摘要已核验'
                            : `发布者核验：${info.errorCode ?? 'SKIPPED'}`}
                        </Badge>
                        <Badge tone="neutral">
                          {info.versionVerified ? '版本格式已核验' : `未核验 (${info.errorCode ?? 'SKIPPED'})`}
                        </Badge>
                        <Badge tone="neutral">账号登录态：委托官方 CLI（未知）</Badge>
                        <Badge tone="neutral">
                          {info.officialConfigDirPresent
                            ? '官方配置目录已存在'
                            : '未发现官方配置目录'}
                        </Badge>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Card>
      </div>

      {/* Feedback & Error Notices */}
      {errorMessage && (
        <div
          className="notice warn"
          role="alert"
          data-testid="admin-error-banner"
        >
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="grow">{errorMessage}</div>
          <Button variant="ghost" onClick={() => setErrorMessage(null)}>
            关闭
          </Button>
        </div>
      )}

      {feedbackBanner && (
        <div
          className={`notice ${feedbackBanner.tone === 'warn' ? 'warn' : 'soft'}`}
          role="status"
          data-testid="admin-feedback-banner"
        >
          <CheckCircle2 size={16} aria-hidden="true" />
          <div className="grow">
            <strong>{feedbackBanner.title}</strong>
            <div>{feedbackBanner.detail}</div>
          </div>
          <Button variant="ghost" onClick={() => setFeedbackBanner(null)}>
            知道了
          </Button>
        </div>
      )}

      {cloneReauthAlert && (
        <div
          className="notice warn"
          role="alert"
          data-testid="clone-reauth-prompt"
        >
          <ShieldAlert size={16} aria-hidden="true" />
          <div className="grow">
            <strong>
              新副本「{cloneReauthAlert.displayName}」需要重新授权后方可运行
            </strong>
            <div>
              {cloneReauthAlert.provenanceBadge}。副本不继承原助手的任何权限、对话历史、凭据或客户指令。
            </div>
          </div>
          <Button
            variant="primary"
            data-testid="clone-reauth-authorize-btn"
            onClick={() => void handleAuthorizeBot()}
          >
            立即显式授权
          </Button>
        </div>
      )}

      {/* Main Tab Switcher */}
      <div className={styles.tabBar} role="tablist" aria-label="助手与运行路径管理">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'my-bots'}
          className={`${styles.tabButton}${activeTab === 'my-bots' ? ` ${styles.tabButtonActive}` : ''}`}
          data-testid="admin-tab-my-bots"
          onClick={() => setActiveTab('my-bots')}
        >
          我的助手与版本（{bots.length}）
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'templates-create'}
          className={`${styles.tabButton}${activeTab === 'templates-create' ? ` ${styles.tabButtonActive}` : ''}`}
          data-testid="admin-tab-templates"
          onClick={() => setActiveTab('templates-create')}
        >
          模板库与新建助手
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'channels'}
          className={`${styles.tabButton}${activeTab === 'channels' ? ` ${styles.tabButtonActive}` : ''}`}
          data-testid="admin-tab-channels"
          onClick={() => setActiveTab('channels')}
        >
          运行路径与能力清单
        </button>
      </div>

      {/* TAB 1: MY BOTS, IMMUTABLE REVISIONS, LIFECYCLE & ZERO-INHERITANCE CLONE */}
      {activeTab === 'my-bots' && (
        <div className={styles.splitLayout} data-testid="admin-panel-my-bots">
          <div className={styles.botList} aria-label="助手实例列表">
            {bots.map((item) => {
              const selected = item.bot.botId === selectedBot?.bot.botId;
              const lifeMeta = LIFECYCLE_LABELS[item.bot.lifecycleStatus];
              const authMeta =
                AUTH_STATUS_LABELS[item.stateSeparation.authorizationStatus];
              return (
                <button
                  key={item.bot.botId}
                  type="button"
                  className={`${styles.botListItem}${selected ? ` ${styles.botListItemSelected}` : ''}`}
                  data-testid={`bot-row-${item.bot.botId}`}
                  onClick={() => setSelectedBotId(item.bot.botId)}
                >
                  <div className="between">
                    <strong className="cut">{item.bot.displayName}</strong>
                    <span className="mono">v{item.bot.activeVersionNumber}</span>
                  </div>
                  <small className="cut">{item.provenance.provenanceBadge}</small>
                  <div className={styles.badgeRow}>
                    <Badge tone={lifeMeta.tone}>{lifeMeta.label}</Badge>
                    <Badge tone={authMeta.tone}>{authMeta.label}</Badge>
                  </div>
                </button>
              );
            })}
            <Button
              variant="primary"
              data-testid="open-create-tab-btn"
              onClick={() => setActiveTab('templates-create')}
            >
              <Plus size={15} aria-hidden="true" />
              <span>从模板或空白新建助手</span>
            </Button>
          </div>

          {selectedBot ? (
            <div className={styles.detailStack} data-testid="bot-detail-panel">
              <Card
                title={selectedBot.bot.displayName}
                subtitle={`实例标识 ${selectedBot.bot.botId}`}
              >
                <div className={styles.badgeRow} style={{ marginBottom: 10 }}>
                  <Badge tone="info">{selectedBot.provenance.provenanceBadge}</Badge>
                  <Badge tone="neutral">
                    归属项目：{selectedBot.bot.projectId}
                  </Badge>
                  <Badge tone="neutral">
                    工具数：{selectedBot.activeRevision.allowedTools.length}
                  </Badge>
                </div>

                {/* Strict 3-State Separation (Config Saved vs Auth Status vs Execution Readiness) */}
                <div
                  className={styles.stateGrid}
                  data-testid="bot-state-separation"
                >
                  <div className={styles.stateBox} style={{ minWidth: 0 }}>
                    <span className={styles.stateCaption}>配置持久化状态</span>
                    <WrappableBadge tone="good">
                      {selectedBot.stateSeparation.configSaved
                        ? `配置已保存 · v${selectedBot.bot.activeVersionNumber}`
                        : '未保存'}
                    </WrappableBadge>
                  </div>
                  <div className={styles.stateBox} style={{ minWidth: 0 }}>
                    <span className={styles.stateCaption}>
                      显式授权状态（与配置分离）
                    </span>
                    <WrappableBadge
                      tone={
                        AUTH_STATUS_LABELS[
                          selectedBot.stateSeparation.authorizationStatus
                        ].tone
                      }
                    >
                      {
                        AUTH_STATUS_LABELS[
                          selectedBot.stateSeparation.authorizationStatus
                        ].label
                      }
                    </WrappableBadge>
                  </div>
                  <div className={styles.stateBox} style={{ minWidth: 0 }}>
                    <span className={styles.stateCaption}>运行就绪度</span>
                    <WrappableBadge
                      tone={
                        READINESS_LABELS[
                          selectedBot.stateSeparation.executionReadiness
                        ].tone
                      }
                    >
                      {
                        READINESS_LABELS[
                          selectedBot.stateSeparation.executionReadiness
                        ].label
                      }
                    </WrappableBadge>
                  </div>
                </div>

                {selectedBot.stateSeparation.eligibilityReason && (
                  <div
                    className="notice warn"
                    style={{ marginTop: 12 }}
                    data-testid="eligibility-recovery-notice"
                  >
                    <AlertTriangle size={15} aria-hidden="true" />
                    <div className="grow">
                      <strong>启用资格未齐，已为您保留草稿实例：</strong>
                      <span>{selectedBot.stateSeparation.eligibilityReason}</span>
                    </div>
                  </div>
                )}

                <div className={styles.actionRow} style={{ marginTop: 14 }}>
                  {selectedBot.bot.lifecycleStatus !== 'deactivated' &&
                    selectedBot.stateSeparation.authorizationStatus !==
                      'authorized' && (
                      <Button
                        variant="primary"
                        data-testid="bot-authorize-btn"
                        onClick={() => void handleAuthorizeBot()}
                      >
                        <ShieldCheck size={15} aria-hidden="true" />
                        <span>完成显式授权并启用</span>
                      </Button>
                    )}

                  <Button
                    data-testid="bot-open-clone-btn"
                    onClick={() => {
                      setCloneNewName(`${selectedBot.bot.displayName}（新副本）`);
                      setCloneTargetProjectId(selectedBot.bot.projectId);
                      setCloneDrawerOpen(true);
                    }}
                  >
                    <Copy size={15} aria-hidden="true" />
                    <span>零继承复制</span>
                  </Button>

                  {selectedBot.bot.lifecycleStatus === 'active' && (
                    <Button
                      data-testid="bot-pause-btn"
                      onClick={() => void handlePauseBot()}
                    >
                      <PauseCircle size={15} aria-hidden="true" />
                      <span>暂停并撤销活动委托</span>
                    </Button>
                  )}

                  {selectedBot.bot.lifecycleStatus === 'paused' && (
                    <Button
                      variant="primary"
                      data-testid="bot-resume-btn"
                      onClick={() => void handleResumeBot()}
                    >
                      <PlayCircle size={15} aria-hidden="true" />
                      <span>经授权恢复</span>
                    </Button>
                  )}

                  {selectedBot.bot.lifecycleStatus !== 'deactivated' && (
                    <Button
                      data-testid="bot-open-deactivate-btn"
                      onClick={() => setDeactivateDrawerOpen(true)}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                      <span>停用助手</span>
                    </Button>
                  )}
                </div>
              </Card>

              {/* Publish New Immutable Revision */}
              {selectedBot.bot.lifecycleStatus !== 'deactivated' && (
                <Card
                  title="发布新配置版本"
                  subtitle="每次修订生成新的不可变版本，旧版本完整保留"
                >
                  <div className={styles.formGrid}>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>系统职责与边界说明</span>
                      <textarea
                        className={styles.textarea}
                        data-testid="rev-system-prompt-input"
                        value={revPrompt}
                        onChange={(e) => setRevPrompt(e.target.value)}
                      />
                    </label>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>输出结构要求</span>
                      <input
                        className={styles.input}
                        data-testid="rev-output-format-input"
                        value={revOutputFormat}
                        onChange={(e) => setRevOutputFormat(e.target.value)}
                      />
                    </label>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>
                        版本默认运行路径（变更路径后须重新授权）
                      </span>
                      <select
                        className={styles.select}
                        data-testid="rev-execution-mode-select"
                        value={revExecutionMode}
                        onChange={(e) =>
                          setRevExecutionMode(e.target.value as ExecutionMode)
                        }
                      >
                        <option value="byos_internal_self_use">
                          内部自用订阅路径（仅限内部自用）
                        </option>
                        <option value="byok">企业自有密钥路径（正式受控）</option>
                        <option value="n1x_vllm">内网私有算力路径（不出内网）</option>
                      </select>
                    </label>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>本次修订说明</span>
                      <input
                        className={styles.input}
                        placeholder="例如：细化输出格式为五道复习题并附出处"
                        data-testid="rev-change-summary-input"
                        value={revChangeSummary}
                        onChange={(e) => setRevChangeSummary(e.target.value)}
                      />
                    </label>
                    <div className={styles.actionRow}>
                      <Button
                        variant="primary"
                        data-testid="rev-publish-btn"
                        onClick={() => void handlePublishRevision()}
                      >
                        <GitCommitHorizontal size={15} aria-hidden="true" />
                        <span>发布不可变版本 v{selectedBot.bot.activeVersionNumber + 1}</span>
                      </Button>
                    </div>
                  </div>
                </Card>
              )}

              {/* Immutable Revision History */}
              <Card
                title="不可变版本历史"
                subtitle={`共 ${selectedBot.revisions.length} 个已留档版本`}
              >
                <div
                  className={styles.formGrid}
                  data-testid="revision-history-list"
                >
                  {[...selectedBot.revisions].reverse().map((rev) => (
                    <div
                      key={rev.revisionId}
                      className={styles.revisionItem}
                      data-testid={`revision-item-v${rev.versionNumber}`}
                    >
                      <div className="between">
                        <strong>
                          版本 v{rev.versionNumber}
                          {rev.revisionId === selectedBot.bot.activeRevisionId
                            ? '（当前生效）'
                            : '（历史不可变）'}
                        </strong>
                        <span className="mono">
                          摘要 {shortDigest(rev.configSha256)}
                        </span>
                      </div>
                      <small>{rev.changeSummary}</small>
                      <div className={styles.badgeRow}>
                        <Badge tone="neutral">
                          {EXECUTION_MODE_LABELS[rev.defaultExecutionMode]}
                        </Badge>
                        <Badge tone="neutral">
                          工具：{rev.allowedTools.length > 0 ? rev.allowedTools.join('、') : '无业务工具'}
                        </Badge>
                        <small>{formatIsoShort(rev.createdAt)}</small>
                      </div>
                    </div>
                  ))}
                </div>
              </Card>

              {/* Guardrail Check & Audit Trail */}
              <Card
                title="权限边界自检与审计留痕"
                subtitle="防止通用助手绕过受控审批流程"
              >
                <div className={styles.formGrid}>
                  <p style={{ fontSize: 13 }}>
                    通用或自建助手无需创建商机即可完成公开文本工作；若尝试附带仅授权给品牌单页流程的素材、受限摘要或已失效文件链接，系统将在预览与发送阶段阻断整次请求且不泄露受限标题。
                  </p>
                  <div className={styles.actionRow}>
                    <Button
                      data-testid="run-reference-guard-btn"
                      onClick={handleRunReferenceGuardSelfCheck}
                    >
                      <ShieldAlert size={15} aria-hidden="true" />
                      <span>模拟受限引用越权拦截自检</span>
                    </Button>
                  </div>

                  {guardCheckResult && (
                    <div
                      className="notice warn"
                      data-testid="reference-guard-result"
                    >
                      <ShieldAlert size={16} aria-hidden="true" />
                      <div className="grow">
                        <strong>
                          {guardCheckResult.allowed
                            ? '引用校验通过'
                            : '已阻断受限引用转交（未泄露任何受限字段或标题）'}
                        </strong>
                        {guardCheckResult.reasons.map((reason, idx) => (
                          <div key={idx}>{reason}</div>
                        ))}
                        {guardCheckResult.notice && (
                          <small>{guardCheckResult.notice}</small>
                        )}
                      </div>
                    </div>
                  )}

                  <div className={styles.auditList} data-testid="bot-audit-trail">
                    {[...selectedBot.auditTrail]
                      .reverse()
                      .slice(0, 6)
                      .map((entry) => (
                        <div key={entry.auditId} className={styles.auditRow}>
                          <div>
                            <strong>{entry.summary}</strong>
                          </div>
                          <small>
                            {formatIsoShort(entry.recordedAt)} · 操作人{' '}
                            {entry.actorId} · 纪元 {entry.policyEpoch}
                          </small>
                        </div>
                      ))}
                  </div>
                </div>
              </Card>
            </div>
          ) : (
            <Card title="暂无助手实例">
              <p>请前往「模板库与新建助手」添加您的第一个业务或通用助手。</p>
            </Card>
          )}
        </div>
      )}

      {/* TAB 2: TEMPLATES, BLANK BOT & NATURAL LANGUAGE DRAFT CREATOR */}
      {activeTab === 'templates-create' && (
        <div className={styles.detailStack} data-testid="admin-panel-create">
          <Card
            title="标准模板库（按需添加，支持同模板多实例独立使用）"
            subtitle="浏览与添加模板不读取客户数据、不发起模型请求"
          >
            <div className={styles.templateGrid} data-testid="template-catalog">
              {initialData.templates.map((tpl) => {
                const chosen = tpl.templateId === selectedTemplateId;
                return (
                  <div
                    key={tpl.templateId}
                    className={`${styles.botListItem}${chosen ? ` ${styles.botListItemSelected}` : ''}`}
                    data-testid={`template-card-${tpl.templateId}`}
                  >
                    <div className="between">
                      <strong>{tpl.name}</strong>
                      <Badge tone="info">
                        {TEMPLATE_CATEGORY_LABELS[tpl.category]} · v
                        {tpl.templateVersion}
                      </Badge>
                    </div>
                    <p style={{ fontSize: 12.5 }}>{tpl.summary}</p>
                    <small>
                      建议工具：
                      {tpl.suggestedToolAllowlist.length > 0
                        ? tpl.suggestedToolAllowlist.join('、')
                        : '无业务工具'}
                    </small>
                    <div className={styles.actionRow}>
                      <Button
                        variant={chosen ? 'primary' : 'default'}
                        data-testid={`select-template-${tpl.templateId}`}
                        onClick={() => setSelectedTemplateId(tpl.templateId)}
                      >
                        {chosen ? '已选中此模板' : '选择此模板'}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className={styles.formGrid} style={{ marginTop: 14 }}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>新实例名称（须在企业内唯一）</span>
                <input
                  className={styles.input}
                  placeholder="例如：项目乙商机查证助手"
                  data-testid="template-instance-name-input"
                  value={templateInstanceName}
                  onChange={(e) => setTemplateInstanceName(e.target.value)}
                />
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>绑定项目范围</span>
                <select
                  className={styles.select}
                  data-testid="template-project-select"
                  value={templateProjectId}
                  onChange={(e) => setTemplateProjectId(e.target.value)}
                >
                  {initialData.allowedProjects.map((proj) => (
                    <option key={proj.projectId} value={proj.projectId}>
                      {proj.label}（{proj.projectId}）
                    </option>
                  ))}
                </select>
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>
                  实例独立输出格式（可选，不影响原内置模板版本）
                </span>
                <input
                  className={styles.input}
                  placeholder="留空则沿用模板默认格式"
                  data-testid="template-output-format-input"
                  value={templateOutputFormat}
                  onChange={(e) => setTemplateOutputFormat(e.target.value)}
                />
              </label>
              <div className={styles.actionRow}>
                <Button
                  variant="primary"
                  data-testid="create-from-template-btn"
                  onClick={() => void handleCreateFromTemplate(false)}
                >
                  <Bot size={15} aria-hidden="true" />
                  <span>添加模板到我的助手</span>
                </Button>
                <Button
                  data-testid="create-independent-instance-btn"
                  onClick={() => void handleCreateFromTemplate(true)}
                >
                  <span>创建同模板独立实例</span>
                </Button>
              </div>
            </div>
          </Card>

          <Card
            title="空白新建通用助手"
            subtitle="默认不选业务工具，无需商机即可用于日常办公"
          >
            <div className={styles.formGrid}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>助手名称 *</span>
                <input
                  className={styles.input}
                  placeholder="例如：周会纪要助手"
                  data-testid="blank-name-input"
                  value={blankName}
                  onChange={(e) => setBlankName(e.target.value)}
                />
                {blankFieldErrors.displayName && (
                  <span className={styles.fieldError}>
                    {blankFieldErrors.displayName}
                  </span>
                )}
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>核心职责 *</span>
                <input
                  className={styles.input}
                  placeholder="例如：抽取待办与跟进责任人"
                  data-testid="blank-responsibility-input"
                  value={blankResponsibility}
                  onChange={(e) => setBlankResponsibility(e.target.value)}
                />
                {blankFieldErrors.responsibility && (
                  <span className={styles.fieldError}>
                    {blankFieldErrors.responsibility}
                  </span>
                )}
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>期望输出字段 *</span>
                <input
                  className={styles.input}
                  data-testid="blank-output-input"
                  value={blankOutputFormat}
                  onChange={(e) => setBlankOutputFormat(e.target.value)}
                />
                {blankFieldErrors.outputFormat && (
                  <span className={styles.fieldError}>
                    {blankFieldErrors.outputFormat}
                  </span>
                )}
              </label>
              <label className="h" style={{ fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={blankChannelConfigured}
                  onChange={(e) => setBlankChannelConfigured(e.target.checked)}
                />
                <span>已确认可用运行路径（取消勾选将保留草稿并提示配置路径）</span>
              </label>
              <div className={styles.actionRow}>
                <Button
                  variant="primary"
                  data-testid="create-blank-bot-btn"
                  onClick={() => void handleCreateBlankBot()}
                >
                  <span>确认并创建空白助手</span>
                </Button>
              </div>
            </div>
          </Card>

          <Card
            title="用自然语言起草助手（预览后手动保存，绝不自动授权）"
            subtitle="配置生成费用与后续工作调用费用独立分账"
          >
            <div className={styles.formGrid}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>用一句话描述想让助手做什么</span>
                <textarea
                  className={styles.textarea}
                  data-testid="nl-prompt-input"
                  value={nlPrompt}
                  onChange={(e) => handleNlPromptChange(e.target.value)}
                />
              </label>
              <div className={styles.actionRow}>
                <Button
                  variant="primary"
                  data-testid="nl-generate-draft-btn"
                  onClick={() => void handleGenerateNlDraft()}
                >
                  <Sparkles size={15} aria-hidden="true" />
                  <span>生成预览草稿（不自动保存）</span>
                </Button>
              </div>

              {nlPreview && (
                <div className={styles.previewBox} data-testid="nl-draft-preview">
                  <div className="between">
                    <strong>自然语言配置预览草稿</strong>
                    <div className={styles.badgeRow}>
                      <Badge tone="warn">仅预览 · 尚未保存</Badge>
                      <Badge tone="warn">未自动授权</Badge>
                    </div>
                  </div>
                  <small>
                    费用分账：配置起草归属配置准备账目，后续执行归属正式工作账目；无权业务工具已自动剔除。
                  </small>
                  {nlPreview.draft.excludedUnauthorizedTools.length > 0 && (
                    <div className="notice warn">
                      <ShieldAlert size={15} aria-hidden="true" />
                      <div>
                        已自动拦截未授权工具：
                        {nlPreview.draft.excludedUnauthorizedTools
                          .map((t) => `${t.tool}（${t.reason}）`)
                          .join('；')}
                      </div>
                    </div>
                  )}
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>预览名称（可修改）</span>
                    <input
                      className={styles.input}
                      data-testid="nl-edit-name-input"
                      value={nlPreview.displayName}
                      onChange={(e) => editNlPreview({ displayName: e.target.value })}
                    />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>
                      预览指令（可直接改稿，例如将三题改为五题）
                    </span>
                    <textarea
                      className={styles.textarea}
                      data-testid="nl-edit-prompt-input"
                      value={nlPreview.systemPrompt}
                      onChange={(e) => editNlPreview({ systemPrompt: e.target.value })}
                    />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>预览输出格式</span>
                    <input
                      className={styles.input}
                      data-testid="nl-edit-output-input"
                      value={nlPreview.outputFormat}
                      onChange={(e) => editNlPreview({ outputFormat: e.target.value })}
                    />
                  </label>
                  <div className={styles.actionRow}>
                    <Button
                      variant="primary"
                      data-testid="nl-confirm-save-btn"
                      onClick={() => void handleConfirmNlDraft()}
                    >
                      <span>确认并保存草稿</span>
                    </Button>
                    <Button onClick={() => resetNlDraft()}>放弃草稿</Button>
                  </div>
                </div>
              )}
            </div>
          </Card>
        </div>
      )}

      {/* TAB 3: CONNECTED CAPABILITY & EXECUTION PATH INVENTORY */}
      {activeTab === 'channels' && (
        <div className={styles.detailStack} data-testid="admin-panel-channels">
          <div className="notice warn" data-testid="channels-self-use-notice">
            <ShieldAlert size={16} aria-hidden="true" />
            <div>
              <strong>运行路径隔离与禁止静默自动连接说明</strong>
              <div>{INTERNAL_SELF_USE_NOTICE}</div>
            </div>
          </div>

          <div className={styles.channelGrid} data-testid="channel-inventory">
            {initialData.channels.map((ch) => {
              const statusMeta = CHANNEL_STATUS_LABELS[ch.connectionStatus];
              return (
                <Card
                  key={ch.channelId}
                  title={ch.displayName}
                  subtitle={ch.categoryLabel}
                >
                  <div className={styles.badgeRow} style={{ marginBottom: 8 }}>
                    <WrappableBadge tone={statusMeta.tone}>
                      {statusMeta.label}
                    </WrappableBadge>
                    <WrappableBadge
                      tone={ch.externalCustomerDeliveryAllowed ? 'good' : 'warn'}
                    >
                      {ch.externalCustomerDeliveryAllowed
                        ? '获准后可对外交付'
                        : '严禁直接对外客户交付'}
                    </WrappableBadge>
                  </div>
                  <p style={{ fontSize: 12.5, marginBottom: 10 }}>{ch.notice}</p>
                  <div className={styles.badgeRow}>
                    <Badge tone="neutral">
                      {ch.retryInterceptionSupported
                        ? '逐次撤权拦截：已启用'
                        : '订阅内部重试暂不可逐次拦截'}
                    </Badge>
                    <Badge tone="neutral">禁止静默自动连接与回落</Badge>
                  </div>
                </Card>
              );
            })}
          </div>

          {selectedBot && (
            <Card
              title={`为「${selectedBot.bot.displayName}」保存首选运行路径`}
              subtitle={`当前偏好版本 v${selectedBot.preferredChannelVersion}`}
            >
              <div className={styles.formGrid}>
                <p style={{ fontSize: 13 }}>
                  保存首选路径仅用于后续新建任务预选，不会自动授权、不会发起模型请求，且不会改动该助手已有任务的绑定连接。若首选路径后续失效，系统将明确标出原因，绝不静默替换路径或计费主体。
                </p>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>新任务默认预选路径</span>
                  <select
                    className={styles.select}
                    data-testid="preferred-channel-select"
                    value={preferredChannelDraft}
                    onChange={(e) =>
                      setPreferredChannelDraft(e.target.value as ExecutionMode)
                    }
                  >
                    <option value="byos_internal_self_use">
                      内部自用订阅路径（仅限内部自用）
                    </option>
                    <option value="byok">企业自有密钥路径（正式受控）</option>
                    <option value="n1x_vllm">内网私有算力路径（保密留内网）</option>
                  </select>
                </label>

                <div className={styles.actionRow}>
                  <Button
                    variant="primary"
                    data-testid="save-preferred-channel-btn"
                    onClick={() => void handleSavePreferredChannel()}
                  >
                    <span>保存首选路径偏好</span>
                  </Button>
                </div>

                {selectedBot.existingTaskChannelBindings.length > 0 && (
                  <div className="notice soft" data-testid="existing-task-bindings">
                    <div>
                      <strong>已有任务原连接对照（不受本次偏好保存影响）：</strong>
                      {selectedBot.existingTaskChannelBindings.map((b) => (
                        <div key={b.taskId}>
                          任务 <code>{b.taskId}</code> →{' '}
                          {EXECUTION_MODE_LABELS[b.executionMode]}（绑定于{' '}
                          {formatIsoShort(b.boundAt)}）
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </Card>
          )}
        </div>
      )}

      <div data-testid="admin-knowledge-skills-mount" style={{ marginTop: 18 }}>
        <KnowledgeSkillsPanel
          hasLiveSession={hasLiveSession}
          initialData={{
            tenantId: initialData.tenantId,
            projectId:
              initialData.allowedProjects[0]?.projectId ?? 'proj_synth_pilot_a',
            actorId: initialData.actorId,
          }}
        />
      </div>

      <div data-testid="admin-personal-automation-mount" style={{ marginTop: 18 }}>
        <PersonalAutomationPanel
          actorId={initialData.actorId}
          defaultProjectId={
            initialData.allowedProjects[0]?.projectId ?? 'proj_synth_pilot_a'
          }
          allowedProjects={initialData.allowedProjects}
        />
      </div>

      {/* Zero-Inheritance Clone Drawer */}
      <Drawer
        open={cloneDrawerOpen}
        title="零继承复制助手"
        onClose={() => setCloneDrawerOpen(false)}
      >
        <p style={{ fontSize: 13 }}>
          本次复制仅保留模板与基础输出结构，以下全部运行敏感状态将严格清零，副本须重新授权后方可启用：
        </p>
        <div className={styles.strippedList} data-testid="clone-stripped-preview">
          <div className={styles.strippedChip}>权限与委托：清零（0）</div>
          <div className={styles.strippedChip}>历史对话记录：清零（0）</div>
          <div className={styles.strippedChip}>凭据与令牌：清零（0）</div>
          <div className={styles.strippedChip}>客户自由指令：清零（0）</div>
          <div className={styles.strippedChip}>关联商机记录：清零（0）</div>
          <div className={styles.strippedChip}>同名仿冒拦截：已开启</div>
        </div>
        <div className={styles.formGrid} style={{ marginTop: 10 }}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>副本新名称（不得与原助手同名）</span>
            <input
              className={styles.input}
              data-testid="clone-new-name-input"
              value={cloneNewName}
              onChange={(e) => setCloneNewName(e.target.value)}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>重新选择目标项目</span>
            <select
              className={styles.select}
              data-testid="clone-target-project-select"
              value={cloneTargetProjectId}
              onChange={(e) => setCloneTargetProjectId(e.target.value)}
            >
              {initialData.allowedProjects.map((proj) => (
                <option key={proj.projectId} value={proj.projectId}>
                  {proj.label}（{proj.projectId}）
                </option>
              ))}
            </select>
          </label>
          <div className={styles.actionRow}>
            <Button
              variant="primary"
              data-testid="clone-confirm-btn"
              onClick={() => void handleZeroInheritanceClone()}
            >
              <span>确认零继承复制</span>
            </Button>
            <Button onClick={() => setCloneDrawerOpen(false)}>取消</Button>
          </div>
        </div>
      </Drawer>

      {/* Deactivate Confirmation Drawer */}
      <Drawer
        open={deactivateDrawerOpen}
        title="确认停用助手"
        onClose={() => setDeactivateDrawerOpen(false)}
      >
        <p style={{ fontSize: 13 }}>
          停用后将立即撤销全部活动委托并阻断所有后续新运行；历史不可变配置版本与审计记录将继续完整保留以备核查。
        </p>
        <div className={styles.formGrid} style={{ marginTop: 10 }}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>停用原因（至少 4 个字）</span>
            <textarea
              className={styles.textarea}
              data-testid="deactivate-reason-input"
              value={deactivateReason}
              onChange={(e) => setDeactivateReason(e.target.value)}
            />
          </label>
          <div className={styles.actionRow}>
            <Button
              variant="primary"
              data-testid="deactivate-confirm-btn"
              onClick={() => void handleDeactivateBot()}
            >
              <span>确认停用并保留审计</span>
            </Button>
            <Button onClick={() => setDeactivateDrawerOpen(false)}>取消</Button>
          </div>
        </div>
      </Drawer>
    </div>
  );
}
