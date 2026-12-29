/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Browser-safe `HttpCockpitAdapter` implementing `@opcorbit/plane1-cockpit-ui`'s
 * `CockpitAdapter` directly against `Plane1RuntimeServer` via real `fetch` + SSE.
 * Zero optimistic green, zero local receipt minting, zero synthetic fallbacks.
 */

import type {
  BrowserOpsState,
  CockpitAdapter,
  CockpitMessage,
  ComposerSubmitPayload,
  DecisionDoubleConfirmChallenge,
  DecisionSubmitPayload,
  DecisionSubmitResult,
  DiffLineAnnotation,
  EngineSelection,
  ExecutionMode,
  SingleActiveOwnership,
} from '../../plane1-cockpit-ui/src/index';
import {
  PLANE1_HUMAN_CONFIRM_TOKEN_HEADER,
  PLANE1_SESSION_TOKEN_HEADER,
  type Plane1BrowserPreviewResponse,
  type Plane1ClientBotsResponse,
  type Plane1ClientDecisionsResponse,
  type Plane1ClientHealthResponse,
  type Plane1ClientQuotaResponse,
  type Plane1ClientTurnSsePayload,
  type Plane1CockpitClientState,
  type Plane1CockpitStateListener,
  type Plane1DiffResponse,
  type Plane1HumanConfirmProvider,
  type Plane1MessagesResponse,
  type Plane1WorktreesResponse,
} from './client-types.ts';

export interface HttpCockpitAdapterOptions {
  readonly baseUrl: string;
  readonly sessionToken: string;
  /**
   * Independent high-risk human confirmation provider (e.g. Tauri IPC `confirm_human_action`
   * or dedicated confirmation bridge). Strictly NEVER co-stored as a static string next to
   * `sessionToken` on the adapter instance.
   */
  readonly requestHumanConfirmToken?: Plane1HumanConfirmProvider;
  readonly initialExecutionMode?: ExecutionMode;
  readonly initialBotId?: string | null;
  readonly initialWorktreeId?: string | null;
  readonly browserSessionId?: string;
  readonly defaultBrowserTargetUrl?: string | null;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_SINGLE_ACTIVE: SingleActiveOwnership = {
  active: false,
  ownerBotId: null,
  ownerBotName: null,
  runId: null,
};

const DEFAULT_ENGINE_SELECTION: EngineSelection = {
  engine: 'agy',
  model: 'gemini-4-neon',
  effort: 'xhigh',
};

export class HttpCockpitAdapter implements CockpitAdapter {
  private readonly baseUrl: string;
  private readonly sessionToken: string;
  private readonly requestHumanConfirmToken: Plane1HumanConfirmProvider | null;
  private readonly browserSessionId: string;
  private readonly defaultBrowserTargetUrl: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly listeners = new Set<Plane1CockpitStateListener>();
  private state: Plane1CockpitClientState;
  private activeStreamAbortController: AbortController | null = null;
  private activeScreenshotObjectUrl: string | null = null;
  private sendingBlockedReason: string | null = null;
  private lastConfirmedBrowserReceipt: unknown = null;
  private executionModeVersion = 0;
  private readonly previewGenBySession = new Map<string, number>();
  private readonly confirmedActionIdsBySession = new Map<string, Set<string>>();

  constructor(options: HttpCockpitAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.sessionToken = options.sessionToken;
    this.requestHumanConfirmToken = options.requestHumanConfirmToken ?? null;
    this.browserSessionId = options.browserSessionId ?? 'cockpit-browser-main';
    this.defaultBrowserTargetUrl = options.defaultBrowserTargetUrl ?? null;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.state = {
      executionMode: options.initialExecutionMode ?? 'byos_internal_self_use',
      bots: [],
      activeBotId: options.initialBotId ?? null,
      worktrees: [],
      activeWorktreeId: options.initialWorktreeId ?? null,
      sessions: [],
      quotas: [],
      singleActiveOwnership: DEFAULT_SINGLE_ACTIVE,
      engines: [],
      engineSelection: DEFAULT_ENGINE_SELECTION,
      messages: [],
      decisions: [],
      diffFiles: [],
      diffAnnotations: [],
      browserOps: null,
      isTurnRunning: false,
      activeRunId: null,
      lastRevocationReason: null,
      errorMessage: null,
    };
  }

