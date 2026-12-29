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
import type { Ip01CockpitActions, Ip01DraftItem, Ip01FormalOperation, Ip01ReportAssignment, Ip01ReportView, Ip01SourcePointer, Ip01Work } from '../../plane1-cockpit-ui/src/types';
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

type ReadRegion =
  | 'hydration'
  | 'bots'
  | 'worktrees'
  | 'messages'
  | 'diff'
  | 'decisions'
  | 'quota';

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
  private engineSelectionChanged = false;
  private errorMessageVersion = 0;
  private botSelectionVersion = 0;
  private worktreeSelectionVersion = 0;
  private readonly readVersions: Record<ReadRegion, number> = {
    hydration: 0,
    bots: 0,
    worktrees: 0,
    messages: 0,
    diff: 0,
    decisions: 0,
    quota: 0,
  };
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
    if ('errorMessage' in partial) this.errorMessageVersion += 1;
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
      readonly method?: 'GET' | 'POST' | 'PATCH';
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

  private beginRead(region: ReadRegion): () => boolean {
    const version = ++this.readVersions[region];
    return () => this.readVersions[region] === version;
  }

  private async fetchProjection<T>(path: string, required = false): Promise<T | null> {
    const response = await this.fetchJson<T>(path);
    if (response.ok) return response.data;
    if (required) throw new Error(`加载 ${path} 失败（HTTP ${response.status}）`);
    return null;
  }

  private async applyLatest<T>(
    isCurrent: () => boolean,
    load: () => Promise<T | null>,
    publish: (data: T) => void | Promise<unknown>,
  ): Promise<void> {
    if (!isCurrent()) return;
    let data: T | null;
    try {
      data = await load();
    } catch (error) {
      if (isCurrent()) throw error;
      return;
    }
    if (data !== null && isCurrent()) await publish(data);
  }

  private publishBotCatalog(data: Plane1ClientBotsResponse, includeEngines: boolean): void {
    this.setState({
      bots: data.bots,
      ...(includeEngines && {
        engines: data.engines,
        ...(!this.engineSelectionChanged && this.state.engines.length === 0 && {
          engineSelection: data.defaultEngineSelection,
        }),
      }),
    });
  }

  private publishQuota(data: Plane1ClientQuotaResponse): void {
    this.setState({
      quotas: data.buckets,
      singleActiveOwnership: data.singleActiveOwnership,
    });
  }

  private loadMessages(
    botId: string,
    isCurrent: () => boolean,
    required = false,
    conversationId?: string,
    sourceTarget?: Ip01SourcePointer,
  ): Promise<void> {
    const query = `botId=${encodeURIComponent(botId)}${conversationId
      ? `&conversationId=${encodeURIComponent(conversationId)}` : ''}`;
    return this.applyLatest(
      isCurrent,
      () => this.fetchProjection<Plane1MessagesResponse>(
        `/api/plane1/messages?${query}`, required,
      ),
      (data) => {
        if (data.botId !== botId) return;
        if (conversationId && data.sourceScope?.conversationId !== conversationId) return;
        this.setState({
          activeBotId: botId, messages: data.messages, sessions: data.sessions,
          activeSourceScope: data.sourceScope, sourceLinksByMessageId: data.sourceLinksByMessageId, sourceTarget: sourceTarget ?? null,
        });
      },
    );
  }

  private loadDiff(
    worktreeId: string,
    isCurrent: () => boolean,
    required = false,
  ): Promise<void> {
    return this.applyLatest(
      isCurrent,
      () => this.fetchProjection<Plane1DiffResponse>(
        `/api/plane1/diff?worktreeId=${encodeURIComponent(worktreeId)}`, required,
      ),
      (data) => {
        if (data.worktreeId !== worktreeId) return;
        this.setState({
          activeWorktreeId: worktreeId,
          diffFiles: data.files,
          diffAnnotations: data.annotations,
        });
      },
    );
  }

  /**
   * Reserve each region before fetching. The catalog-dependent reads keep that
   * ownership even when they cannot resolve their target until the catalog arrives.
   */
  async hydrateAll(): Promise<Plane1CockpitClientState> {
    const hydrationCurrent = this.beginRead('hydration');
    const botsCurrent = this.beginRead('bots');
    const worktreesCurrent = this.beginRead('worktrees');
    const messagesCurrent = this.beginRead('messages');
    const diffCurrent = this.beginRead('diff');
    const decisionsCurrent = this.beginRead('decisions');
    const quotaCurrent = this.beginRead('quota');
    const { activeBotId, activeWorktreeId } = this.state;
    const modeVersion = this.executionModeVersion;
    const errorVersion = this.errorMessageVersion;
    const bots = this.fetchProjection<Plane1ClientBotsResponse>('/api/plane1/bots', true)
      .catch((error: unknown) => {
        if (botsCurrent()) throw error;
        return null;
      });
    const worktrees = this.fetchProjection<Plane1WorktreesResponse>('/api/plane1/worktrees', true)
      .catch((error: unknown) => {
        if (worktreesCurrent()) throw error;
        return null;
      });

    await Promise.all([
      this.applyLatest(
        () => hydrationCurrent() && this.executionModeVersion === modeVersion,
        () => this.fetchProjection<Plane1ClientHealthResponse>('/api/plane1/health', true),
        (data) => this.setState({ executionMode: data.executionMode, ip01: data.ip01 }),
      ),
      this.applyLatest(botsCurrent, () => bots, (data) => this.publishBotCatalog(data, true)),
      this.applyLatest(worktreesCurrent, () => worktrees, (data) => this.setState({ worktrees: data.worktrees })),
      this.applyLatest(
        quotaCurrent,
        () => this.fetchProjection<Plane1ClientQuotaResponse>('/api/plane1/quota', true),
        (data) => this.publishQuota(data),
      ),
      this.applyLatest(
        decisionsCurrent,
        () => this.fetchProjection<Plane1ClientDecisionsResponse>('/api/plane1/decisions', true),
        (data) => this.setState({ decisions: data.decisions }),
      ),
      this.loadBrowserPreview(true),
      (async () => {
        if (!messagesCurrent()) return;
        // A newer catalog read owns the list, but an available default can
        // still bootstrap messages while that list refresh is pending.
        const botId = activeBotId ?? (await bots.then((catalog) =>
          this.state.bots[0]?.id ?? catalog?.bots[0]?.id,
        ));
        if (botId) await this.loadMessages(botId, messagesCurrent, true);
      })(),
      (async () => {
        if (!diffCurrent()) return;
        const worktreeId = activeWorktreeId ?? (await worktrees.then((catalog) =>
          this.state.worktrees[0]?.id ?? catalog?.worktrees[0]?.id,
        ));
        if (worktreeId) await this.loadDiff(worktreeId, diffCurrent, true);
      })(),
    ]);
    if (hydrationCurrent() && errorVersion === this.errorMessageVersion && this.state.errorMessage !== null) {
      this.setState({ errorMessage: null });
    }
    return this.state;
  }

  async refreshQuota(): Promise<void> {
    return this.applyLatest(
      this.beginRead('quota'),
      () => this.fetchProjection<Plane1ClientQuotaResponse>('/api/plane1/quota?refresh=1'),
      (data) => this.publishQuota(data),
    );
  }

  async refreshDecisions(): Promise<void> {
    const decisionsCurrent = this.beginRead('decisions');
    const botsCurrent = this.beginRead('bots');
    await Promise.all([
      this.applyLatest(
        decisionsCurrent,
        () => this.fetchProjection<Plane1ClientDecisionsResponse>('/api/plane1/decisions'),
        (data) => this.setState({ decisions: data.decisions }),
      ),
      this.applyLatest(
        botsCurrent,
        () => this.fetchProjection<Plane1ClientBotsResponse>('/api/plane1/bots'),
        (data) => this.publishBotCatalog(data, this.state.engines.length === 0),
      ),
    ]);
  }

  async refreshDiff(worktreeId?: string | null): Promise<void> {
    const targetId = worktreeId ?? this.state.activeWorktreeId;
    if (!targetId || targetId !== this.state.activeWorktreeId) return;
    await this.loadDiff(targetId, this.beginRead('diff'));
  }

  private loadBrowserPreview(required: boolean): Promise<void> {
    const sessionId = this.browserSessionId;
    const reqGen = this.nextPreviewGen(sessionId);
    return this.applyLatest(
      () => reqGen === this.currentPreviewGen(sessionId),
      () => this.fetchProjection<Plane1BrowserPreviewResponse>(
        `/api/plane1/browser-ops/${encodeURIComponent(sessionId)}/preview`, required,
      ),
      (preview) => this.applyBrowserOpsIfLatest(sessionId, reqGen, preview.browserOps),
    );
  }

  async refreshBrowserPreview(): Promise<void> {
    await this.loadBrowserPreview(false);
  }

  // --- CockpitAdapter Implementation ---

  onSelectBot = async (botId: string): Promise<void> => {
    const messagesCurrent = this.beginRead('messages');
    const decisionsCurrent = this.beginRead('decisions');
    if (this.state.activeBotId !== botId) {
      this.botSelectionVersion += 1;
      this.setState({ activeBotId: botId, messages: [], sessions: [], decisions: [], activeSourceScope: null, sourceLinksByMessageId: [], sourceTarget: null });
    }
    await Promise.all([
      this.loadMessages(botId, messagesCurrent),
      this.applyLatest(
        decisionsCurrent,
        () => this.fetchProjection<Plane1ClientDecisionsResponse>('/api/plane1/decisions'),
        (data) => this.setState({ decisions: data.decisions }),
      ),
    ]);
  };

  onSelectWorktree = async (worktreeId: string): Promise<void> => {
    this.worktreeSelectionVersion += 1;
    const diffCurrent = this.beginRead('diff');
    if (this.state.activeWorktreeId !== worktreeId) {
      this.setState({ activeWorktreeId: worktreeId, diffFiles: [], diffAnnotations: [] });
    }
    await this.loadDiff(worktreeId, diffCurrent);
  };

  onCreateWorktreeSession = async (repoId?: string): Promise<void> => {
    const selectionVersion = ++this.worktreeSelectionVersion;
    const selectionCurrent = () => selectionVersion === this.worktreeSelectionVersion;
    const res = await this.fetchJson<{
      ok: boolean;
      worktree?: { id: string };
      message?: string;
    }>('/api/plane1/worktrees', {
      method: 'POST',
      body: { repoId },
    }).catch((error: unknown) => {
      if (selectionCurrent()) throw error;
      return null;
    });
    if (!res) return;
    if (!res.ok) {
      if (selectionCurrent()) {
        this.setState({ errorMessage: res.data.message ?? '创建 Worktree 失败' });
      }
      return;
    }
    await this.applyLatest(
      this.beginRead('worktrees'),
      () => this.fetchProjection<Plane1WorktreesResponse>('/api/plane1/worktrees')
        .catch((error: unknown) => {
          if (selectionCurrent()) throw error;
          return null;
        }),
      (data) => this.setState({ worktrees: data.worktrees }),
    );
    const createdId = res.data.worktree?.id ?? this.state.activeWorktreeId;
    if (createdId && selectionCurrent()) await this.onSelectWorktree(createdId);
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
    this.engineSelectionChanged = true;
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
    if (this.state.ip01?.state === 'readonly_pending_verification') return;
    if (this.sendingBlockedReason) {
      this.setState({ errorMessage: this.sendingBlockedReason });
      return;
    }
    const botId = this.state.activeBotId ?? this.state.bots[0]?.id;
    if (!botId) return;

    const botSelectionVersion = this.botSelectionVersion;
    const isSelectedBot = () => botSelectionVersion === this.botSelectionVersion &&
      botId === (this.state.activeBotId ?? this.state.bots[0]?.id);
    this.beginRead('messages');
    const conversationId = this.state.activeSourceScope?.conversationId;
    let completedConversationId = conversationId;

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
    const ownsStream = () => this.activeStreamAbortController === streamController;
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
          driverId: this.state.ip01 ? this.state.ip01.channels[0] : this.state.engineSelection.engine,
          conversationId,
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
        if (ownsStream() && isSelectedBot()) {
          this.setState({
            isTurnRunning: false,
            activeRunId: null,
            errorMessage: errText,
            messages: this.state.messages.filter((m) => m.id !== streamingMsgId),
          });
        }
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

        if (!ownsStream()) return;
        if (this.state.ip01 && eventName === 'turn_done' && typeof parsed.sessionId === 'string') {
          completedConversationId = parsed.sessionId;
        }
        if (eventName === 'turn_started' && typeof parsed.runId === 'string') {
          this.setState({ activeRunId: parsed.runId });
        } else if (!isSelectedBot()) {
          return;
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
      if (ownsStream() && isSelectedBot() && !(err instanceof DOMException && err.name === 'AbortError')) {
        this.setState({
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (ownsStream()) {
        this.activeStreamAbortController = null;
        this.setState({
          isTurnRunning: false,
          activeRunId: null,
          ...(isSelectedBot() && {
            messages: this.state.messages.map((m) =>
              m.id === streamingMsgId ? { ...m, streaming: false } : m,
            ),
          }),
        });
        await Promise.all([
          isSelectedBot() && (this.state.ip01
            ? this.loadMessages(botId, this.beginRead('messages'), false, completedConversationId)
            : this.onSelectBot(botId)).catch(() => {}),
          this.refreshQuota().catch(() => {}),
        ]);
      }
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
          displayedNotice: payload.displayedNotice,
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

  private async privateIp01Request<T>(route: string, body?: unknown, method?: 'PATCH'): Promise<T> {
    const result = await this.fetchJson<T & { code?: string }>(`/api/plane1/ip01/${route}`,
      body === undefined ? undefined : { method: method ?? 'POST', body });
    if (!result.ok) {
      if (result.status === 401) this.onSessionRevoked('查看权限已失效。');
      if (result.status === 423 && this.state.ip01) {
        this.setState({ ip01: { ...this.state.ip01, state: 'readonly_pending_verification' } });
      }
      throw new Error(result.status === 401 || result.status === 404 ? '查看权限已失效。'
        : result.status === 409 || result.status === 412 ? '状态已变更或待核，请重新读取。' : '操作待核，请重试。');
    }
    return result.data;
  }

  onSelectSession = async (conversationId: string): Promise<void> => {
    const session = this.state.sessions.find(({ id }) => id === conversationId);
    if (!session || !this.state.ip01) return;
    this.botSelectionVersion += 1;
    this.setState({ messages: [], activeSourceScope: null, sourceLinksByMessageId: [], sourceTarget: null });
    await this.loadMessages(session.botId, this.beginRead('messages'), true, conversationId);
  };

  private async reportDecisionCard(key: string, body: { botId: string; runId?: string; title: string; summary: string }) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    const id = `ip01_report_${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    const created = await this.fetchJson<{ card: { version: number } }>('/api/plane1/decisions', {
      method: 'POST', body: { id, ...body },
    });
    if (created.ok) return { id, ...created.data.card };
    if (created.status !== 409) throw new Error('报告决定待核。');
    const current = await this.fetchJson<Plane1ClientDecisionsResponse>('/api/plane1/decisions');
    const card = current.ok ? current.data.decisions.find((item) => item.id === id) : undefined;
    if (!card?.version) throw new Error('报告决定待核。');
    return { id, version: card.version };
  }

  private async submitReportDecision(card: { id: string; version: number },
    action: 'adopt_report' | 'review_report', reportBinding?: unknown) {
    const response = await this.fetchJson<DecisionSubmitResult>(`/api/plane1/decisions/${card.id}/submit`, {
      method: 'POST', body: { action, expectedVersion: card.version, reportBinding },
    });
    const state = action === 'adopt_report' ? 'report_adopted' : 'report_review_authorized';
    if (response.ok && response.data.ok && response.data.state === state && response.data.receipt) return response.data.receipt;
    if (response.status === 409) {
      const original = await this.onLookupDecision(card.id);
      if (original.ok && original.state === state && original.receipt) return original.receipt;
    }
    throw new Error('内部报告同源待核。');
  }

  private async submitFormalWork(
    target: { botId: string; conversationId: string; workItemId: string; expectedRevision: number },
    displayedNotice: string | undefined,
  ): Promise<string> {
    const { authorization } = await this.privateIp01Request<{ authorization: { authorizationId: string } }>(
      'work/authorize', target,
    );
    const operationId = authorization.authorizationId;
    const result = await this.privateIp01Request<{ operationId: string }>('formal',
      { ...target, authorization, operationId, idempotencyKey: operationId, displayedNotice });
    return result.operationId;
  }

  readonly ip01Actions: Ip01CockpitActions = {
    onSaveDraft: async (botId, text) => { await this.privateIp01Request('drafts', { botId, text }); },
    listDrafts: async (botId) => (await this.privateIp01Request<{ drafts: Ip01DraftItem[] }>(
      `drafts?${new URLSearchParams({ botId })}`,
    )).drafts,
    editDraft: async (botId, draft, text) => {
      await this.privateIp01Request(`drafts/${encodeURIComponent(draft.draftId)}`,
        { botId, expectedVersion: draft.version, text }, 'PATCH');
    },
    approveDraft: async (botId, draft) => {
      await this.privateIp01Request(`drafts/${encodeURIComponent(draft.draftId)}/approve`,
        { botId, expectedVersion: draft.version, approved: true });
    },
    openSource: async (source) => {
      const current = this.beginRead('messages');
      const located = await this.privateIp01Request<{ source: Ip01SourcePointer }>('work/locate', source);
      if (!current() || located.source.messageId !== source.messageId ||
          located.source.projectId !== source.projectId || located.source.botId !== source.botId ||
          located.source.conversationId !== source.conversationId) return;
      ++this.botSelectionVersion;
      this.setState({ activeBotId: source.botId, activeSourceScope: null, sourceLinksByMessageId: [], sourceTarget: null, messages: [] });
      await this.loadMessages(source.botId, current, true, source.conversationId,
        { ...located.source, requestId: globalThis.crypto.randomUUID() });
    },
    recordWork: async (source, title, previous) => (await this.privateIp01Request<{ work: Ip01Work }>(
      previous ? 'work/correct' : 'work/assign',
      { ...source, title, workItemId: previous?.workItemId, expectedRevision: previous?.revision },
    )).work,
    submitFormal: (work, displayedNotice) => this.submitFormalWork({
      ...work.currentSource, workItemId: work.workItemId, expectedRevision: work.revision,
    }, displayedNotice),
    submitDraftWork: async (botId, draft, displayedNotice) => {
      if (!draft.workItemId || !draft.conversationId) throw new Error('草稿工作项待核。');
      return this.submitFormalWork({ botId, workItemId: draft.workItemId,
        conversationId: draft.conversationId, expectedRevision: 1 }, displayedNotice);
    },
    listFormal: async () => (await this.privateIp01Request<{ operations: Ip01FormalOperation[] }>('formal')).operations,
    viewFormal: async (operationId) => {
      const { operation } = await this.privateIp01Request<{ operation: Omit<Ip01FormalOperation, 'operationId'> }>(
        `formal/${encodeURIComponent(operationId)}`,
      );
      return { ...operation, operationId };
    },
    lateOutput: async (operationId) => (await this.privateIp01Request<{
      output: Awaited<ReturnType<Ip01CockpitActions['lateOutput']>>;
    }>(`formal/${encodeURIComponent(operationId)}/late-output`)).output,
    listReports: () => this.privateIp01Request('reports'),
    stopFormal: async (operationId) => {
      await this.privateIp01Request(`formal/${encodeURIComponent(operationId)}/stop`, {});
    },
    today: async () => (await this.privateIp01Request<{ reports: Awaited<ReturnType<Ip01CockpitActions['today']>> }>('today')).reports,
    report: async (action) => (await this.privateIp01Request<{ report: Ip01ReportView }>('reports', {
      ...action, ...(action.action === 'disposition' && { operationId: globalThis.crypto.randomUUID() }),
    })).report,
    adoptReport: async ({ botId, seatId: _seatId, ...reportBinding }) => {
      const card = await this.reportDecisionCard(JSON.stringify(['adopt', reportBinding]), {
        botId, title: '采纳内部报告', summary: reportBinding.reportId,
      });
      await this.submitReportDecision(card, 'adopt_report', reportBinding);
    },
    prepareReport: async ({ source, reportId, originalRef, runId, reviewers, previous }) => {
      const version = previous ? previous.version + 1 : 1;
      const card = await this.reportDecisionCard(JSON.stringify(['review', source, reportId, version, originalRef, runId]), {
        botId: source.botId, runId, title: '批准内部审阅', summary: reportId,
      });
      const { origin } = await this.privateIp01Request<{ origin: Omit<Ip01ReportAssignment, 't4DecisionId'> }>('report-origin', {
        ...source, cardId: card.id, reportId, version, originalRef,
      });
      const receipt = await this.submitReportDecision(card, 'review_report');
      const binding = { ...origin, t4DecisionId: receipt.receiptId };
      await this.privateIp01Request('reports', {
        action: previous ? 'revise' : 'create', binding, previous, reviewers,
      });
    },
  };

  onLookupDecision = async (decisionId: string): Promise<DecisionSubmitResult> => {
    const response = await this.fetchJson<DecisionSubmitResult>(
      `/api/plane1/decisions/${encodeURIComponent(decisionId)}`,
    );
    if (response.status === 401) {
      this.onSessionRevoked('查看权限已失效。');
      return { ok: false, httpStatus: 401, code: 'ACCESS_LOST', message: '查看权限已失效。' };
    }
    if (!response.data.ok && response.data.code === 'ACCESS_LOST') {
      this.beginRead('decisions');
      this.setState({ decisions: this.state.decisions.filter(({ id }) => id !== decisionId) });
    }
    return response.data;
  };

  onSessionRevoked = (reason: string): void => {
    this.botSelectionVersion += 1;
    this.beginRead('decisions');
    this.beginRead('messages');
    this.setState({ lastRevocationReason: reason, decisions: [], messages: [], activeSourceScope: null, sourceLinksByMessageId: [], sourceTarget: null, activeBotId: null });
  };

  onSendDiffAnnotations = async (
    annotations: DiffLineAnnotation[],
  ): Promise<void> => {
    const worktreeId = this.state.activeWorktreeId;
    if (!worktreeId || annotations.length === 0) return;

    const selectionVersion = this.worktreeSelectionVersion;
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
    }).catch((error: unknown) => {
      if (selectionVersion === this.worktreeSelectionVersion) throw error;
    });
    if (selectionVersion === this.worktreeSelectionVersion) await this.refreshDiff(worktreeId);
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
