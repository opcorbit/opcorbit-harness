'use client';

import { OpcOrbitLoader } from '@/ui/harness/OpcOrbitBrand';
import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cpu,
  FileCheck2,
  FolderKanban,
  Home,
  Inbox,
  KeyRound,
  Lock,
  Maximize2,
  Menu,
  Minimize2,
  Moon,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Terminal,
} from 'lucide-react';
import { z } from 'zod';
import {
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
} from '@contracts/identity';
import type { SyntheticFixtureBundle } from '@fixtures/v1/opportunities';
import { defaultScopedCache, opcorbitFetch } from '@/client-runtime';
import {
  Badge,
  BottomBar,
  Button,
  Card,
  Drawer,
  FocusGuard,
  InspectorPane,
  InternalSelfUseBanner,
  StagePane,
} from '@/ui/harness';
import {
  EXECUTION_MODE_CATALOG,
  appendConversationTurn,
  appendModelSwitchHistory,
  applyClarifyingAnswerUiState,
  applyMidTaskBranchUiAction,
  applyPauseOrReopenUiState,
  buildExecutionModePolicy,
  buildInitialAssistantMessages,
  buildInspectorModel,
  createInitialDraftSelection,
  createInitialMultiTurnUiState,
  filterModelsByQuery,
  formatModelPath,
  selectDraftByosClient,
  selectDraftExecutionMode,
  selectDraftModel,
  type AssistantDraftSelection,
  type AssistantMessageTurn,
  type ByosClientKind,
  type MultiTurnUiState,
} from './model';
import { MultiTurnControls } from './MultiTurnControls';
import styles from './assignment.module.css';

const OPPORTUNITY_PROJECT_MAP: Record<
  'opp_alpha_001' | 'opp_beta_002',
  string
> = {
  opp_alpha_001: 'proj_synth_pilot_a',
  opp_beta_002: 'proj_synth_pilot_b',
};

const CreateConversationResponseSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().min(6),
  data: z.object({
    conversation: z.object({
      conversationId: z.string().min(3),
      version: z.number().int().positive(),
      projectId: z.string().min(1),
      opportunityId: z.string().min(1),
      executionMode: z.enum(['byok', 'n1x_vllm', 'byos_internal_self_use']),
      byosClient: z.enum(['agy', 'codex']).nullable(),
      selectedModelId: z.string().min(1),
    }),
  }),
});

const PreSelectModeResponseSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().min(6),
  data: z.object({
    conversation: z.object({
      conversationId: z.string().min(3),
      version: z.number().int().positive(),
      projectId: z.string().min(1),
      opportunityId: z.string().min(1),
      executionMode: z.enum(['byok', 'n1x_vllm', 'byos_internal_self_use']),
      byosClient: z.enum(['agy', 'codex']).nullable(),
      selectedModelId: z.string().min(1),
    }),
  }),
});

const SendMessageResponseSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().min(6),
  data: z.object({
    conversation: z.object({
      conversationId: z.string().min(3),
      version: z.number().int().positive(),
    }),
    assistantMessage: z.object({
      content: z.string().min(1),
    }),
    receipt: z.object({
      conversationId: z.string().min(3),
      runId: z.string().min(3),
      selectedModelId: z.string().min(1),
      requestedModelId: z.string().nullable().optional(),
      reportedModelId: z.string().nullable().optional(),
      modelDisplayMode: z
        .enum(['explicit_flag', 'provider_reported', 'client_default'])
        .optional(),
      executionMode: z.enum(['byok', 'n1x_vllm', 'byos_internal_self_use']),
      retryInterceptionGuaranteed: z.boolean(),
      retryInterceptionSupported: z.boolean(),
      externalCustomerDeliveryBlocked: z.boolean(),
      terminalStatus: z.literal('completed'),
      internalSelfUseNotice: z.string().nullable().optional(),
      recordedAt: z.string().optional(),
      byosClient: z.enum(['agy', 'codex']).nullable(),
      cliProvider: z.enum(['agy', 'codex']).nullable(),
      durationMs: z.number().nullable().optional(),
      exitCode: z.number().nullable().optional(),
      inputTokens: z.number().nullable().optional(),
      outputTokens: z.number().nullable().optional(),
      tokenUsageSource: z.enum(['provider_reported', 'not_reported']).optional(),
      sandboxProfileName: z.string().nullable().optional(),
      sandboxCompatFlags: z.array(z.string()).optional(),
      lowPrivUserActive: z.boolean().optional(),
    }),
  }),
});

const AssistantByosStatusSchema = z.object({
  ok: z.literal(true),
  requestId: z.string(),
  data: z.object({
    enabled: z.boolean(),
    executionEnabled: z.boolean().optional(),
    loopbackBindProven: z.boolean().optional(),
    lowPrivUserActive: z.boolean().optional(),
    sandboxProfile: z.string(),
    sandboxSupported: z.boolean(),
    internalSelfUseNotice: z.string(),
    clients: z.object({
      agy: z.object({
        installed: z.boolean(),
        binaryResolved: z.boolean().optional(),
        publisherVerified: z.boolean().optional(),
        versionVerified: z.boolean().optional(),
        version: z.string().nullable(),
        ready: z.boolean(),
        binaryPath: z.string().nullable(),
        authState: z.string().optional(),
        sandboxCompatFlags: z.array(z.string()).optional(),
        errorCode: z.string().nullable().optional(),
      }),
      codex: z.object({
        installed: z.boolean(),
        binaryResolved: z.boolean().optional(),
        publisherVerified: z.boolean().optional(),
        versionVerified: z.boolean().optional(),
        version: z.string().nullable(),
        ready: z.boolean(),
        binaryPath: z.string().nullable(),
        authState: z.string().optional(),
        sandboxCompatFlags: z.array(z.string()).optional(),
        errorCode: z.string().nullable().optional(),
      }),
    }),
    checkedAt: z.string(),
  }),
});

type AssistantByosStatus = z.infer<typeof AssistantByosStatusSchema>['data'];

interface ServerBoundThreadState {
  conversationId: string;
  version: number;
  projectId: string;
  executionMode: ExecutionMode;
  byosClient: ByosClientKind | null;
  selectedModelId: string;
  scopeOpportunityId: 'opp_alpha_001' | 'opp_beta_002';
}

export interface AssignmentWorkspaceProps {
  fixtures: SyntheticFixtureBundle;
  initialExecutionMode?: ExecutionMode;
}

const NAV_ITEMS = [
  { href: '/today', label: '今日', roleTag: 'X4', icon: Home, active: false },
  {
    href: '/assistant',
    label: '主助手',
    roleTag: 'X6',
    icon: Bot,
    active: true,
  },
  {
    href: '/opportunities',
    label: '商机查证',
    roleTag: 'X5',
    icon: FileCheck2,
    active: false,
  },
  {
    href: '/workboard',
    label: '工作项',
    roleTag: 'X9',
    icon: FolderKanban,
    active: false,
  },
  {
    href: '/inbox',
    label: '收件箱',
    roleTag: 'X11',
    icon: Inbox,
    active: false,
  },
] as const;

const MODE_ORDER: ExecutionMode[] = [
  'byos_internal_self_use',
  'byok',
  'n1x_vllm',
];

const QUICK_PROMPTS = [
  '核对 opp_alpha_001 报价冲突与缺失买单人签字项',
  '列出当前运行路径的工具权限与跨商机隔离边界',
  '在不虚构收货和并发承诺前提下，给出 03→04 准备清单',
];

