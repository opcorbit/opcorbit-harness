import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bot, RefreshCw, Send, Sparkles, Terminal } from 'lucide-react';
import type { ExecutionMode } from '../data/syntheticFixtures';
import {
  fetchDesktopByosStatus,
  recoverDesktopUnknownOutcomeTurn,
  sendDesktopAssistantTurn,
  type DesktopAuthStatus,
  type DesktopByosStatusSnapshot,
  type DesktopPendingRecoveryState,
} from '../lib/apiClient';

interface ChatMessage {
  id: string;
  role: 'assistant' | 'user';
  sender: string;
  text: string;
  citations?: string[];
  timestamp: string;
  cliMeta?: {
    cliProvider: 'agy' | 'codex';
    durationMs: number | null;
    exitCode: number | null;
    sandboxProfileName: string | null;
    live: boolean;
  };
}

export interface AssistantPaneProps {
  executionMode: ExecutionMode;
  /** P0-1: Monotonic channel-switch generation from App; bumps abort any in-flight create/preselect/send chain! */
  channelGen?: number;
  /** P0-1: True while mode-switch confirmation dialog is open or mode switch is in flight (freezes sending). */
  channelSwitchBlocked?: boolean;
  /** P0-2: One-shot explicit user confirmation token from App mode-switch dialog (never auto-synthesized). */
  confirmedModeSwitch?: { mode: ExecutionMode; seq: number } | null;
  onConsumeConfirmedModeSwitch?: (seq: number) => void;
  /** P0-2: Syncs authoritative server thread channel (e.g. N1X v3 after recovery GET) up to App state. */
  onSyncServerBinding?: (binding: {
    executionMode: ExecutionMode;
    byosClient: 'agy' | 'codex' | null;
  }) => void;
  onRequestModeReauth?: (targetMode: ExecutionMode) => void;
  backendReachable: boolean;
  serverUrl?: string;
  sessionToken?: string | null;
  sessionOrigin?: string | null;
  authStatus?: DesktopAuthStatus;
  actorId?: string | null;
  onAuthInvalidated?: (reason: string) => void;
}

interface BoundDesktopThread {
  conversationId: string;
  version: number;
  projectId: string;
  opportunityId: string;
  executionMode: ExecutionMode;
  byosClient: 'agy' | 'codex' | null;
  selectedModelId: string;
}

const INITIAL_MESSAGES: ChatMessage[] = [
  {
    id: 'msg_01',
    role: 'assistant',
    sender: '主助手 · 03/04 协作引导（R0 Handoff）',
    text: '已载入合成商机 A（opp_alpha_001）只读证据快照。当前检测到 V1/V2 报价存在 58,000 元冲突且缺少买单人签认；已为你准备好 04 内部品牌单页 v2 草稿（不含未核实报价与吞吐承诺），可直接切至 F04 面板执行中文复核批注与沙箱落盘校验。',
    citations: ['ev_alpha_quote_1', 'ev_alpha_quote_2', 'ev_alpha_device_test', 'rel_alpha_visible_001'],
    timestamp: '09:39',
  },
];