  getState(): Plane1CockpitClientState {
    return this.state;
  }

  setSendingBlocked(reason: string | null): void {
    this.sendingBlockedReason = reason && reason.trim().length > 0 ? reason.trim() : null;
  }

  /**
   * Synchronizes the adapter's cached executionMode with an externally verified authoritative mode
   * (e.g. Desktop dual-side switch / re-login check) and advances `executionModeVersion` so any
   * in-flight initial `hydrateAll()` health response can NEVER overwrite the newer mode (P1-02c).
   */
  syncExecutionMode(mode: ExecutionMode): void {
    this.executionModeVersion += 1;
    if (this.state.executionMode !== mode) {
      this.setState({ executionMode: mode });
    }
  }

  clearError(): void {
    if (this.state.errorMessage !== null) {
      this.setState({ errorMessage: null });
    }
  }

  getLastConfirmedBrowserReceipt(): unknown {
    return this.lastConfirmedBrowserReceipt;
  }

  private currentPreviewGen(sessionId: string): number {
    return this.previewGenBySession.get(sessionId) ?? 0;
  }

  private nextPreviewGen(sessionId: string): number {
    const next = this.currentPreviewGen(sessionId) + 1;
    this.previewGenBySession.set(sessionId, next);
    return next;
  }

  private recordConfirmedActionId(sessionId: string, actionId: string): void {
    let set = this.confirmedActionIdsBySession.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.confirmedActionIdsBySession.set(sessionId, set);
    }
    set.add(actionId);
    if (set.size > 256) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }

  private sanitizeBrowserOpsForSession(
    sessionId: string,
    browserOps: BrowserOpsState,
  ): BrowserOpsState {
    const confirmedSet = this.confirmedActionIdsBySession.get(sessionId);
    const pending = browserOps.pendingIrreversibleAction;
    if (pending && confirmedSet?.has(pending.actionId)) {
      return {
        ...browserOps,
        status:
          browserOps.status === 'awaiting_confirmation'
            ? 'active'
            : browserOps.status,
        pendingIrreversibleAction: null,
      };
    }
    return browserOps;
  }

  private commitScreenshotObjectUrl(
    candidateObjectUrl: string | null,
    nextScreenshotUrl: string | null | undefined,
  ): void {
    const normalizedNext = nextScreenshotUrl ?? null;
    if (
      typeof URL === 'undefined' ||
      typeof URL.revokeObjectURL !== 'function'
    ) {
      if (candidateObjectUrl !== null) {
        this.activeScreenshotObjectUrl = candidateObjectUrl;
      } else if (normalizedNext === null) {
        this.activeScreenshotObjectUrl = null;
      }
      return;
    }
    if (candidateObjectUrl !== null) {
      if (
        this.activeScreenshotObjectUrl &&
        this.activeScreenshotObjectUrl !== candidateObjectUrl
      ) {
        URL.revokeObjectURL(this.activeScreenshotObjectUrl);
      }
      this.activeScreenshotObjectUrl = candidateObjectUrl;
    } else if (normalizedNext === null && this.activeScreenshotObjectUrl) {
      URL.revokeObjectURL(this.activeScreenshotObjectUrl);
      this.activeScreenshotObjectUrl = null;
    }
  }

  private discardCandidateObjectUrl(candidateObjectUrl: string | null): void {
    if (
      candidateObjectUrl &&
      candidateObjectUrl !== this.activeScreenshotObjectUrl &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      URL.revokeObjectURL(candidateObjectUrl);
    }
  }