export function AssignmentWorkspace({
  fixtures,
  initialExecutionMode = 'byos_internal_self_use',
}: AssignmentWorkspaceProps) {
  const [draft, setDraft] = useState<AssistantDraftSelection>(() =>
    createInitialDraftSelection(initialExecutionMode),
  );
  const [pendingModeSwitch, setPendingModeSwitch] =
    useState<ExecutionMode | null>(null);
  const [modelSearch, setModelSearch] = useState('');
  const [messages, setMessages] = useState<AssistantMessageTurn[]>(() =>
    buildInitialAssistantMessages(initialExecutionMode),
  );
  const [multiTurnState, setMultiTurnState] = useState<MultiTurnUiState>(() =>
    createInitialMultiTurnUiState('opp_alpha_001'),
  );
  const [composerText, setComposerText] = useState('');
  const [sending, setSending] = useState(false);
  const [streamingContent, setStreamingContent] = useState<string>('');
  const [byosStatus, setByosStatus] = useState<AssistantByosStatus | null>(null);
  const [byosStatusLoading, setByosStatusLoading] = useState(false);
  const [serverBoundThread, setServerBoundThread] =
    useState<ServerBoundThreadState | null>(null);
  // P1-8: Bind explicit cross-mode confirmation strictly to (conversationId, version, targetMode, targetClient).
  // Cleared immediately on cancel, revoke, 404, blank conversation, client change, or completed preselect!
  const [confirmedModeSwitch, setConfirmedModeSwitch] = useState<{
    conversationId: string;
    version: number;
    targetMode: ExecutionMode;
    targetClient: ByosClientKind | null;
  } | null>(null);
  const [pendingIdempotencyKey, setPendingIdempotencyKey] = useState<
    string | null
  >(null);
  const [channelErrorNotice, setChannelErrorNotice] = useState<string | null>(
    null,
  );
  const [controlEpoch, setControlEpoch] = useState(1);
  const [revoked, setRevoked] = useState(false);

  // P1-12: Request generation counter & active AbortController prevent late responses from refilling wiped state
  const requestGenRef = useRef<number>(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  const wipeWorkspaceOnRevocation = useCallback(
    (propagateCacheClear = false) => {
      requestGenRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      setRevoked(true);
      setSending(false);
      setStreamingContent('');
      setMessages([]);
      setComposerText('');
      setPendingModeSwitch(null);
      setConfirmedModeSwitch(null);
      setServerBoundThread(null);
      setPendingIdempotencyKey(null);
      setByosStatus(null);
      setChannelErrorNotice(null);
      setControlEpoch((prev) => prev + 1);
      setMultiTurnState(createInitialMultiTurnUiState(draft.scopeOpportunityId));
      if (propagateCacheClear) {
        defaultScopedCache.clearAllOnRevocation();
      }
    },
    [draft.scopeOpportunityId],
  );

  const refreshByosStatus = useCallback(async () => {
    const gen = requestGenRef.current;
    setByosStatusLoading(true);
    try {
      const res = await opcorbitFetch(
        '/api/v1/byos/status',
        AssistantByosStatusSchema,
        { method: 'GET' },
      );
      if (requestGenRef.current !== gen) return;
      if (res.ok) {
        setByosStatus(res.data.data);
      }
    } catch {
      // Ignore in offline/preview environments
    } finally {
      if (requestGenRef.current === gen) {
        setByosStatusLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshByosStatus();
  }, [refreshByosStatus]);

  const [focusMode, setFocusMode] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [inspectorDrawerOpen, setInspectorDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    defaultScopedCache.set(
      {
        tenantId: fixtures.tenant.tenantId,
        opportunityId: draft.scopeOpportunityId,
      },
      'assistant_session',
      { mode: draft.executionMode, modelId: draft.modelId },
    );

    return defaultScopedCache.subscribeRevocation(() => {
      wipeWorkspaceOnRevocation(false);
    });
  }, [
    draft.executionMode,
    draft.modelId,
    draft.scopeOpportunityId,
    fixtures.tenant.tenantId,
    wipeWorkspaceOnRevocation,
  ]);

  const currentPolicy = useMemo(
    () => buildExecutionModePolicy(draft.executionMode, draft.byosClient),
    [draft.executionMode, draft.byosClient],
  );

  const filteredModels = useMemo(
    () => filterModelsByQuery(draft.executionMode, modelSearch),
    [draft.executionMode, modelSearch],
  );

  const inspectorModel = useMemo(
    () => buildInspectorModel(fixtures, draft.scopeOpportunityId, controlEpoch),
    [fixtures, draft.scopeOpportunityId, controlEpoch],
  );

  const handleRequestModeSelect = (nextMode: ExecutionMode) => {
    if (revoked || sending || nextMode === draft.executionMode) {
      setPendingModeSwitch(null);
      return;
    }
    // P1-8: Require explicit reauthorization dialog whenever a thread is ALREADY bound
    // (even with 0 successful turns, e.g. after a 503 failure on v1!) OR outbound calls > 0!
    if (
      draft.outboundModelCallsCount > 0 ||
      (serverBoundThread !== null && serverBoundThread.executionMode !== nextMode)
    ) {
      setConfirmedModeSwitch(null);
      setPendingModeSwitch(nextMode);
      return;
    }
    // Unbound pre-selection draft switch (or returning to the bound thread's existing mode): 0 outbound calls
    setConfirmedModeSwitch(null);
    const nextDraft = selectDraftExecutionMode(draft, nextMode);
    setDraft(nextDraft);
    setPendingIdempotencyKey(null);
    setMultiTurnState((prev) =>
      appendModelSwitchHistory(prev, {
        fromModelId: draft.modelId,
        toModelId: nextDraft.modelId,
        fromMode: draft.executionMode,
        toMode: nextDraft.executionMode,
        reauthConfirmed: false,
      }),
    );
    setModelSearch('');
  };

  const handleConfirmModeSwitch = () => {
    if (!pendingModeSwitch || revoked || sending) return;
    const nextDraft = selectDraftExecutionMode(draft, pendingModeSwitch);
    const targetClient: ByosClientKind | null =
      pendingModeSwitch === 'byos_internal_self_use'
        ? nextDraft.byosClient
        : null;
    if (
      serverBoundThread &&
      serverBoundThread.executionMode !== pendingModeSwitch
    ) {
      setConfirmedModeSwitch({
        conversationId: serverBoundThread.conversationId,
        version: serverBoundThread.version,
        targetMode: pendingModeSwitch,
        targetClient,
      });
    } else {
      setConfirmedModeSwitch(null);
    }
    setDraft(nextDraft);
    setPendingIdempotencyKey(null);
    setMultiTurnState((prev) =>
      appendModelSwitchHistory(prev, {
        fromModelId: draft.modelId,
        toModelId: nextDraft.modelId,
        fromMode: draft.executionMode,
        toMode: nextDraft.executionMode,
        reauthConfirmed: true,
      }),
    );
    setPendingModeSwitch(null);
    setModelSearch('');
  };

  const handleByosClientChange = (client: ByosClientKind) => {
    if (revoked || sending) return;
    setConfirmedModeSwitch(null);
    const nextDraft = selectDraftByosClient(draft, client);
    setDraft(nextDraft);
    setPendingIdempotencyKey(null);
    setMultiTurnState((prev) =>
      appendModelSwitchHistory(prev, {
        fromModelId: draft.modelId,
        toModelId: nextDraft.modelId,
        fromMode: draft.executionMode,
        toMode: nextDraft.executionMode,
        reauthConfirmed: false,
      }),
    );
  };

  const handleModelChange = (modelId: string) => {
    if (revoked || sending) return;
    const nextDraft = selectDraftModel(draft, modelId);
    setDraft(nextDraft);
    setPendingIdempotencyKey(null);
    setMultiTurnState((prev) =>
      appendModelSwitchHistory(prev, {
        fromModelId: draft.modelId,
        toModelId: nextDraft.modelId,
        fromMode: draft.executionMode,
        toMode: nextDraft.executionMode,
        reauthConfirmed: false,
      }),
    );
  };

  const handleToggleCitation = (citationId: string) => {
    if (revoked) return;
    setMultiTurnState((prev) => ({
      ...prev,
      citations: prev.citations.map((c) =>
        c.citationId === citationId ? { ...c, included: !c.included } : c,
      ),
    }));
  };

  const handleStartBlankConversation = () => {
    if (revoked || sending) return;
    // P0-3: Reset server-bound conversationId & version so new blank conversation NEVER reuses old channel/thread!
    setServerBoundThread(null);
    setConfirmedModeSwitch(null);
    setPendingIdempotencyKey(null);
    setChannelErrorNotice(null);
    setStreamingContent('');
    setMessages([]);
    setComposerText('');
    setMultiTurnState(createInitialMultiTurnUiState(draft.scopeOpportunityId));
  };

  const handlePauseForHuman = () => {
    if (revoked) return;
    setMultiTurnState((prev) =>
      applyPauseOrReopenUiState(prev, 'pause_human', draft, messages),
    );
  };

  const handleReopenPreservingOld = () => {
    if (revoked) return;
    setMultiTurnState((prev) =>
      applyPauseOrReopenUiState(prev, 'reopen_preserve_old', draft, messages),
    );
  };

  const handleSubmitClarifyingAnswer = (
    selectedOptionId: string | null,
    answerText: string,
  ) => {
    if (revoked) return;
    setMultiTurnState((prev) =>
      applyClarifyingAnswerUiState(prev, selectedOptionId, answerText),
    );
  };

  const handleConvertToWorkItem = () => {
    if (revoked) return;
    setMultiTurnState((prev) =>
      prev.convertedWorkItemId
        ? prev
        : {
            ...prev,
            convertedWorkItemId: `wi_conv_${draft.scopeOpportunityId}`,
            overrideNotice:
              '已将当前讨论转为唯一工作项（重复点击不重复建单，未授权引用已自动剔除）。',
          },
    );
  };

  const handleMidTaskAction = (
    action:
      | 'request_stop'
      | 'confirm_stop'
      | 'cancel_optional'
      | 'cancel_group'
      | 'retry_failed_only',
    branchId?: string,
  ) => {
    if (revoked) return;
    // P1-9 + P1-12: Stop buttons genuinely bump generation & abort ANY active in-flight turn (BYOS, BYOK, N1X)!
    if (action === 'request_stop' || action === 'confirm_stop') {
      requestGenRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      setSending(false);
      setStreamingContent('');
      setChannelErrorNotice(
        '已按您的指令中止在途请求（已保留草稿与幂等键，未提交未完成回复）。',
      );
    }
    setMultiTurnState((prev) =>
      applyMidTaskBranchUiAction(prev, action, branchId),
    );
  };

  const submitTurn = async () => {
    const trimmed = composerText.trim();
    // P1-5: Completely freeze sending while cross-mode confirmation dialog is open!
    if (!trimmed || revoked || sending || pendingModeSwitch !== null) return;

    const turnGen = requestGenRef.current;
    const turnAbortController = new AbortController();
    activeAbortRef.current = turnAbortController;

    setSending(true);
    setStreamingContent('');
    setChannelErrorNotice(null);
    const nextSeq = messages.length + 1;

    const buildReceiptFromServer = (
      envelope: z.infer<typeof SendMessageResponseSchema>,
    ) => {
      const r = envelope.data.receipt;
      const serverMode = r.executionMode;
      const cliProvider =
        serverMode === 'byos_internal_self_use'
          ? (r.cliProvider ?? r.byosClient ?? null)
          : null;
      const displayModel =
        r.reportedModelId ??
        (r.modelDisplayMode === 'client_default'
          ? '客户端默认'
          : r.selectedModelId);
      const modelPath =
        serverMode === 'byos_internal_self_use' && cliProvider
          ? `byos:${cliProvider}/${displayModel}`
          : `${serverMode}/${displayModel}`;
      return {
        reply: envelope.data.assistantMessage.content,
        requestId: envelope.requestId,
        modelPath,
        executionMode: serverMode,
        recordedAt: r.recordedAt,
        inputTokens: r.inputTokens ?? null,
        outputTokens: r.outputTokens ?? null,
        tokenUsageSource: r.tokenUsageSource ?? 'not_reported',
        costStatus:
          serverMode === 'byos_internal_self_use'
            ? 'BYOS 内部自用订阅（禁外付）'
            : '实时受控通道已落账',
        retryInterceptionGuaranteed: r.retryInterceptionGuaranteed,
        internalSelfUseNotice:
          r.internalSelfUseNotice ??
          (serverMode === 'byos_internal_self_use'
            ? INTERNAL_SELF_USE_NOTICE
            : null),
        cliProvider,
        requestedModelId: r.requestedModelId ?? r.selectedModelId,
        reportedModelId: r.reportedModelId ?? null,
        modelDisplayMode: r.modelDisplayMode,
        durationMs: r.durationMs ?? null,
        exitCode: r.exitCode ?? null,
        sandboxProfileName: r.sandboxProfileName ?? null,
      };
    };

    try {
      let bound = serverBoundThread;
      const expectedProjectId =
        OPPORTUNITY_PROJECT_MAP[draft.scopeOpportunityId];
      const desiredClient: ByosClientKind | null =
        draft.executionMode === 'byos_internal_self_use'
          ? draft.byosClient
          : null;

      // D08: Clear bound thread & stale messages immediately if a bound conversation returns 404 (access lost)
      const clearStaleBoundThreadOn404 = () => {
        setServerBoundThread(null);
        setConfirmedModeSwitch(null);
        setPendingIdempotencyKey(null);
        setStreamingContent('');
        setMessages([]);
        setChannelErrorNotice(
          '当前会话已无权访问或不存在（HTTP 404），已立即清空旧线程显示与绑定状态。',
        );
      };

      // P0-3 + P1-19 + D10: If scope/project changed or no server thread exists, create a fresh server conversation and verify ALL returned binding fields
      if (
        !bound ||
        bound.scopeOpportunityId !== draft.scopeOpportunityId ||
        bound.projectId !== expectedProjectId
      ) {
        const createKey = `conv_create_${draft.scopeOpportunityId}_${Date.now()}`;
        const createRes = await opcorbitFetch(
          '/api/v1/conversations',
          CreateConversationResponseSchema,
          {
            method: 'POST',
            idempotencyKey: createKey,
            operationId: `op_${createKey}`,
            signal: turnAbortController.signal,
            body: {
              projectId: expectedProjectId,
              opportunityId: draft.scopeOpportunityId,
              executionMode: draft.executionMode,
              byosClient: desiredClient ?? undefined,
              selectedModelId: draft.modelId,
              title: `${draft.scopeOpportunityId} 主助手对话`,
            },
          },
        );
        if (requestGenRef.current !== turnGen) return;
        if (createRes.ok) {
          const conv = createRes.data.data.conversation;
          if (
            conv.projectId !== expectedProjectId ||
            conv.opportunityId !== draft.scopeOpportunityId ||
            conv.executionMode !== draft.executionMode ||
            conv.byosClient !== desiredClient ||
            conv.selectedModelId !== draft.modelId
          ) {
            setChannelErrorNotice(
              '服务端创建会话返回的运行路径、客户端、模型、项目或商机范围与当前选择不匹配，已按 Fail-Closed 阻止发送正文。',
            );
            setSending(false);
            return;
          }
          bound = {
            conversationId: conv.conversationId,
            version: conv.version,
            projectId: conv.projectId,
            executionMode: conv.executionMode,
            byosClient: conv.byosClient,
            selectedModelId: conv.selectedModelId,
            scopeOpportunityId: draft.scopeOpportunityId,
          };
          setServerBoundThread(bound);
        } else if (createRes.status === 401 || createRes.error.clearClientCache) {
          wipeWorkspaceOnRevocation(true);
          return;
        } else if (createRes.status === 404) {
          clearStaleBoundThreadOn404();
          setSending(false);
          return;
        } else {
          setChannelErrorNotice(
            `创建会话失败（HTTP ${createRes.status}）：${createRes.error.message}`,
          );
          setSending(false);
          return;
        }
      } else if (
        // P0-3 + P1-8 + P1-19 + D10: Channel, BYOS client, or model changed -> MUST preselect_mode with If-Match BEFORE sending!
        bound.executionMode !== draft.executionMode ||
        bound.byosClient !== desiredClient ||
        bound.selectedModelId !== draft.modelId
      ) {
        const modeChanged = bound.executionMode !== draft.executionMode;
        const hasValidConfirmation = Boolean(
          confirmedModeSwitch &&
            confirmedModeSwitch.conversationId === bound.conversationId &&
            confirmedModeSwitch.version === bound.version &&
            confirmedModeSwitch.targetMode === draft.executionMode &&
            confirmedModeSwitch.targetClient === desiredClient,
        );
        // P1-8: NEVER hardcode reauthConfirmed: true! If executionMode changed on a bound thread
        // without matching user confirmation, open the confirmation dialog and abort before any network call!
        if (modeChanged && !hasValidConfirmation) {
          setPendingModeSwitch(draft.executionMode);
          setChannelErrorNotice(
            '跨运行路径切换须先在上方确认弹窗完成显式再授权，未确认前已阻止发送预选与正文。',
          );
          setSending(false);
          return;
        }
        const preKey = `preselect_${bound.conversationId}_${Date.now()}`;
        const preRes = await opcorbitFetch(
          `/api/v1/conversations/${encodeURIComponent(bound.conversationId)}/messages`,
          PreSelectModeResponseSchema,
          {
            method: 'POST',
            ifMatchVersion: bound.version,
            idempotencyKey: preKey,
            operationId: `op_${preKey}`,
            signal: turnAbortController.signal,
            body: {
              action: 'preselect_mode',
              executionMode: draft.executionMode,
              byosClient: desiredClient ?? undefined,
              selectedModelId: draft.modelId,
              reauthConfirmed: modeChanged ? hasValidConfirmation : false,
            },
          },
        );
        if (requestGenRef.current !== turnGen) return;
        if (!preRes.ok) {
          if (preRes.status === 401 || preRes.error.clearClientCache) {
            wipeWorkspaceOnRevocation(true);
            return;
          }
          if (preRes.status === 404) {
            clearStaleBoundThreadOn404();
            setSending(false);
            return;
          }
          setChannelErrorNotice(
            `通道再授权切换被服务端拒绝（HTTP ${preRes.status}）：${preRes.error.message}。已阻止向旧通道发送正文。`,
          );
          setSending(false);
          return;
        }
        const updatedConv = preRes.data.data.conversation;
        if (
          updatedConv.conversationId !== bound.conversationId ||
          updatedConv.version <= bound.version ||
          updatedConv.projectId !== expectedProjectId ||
          updatedConv.opportunityId !== draft.scopeOpportunityId ||
          updatedConv.executionMode !== draft.executionMode ||
          updatedConv.byosClient !== desiredClient ||
          updatedConv.selectedModelId !== draft.modelId
        ) {
          setChannelErrorNotice(
            '服务端返回的运行路径策略、版本号、模型或项目商机范围与目标不一致，已按 Fail-Closed 阻止发送正文。',
          );
          setSending(false);
          return;
        }
        bound = {
          conversationId: updatedConv.conversationId,
          version: updatedConv.version,
          projectId: updatedConv.projectId,
          executionMode: updatedConv.executionMode,
          byosClient: updatedConv.byosClient,
          selectedModelId: updatedConv.selectedModelId,
          scopeOpportunityId: draft.scopeOpportunityId,
        };
        setServerBoundThread(bound);
        setConfirmedModeSwitch(null);
      }

      // D09 + P1-7: Strict receipt contract verification — reject mismatched conversationId, non-monotonic version,
      // conflicting cliProvider/byosClient, contradictory selectedModelId/requestedModelId (ZERO fallback!),
      // missing runId, or violated BYOS policy flags!
      const verifyFinalizedEnvelope = (
        finalized: z.infer<typeof SendMessageResponseSchema>,
      ): boolean => {
        const r = finalized.data.receipt;
        const isByos = bound!.executionMode === 'byos_internal_self_use';
        if (
          finalized.data.conversation.conversationId !== bound!.conversationId ||
          r.conversationId !== bound!.conversationId ||
          finalized.data.conversation.version <= bound!.version ||
          r.executionMode !== bound!.executionMode ||
          r.terminalStatus !== 'completed' ||
          !r.runId
        ) {
          return false;
        }
        // P1-7: Require selectedModelId exact match AND if requestedModelId is present it MUST ALSO match!
        if (
          r.selectedModelId !== bound!.selectedModelId ||
          (r.requestedModelId !== undefined &&
            r.requestedModelId !== null &&
            r.requestedModelId !== bound!.selectedModelId)
        ) {
          return false;
        }
        if (isByos) {
          if (
            r.cliProvider !== bound!.byosClient ||
            r.byosClient !== bound!.byosClient ||
            r.externalCustomerDeliveryBlocked !== true ||
            r.retryInterceptionSupported !== false ||
            r.retryInterceptionGuaranteed !== false
          ) {
            return false;
          }
        } else if (r.cliProvider !== null || r.byosClient !== null) {
          return false;
        }
        return true;
      };

      const idempotencyKey =
        pendingIdempotencyKey ?? `chat_${bound.conversationId}_${Date.now()}`;
      setPendingIdempotencyKey(idempotencyKey);

      const useStreaming = bound.executionMode === 'byos_internal_self_use';

      if (useStreaming) {
        const streamResp = await fetch(
          `/api/v1/conversations/${encodeURIComponent(bound.conversationId)}/messages?stream=1`,
          {
            method: 'POST',
            credentials: 'include',
            signal: turnAbortController.signal,
            headers: {
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
              'If-Match': `"v${bound.version}"`,
              'Idempotency-Key': idempotencyKey,
              'X-Operation-Id': `op_${idempotencyKey}`,
            },
            body: JSON.stringify({
              content: trimmed,
              expectedProjectId: bound.projectId,
              expectedOpportunityId: bound.scopeOpportunityId,
              expectedExecutionMode: bound.executionMode,
              expectedByosClient: bound.byosClient ?? undefined,
              expectedSelectedModelId: bound.selectedModelId,
            }),
          },
        );

        if (requestGenRef.current !== turnGen) return;

        const contentType = streamResp.headers.get('content-type') ?? '';
        if (streamResp.status === 401) {
          wipeWorkspaceOnRevocation(true);
          return;
        }
        if (streamResp.status === 404) {
          clearStaleBoundThreadOn404();
          setSending(false);
          return;
        }
        if (!streamResp.ok) {
          const errJson = (await streamResp.json().catch(() => null)) as {
            code?: string;
            message?: string;
            clearClientCache?: boolean;
          } | null;
          if (requestGenRef.current !== turnGen) return;
          if (errJson?.clearClientCache) {
            wipeWorkspaceOnRevocation(true);
            return;
          }
          setPendingIdempotencyKey(null);
          if (
            streamResp.status === 503 ||
            errJson?.code === 'CHANNEL_UNAVAILABLE_NO_FALLBACK'
          ) {
            setChannelErrorNotice(
              `当前执行通道未配置或不可用（HTTP 503 · Fail-Closed）：${errJson?.message ?? 'BYOS 本地 CLI 未开启'}。系统已阻止静默回退与伪造回执，请在「管理与运行路径」配置企业 BYOK / N1X vLLM 或启用 OPCORBIT_BYOS_LOCAL_CLI=1。`,
            );
            setSending(false);
            setStreamingContent('');
            return;
          }
          setChannelErrorNotice(
            `请求未完成（HTTP ${streamResp.status}）：${errJson?.message ?? '执行受阻'}`,
          );
          setSending(false);
          setStreamingContent('');
          return;
        }

        if (contentType.includes('text/event-stream') && streamResp.body) {
          const reader = streamResp.body.getReader();
          const decoder = new TextDecoder();
          let sseBuf = '';
          let accumulated = '';
          let donePayload: z.infer<typeof SendMessageResponseSchema> | null =
            null;
          let streamError: {
            status?: number;
            code?: string;
            message?: string;
            runId?: string | null;
            clearClientCache?: boolean;
          } | null = null;

          let immediateRevocationTriggered = false;
          const processFrame = (rawFrame: string) => {
            if (
              requestGenRef.current !== turnGen ||
              immediateRevocationTriggered
            ) {
              return;
            }
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of rawFrame.split(/\r?\n/)) {
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            const dataStr = dataLines.join('\n');
            if (!dataStr) return;
            try {
              const payload = JSON.parse(dataStr) as Record<string, unknown>;
              if (eventName === 'delta' && typeof payload.delta === 'string') {
                accumulated += payload.delta;
                if (requestGenRef.current === turnGen) {
                  setStreamingContent(accumulated);
                }
              } else if (eventName === 'done') {
                const parsed = SendMessageResponseSchema.safeParse(payload);
                if (parsed.success) {
                  donePayload = parsed.data;
                }
              } else if (eventName === 'error') {
                const status =
                  typeof payload.status === 'number' ? payload.status : 503;
                const code =
                  typeof payload.code === 'string' ? payload.code : undefined;
                const clearCache = payload.clearClientCache === true;
                streamError = {
                  status,
                  code,
                  message:
                    typeof payload.message === 'string'
                      ? payload.message
                      : 'CLI 执行失败',
                  runId:
                    typeof payload.runId === 'string' ? payload.runId : null,
                  clearClientCache: clearCache,
                };
                // D08: Immediately wipe screen & cancel stream on in-stream revocation (DO NOT wait for EOF!)
                if (
                  clearCache ||
                  status === 401 ||
                  code === 'CONTROL_EPOCH_STALE' ||
                  code === 'SESSION_REVOKED' ||
                  code === 'AUTH_REVOKED'
                ) {
                  immediateRevocationTriggered = true;
                  wipeWorkspaceOnRevocation(true);
                }
              }
            } catch {
              // ignore malformed frame
            }
          };

          while (true) {
            const { value, done } = await reader.read();
            if (requestGenRef.current !== turnGen || immediateRevocationTriggered) {
              await reader.cancel().catch(() => {});
              return;
            }
            if (done) break;
            sseBuf += decoder.decode(value, { stream: true });
            let sepIdx = sseBuf.indexOf('\n\n');
            while (sepIdx !== -1) {
              const frame = sseBuf.slice(0, sepIdx);
              sseBuf = sseBuf.slice(sepIdx + 2);
              processFrame(frame);
              if (immediateRevocationTriggered) {
                await reader.cancel().catch(() => {});
                return;
              }
              sepIdx = sseBuf.indexOf('\n\n');
            }
          }
          if (sseBuf.trim().length > 0) {
            processFrame(sseBuf);
            if (immediateRevocationTriggered) {
              await reader.cancel().catch(() => {});
              return;
            }
          }

          if (requestGenRef.current !== turnGen) return;

          if (streamError) {
            const errObj = streamError as {
              status?: number;
              code?: string;
              message?: string;
              runId?: string | null;
              clearClientCache?: boolean;
            };
            // P1-12: Distinguish active user cancel (CLIENT_ABORTED) from revocation/401 (MUST wipe workspace immediately!)
            if (
              errObj.clearClientCache ||
              errObj.status === 401 ||
              errObj.code === 'CONTROL_EPOCH_STALE' ||
              errObj.code === 'SESSION_REVOKED' ||
              errObj.code === 'AUTH_REVOKED'
            ) {
              wipeWorkspaceOnRevocation(true);
              return;
            }
            if (errObj.code === 'CLIENT_ABORTED') {
              setChannelErrorNotice(
                `本次请求已主动中止（未提交回复${errObj.runId ? `，runId=${errObj.runId}` : ''}）。`,
              );
            } else {
              setChannelErrorNotice(
                `本机 BYOS CLI 执行未完成（HTTP ${errObj.status ?? 503} · Fail-Closed）：${errObj.message ?? '未知错误'}${errObj.runId ? `（runId=${errObj.runId}）` : ''}`,
              );
            }
            setPendingIdempotencyKey(null);
            setSending(false);
            setStreamingContent('');
            return;
          }

          // P1-14: Premature EOF without valid `done` frame -> treat as UNKNOWN, NEVER fall back to offline preview!
          if (!donePayload) {
            setChannelErrorNotice(
              `流式连接提前中断，未收到服务端终帧确认（结果未知；已保留当前草稿与幂等键 ${idempotencyKey}，请核对会话记录后再决定是否重发）。`,
            );
            setSending(false);
            setStreamingContent('');
            return;
          }

          const finalized = donePayload as z.infer<
            typeof SendMessageResponseSchema
          >;
          if (!verifyFinalizedEnvelope(finalized)) {
            setChannelErrorNotice(
              '服务端终帧回执与当前绑定线程/路径/版本不匹配，已按 Fail-Closed 拒绝采纳该回执。',
            );
            setSending(false);
            setStreamingContent('');
            return;
          }
          setServerBoundThread({
            ...bound,
            version: finalized.data.conversation.version,
          });
          setPendingIdempotencyKey(null);
          const composed = appendConversationTurn(
            draft,
            trimmed,
            nextSeq,
            buildReceiptFromServer(finalized),
          );
          setDraft(composed.nextDraft);
          setMessages((prev) => [
            ...prev,
            composed.userTurn,
            composed.assistantTurn,
          ]);
          setComposerText('');
          setStreamingContent('');
          setSending(false);
          return;
        }

        // JSON response from streaming endpoint
        const json: unknown = await streamResp.json().catch(() => null);
        if (requestGenRef.current !== turnGen) return;
        const parsed = SendMessageResponseSchema.safeParse(json);
        if (!parsed.success || !verifyFinalizedEnvelope(parsed.data)) {
          setChannelErrorNotice(
            '服务端返回了不完整或策略/版本不匹配的响应载荷，按 Fail-Closed 拒绝展示伪造成功回执（已保留草稿）。',
          );
          setSending(false);
          setStreamingContent('');
          return;
        }
        setServerBoundThread({
          ...bound,
          version: parsed.data.data.conversation.version,
        });
        setPendingIdempotencyKey(null);
        const composed = appendConversationTurn(
          draft,
          trimmed,
          nextSeq,
          buildReceiptFromServer(parsed.data),
        );
        setDraft(composed.nextDraft);
        setMessages((prev) => [
          ...prev,
          composed.userTurn,
          composed.assistantTurn,
        ]);
        setComposerText('');
        setStreamingContent('');
        setSending(false);
        return;
      }

      // Formal BYOK / N1X JSON path (P1-9 + D10: passes turnAbortController.signal + full scope intent!)
      const res = await opcorbitFetch(
        `/api/v1/conversations/${encodeURIComponent(bound.conversationId)}/messages`,
        SendMessageResponseSchema,
        {
          method: 'POST',
          ifMatchVersion: bound.version,
          idempotencyKey,
          operationId: `op_${idempotencyKey}`,
          signal: turnAbortController.signal,
          body: {
            content: trimmed,
            expectedProjectId: bound.projectId,
            expectedOpportunityId: bound.scopeOpportunityId,
            expectedExecutionMode: bound.executionMode,
            expectedByosClient: bound.byosClient ?? undefined,
            expectedSelectedModelId: bound.selectedModelId,
          },
        },
      );
      if (requestGenRef.current !== turnGen) return;
      if (res.ok) {
        if (!verifyFinalizedEnvelope(res.data)) {
          setChannelErrorNotice(
            '服务端返回的正式通道回执与当前线程/路径/版本不匹配，已按 Fail-Closed 拒绝采纳。',
          );
          setSending(false);
          setStreamingContent('');
          return;
        }
        setServerBoundThread({
          ...bound,
          version: res.data.data.conversation.version,
        });
        setPendingIdempotencyKey(null);
        const composed = appendConversationTurn(
          draft,
          trimmed,
          nextSeq,
          buildReceiptFromServer(res.data),
        );
        setDraft(composed.nextDraft);
        setMessages((prev) => [
          ...prev,
          composed.userTurn,
          composed.assistantTurn,
        ]);
        setComposerText('');
        setStreamingContent('');
        setSending(false);
        return;
      }
      if (res.status === 401 || res.error.clearClientCache) {
        wipeWorkspaceOnRevocation(true);
        return;
      }
      if (res.status === 404) {
        clearStaleBoundThreadOn404();
        setSending(false);
        return;
      }
      setPendingIdempotencyKey(null);
      if (
        res.status === 503 ||
        res.error.code === 'CHANNEL_UNAVAILABLE_NO_FALLBACK'
      ) {
        setChannelErrorNotice(
          `当前执行通道未配置或不可用（HTTP 503 · Fail-Closed）：${res.error.message}。系统已阻止静默回退与伪造回执，请在「管理与运行路径」配置企业 BYOK / N1X vLLM 或启用本地 BYOS 通道。`,
        );
        setSending(false);
        setStreamingContent('');
        return;
      }
      setChannelErrorNotice(
        `请求未完成（HTTP ${res.status}）：${res.error.message}`,
      );
      setSending(false);
      setStreamingContent('');
    } catch (err) {
      if (requestGenRef.current !== turnGen) return;
      if (err instanceof Error && err.name === 'AbortError') {
        setChannelErrorNotice('已中止本次在途请求（已保留草稿，未追加假回复）。');
      } else {
        setChannelErrorNotice(
          '网络或服务端连接异常，结果未知（按 Fail-Closed 未生成离线演练假回执，已保留草稿与幂等键）。',
        );
      }
      setStreamingContent('');
      setSending(false);
    } finally {
      if (activeAbortRef.current === turnAbortController) {
        activeAbortRef.current = null;
      }
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitTurn();
  };

  const handleComposerKeyDown = (
    e: ReactKeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (pendingModeSwitch !== null) return;
      void submitTurn();
    }
  };

  const inspectorBody = (
    <div data-testid="auth-limit-inspector">
      <div className="detail">
        <i>当前身份</i>
        <span>
          {inspectorModel.actorDisplayName} ({inspectorModel.actorRole})
        </span>
      </div>
      <div className="detail">
        <i>绑定商机</i>
        <strong className="mono">{inspectorModel.activeOpportunityId}</strong>
      </div>
      <div className="detail">
        <i>跨商机阻断</i>
        <span className="mono">{inspectorModel.blockedCrossOpportunityExample}</span>
      </div>
      <div className="detail">
        <i>执行路径</i>
        <code className={`mono ${styles.breakWord}`}>
          {formatModelPath(draft)}
        </code>
      </div>
      <div className="detail">
        <i>控制纪元</i>
        <strong className="mono">v{inspectorModel.controlEpoch}</strong>
      </div>
      <div className="detail">
        <i>并发槽位</i>
        <span>{inspectorModel.activeSlotLabel}</span>
      </div>
      <div className="detail">
        <i>限额边界</i>
        <span>{inspectorModel.budgetCapLabel}</span>
      </div>

      <div className="rule" />
      <small style={{ display: 'block', marginBottom: 8 }}>
        工具与权限边界（US-005 / US-010 / US-031）
      </small>
      {inspectorModel.toolBoundaries.map((tool) => (
        <div key={tool.toolName} className={styles.toolRow}>
          <div className="between wrap" style={{ gap: 6 }}>
            <strong style={{ fontSize: 12.5 }}>{tool.label}</strong>
            <Badge tone={tool.allowed ? 'good' : 'bad'}>
              {tool.allowed ? '允许' : '禁止'}
            </Badge>
          </div>
          <code className="mono">{tool.toolName}</code>
          <small>{tool.reason}</small>
        </div>
      ))}

      <div className="rule" />
      <div className="notice soft">
        <span>
          <strong>单次单路径硬约束：</strong>
          禁止静默回落（<code>silentFallbackForbidden: true</code>
          ），对话中途切换路径须显式再授权。
        </span>
      </div>
    </div>
  );

  return (
    <FocusGuard active={focusMode} onEscape={() => setFocusMode(false)}>
      <div
        className={`orbit-shell ${styles.assistantShell}${focusMode ? ' focus-mode' : ''}`}
        data-testid="assistant-workspace"
      >
        {/* 1. Desktop Left Icon Rail */}
        <nav className="rail" aria-label="主导航栏">
          <Link href="/" aria-label="工作台首页">
            <img src="/mark.svg" alt="OpcOrbit" className="logo" />
          </Link>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`rail-item${item.active ? ' on' : ''}`}
                aria-current={item.active ? 'page' : undefined}
              >
                <Icon size={18} aria-hidden="true" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        {/* 2. Desktop Secondary Tree */}
        <aside className="tree" aria-label="主助手导航树">
          <Link href="/" className="brand">
            OpcOrbit Harness
          </Link>
          <small>当前企业与绑定商机</small>
          <div className="notice soft" style={{ padding: '10px 11px' }}>
            <div className={styles.breakWord}>
              <strong style={{ display: 'block', fontSize: 13 }}>
                {fixtures.tenant.displayName}
              </strong>
              <small className="mono">{draft.scopeOpportunityId}</small>
            </div>
          </div>

          <small>V6 工作区入口</small>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`nav${item.active ? ' on' : ''}`}
                aria-current={item.active ? 'page' : undefined}
                data-role-slot={item.roleTag}
              >
                <Icon size={15} aria-hidden="true" />
                <span className="cut grow">{item.label}</span>
              </Link>
            );
          })}

          <div className="rule" />
          <small>会话商机隔离范围（US-031）</small>
          <button
            type="button"
            disabled={revoked || sending}
            className={`nav${draft.scopeOpportunityId === 'opp_alpha_001' ? ' on' : ''}`}
            onClick={() => {
              if (draft.scopeOpportunityId === 'opp_alpha_001') return;
              // P2-7: Switching opportunity scope isolates & clears old thread messages/draft!
              setServerBoundThread(null);
              setConfirmedModeSwitch(null);
              setPendingIdempotencyKey(null);
              setChannelErrorNotice(null);
              setStreamingContent('');
              setMessages([]);
              setComposerText('');
              setDraft((prev) => ({
                ...prev,
                scopeOpportunityId: 'opp_alpha_001',
              }));
              setMultiTurnState(createInitialMultiTurnUiState('opp_alpha_001'));
            }}
          >
            <FileCheck2 size={14} aria-hidden="true" />
            <span className="cut grow">opp_alpha_001 · 商机 A</span>
          </button>
          <button
            type="button"
            disabled={revoked || sending}
            className={`nav${draft.scopeOpportunityId === 'opp_beta_002' ? ' on' : ''}`}
            onClick={() => {
              if (draft.scopeOpportunityId === 'opp_beta_002') return;
              // P2-7: Switching opportunity scope isolates & clears old thread messages/draft!
              setServerBoundThread(null);
              setConfirmedModeSwitch(null);
              setPendingIdempotencyKey(null);
              setChannelErrorNotice(null);
              setStreamingContent('');
              setMessages([]);
              setComposerText('');
              setDraft((prev) => ({
                ...prev,
                scopeOpportunityId: 'opp_beta_002',
              }));
              setMultiTurnState(createInitialMultiTurnUiState('opp_beta_002'));
            }}
          >
            <FileCheck2 size={14} aria-hidden="true" />
            <span className="cut grow">opp_beta_002 · 商机 B</span>
          </button>
        </aside>

        {/* 3. Primary Stage */}
        <StagePane>
          <header className="mast">
            <Button
              variant="ghost"
              className="mobile-menu-trigger"
              aria-label="打开导航抽屉"
              onClick={() => setDrawerOpen(true)}
            >
              <Menu size={19} aria-hidden="true" />
            </Button>
            <div className="grow cut">
              <strong>主助手对话与选模</strong>
              <span
                className={styles.desktopOnlyLabel}
                style={{ color: 'var(--mut)', marginLeft: 8 }}
              >
                {EXECUTION_MODE_CATALOG[draft.executionMode].shortLabel}
              </span>
            </div>

            <div className="h" style={{ gap: 6, flex: 'none' }}>
              <Button
                variant="ghost"
                className={styles.mobileInspectorBtn}
                data-testid="mobile-inspector-trigger"
                aria-label="打开当前权限与限额检查器"
                onClick={() => setInspectorDrawerOpen(true)}
              >
                <SlidersHorizontal size={15} aria-hidden="true" />
                <span>权限</span>
              </Button>
              <Button
                variant="ghost"
                aria-label={theme === 'light' ? '切换深色外观' : '切换浅色外观'}
                onClick={() =>
                  setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))
                }
              >
                {theme === 'light' ? (
                  <Moon size={15} aria-hidden="true" />
                ) : (
                  <Sun size={15} aria-hidden="true" />
                )}
              </Button>
              <Button
                variant="ghost"
                aria-label={focusMode ? '退出专注视图' : '切换专注视图'}
                aria-pressed={focusMode}
                onClick={() => setFocusMode((prev) => !prev)}
              >
                {focusMode ? (
                  <Minimize2 size={15} aria-hidden="true" />
                ) : (
                  <Maximize2 size={15} aria-hidden="true" />
                )}
              </Button>
            </div>
          </header>

          <InternalSelfUseBanner
            executionMode={draft.executionMode}
            stickyTop
            onSelectMode={(nextMode) => {
              if (revoked || sending || nextMode === draft.executionMode) {
                setPendingModeSwitch(null);
                return;
              }
              setConfirmedModeSwitch(null);
              setPendingModeSwitch(nextMode);
            }}
          />

          {pendingModeSwitch && (
            <div
              className="notice warn"
              role="alertdialog"
              aria-label="运行路径切换显式再授权确认"
              data-testid="execution-mode-reauth-dialog"
              data-current-mode={draft.executionMode}
              data-pending-mode={pendingModeSwitch}
              style={{ margin: '10px 16px 0' }}
            >
              <ShieldAlert size={16} aria-hidden="true" />
              <div className="grow">
                <strong>切换运行路径须显式再授权并新建执行上下文</strong>
                <div style={{ fontSize: 12.5 }}>
                  当前保持 <code className="mono">{draft.executionMode}</code>{' '}
                  不变；确认后切换至{' '}
                  <code className="mono">{pendingModeSwitch}</code>
                  ，切换本身不产生任何模型调用。
                </div>
              </div>
              <div className="h wrap" style={{ gap: 8 }}>
                <Button
                  data-testid="execution-mode-reauth-cancel"
                  onClick={() => {
                    setPendingModeSwitch(null);
                    setConfirmedModeSwitch(null);
                  }}
                >
                  取消保留原路径
                </Button>
                <Button
                  variant="primary"
                  data-testid="execution-mode-reauth-confirm"
                  onClick={handleConfirmModeSwitch}
                >
                  确认再授权切换
                </Button>
              </div>
            </div>
          )}

          <div className="body">
            {/* Upstream Fail-Closed 503 Banner */}
            {channelErrorNotice && (
              <div
                className="notice warn"
                role="alert"
                data-testid="upstream-fail-closed-banner"
                style={{ marginBottom: 14 }}
              >
                <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
                <div className="grow">{channelErrorNotice}</div>
                <Button
                  variant="ghost"
                  onClick={() => setChannelErrorNotice(null)}
                >
                  关闭
                </Button>
              </div>
            )}

            {/* Revocation Banner */}
            {revoked && (
              <div
                className={styles.revokedCard}
                role="alert"
                data-testid="revoked-banner"
              >
                <div className="between wrap" style={{ gap: 10 }}>
                  <div className="h">
                    <ShieldAlert size={18} aria-hidden="true" />
                    <strong>会话已撤权 · 对话缓存已清屏且发送已锁定</strong>
                  </div>
                  <Link href="/login" className="btn primary">
                    重新验证身份
                  </Link>
                </div>
                <span style={{ fontSize: 13 }}>
                  已清空当前对话线程与草稿上下文，所有模型切换与消息发送控件均已禁用。
                </span>
              </div>
            )}

            <div className="between wrap" style={{ gap: 8, marginBottom: 8 }}>
              <span className="caps" data-role-slot="X6">
                主助手 · 单次单路径受控对话
              </span>
              <Badge tone="info">单次单路径 · 禁静默回落</Badge>
            </div>

            <h1 style={{ marginBottom: 14 }}>主助手对话与运行路径选择</h1>

            {/* Mandatory Runtime Mode Switcher (3 Modes) */}
            <Card
              title="运行路径与模型预选（切换零模型外呼）"
              subtitle={`当前路径：${formatModelPath(draft)}`}
            >
              <div
                role="radiogroup"
                aria-label="运行路径卡片组"
                data-testid="execution-mode-switcher"
                className={styles.modeGrid}
              >
                {MODE_ORDER.map((modeKey) => {
                  const meta = EXECUTION_MODE_CATALOG[modeKey];
                  const selected = draft.executionMode === modeKey;
                  return (
                    <button
                      key={modeKey}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={revoked || sending}
                      data-testid={`mode-option-${modeKey}`}
                      className={`${styles.modeCard}${selected ? ` ${styles.modeCardActive}` : ''}`}
                      onClick={() => handleRequestModeSelect(modeKey)}
                    >
                      <div className="between wrap" style={{ gap: 6 }}>
                        <strong style={{ fontSize: 13 }}>{meta.title}</strong>
                        <small className="mono">{meta.usRef}</small>
                      </div>
                      <p style={{ fontSize: 12, lineHeight: 1.5 }}>
                        {meta.description}
                      </p>
                      <div className="h wrap" style={{ gap: 5, marginTop: 'auto' }}>
                        {meta.badges.map((b) => (
                          <Badge key={b.label} tone={b.tone}>
                            {b.label}
                          </Badge>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Mode-Specific BYOS Subscription Client Selector */}
              {draft.executionMode === 'byos_internal_self_use' && (
                <div
                  className={styles.byosWarningBanner}
                  role="region"
                  aria-label="内部自用订阅客户端选择"
                  data-testid="byos-internal-self-use-banner"
                >
                  <AlertTriangle
                    size={18}
                    aria-hidden="true"
                    style={{ flex: 'none', marginTop: 2 }}
                  />
                  <div className="grow">
                    <strong>严守零放开 · 仅保留 Codex 严格沙箱（agy 已按零放开策略禁行 · 禁止对外客户交付）</strong>
                    <div
                      className="h wrap"
                      style={{ gap: 8, marginTop: 8 }}
                      data-testid="byos-client-selector"
                    >
                      <small style={{ color: 'inherit' }}>官方订阅客户端：</small>
                      <Button
                        variant={
                          draft.byosClient === 'codex' ? 'primary' : 'default'
                        }
                        disabled={revoked || sending}
                        data-testid="byos-client-codex"
                        onClick={() => handleByosClientChange('codex')}
                      >
                        Codex 官方订阅（严格沙箱）
                      </Button>
                      <Button
                        variant={draft.byosClient === 'agy' ? 'primary' : 'default'}
                        disabled={revoked || sending}
                        data-testid="byos-client-agy"
                        onClick={() => handleByosClientChange('agy')}
                      >
                        agy（零放开已禁行）
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={revoked || byosStatusLoading}
                        data-testid="assistant-byos-refresh-btn"
                        onClick={() => void refreshByosStatus()}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        <span>{byosStatusLoading ? '自检中…' : '刷新就绪态'}</span>
                      </Button>
                    </div>
                    {byosStatus && (
                      <div
                        className="h wrap"
                        style={{ gap: 6, marginTop: 8 }}
                        data-testid="assistant-byos-readiness-strip"
                      >
                        <Badge tone={byosStatus.enabled ? 'good' : 'warn'}>
                          <Terminal size={12} aria-hidden="true" style={{ marginRight: 4 }} />
                          {byosStatus.enabled
                            ? `BYOS 实跑已开启 (${byosStatus.sandboxProfile})`
                            : 'OPCORBIT_BYOS_LOCAL_CLI 未开启 (Fail-Closed)'}
                        </Badge>
                        <Badge tone={byosStatus.clients.codex.ready ? 'good' : 'neutral'}>
                          codex {byosStatus.clients.codex.version ?? '未就绪'}
                        </Badge>
                        <Badge tone="neutral">
                          agy 已禁行 (AGY_STRICT_SANDBOX_DISABLED)
                        </Badge>
                        <Badge tone="good">
                          严守零放开 (0 bind / 0 keychain / 0 sh)
                        </Badge>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {draft.executionMode === 'byok' && (
                <div
                  className={styles.channelStrip}
                  data-testid="byok-channel-banner"
                >
                  <div className="h wrap" style={{ gap: 8 }}>
                    <KeyRound size={16} aria-hidden="true" />
                    <strong>正式企业 BYOK 独立 API 通道（US-021）</strong>
                  </div>
                  <div className="h wrap" style={{ gap: 6 }}>
                    <Badge tone="good">原始 SSE 回执采集 (G02)</Badge>
                    <Badge tone="info">独立预占与结算账本</Badge>
                    <Badge tone="good">逐次撤权闸口激活</Badge>
                  </div>
                </div>
              )}

              {draft.executionMode === 'n1x_vllm' && (
                <div
                  className={styles.channelStrip}
                  data-testid="n1x-channel-banner"
                >
                  <div className="h wrap" style={{ gap: 8 }}>
                    <Cpu size={16} aria-hidden="true" />
                    <strong>私有化 N1X vLLM 内网离线通道（US-024）</strong>
                  </div>
                  <div className="h wrap" style={{ gap: 6 }}>
                    <Badge tone="extra">tool-parser 工具边界</Badge>
                    <Badge tone="good">零公网回退 (Zero Cloud Fallback)</Badge>
                    <Badge tone="info">保密资料留内网</Badge>
                  </div>
                </div>
              )}

              {/* Model Selector & Pre-Selection Zero-Call Indicator */}
              <div className={styles.modelBar}>
                <label className={styles.fieldLabel}>
                  <span>检索同路径模型（US-055）</span>
                  <input
                    type="search"
                    value={modelSearch}
                    disabled={revoked}
                    data-testid="model-search-input"
                    placeholder="按模型名或能力过滤..."
                    className={styles.inputControl}
                    onChange={(e) => setModelSearch(e.target.value)}
                  />
                </label>

                <label className={styles.fieldLabel}>
                  <span>本轮预选模型</span>
                  <select
                    value={draft.modelId}
                    disabled={revoked || filteredModels.length === 0}
                    data-testid="model-selector"
                    className={styles.selectControl}
                    onChange={(e) => handleModelChange(e.target.value)}
                  >
                    {filteredModels.length === 0 ? (
                      <option value="">无匹配模型（请清空筛选）</option>
                    ) : (
                      filteredModels.map((m) => (
                        <option key={m.modelId} value={m.modelId}>
                          {m.label} · {m.contextWindowLabel}
                        </option>
                      ))
                    )}
                  </select>
                </label>

                <div
                  className={styles.zeroCallPill}
                  data-testid="preselect-zero-call-indicator"
                  role="status"
                >
                  <CheckCircle2 size={14} aria-hidden="true" />
                  <span>
                    preSelectZeroCall: {draft.preSelectOutboundCalls} calls
                    （草稿切换 {draft.preSelectionChangeCount} 次 · 已发送{' '}
                    {draft.outboundModelCallsCount} 轮）
                  </span>
                </div>
              </div>
            </Card>

            {/* Multi-Turn Controls: Context Preview, A->B->A History, Reopen, Clarifying Reply, Mid-Task Override */}
            <MultiTurnControls
              draft={draft}
              messages={messages}
              state={multiTurnState}
              revoked={revoked}
              onToggleCitation={handleToggleCitation}
              onStartBlankConversation={handleStartBlankConversation}
              onPauseForHuman={handlePauseForHuman}
              onReopenPreservingOld={handleReopenPreservingOld}
              onSelectViewingVersion={(v) =>
                setMultiTurnState((prev) => ({
                  ...prev,
                  activeViewingVersion: v,
                }))
              }
              onSubmitClarifyingAnswer={handleSubmitClarifyingAnswer}
              onConvertToWorkItem={handleConvertToWorkItem}
              onMidTaskAction={handleMidTaskAction}
            />

            {/* Multi-Turn Conversation Thread (P1-12: strictly hidden on revocation) */}
            <section
              aria-label="主助手多轮对话记录"
              data-testid="assistant-thread"
              className={styles.threadList}
            >
              {revoked || messages.length === 0 ? (
                <div className="notice soft" data-testid="assistant-thread-empty">
                  <span>当前无可见会话内容（撤权后已清空本地消息缓存）。</span>
                </div>
              ) : (
                messages.map((turn) => (
                  <article
                    key={turn.turnId}
                    data-testid={`assistant-turn-${turn.turnId}`}
                    className={`${styles.turnCard}${turn.role === 'user' ? ` ${styles.turnCardUser}` : ''}`}
                  >
                    <div className="between wrap" style={{ gap: 8 }}>
                      <div className="h" style={{ gap: 6 }}>
                        <Badge tone={turn.role === 'user' ? 'info' : 'ai'}>
                          {turn.role === 'user' ? '我' : '主助手'}
                        </Badge>
                        <small>{turn.createdAt}</small>
                      </div>
                      {turn.receipt && (
                        <div className="h wrap" style={{ gap: 6 }}>
                          {turn.receipt.dataSource === 'live_server' &&
                            turn.receipt.executionMode ===
                              'byos_internal_self_use' &&
                            turn.receipt.cliProvider && (
                              <span data-testid="byos-cli-source-badge">
                                <Badge tone="warn">
                                  BYOS 内部自用 · {turn.receipt.cliProvider} 官方 CLI 实跑
                                </Badge>
                              </span>
                            )}
                          <Badge
                            tone={
                              turn.receipt.dataSource === 'live_server'
                                ? 'good'
                                : 'neutral'
                            }
                          >
                            {turn.receipt.dataSource === 'live_server'
                              ? '服务端真实回执'
                              : '离线演练回执'}
                          </Badge>
                        </div>
                      )}
                    </div>

                    <p
                      className={styles.breakWord}
                      style={{
                        fontSize: 13.5,
                        color: 'var(--fg)',
                        whiteSpace: 'pre-wrap',
                      }}
                    >
                      {turn.content}
                    </p>

                    {turn.receipt && (
                      <footer
                        className={styles.turnReceipt}
                        data-testid={`turn-receipt-${turn.turnId}`}
                      >
                        <code className="mono">{turn.receipt.modelPath}</code>
                        <span>·</span>
                        <span className="mono">{turn.receipt.executionMode}</span>
                        {turn.receipt.cliProvider && (
                          <>
                            <span>·</span>
                            <span className="mono" data-testid="receipt-cli-provider">
                              cliProvider: {turn.receipt.cliProvider}
                            </span>
                          </>
                        )}
                        {turn.receipt.durationMs !== undefined &&
                          turn.receipt.durationMs !== null && (
                            <>
                              <span>·</span>
                              <span className="mono" data-testid="receipt-duration-ms">
                                耗时 {turn.receipt.durationMs}ms
                              </span>
                            </>
                          )}
                        {turn.receipt.exitCode !== undefined &&
                          turn.receipt.exitCode !== null && (
                            <>
                              <span>·</span>
                              <span className="mono" data-testid="receipt-exit-code">
                                exitCode: {turn.receipt.exitCode}
                              </span>
                            </>
                          )}
                        {turn.receipt.sandboxProfileName && (
                          <>
                            <span>·</span>
                            <span className="mono">
                              sandbox: {turn.receipt.sandboxProfileName}
                            </span>
                          </>
                        )}
                        <span>·</span>
                        <span className="mono">{turn.receipt.requestId}</span>
                        <span>·</span>
                        <span>
                          {turn.receipt.inputTokens !== null &&
                          turn.receipt.outputTokens !== null
                            ? `${turn.receipt.inputTokens} in / ${turn.receipt.outputTokens} out${
                                turn.receipt.tokenUsageSource === 'estimated_offline'
                                  ? '（估算）'
                                  : ''
                              }`
                            : '用量未上报'}{' '}
                          · {turn.receipt.costStatus}
                        </span>
                        <Badge
                          tone={
                            turn.receipt.retryInterceptionGuaranteed
                              ? 'good'
                              : 'warn'
                          }
                        >
                          {turn.receipt.retryInterceptionGuaranteed
                            ? 'retryInterceptionGuaranteed: true'
                            : 'retryInterceptionGuaranteed: false'}
                        </Badge>
                      </footer>
                    )}
                  </article>
                ))
              )}

              {!revoked && sending && streamingContent && (
                <article
                  data-testid="assistant-streaming-turn"
                  className={styles.turnCard}
                >
                  <div className="between wrap" style={{ gap: 8 }}>
                    <Badge tone="warn">
                      <OpcOrbitLoader size={18} decorative className="e4Loader" />
                      BYOS 内部自用 · {draft.byosClient} 官方 CLI 实时流式输出中…
                    </Badge>
                    <small className="mono">sandbox: official_cli_byos</small>
                  </div>
                  <p
                    className={styles.breakWord}
                    style={{
                      fontSize: 13.5,
                      color: 'var(--fg)',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {streamingContent}
                  </p>
                </article>
              )}
            </section>

            {/* Message Composer */}
            <form
              onSubmit={handleFormSubmit}
              data-testid="assistant-composer"
              className={styles.composerBox}
            >
              <div className={styles.quickPrompts}>
                {QUICK_PROMPTS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    disabled={revoked}
                    className={styles.quickPromptChip}
                    onClick={() => setComposerText(q)}
                  >
                    {q}
                  </button>
                ))}
              </div>

              <textarea
                value={composerText}
                disabled={revoked || sending}
                data-testid="assistant-input"
                aria-label="输入主助手对话消息"
                placeholder={
                  revoked
                    ? '会话已撤权，无法发送消息'
                    : `向 ${formatModelPath(draft)} 发送本轮问题（仅绑定 ${draft.scopeOpportunityId}，Cmd/Ctrl + Enter 发送）...`
                }
                className={styles.composerTextarea}
                onChange={(e) => setComposerText(e.target.value)}
                onKeyDown={handleComposerKeyDown}
              />

              <div className="between wrap" style={{ gap: 10 }}>
                <div className="h wrap" style={{ gap: 6 }}>
                  <Badge
                    tone={
                      currentPolicy.externalCustomerDeliveryBlocked
                        ? 'warn'
                        : 'good'
                    }
                  >
                    {currentPolicy.externalCustomerDeliveryBlocked
                      ? '仅限内部自用 · 禁外发客户'
                      : '正式受控通道就绪'}
                  </Badge>
                  <small className="mono">
                    scope: {draft.scopeOpportunityId}
                  </small>
                </div>

                <Button
                  type="submit"
                  variant="primary"
                  disabled={
                    revoked ||
                    sending ||
                    pendingModeSwitch !== null ||
                    !composerText.trim()
                  }
                  data-testid="assistant-send-btn"
                >
                  {!revoked && sending
                    ? <OpcOrbitLoader size={16} decorative className="e4Loader" />
                    : <Send size={14} aria-hidden="true" />}
                  <span>{sending ? '执行中...' : '发送本轮指令'}</span>
                </Button>
              </div>
            </form>

            {/* Compact Mobile Inline Auth Summary */}
            <div className="smallscreen-only" style={{ marginTop: 14 }}>
              <Card title="当前权限与限额摘要（US-005 / US-010 / US-031）">
                <div className="between wrap" style={{ gap: 8 }}>
                  <small>
                    绑定 {inspectorModel.activeOpportunityId} · 禁止跨商机取数 ·
                    S1 单活槽位
                  </small>
                  <Button
                    onClick={() => setInspectorDrawerOpen(true)}
                    data-testid="mobile-inspector-open-card-btn"
                  >
                    <ShieldCheck size={14} aria-hidden="true" />
                    <span>查看完整权限检查器</span>
                  </Button>
                </div>
              </Card>
            </div>
          </div>

          <BottomBar>
            <Button
              data-testid="assistant-simulate-revoke-btn"
              onClick={() => defaultScopedCache.clearAllOnRevocation()}
            >
              <Lock size={14} aria-hidden="true" />
              <span>模拟撤权清屏</span>
            </Button>
            <Link
              href={`/opportunities/${draft.scopeOpportunityId}`}
              className="btn"
            >
              查看绑定商机证据
            </Link>
          </BottomBar>
        </StagePane>

        {/* 4. Desktop Right Inspector Pane: Current Authorization & Limit Inspector */}
        <InspectorPane title="当前权限与限额检查器">{inspectorBody}</InspectorPane>

        {/* Mobile Navigation Drawer */}
        <Drawer
          open={drawerOpen}
          title="工作区导航"
          onClose={() => setDrawerOpen(false)}
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`nav${item.active ? ' on' : ''}`}
                style={{ minHeight: 44 }}
                data-role-slot={item.roleTag}
                onClick={() => setDrawerOpen(false)}
              >
                <Icon size={16} aria-hidden="true" />
                <span className="grow">{item.label}</span>
              </Link>
            );
          })}
        </Drawer>

        {/* Mobile Authorization & Limit Inspector Drawer */}
        <Drawer
          open={inspectorDrawerOpen}
          title="当前权限与限额检查器"
          onClose={() => setInspectorDrawerOpen(false)}
        >
          {inspectorBody}
        </Drawer>
      </div>
    </FocusGuard>
  );
}