export function AssistantPane({
  executionMode,
  channelGen = 1,
  channelSwitchBlocked = false,
  confirmedModeSwitch = null,
  onConsumeConfirmedModeSwitch,
  onSyncServerBinding,
  onRequestModeReauth,
  backendReachable,
  serverUrl = 'http://127.0.0.1:3000',
  sessionToken = null,
  sessionOrigin = null,
  authStatus = 'UNAUTHENTICATED',
  actorId = null,
  onAuthInvalidated,
}: AssistantPaneProps) {
  const [messages, setMessages] = useState<ChatMessage[]>(INITIAL_MESSAGES);
  const [draft, setDraft] = useState('');
  const [isComposing, setIsComposing] = useState(false);
  const [sending, setSending] = useState(false);
  // Owner Mandate (e2022): Strict zero-relaxation defaults BYOS client to codex!
  const [byosClient, setByosClient] = useState<'agy' | 'codex'>('codex');
  const [boundThread, setBoundThread] = useState<BoundDesktopThread | null>(null);
  const [pendingRecovery, setPendingRecovery] =
    useState<DesktopPendingRecoveryState | null>(null);
  const [byosStatus, setByosStatus] = useState<DesktopByosStatusSnapshot | null>(null);
  const [byosLoading, setByosLoading] = useState(false);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);

  // P0-1 + P0-5 + P1-13 + P2-5: Scope generation, synchronous channelGen fence, and request ownership!
  const scopeGenRef = useRef<number>(0);
  const channelGenRef = useRef<number>(channelGen);
  const activeReqIdRef = useRef<number>(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  // Synchronously reflect channelGen into ref during render so any awaiting promise checks latest gen!
  channelGenRef.current = channelGen;

  useEffect(() => {
    scopeGenRef.current += 1;
    activeReqIdRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    setMessages(INITIAL_MESSAGES);
    setBoundThread(null);
    setPendingRecovery(null);
    setByosStatus(null);
    setErrorNotice(null);
    setSending(false);
    setDraft('');
    return () => {
      scopeGenRef.current += 1;
      activeReqIdRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [serverUrl, actorId, sessionToken, sessionOrigin, authStatus]);

  // P0-1: When user initiates/confirms a channel switch (channelGen advances), IMMEDIATELY abort any
  // in-flight create/preselect/send chain and clear pendingRecovery while PRESERVING draft text!
  const prevChannelGenRef = useRef<number>(channelGen);
  useEffect(() => {
    if (prevChannelGenRef.current !== channelGen) {
      prevChannelGenRef.current = channelGen;
      activeReqIdRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      setPendingRecovery(null);
      setSending(false);
    }
  }, [channelGen]);

  // P0-1: Switching executionMode or byosClient IMMEDIATELY invalidates any old-channel pendingRecovery
  // so clicking send after switching to N1X NEVER replays or executes on the old BYOS channel!
  useEffect(() => {
    setPendingRecovery(null);
  }, [executionMode, byosClient]);

  const refreshByosStatus = useCallback(async () => {
    const gen = scopeGenRef.current;
    const ctrl = new AbortController();
    setByosLoading(true);
    setErrorNotice(null);
    try {
      // E04: Pass sessionOrigin verbatim — NEVER backfill with serverUrl!
      const res = await fetchDesktopByosStatus({
        serverUrl,
        sessionToken,
        sessionOrigin,
        abortSignal: ctrl.signal,
      });
      if (scopeGenRef.current !== gen) return;
      if (!res.ok) {
        if (res.clearClientCache || res.status === 401) {
          setMessages(INITIAL_MESSAGES);
          setBoundThread(null);
          setPendingRecovery(null);
          setByosStatus(null);
          onAuthInvalidated?.(res.message);
        }
        setErrorNotice(res.message);
        return;
      }
      setByosStatus(res.data);
    } finally {
      if (scopeGenRef.current === gen) {
        setByosLoading(false);
      }
    }
  }, [serverUrl, sessionToken, sessionOrigin, onAuthInvalidated]);

  useEffect(() => {
    if (
      backendReachable &&
      sessionToken &&
      sessionOrigin === serverUrl &&
      authStatus === 'AUTHENTICATED'
    ) {
      void refreshByosStatus();
    }
  }, [backendReachable, sessionToken, sessionOrigin, serverUrl, authStatus, refreshByosStatus]);

  const handleSend = async () => {
    const clean = draft.trim();
    // P0-1: Strictly block sending while channel switch dialog is open or switching is in flight!
    if (!clean || sending || channelSwitchBlocked) return;
    const gen = scopeGenRef.current;
    const sendChannelGen = channelGenRef.current;
    const now = new Date().toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });

    if (backendReachable && sessionToken && authStatus === 'AUTHENTICATED') {
      const activeBound = boundThread;
      // P0-1 + P2-3: ONLY allow replay-only recovery when thread, content, executionMode, AND byosClient ALL match!
      const isRecoveringSameTurn = Boolean(
        pendingRecovery &&
          activeBound &&
          pendingRecovery.conversationId === activeBound.conversationId &&
          pendingRecovery.content === clean &&
          pendingRecovery.executionMode === executionMode &&
          (executionMode !== 'byos_internal_self_use' ||
            pendingRecovery.byosClient === byosClient),
      );

      // P0-2: If bound thread has a DIFFERENT server executionMode and user has NOT explicitly
      // confirmed switching to `executionMode`, pause sending and demand explicit re-authorization!
      const modeSwitchNeeded =
        !isRecoveringSameTurn &&
        activeBound !== null &&
        activeBound.executionMode !== executionMode;
      const matchingConfirmedSeq =
        modeSwitchNeeded && confirmedModeSwitch?.mode === executionMode
          ? confirmedModeSwitch.seq
          : null;
      if (modeSwitchNeeded && matchingConfirmedSeq === null) {
        onRequestModeReauth?.(executionMode);
        setErrorNotice(
          `当前服务端线程通道为 ${activeBound.executionMode}，切换到 ${executionMode} 须先在顶部完成显式再授权确认（已阻止自动回切）。`,
        );
        return;
      }

      const reqId = activeReqIdRef.current + 1;
      activeReqIdRef.current = reqId;
      const ctrl = new AbortController();
      activeAbortRef.current?.abort();
      activeAbortRef.current = ctrl;
      setSending(true);
      setErrorNotice(null);

      // P1-6 + P2-5: Immediately abort & wipe old visible messages, binding, and recovery key on bound-thread 404,
      // AND synchronously reset sending=false so textarea/buttons remain usable immediately after wipe!
      const clearBoundThreadOn404 = (reason: string) => {
        scopeGenRef.current += 1;
        activeAbortRef.current?.abort();
        activeAbortRef.current = null;
        setSending(false);
        setMessages([]);
        setBoundThread(null);
        setPendingRecovery(null);
        setErrorNotice(
          `当前绑定会话已无权访问或不存在（HTTP 404），已立即清空旧正文与线程绑定（未自动新建线程重发）：${reason}`,
        );
      };

      const assertChannelUnchanged = () =>
        scopeGenRef.current === gen &&
        channelGenRef.current === sendChannelGen &&
        !ctrl.signal.aborted;

      try {
        const res = isRecoveringSameTurn
          ? await recoverDesktopUnknownOutcomeTurn({
              serverUrl,
              sessionToken,
              sessionOrigin,
              recovery: pendingRecovery!,
              assertChannelUnchanged,
              abortSignal: ctrl.signal,
            })
          : await sendDesktopAssistantTurn({
              serverUrl,
              sessionToken,
              sessionOrigin,
              executionMode,
              byosClient,
              content: clean,
              conversationId: activeBound?.conversationId ?? null,
              conversationVersion: activeBound?.version ?? 1,
              boundProjectId: activeBound?.projectId ?? null,
              boundOpportunityId: activeBound?.opportunityId ?? null,
              boundExecutionMode: activeBound?.executionMode ?? null,
              boundByosClient: activeBound?.byosClient ?? null,
              boundSelectedModelId: activeBound?.selectedModelId ?? null,
              preselectReauthConfirmed: matchingConfirmedSeq !== null,
              assertChannelUnchanged,
              abortSignal: ctrl.signal,
            });
        if (
          scopeGenRef.current !== gen ||
          channelGenRef.current !== sendChannelGen
        ) {
          return;
        }
        if (matchingConfirmedSeq !== null && (res.ok || res.confirmedBinding)) {
          onConsumeConfirmedModeSwitch?.(matchingConfirmedSeq);
        }
        if (!res.ok) {
          if (res.channelAborted) {
            if (res.confirmedBinding) {
              setBoundThread(res.confirmedBinding);
            }
            return;
          }
          if (res.reauthRequired) {
            onRequestModeReauth?.(executionMode);
            setErrorNotice(res.message);
            return;
          }
          // P1-6: Replay-only probe found no cached completed/in-flight record (does NOT prove 0 prior execution).
          if (res.replayRecordNotFound) {
            setPendingRecovery(null);
            if (res.confirmedBinding) {
              setBoundThread(res.confirmedBinding);
            }
            setErrorNotice(res.message);
            return;
          }
          // P1-6 + P1-4: Bound thread 404 (on POST, preselect, or post-replay GET, even if body read broke!) -> wipe!
          if (res.threadNotFound || (res.status === 404 && activeBound !== null)) {
            clearBoundThreadOn404(res.message);
            return;
          }
          if (res.confirmedBinding) {
            setBoundThread(res.confirmedBinding);
          }
          if (res.outcomeUnknown && res.pendingRecovery) {
            setPendingRecovery(res.pendingRecovery);
          } else if (
            res.replayInFlightOrUnknown ||
            (res.status === 409 && isRecoveringSameTurn)
          ) {
            // P1-6 + P2-3: Keep pendingRecovery frozen on 409 in-flight / outcome-unknown!
            setPendingRecovery(res.pendingRecovery ?? pendingRecovery);
          } else {
            setPendingRecovery(null);
          }
          if (res.clearClientCache || res.status === 401) {
            setMessages([]);
            setBoundThread(null);
            setPendingRecovery(null);
            setByosStatus(null);
            onAuthInvalidated?.(res.message);
          }
          setErrorNotice(
            res.replayInFlightOrUnknown
              ? `服务端报告原请求仍在执行或结果未决（HTTP 409，已继续冻结原幂等身份，禁止换新键重复执行）：${res.message}`
              : res.outcomeUnknown
                ? `网络响应丢失或执行结果未知（已冻结原版本 v${res.pendingRecovery?.originalVersion ?? activeBound?.version ?? 1} 与原幂等键 ${res.idempotencyKey}，重发将先按只读重放核查服务端记录）：${res.message}`
                : `服务端拒绝执行（HTTP ${res.status} · Fail-Closed）：${res.message}`,
          );
          return;
        }
        const serverMode = res.receipt.executionMode;
        const serverCli =
          serverMode === 'byos_internal_self_use'
            ? res.receipt.cliProvider
            : null;

        setPendingRecovery(null);
        // P0-2 + P2-7: When recovery GET returned a newer full binding (e.g. v3 switched to N1X),
        // merge the COMPLETE authoritative latestBinding AND sync parent App's executionMode!
        if (res.latestBinding) {
          setBoundThread(res.latestBinding);
          if (
            res.latestBinding.executionMode === 'byos_internal_self_use' &&
            res.latestBinding.byosClient
          ) {
            setByosClient(res.latestBinding.byosClient);
          }
          if (res.latestBinding.executionMode !== executionMode) {
            onSyncServerBinding?.({
              executionMode: res.latestBinding.executionMode,
              byosClient: res.latestBinding.byosClient,
            });
          }
        } else {
          setBoundThread({
            conversationId: res.receipt.conversationId,
            version: res.receipt.version,
            projectId: activeBound?.projectId ?? 'proj_synth_pilot_a',
            opportunityId: activeBound?.opportunityId ?? 'opp_alpha_001',
            executionMode: serverMode,
            byosClient: serverCli,
            selectedModelId: res.receipt.selectedModelId,
          });
        }

        const userMsg: ChatMessage = {
          id: `user_${Date.now()}`,
          role: 'user',
          sender: actorId ? `已认证操作人 · ${actorId}` : '已认证操作人',
          text: clean,
          timestamp: now,
        };
        const replyMsg: ChatMessage = {
          id: `asst_${Date.now() + 1}`,
          role: 'assistant',
          sender:
            serverMode === 'byos_internal_self_use' && serverCli
              ? `主助手 · BYOS 内部自用 (${serverCli})`
              : `主助手 · ${serverMode}`,
          text: res.receipt.replyText,
          timestamp: res.receipt.recordedAt
            ? res.receipt.recordedAt.slice(11, 16)
            : now,
          cliMeta:
            serverMode === 'byos_internal_self_use' && serverCli
              ? {
                  cliProvider: serverCli,
                  durationMs: res.receipt.durationMs,
                  exitCode: res.receipt.exitCode,
                  sandboxProfileName: res.receipt.sandboxProfileName,
                  live: true,
                }
              : undefined,
        };
        setMessages((prev) => [...prev, userMsg, replyMsg]);
        setDraft('');
      } finally {
        // P2-5: Reset sending by request ownership so 404 clear (which bumps scopeGenRef) never leaves UI frozen!
        if (activeReqIdRef.current === reqId) {
          setSending(false);
        }
      }
      return;
    }

    // P1-14: When server is reachable but user is NOT authenticated, refuse fake "accepted" reply!
    if (backendReachable) {
      setErrorNotice(
        '尚未完成服务端凭证登录（UNAUTHENTICATED），已阻止发送并拒绝伪造主服务受理回执。请先在左侧输入口令登录。',
      );
      return;
    }

    // Explicit offline synthetic demo fallback ONLY when backend is unreachable
    const userMsg: ChatMessage = {
      id: `user_${Date.now()}`,
      role: 'user',
      sender: '离线演示视角',
      text: clean,
      timestamp: now,
    };
    const replyMsg: ChatMessage = {
      id: `asst_${Date.now() + 1}`,
      role: 'assistant',
      sender: `主助手 · 离线演示 (${executionMode})`,
      text: `【离线合成演示回退】已收到你的中文输入：「${clean}」。当前主服务未连通，本次回复由本机合成演示状态生成，未发起任何外部模型调用或写操作。`,
      timestamp: now,
    };
    setMessages((prev) => [...prev, userMsg, replyMsg]);
    setDraft('');
  };

  return (
    <div className="stack">
      <section className="tile stack">
        <div className="between wrap">
          <div className="h">
            <Bot size={16} aria-hidden="true" />
            <h3>主助手多轮会话（R0 交接 · 严格禁止静默跨通道回落）</h3>
          </div>
          <div className="h wrap" style={{ gap: 6 }}>
            <span className="chip tone-ai">
              <Sparkles size={12} aria-hidden="true" />
              {executionMode}
            </span>
            {executionMode === 'byos_internal_self_use' && (
              <span className="chip tone-warn" data-testid="desktop-byos-mode-badge">
                <Terminal size={12} aria-hidden="true" />
                BYOS 内部自用 · {byosClient} 官方 CLI
              </span>
            )}
          </div>
        </div>

        {/* P1-14: Mode-independent error banner visible across BYOS, BYOK, and N1X */}
        {errorNotice && (
          <div
            className="notice warn"
            role="alert"
            data-testid="desktop-byos-notice"
          >
            <AlertTriangle size={15} aria-hidden="true" style={{ flex: 'none' }} />
            <span className="grow">{errorNotice}</span>
          </div>
        )}

        {/* Local Official CLI BYOS Readiness Strip */}
        {executionMode === 'byos_internal_self_use' && (
          <div
            className="notice soft"
            data-testid="desktop-byos-status-strip"
            style={{ flexDirection: 'column', gap: 8 }}
          >
            <div className="between wrap" style={{ width: '100%', gap: 8 }}>
              <div className="h wrap" style={{ gap: 6 }}>
                <Terminal size={14} aria-hidden="true" />
                <strong>本机官方 CLI（Orca 式 BYOS）就绪态</strong>
                <span
                  className={`chip ${byosStatus?.enabled ? 'tone-good' : 'tone-warn'}`}
                  style={{ fontSize: 11 }}
                >
                  {byosStatus
                    ? byosStatus.enabled
                      ? `OPCORBIT_BYOS_LOCAL_CLI=1 · ${byosStatus.sandboxProfile}`
                      : 'OPCORBIT_BYOS_LOCAL_CLI 未开启 (Fail-Closed)'
                    : '待认证刷新'}
                </span>
              </div>
              <div className="h wrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className={`btn${byosClient === 'codex' ? ' primary' : ''}`}
                  style={{ padding: '4px 8px', fontSize: 11.5 }}
                  disabled={sending || channelSwitchBlocked}
                  onClick={() => setByosClient('codex')}
                >
                  codex (严格沙箱)
                </button>
                <button
                  type="button"
                  className={`btn${byosClient === 'agy' ? ' primary' : ''}`}
                  style={{ padding: '4px 8px', fontSize: 11.5 }}
                  disabled={sending || channelSwitchBlocked}
                  onClick={() => setByosClient('agy')}
                >
                  agy (已禁行)
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ padding: '4px 9px', fontSize: 11.5 }}
                  data-testid="desktop-byos-refresh-btn"
                  disabled={byosLoading || sending}
                  onClick={() => void refreshByosStatus()}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  <span>{byosLoading ? '自检中…' : '刷新 BYOS 就绪态'}</span>
                </button>
              </div>
            </div>

            {byosStatus && (
              <div className="h wrap" style={{ gap: 8, width: '100%' }}>
                <span className={`chip ${byosStatus.clients.codex.ready ? 'tone-good' : 'tone-warn'}`}>
                  codex: {byosStatus.clients.codex.ready ? `官方签名已核验 (${byosStatus.clients.codex.version})` : `未就绪 (${byosStatus.clients.codex.errorCode ?? 'UNKNOWN'})`}
                </span>
                <span className="chip">
                  agy: 零放开已禁行 (AGY_STRICT_SANDBOX_DISABLED · 0 spawn)
                </span>
                <span className="chip tone-good">
                  严守零放开 (0 bind / 0 keychain / 0 sh)
                </span>
                <small className="mono">
                  {byosClient === 'agy'
                    ? 'agy 已按零放开策略禁行，请切回 codex 严格沙箱'
                    : byosStatus.clients.codex.binaryResolved
                      ? 'codex 官方签名/摘要已核验（宿主路径已脱敏）'
                      : '未检测到可信 codex 二进制'}
                </small>
              </div>
            )}
          </div>
        )}

        <div className="stack" style={{ gap: 10 }}>
          {messages.map((m) => (
            <div
              key={m.id}
              className={m.role === 'user' ? 'notice info' : 'notice soft'}
              style={{ flexDirection: 'column', gap: 6 }}
            >
              <div className="between wrap" style={{ width: '100%', gap: 6 }}>
                <div className="h wrap" style={{ gap: 6 }}>
                  <strong>{m.sender}</strong>
                  {m.cliMeta?.live && (
                    <span
                      className="chip tone-warn"
                      style={{ fontSize: 11 }}
                      data-testid="desktop-byos-cli-source-badge"
                    >
                      BYOS 内部自用 · {m.cliMeta.cliProvider} 官方 CLI 实跑
                    </span>
                  )}
                </div>
                <small>{m.timestamp}</small>
              </div>
              <div style={{ color: 'var(--fg)', whiteSpace: 'pre-wrap' }}>{m.text}</div>
              {m.cliMeta?.live && (
                <div className="h wrap" style={{ gap: 6 }}>
                  <code className="chip" style={{ fontSize: 11 }}>
                    cliProvider: {m.cliMeta.cliProvider}
                  </code>
                  {m.cliMeta.durationMs !== null && (
                    <code className="chip" style={{ fontSize: 11 }}>
                      耗时 {m.cliMeta.durationMs}ms
                    </code>
                  )}
                  {m.cliMeta.exitCode !== null && (
                    <code className="chip" style={{ fontSize: 11 }}>
                      exitCode: {m.cliMeta.exitCode}
                    </code>
                  )}
                  {m.cliMeta.sandboxProfileName && (
                    <code className="chip" style={{ fontSize: 11 }}>
                      sandbox: {m.cliMeta.sandboxProfileName}
                    </code>
                  )}
                </div>
              )}
              {m.citations && (
                <div className="h wrap" style={{ gap: 6 }}>
                  {m.citations.map((c) => (
                    <code key={c} className="chip" style={{ fontSize: 11 }}>
                      {c}
                    </code>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>

        <div className="stack" style={{ gap: 8 }}>
          <textarea
            aria-label="主助手中文输入区"
            className="textarea"
            placeholder="输入中文问题或复核指令（支持拼音 IME 组合态防误触发送；Cmd+Enter 发送）…"
            value={draft}
            disabled={sending}
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (
                (e.metaKey || e.ctrlKey) &&
                e.key === 'Enter' &&
                !isComposing &&
                !channelSwitchBlocked &&
                !sending
              ) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
          <div className="between">
            <small>
              IME 组合状态：{isComposing ? '正在输入拼音组合…' : '空闲（就绪）'} · 未提交草稿仅留本端
            </small>
            <button
              type="button"
              className="btn primary"
              onClick={() => void handleSend()}
              disabled={sending || channelSwitchBlocked || !draft.trim()}
            >
              <Send size={13} aria-hidden="true" />
              <span>{sending ? '官方 CLI 实跑中…' : '发送指令'}</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