  private async applyBrowserOpsIfLatest(
    sessionId: string,
    reqGen: number,
    browserOps: BrowserOpsState,
  ): Promise<boolean> {
    if (reqGen !== this.currentPreviewGen(sessionId)) {
      return false;
    }
    const { browserOps: resolvedBrowserOps, candidateObjectUrl } =
      await this.resolveAuthenticatedBrowserOps(browserOps);
    if (reqGen !== this.currentPreviewGen(sessionId)) {
      // P2-N2: Stale branch ONLY revokes its own discarded candidate URL, NEVER touching activeScreenshotObjectUrl!
      this.discardCandidateObjectUrl(candidateObjectUrl);
      return false;
    }
    const sanitized = this.sanitizeBrowserOpsForSession(
      sessionId,
      resolvedBrowserOps,
    );
    // Synchronous publish point after final generation check: revoke superseded active URL and register new URL.
    this.commitScreenshotObjectUrl(candidateObjectUrl, sanitized.screenshotUrl);
    this.setState({ browserOps: sanitized });
    return true;
  }

  subscribe(listener: Plane1CockpitStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(partial: Partial<Plane1CockpitClientState>): void {
    this.state = {
      ...this.state,
      ...partial,
    };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private buildHeaders(
    write: boolean,
    extraHeaders?: Record<string, string>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      // P0-1: ALL /api/plane1/* endpoints (GET and POST) require valid sessionToken
      [PLANE1_SESSION_TOKEN_HEADER]: this.sessionToken,
      ...(extraHeaders ?? {}),
    };
    if (write) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  /**
   * Resolves authenticated `/api/plane1/browser-ops/screenshots/:id` URLs into
   * candidate browser-renderable `blob:` URLs via authenticated `fetch`.
   * P2-N2: Purely produces `candidateObjectUrl` WITHOUT mutating or revoking
   * `this.activeScreenshotObjectUrl`; registration/revocation happens ONLY at the
   * final synchronous publish point after generation validation passes.
   */
  private async resolveAuthenticatedBrowserOps(
    browserOps: BrowserOpsState,
  ): Promise<{ browserOps: BrowserOpsState; candidateObjectUrl: string | null }> {
    if (
      !browserOps.screenshotUrl ||
      !browserOps.screenshotUrl.startsWith('/api/plane1/browser-ops/screenshots/')
    ) {
      return { browserOps, candidateObjectUrl: null };
    }
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return { browserOps, candidateObjectUrl: null };
    }
    try {
      const response = await this.fetchImpl(
        `${this.baseUrl}${browserOps.screenshotUrl}`,
        {
          method: 'GET',
          headers: {
            Accept: 'image/png',
            [PLANE1_SESSION_TOKEN_HEADER]: this.sessionToken,
          },
          credentials: 'same-origin',
        },
      );
      if (!response.ok) {
        return {
          browserOps: { ...browserOps, screenshotUrl: null },
          candidateObjectUrl: null,
        };
      }
      const blob = await response.blob();
      const candidateObjectUrl = URL.createObjectURL(blob);
      return {
        browserOps: {
          ...browserOps,
          screenshotUrl: candidateObjectUrl,
        },
        candidateObjectUrl,
      };
    } catch {
      return {
        browserOps: { ...browserOps, screenshotUrl: null },
        candidateObjectUrl: null,
      };
    }
  }

  private async fetchJson<T>(
    pathWithQuery: string,
    init?: {
      readonly method?: 'GET' | 'POST';
      readonly body?: unknown;
      readonly extraHeaders?: Record<string, string>;
    },
  ): Promise<{ status: number; ok: boolean; data: T }> {
    const method = init?.method ?? 'GET';
    const response = await this.fetchImpl(`${this.baseUrl}${pathWithQuery}`, {
      method,
      headers: this.buildHeaders(method !== 'GET', init?.extraHeaders),
      body: method !== 'GET' ? JSON.stringify(init?.body ?? {}) : undefined,
      credentials: 'same-origin',
    });
    const data = (await response.json()) as T;
    return { status: response.status, ok: response.ok, data };
  }

  /**
   * Hydrates the entire cockpit state directly from live Plane 1 server endpoints.
   */
  async hydrateAll(): Promise<Plane1CockpitClientState> {
    const previewSessionId = this.browserSessionId;
    const previewReqGen = this.nextPreviewGen(previewSessionId);
    // P1-02c: Capture executionModeVersion BEFORE launching /health & sibling requests so
    // any authoritative mode switch synced mid-hydration is never overwritten by a stale /health.
    const modeVersionAtStart = this.executionModeVersion;
    const [healthRes, botsRes, quotaRes, worktreesRes, decisionsRes, previewRes] =
      await Promise.all([
        this.fetchJson<Plane1ClientHealthResponse>('/api/plane1/health'),
        this.fetchJson<Plane1ClientBotsResponse>('/api/plane1/bots'),
        this.fetchJson<Plane1ClientQuotaResponse>('/api/plane1/quota'),
        this.fetchJson<Plane1WorktreesResponse>('/api/plane1/worktrees'),
        this.fetchJson<Plane1ClientDecisionsResponse>('/api/plane1/decisions'),
        this.fetchJson<Plane1BrowserPreviewResponse>(
          `/api/plane1/browser-ops/${encodeURIComponent(previewSessionId)}/preview`,
        ),
      ]);

    const nextBotId =
      this.state.activeBotId ?? botsRes.data.bots[0]?.id ?? null;
    const nextWorktreeId =
      this.state.activeWorktreeId ?? worktreesRes.data.worktrees[0]?.id ?? null;

    const [messagesRes, diffRes] = await Promise.all([
      nextBotId
        ? this.fetchJson<Plane1MessagesResponse>(
            `/api/plane1/messages?botId=${encodeURIComponent(nextBotId)}`,
          )
        : Promise.resolve({
            status: 200,
            ok: true,
            data: {
              ok: true as const,
              botId: null,
              messages: [],
              sessions: [],
            },
          }),
      nextWorktreeId
        ? this.fetchJson<Plane1DiffResponse>(
            `/api/plane1/diff?worktreeId=${encodeURIComponent(nextWorktreeId)}`,
          )
        : Promise.resolve({
            status: 200,
            ok: true,
            data: {
              ok: true as const,
              worktreeId: '',
              files: [],
              annotations: [],
            },
          }),
    ]);

    const resolvedBundle =
      previewReqGen === this.currentPreviewGen(previewSessionId)
        ? await this.resolveAuthenticatedBrowserOps(previewRes.data.browserOps)
        : null;
    let nextBrowserOps = this.state.browserOps;
    if (resolvedBundle) {
      if (previewReqGen === this.currentPreviewGen(previewSessionId)) {
        nextBrowserOps = this.sanitizeBrowserOpsForSession(
          previewSessionId,
          resolvedBundle.browserOps,
        );
        this.commitScreenshotObjectUrl(
          resolvedBundle.candidateObjectUrl,
          nextBrowserOps.screenshotUrl,
        );
      } else {
        this.discardCandidateObjectUrl(resolvedBundle.candidateObjectUrl);
      }
    }

    const nextExecutionMode =
      this.executionModeVersion === modeVersionAtStart
        ? healthRes.data.executionMode
        : this.state.executionMode;

    this.setState({
      executionMode: nextExecutionMode,
      bots: botsRes.data.bots,
      activeBotId: nextBotId,
      engines: botsRes.data.engines,
      engineSelection:
        this.state.engines.length === 0
          ? botsRes.data.defaultEngineSelection
          : this.state.engineSelection,
      quotas: quotaRes.data.buckets,
      singleActiveOwnership: quotaRes.data.singleActiveOwnership,
      worktrees: worktreesRes.data.worktrees,
      activeWorktreeId: nextWorktreeId,
      decisions: decisionsRes.data.decisions,
      messages: messagesRes.data.messages,
      sessions: messagesRes.data.sessions,
      diffFiles: diffRes.data.files,
      diffAnnotations: diffRes.data.annotations,
      browserOps: nextBrowserOps,
      errorMessage: null,
    });

    return this.state;
  }

  async refreshQuota(): Promise<void> {
    const res = await this.fetchJson<Plane1ClientQuotaResponse>(
      '/api/plane1/quota?refresh=1',
    );
    if (res.ok) {
      this.setState({
        quotas: res.data.buckets,
        singleActiveOwnership: res.data.singleActiveOwnership,
      });
    }
  }

  async refreshDecisions(): Promise<void> {
    const [decisionsRes, botsRes] = await Promise.all([
      this.fetchJson<Plane1ClientDecisionsResponse>('/api/plane1/decisions'),
      this.fetchJson<Plane1ClientBotsResponse>('/api/plane1/bots'),
    ]);
    if (decisionsRes.ok) {
      this.setState({
        decisions: decisionsRes.data.decisions,
        bots: botsRes.ok ? botsRes.data.bots : this.state.bots,
      });
    }
  }

  async refreshDiff(worktreeId?: string | null): Promise<void> {
    const targetId = worktreeId ?? this.state.activeWorktreeId;
    if (!targetId) return;
    const diffRes = await this.fetchJson<Plane1DiffResponse>(
      `/api/plane1/diff?worktreeId=${encodeURIComponent(targetId)}`,
    );
    if (diffRes.ok) {
      this.setState({
        diffFiles: diffRes.data.files,
        diffAnnotations: diffRes.data.annotations,
      });
    }
  }

  async refreshBrowserPreview(): Promise<void> {
    const sessionId = this.browserSessionId;
    const reqGen = this.nextPreviewGen(sessionId);
    const res = await this.fetchJson<Plane1BrowserPreviewResponse>(
      `/api/plane1/browser-ops/${encodeURIComponent(sessionId)}/preview`,
    );
    if (res.ok) {
      await this.applyBrowserOpsIfLatest(sessionId, reqGen, res.data.browserOps);
    }
  }

  // --- CockpitAdapter Implementation ---

  onSelectBot = async (botId: string): Promise<void> => {
    this.setState({ activeBotId: botId });
    const [messagesRes, decisionsRes] = await Promise.all([
      this.fetchJson<Plane1MessagesResponse>(
        `/api/plane1/messages?botId=${encodeURIComponent(botId)}`,
      ),
      this.fetchJson<Plane1ClientDecisionsResponse>('/api/plane1/decisions'),
    ]);
    this.setState({
      activeBotId: botId,
      messages: messagesRes.ok ? messagesRes.data.messages : this.state.messages,
      sessions: messagesRes.ok ? messagesRes.data.sessions : this.state.sessions,
      decisions: decisionsRes.ok ? decisionsRes.data.decisions : this.state.decisions,
    });
  };

  onSelectWorktree = async (worktreeId: string): Promise<void> => {
    this.setState({ activeWorktreeId: worktreeId });
    await this.refreshDiff(worktreeId);
  };

  onCreateWorktreeSession = async (repoId?: string): Promise<void> => {
    const res = await this.fetchJson<{
      ok: boolean;
      worktree?: { id: string };
      message?: string;
    }>('/api/plane1/worktrees', {
      method: 'POST',
      body: { repoId },
    });
    if (!res.ok) {
      this.setState({ errorMessage: res.data.message ?? '创建 Worktree 失败' });
      return;
    }
    const wtRes = await this.fetchJson<Plane1WorktreesResponse>(
      '/api/plane1/worktrees',
    );
    const createdId = res.data.worktree?.id ?? this.state.activeWorktreeId;
    this.setState({
      worktrees: wtRes.ok ? wtRes.data.worktrees : this.state.worktrees,
      activeWorktreeId: createdId,
    });
    if (createdId) {
      await this.refreshDiff(createdId);
    }
  };

  onWorktreeAction = async (
    action: 'diff' | 'terminal' | 'archive',
    worktreeId: string,
  ): Promise<void> => {
    if (action === 'diff') {
      await this.onSelectWorktree(worktreeId);
    }
  };

  onSwitchEngineSelection = (selection: EngineSelection): void => {
    this.setState({ engineSelection: selection });
  };

  onRequestExecutionModeChange = async (
    nextMode: ExecutionMode,
  ): Promise<void> => {
    const res = await this.fetchJson<{
      ok: boolean;
      executionMode?: ExecutionMode;
      message?: string;
    }>('/api/plane1/execution-mode', {
      method: 'POST',
      body: { executionMode: nextMode },
    });
    if (res.ok && res.data.executionMode) {
      this.executionModeVersion += 1;
      this.setState({ executionMode: res.data.executionMode, errorMessage: null });
    } else {
      this.setState({
        errorMessage:
          res.data?.message ?? `运行模式切换被服务端拒绝（HTTP ${res.status}）`,
      });
    }
  };

  onSendMessage = async (payload: ComposerSubmitPayload): Promise<void> => {
    if (this.sendingBlockedReason) {
      this.setState({ errorMessage: this.sendingBlockedReason });
      return;
    }
    const botId = this.state.activeBotId ?? this.state.bots[0]?.id;
    if (!botId) return;

    const nowIso = new Date().toISOString();
    const pendingUserMsg: CockpitMessage = {
      id: `client_u_${Date.now()}`,
      role: 'user',
      senderName: '操作员',
      timestamp: nowIso,
      content: payload.text,
    };
    const streamingMsgId = `client_stream_${Date.now()}`;
    const streamingAssistantMsg: CockpitMessage = {
      id: streamingMsgId,
      role: 'assistant',
      senderName:
        this.state.bots.find((b) => b.id === botId)?.name ?? botId,
      timestamp: nowIso,
      content: '',
      streaming: true,
    };

    const streamController = new AbortController();
    this.activeStreamAbortController = streamController;
    this.setState({
      isTurnRunning: true,
      messages: [...this.state.messages, pendingUserMsg, streamingAssistantMsg],
      errorMessage: null,
    });

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/plane1/turns`, {
        method: 'POST',
        headers: {
          ...this.buildHeaders(true),
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          botId,
          worktreeId: this.state.activeWorktreeId,
          driverId: this.state.engineSelection.engine,
          model: this.state.engineSelection.model,
          effort: this.state.engineSelection.effort,
          prompt: payload.text,
          mentions: payload.mentions,
        }),
        credentials: 'same-origin',
        signal: streamController.signal,
      });

      if (!response.ok || !response.body) {
        let errText = `HTTP ${response.status}`;
        try {
          const errJson = (await response.json()) as { message?: string };
          if (errJson.message) errText = errJson.message;
        } catch {
          // ignore
        }
        this.setState({
          isTurnRunning: false,
          activeRunId: null,
          errorMessage: errText,
          messages: this.state.messages.filter((m) => m.id !== streamingMsgId),
        });
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let accumText = '';

      const processFrame = (rawFrame: string) => {
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of rawFrame.split(/\r?\n/)) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length === 0) return;
        const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;

        if (eventName === 'turn_started' && typeof parsed.runId === 'string') {
          this.setState({ activeRunId: parsed.runId });
        } else if (eventName === 'byos') {
          const sse = parsed as unknown as Plane1ClientTurnSsePayload;
          if (sse.event.type === 'text_delta' && typeof sse.event.delta === 'string') {
            accumText += sse.event.delta;
            this.setState({
              messages: this.state.messages.map((m) =>
                m.id === streamingMsgId ? { ...m, content: accumText } : m,
              ),
            });
          } else if (sse.event.type === 'error' && typeof sse.event.message === 'string') {
            this.setState({ errorMessage: sse.event.message });
          }
        } else if (eventName === 'turn_error' && typeof parsed.message === 'string') {
          this.setState({ errorMessage: parsed.message });
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          processFrame(frame);
          sep = buffer.indexOf('\n\n');
        }
      }
      if (buffer.trim().length > 0) {
        processFrame(buffer.trim());
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        this.setState({
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.activeStreamAbortController = null;
      this.setState({
        isTurnRunning: false,
        activeRunId: null,
        messages: this.state.messages.map((m) =>
          m.id === streamingMsgId ? { ...m, streaming: false } : m,
        ),
      });
      await Promise.all([
        this.onSelectBot(botId).catch(() => {}),
        this.refreshQuota().catch(() => {}),
      ]);
    }
  };

  onAbortActiveTurn = async (): Promise<void> => {
    const runId = this.state.activeRunId;
    if (runId) {
      await this.fetchJson(`/api/plane1/turns/${encodeURIComponent(runId)}/abort`, {
        method: 'POST',
        body: { reason: 'double_esc_abort' },
      }).catch(() => {});
    }
    this.activeStreamAbortController?.abort('double_esc_abort');
    this.setState({
      isTurnRunning: false,
      activeRunId: null,
    });
  };

  onMarkDecisionRead = async (decisionId: string): Promise<void> => {
    const res = await this.fetchJson<{ ok: boolean }>(
      `/api/plane1/decisions/${encodeURIComponent(decisionId)}/read`,
      {
        method: 'POST',
        body: {},
      },
    );
    if (res.ok) {
      await this.refreshDecisions();
    }
  };

  onInitiateDecisionConfirm = async (
    decisionId: string,
  ): Promise<DecisionDoubleConfirmChallenge> => {
    const res = await this.fetchJson<
      DecisionDoubleConfirmChallenge & { ok: boolean; message?: string }
    >(
      `/api/plane1/decisions/${encodeURIComponent(decisionId)}/initiate-confirm`,
      {
        method: 'POST',
        body: {},
      },
    );
    if (!res.ok || !res.data.ok) {
      throw new Error(
        res.data?.message ??
          `服务端拒绝发起二次确认挑战（HTTP ${res.status}）`,
      );
    }
    return {
      cardId: res.data.cardId,
      requiresDoubleConfirm: res.data.requiresDoubleConfirm,
      challengeToken: res.data.challengeToken,
      expectedConfirmPhrase: res.data.expectedConfirmPhrase,
      firstConfirmedAt: res.data.firstConfirmedAt,
      version: res.data.version,
      policyEpoch: res.data.policyEpoch,
    };
  };

  onSubmitDecision = async (
    payload: DecisionSubmitPayload,
  ): Promise<DecisionSubmitResult> => {
    const currentItem = this.state.decisions.find(
      (d) => d.id === payload.decisionId,
    );
    const expectedVersion = payload.expectedVersion ?? currentItem?.version;
    const expectedPolicyEpoch =
      payload.expectedPolicyEpoch ?? currentItem?.policyEpoch;

    const res = await this.fetchJson<DecisionSubmitResult>(
      `/api/plane1/decisions/${encodeURIComponent(payload.decisionId)}/submit`,
      {
        method: 'POST',
        body: {
          selectedOptionIds: payload.selectedOptionIds,
          rationale: payload.rationale,
          confirmedStage1At: payload.confirmedStage1At,
          confirmedStage2At: payload.confirmedStage2At,
          expectedVersion,
          expectedPolicyEpoch,
          doubleConfirm: payload.doubleConfirm,
        },
      },
    );

    // Strictly reload authoritative persisted decisions from server regardless of outcome
    await this.refreshDecisions().catch(() => {});

    if (!res.ok) {
      if (res.data && typeof res.data === 'object' && 'ok' in res.data) {
        return {
          ...res.data,
          httpStatus: res.status,
        } as DecisionSubmitResult;
      }
      return {
        ok: false,
        httpStatus: res.status,
        message: `服务端拒绝审批提交（HTTP ${res.status}）`,
      };
    }

    return res.data;
  };

  onSessionRevoked = (reason: string): void => {
    this.setState({ lastRevocationReason: reason });
  };

  onSendDiffAnnotations = async (
    annotations: DiffLineAnnotation[],
  ): Promise<void> => {
    const worktreeId = this.state.activeWorktreeId;
    if (!worktreeId || annotations.length === 0) return;

    await this.fetchJson('/api/plane1/diff/comments', {
      method: 'POST',
      body: {
        worktreeId,
        dispatchToWorker: true,
        comments: annotations.map((a) => ({
          filePath: a.filePath,
          side: a.side,
          lineNumber: a.lineNumber,
          body: a.comment,
        })),
      },
    });
    await this.refreshDiff(worktreeId);
  };

  onBrowserCaptureScreenshot = async (): Promise<void> => {
    const url =
      this.state.browserOps?.currentUrl ?? this.defaultBrowserTargetUrl;
    await this.fetchJson('/api/plane1/browser-ops/screenshot_viewport', {
      method: 'POST',
      body: {
        sessionId: this.browserSessionId,
        url: url ?? undefined,
      },
    });
    await this.refreshBrowserPreview();
  };

  onBrowserConfirmIrreversible = async (
    actionId: string,
    approved: boolean,
  ): Promise<void> => {
    if (approved) {
      const target =
        this.state.browserOps?.pendingIrreversibleAction?.targetUrl ??
        this.state.browserOps?.currentUrl ??
        this.browserSessionId;
      const confirmToken = this.requestHumanConfirmToken
        ? await this.requestHumanConfirmToken({
            action: 'browser_irreversible',
            actionId,
            sessionId: this.browserSessionId,
            target,
            summary:
              this.state.browserOps?.pendingIrreversibleAction?.actionSummary ??
              '不可逆受控浏览器动作',
          })
        : null;
      if (!confirmToken || confirmToken.trim().length === 0) {
        this.setState({
          errorMessage: '未获得独立人工确认凭据，已拒绝签发不可逆浏览器确认回执。',
        });
        await this.refreshBrowserPreview();
        return;
      }
      const res = await this.fetchJson<{
        ok?: boolean;
        code?: string;
        message?: string;
        receipt?: unknown;
      }>('/api/plane1/browser-ops/issue_confirmation_receipt', {
        method: 'POST',
        extraHeaders: {
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: confirmToken.trim(),
        },
        body: {
          sessionId: this.browserSessionId,
          actionId,
          humanConfirmed: true,
        },
      });
      if (!res.ok) {
        // Invalidate any stale in-flight GET preview before loading authoritative server state
        this.nextPreviewGen(this.browserSessionId);
        this.setState({
          errorMessage:
            res.data?.message ??
            `不可逆浏览器操作确认失败（HTTP ${res.status}）`,
        });
      } else {
        // P1-04: Immediately advance per-session preview generation and strip the confirmed actionId
        // so any stale in-flight GET preview (e.g. from concurrent screenshot capture) can NEVER
        // resurrect the confirmed pending card after arriving out-of-order.
        this.nextPreviewGen(this.browserSessionId);
        this.recordConfirmedActionId(this.browserSessionId, actionId);
        this.lastConfirmedBrowserReceipt = res.data?.receipt ?? null;
        const currentBrowserOps = this.state.browserOps;
        const nextBrowserOps =
          currentBrowserOps &&
          currentBrowserOps.pendingIrreversibleAction?.actionId === actionId
            ? {
                ...currentBrowserOps,
                status:
                  currentBrowserOps.status === 'awaiting_confirmation'
                    ? ('active' as const)
                    : currentBrowserOps.status,
                pendingIrreversibleAction: null,
              }
            : currentBrowserOps;
        this.setState({
          browserOps: nextBrowserOps,
          errorMessage: null,
        });
      }
    }
    await this.refreshBrowserPreview();
  };
}
