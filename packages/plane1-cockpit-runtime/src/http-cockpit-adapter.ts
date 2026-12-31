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
  IP01_INTERNAL_MODE,
  IP01_INTERNAL_NOTICE,
  PLANE1_DISABLE_DEFAULT_SESSION_HEADER,
  PLANE1_HUMAN_CONFIRM_TOKEN_HEADER,
  type Ip01HealthStatus,
  type Ip01Role,
  type Ip01View,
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

export type Plane1HostAccess =
  | { kind: 'ordinary' }
  | { kind: Ip01Role; actorId?: string | null }
  | { kind: 'readonly'; status: Ip01HealthStatus | null }
  | { kind: 'error'; ip01: boolean; message: string; clearDraft?: boolean };

function ordinaryHealthMode(
  health: Plane1ClientHealthResponse,
  requireRuntimeDetails: boolean,
  legacyDesktopBridge: boolean,
): ExecutionMode | undefined {
  const mode: unknown = health.executionMode;
  if (mode !== 'byos_internal_self_use' && mode !== 'byok' && mode !== 'n1x_vllm') return undefined;

  // The authenticated Desktop bridge can expose the original named-package
  // projection. Its distinct wire shape is never accepted through the Web BFF.
  const legacyPackages = (health as Plane1ClientHealthResponse & { wiredPackages?: unknown }).wiredPackages;
  if (legacyDesktopBridge && health.plane === undefined && health.formalExecutorReady === undefined &&
      health.packagesWired === undefined && Array.isArray(legacyPackages) &&
      legacyPackages.every((item) => typeof item === 'string')) return mode;

  const readiness = health.formalExecutorReady;
  if (health.plane !== 'plane1' || typeof readiness?.byok !== 'boolean' ||
      typeof readiness.n1x_vllm !== 'boolean' || !Array.isArray(health.packagesWired) ||
      !health.packagesWired.every((item) => typeof item === 'string')) return undefined;

  // Desktop's local bridge also accepts the compact health projection. The
  // formal Web BFF always forwards the runtime's complete health response.
  if (requireRuntimeDetails && (
    typeof health.host !== 'string' || !health.host.trim() ||
    !Number.isSafeInteger(health.port) || health.port <= 0 || health.port > 65535 ||
    ![health.policyEpoch, health.controlEpoch, health.activeRunCount, health.uptimeMs].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) ||
    typeof health.serverTime !== 'string' || !Number.isFinite(Date.parse(health.serverTime))
  )) return undefined;

  return mode;
}

function isIp01HealthStatus(value: unknown): value is Ip01HealthStatus {
  if (typeof value !== 'object' || value === null) return false;
  const status = value as Partial<Ip01HealthStatus>;
  return typeof status.deploymentId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(status.deploymentId) &&
    typeof status.bootGeneration === 'number' && Number.isSafeInteger(status.bootGeneration) &&
    Array.isArray(status.channels) && status.channels.length === 1 && status.channels[0] === 'offline-stub' &&
    status.mode === IP01_INTERNAL_MODE && status.notice === IP01_INTERNAL_NOTICE &&
    status.retryInterceptionSupported === false && status.externalCustomerDeliveryBlocked === true &&
    ((status.state === 'ready' && status.bootGeneration > 0 && status.reason === null) ||
      (status.state === 'readonly_pending_verification' && status.bootGeneration >= 0 &&
        typeof status.reason === 'string' && /^[a-z_]+$/.test(status.reason)));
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
  private sessionToken: string;
  private disableDefaultSession: boolean;
  private readonly requestHumanConfirmToken: Plane1HumanConfirmProvider | null;
  private readonly browserSessionId: string;
  private readonly defaultBrowserTargetUrl: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly listeners = new Set<Plane1CockpitStateListener>();
  private readonly draftRevocationListeners = new Set<(epoch: number) => void>();
  private state: Plane1CockpitClientState;
  private ip01Detected = false;
  private ip01WritesBlocked = false;
  private lockedIp01Role: Ip01Role | null = null;
  private accessGeneration = 0;
  private draftRevocationEpoch = 0;
  private lastVerifiedIp01Status: Ip01HealthStatus | null = null;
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
    this.disableDefaultSession = options.sessionToken.length > 0;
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

  getDraftRevocationEpoch(): number {
    return this.draftRevocationEpoch;
  }

  subscribeDraftRevocation(listener: (epoch: number) => void): () => void {
    this.draftRevocationListeners.add(listener);
    return () => {
      this.draftRevocationListeners.delete(listener);
    };
  }

  private recordDraftRevocation(): void {
    this.draftRevocationEpoch += 1;
    const epoch = this.draftRevocationEpoch;
    for (const listener of this.draftRevocationListeners) {
      try {
        listener(epoch);
      } catch {
        // Isolate subscriber failures so unconditional draft revocation never aborts.
      }
    }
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
      ...(this.disableDefaultSession && { [PLANE1_DISABLE_DEFAULT_SESSION_HEADER]: '1' }),
      ...(this.sessionToken && { [PLANE1_SESSION_TOKEN_HEADER]: this.sessionToken }),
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
      const response = await this.fetchRuntime(
        browserOps.screenshotUrl,
        {
          method: 'GET',
          headers: this.buildHeaders(false, { Accept: 'image/png' }),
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

  private async fetchRuntime(path: string, init: RequestInit, probe = false): Promise<Response> {
    const method = init.method ?? 'GET';
    if (this.ip01WritesBlocked && method !== 'GET' && method !== 'HEAD') {
      return Response.json({ ok: false, code: 'IP01_READ_ONLY', ip01: this.state.ip01 }, { status: 423 });
    }
    const generation = this.accessGeneration;
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    // Unconditionally invalidate any saved IP01 reconnect draft on EVERY 401/403 response,
    // even if this request belongs to a superseded generation or probe while reconnect is in flight.
    if (response.status === 401 || response.status === 403) {
      this.recordDraftRevocation();
      if (this.ip01Detected || this.state.ip01) {
        void response.body?.cancel().catch(() => {});
      }
    }
    if (!probe && generation === this.accessGeneration) this.observeIp01Access(response.status);
    return response;
  }

  private async fetchJson<T>(
    pathWithQuery: string,
    init?: {
      readonly method?: 'GET' | 'POST' | 'PATCH';
      readonly body?: unknown;
      readonly extraHeaders?: Record<string, string>;
      readonly signal?: AbortSignal;
      readonly probe?: boolean;
    },
  ): Promise<{ status: number; ok: boolean; data: T }> {
    const method = init?.method ?? 'GET';
    const generation = this.accessGeneration;
    const response = await this.fetchRuntime(pathWithQuery, {
      method,
      headers: this.buildHeaders(method !== 'GET', init?.extraHeaders),
      body: method !== 'GET' ? JSON.stringify(init?.body ?? {}) : undefined,
      credentials: 'same-origin',
      signal: init?.signal,
      cache: 'no-store',
    }, init?.probe);
    // In IP01 mode, fail closed immediately on 401/403 status headers without awaiting a stalled body.
    if ((response.status === 401 || response.status === 403) && (this.ip01Detected || this.state.ip01)) {
      return { status: response.status, ok: false, data: null as T };
    }
    let data: T;
    try {
      data = (await response.json()) as T;
    } catch (error) {
      if (response.status !== 423 && response.status !== 401 && response.status !== 403) throw error;
      data = null as T;
    }
    if (!init?.probe && response.status === 423 && generation === this.accessGeneration && data) {
      this.observeIp01Access(423, data);
    }
    return { status: response.status, ok: response.ok, data };
  }

  private observeIp01Access(code: number, data?: unknown): void {
    if (!this.ip01Detected && !this.state.ip01) return;
    if (code === 401 || code === 403) {
      this.ip01WritesBlocked = true;
      this.recordDraftRevocation();
      this.onSessionRevoked('查看权限已失效。');
    }
    if (code !== 423) return;
    this.ip01WritesBlocked = true;
    this.recordDraftRevocation();
    const status = (data as { ip01?: unknown } | null)?.ip01;
    if (isIp01HealthStatus(status) && status.state === 'readonly_pending_verification') {
      this.setState({ ip01: status });
    } else if (this.state.ip01?.state === 'ready') {
      this.setState({
        ip01: { ...this.state.ip01, state: 'readonly_pending_verification', reason: 'runtime_reported_readonly' },
      });
    }
  }

  async checkAccess({ ip01Expected, reconnect = false, signal, onIp01Detected, sessionToken, lockedRole, legacyDesktopBridge = false }: {
    ip01Expected: boolean;
    reconnect?: boolean;
    signal?: AbortSignal;
    onIp01Detected?: () => void;
    sessionToken?: string | null;
    lockedRole?: Ip01Role | null;
    legacyDesktopBridge?: boolean;
  }): Promise<Plane1HostAccess> {
    const generation = ++this.accessGeneration;
    const isCurrent = () => generation === this.accessGeneration && !signal?.aborted;
    if (sessionToken !== undefined) {
      this.sessionToken = sessionToken?.trim() ?? '';
      this.disableDefaultSession ||= sessionToken !== null;
    }
    const effectiveLockedRole = lockedRole ?? this.lockedIp01Role;
    this.disableDefaultSession ||= effectiveLockedRole === 'reviewer';
    this.ip01Detected ||= ip01Expected;
    this.ip01WritesBlocked ||= this.ip01Detected;
    const suffix = reconnect ? '?reconnect=1' : '';
    const timeout = AbortSignal.timeout(8000);
    const probe = { probe: true, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    const modeVersion = this.executionModeVersion;
    const error = (message: string, clearDraft = false): Plane1HostAccess => {
      if (clearDraft) this.recordDraftRevocation();
      return {
        kind: 'error',
        ip01: this.ip01Detected,
        message,
        ...(clearDraft ? { clearDraft: true } : {}),
      };
    };
    const readonly = (candidate: unknown): Plane1HostAccess => {
      this.recordDraftRevocation();
      this.ip01WritesBlocked = true;
      const status = isIp01HealthStatus(candidate) && candidate.state === 'readonly_pending_verification' ? candidate
        : this.lastVerifiedIp01Status && { ...this.lastVerifiedIp01Status,
          state: 'readonly_pending_verification' as const, reason: 'runtime_reported_readonly' };
      if (status) this.setState({ ip01: status });
      return { kind: 'readonly', status };
    };

    try {
      const health = await this.fetchJson<Plane1ClientHealthResponse>(`/api/plane1/health${suffix}`, probe);
      if (!isCurrent()) return error('核验已取消。');
      this.ip01Detected ||= health.data != null && Object.hasOwn(health.data, 'ip01');
      if (this.ip01Detected) {
        this.ip01WritesBlocked = true;
        onIp01Detected?.();
      }
      if (health.status === 423) {
        this.ip01Detected = true;
        return readonly(health.data?.ip01);
      }
      if (health.status === 401 || health.status === 403) {
        return error(`无法核验本地运行时（HTTP ${health.status}）。`, true);
      }
      if (health.status !== 200 || health.data?.ok !== true) {
        return error(`无法核验本地运行时（HTTP ${health.status}）。`);
      }
      if (!this.ip01Detected) {
        const web = this.baseUrl === '';
        const executionMode = ordinaryHealthMode(health.data, web, !web && legacyDesktopBridge && Boolean(this.sessionToken));
        if (!executionMode) return error('本地运行时健康信息缺失或无效，请重试连接。');
        if (modeVersion === this.executionModeVersion) this.setState({ executionMode });
        return { kind: 'ordinary' };
      }
      const status = health.data.ip01;
      if (health.data.plane !== 'plane1' || !isIp01HealthStatus(status)) return error('本地运行时的内部预览状态待核。');
      if (status.state === 'readonly_pending_verification') return readonly(status);
      this.lastVerifiedIp01Status = status;
      const identity = await this.fetchJson<{
        ok?: boolean;
        role?: Ip01Role;
        canManage?: boolean;
        actorId?: string;
        ip01?: unknown;
      }>(
        `/api/plane1/ip01/handshake${suffix}`, probe,
      );
      if (!isCurrent()) return error('核验已取消。');
      if (identity.status === 423) return readonly(identity.data?.ip01);
      if (identity.status === 401 || identity.status === 403) {
        return error('身份或角色核验失败，请检查本机授权后重试。', true);
      }
      if (!identity.ok || identity.data?.ok !== true) {
        return error('无法核验内部预览身份，请重试连接。');
      }
      const { ip01, role, canManage, actorId: rawActorId } = identity.data;
      if (!isIp01HealthStatus(ip01) || ip01.state !== 'ready' || ip01.deploymentId !== status.deploymentId ||
          ip01.bootGeneration !== status.bootGeneration ||
          !((role === 'owner' && canManage === true) || (role === 'reviewer' && canManage === false))) {
        return error('宿主或角色已变化，请重新核验。', true);
      }
      if (effectiveLockedRole && role !== effectiveLockedRole) return error('会话角色已变化，请核对本机授权。', true);
      const actorId = typeof rawActorId === 'string' && rawActorId.trim().length > 0
        ? rawActorId.trim()
        : null;
      this.lockedIp01Role ??= role;
      this.disableDefaultSession ||= role === 'reviewer';
      this.ip01WritesBlocked = false;
      this.setState({ ip01, executionMode: ip01.mode, lastRevocationReason: null });
      return { kind: role, actorId };
    } catch {
      return error('无法连接本地运行时，请重试连接。');
    }
  }

  /** Wait for the initial status frame before opening the workspace, then follow the same stream. */
  watchIp01Status(signal: AbortSignal, onDisconnect: () => void): Promise<void> {
    const generation = this.accessGeneration;
    const expected = this.state.ip01;
    this.ip01WritesBlocked = true;
    const controller = new AbortController();
    const streamSignal = AbortSignal.any([signal, controller.signal]);
    const timer = setTimeout(() => controller.abort(), 8000);

    return new Promise((resolve, reject) => {
      let initialized = false;
      void (async () => {
        const response = await this.fetchRuntime('/api/plane1/ip01/status-events', {
          headers: this.buildHeaders(false, { Accept: 'text/event-stream' }),
          cache: 'no-store', credentials: 'same-origin', signal: streamSignal,
        });
        if (response.status === 423) {
          void response.json().then((data: unknown) => {
            if (generation === this.accessGeneration && !signal.aborted) this.observeIp01Access(423, data);
          }).catch(() => {});
          resolve();
          return;
        }
        if (response.status === 401 || response.status === 403) {
          throw Object.assign(new Error('查看权限已失效。'), { clearDraft: true });
        }
        if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
          throw new Error('无法连接宿主状态流，请重试连接。');
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) throw new Error('宿主状态流已断开，请重试连接。');
            pending += decoder.decode(value, { stream: true });
            let boundary: number;
            while ((boundary = pending.indexOf('\n\n')) !== -1) {
              const frame = pending.slice(0, boundary);
              pending = pending.slice(boundary + 2);
              if (!frame.startsWith('event: ip01_status\ndata: ')) continue;
              const status: unknown = JSON.parse(frame.slice('event: ip01_status\ndata: '.length));
              if (signal.aborted || generation !== this.accessGeneration) throw new Error('宿主状态核验已取消。');
              if (!isIp01HealthStatus(status) || status.deploymentId !== expected?.deploymentId ||
                  status.bootGeneration !== expected.bootGeneration) throw new Error('宿主状态已变化，请重新核验。');
              clearTimeout(timer);
              if (status.state === 'readonly_pending_verification') {
                this.observeIp01Access(423, { ip01: status });
                resolve();
                return;
              }
              if (!initialized && this.state.ip01?.state === 'ready') this.ip01WritesBlocked = false;
              initialized = true;
              resolve();
            }
          }
        } finally {
          void reader.cancel().catch(() => {});
        }
      })().catch((error: unknown) => {
        if (!initialized) reject(error);
        if (!signal.aborted && generation === this.accessGeneration) {
          this.ip01WritesBlocked = true;
          if (initialized) onDisconnect();
        }
      }).finally(() => clearTimeout(timer));
    });
  }

  async recordIp01View(view: Ip01View): Promise<void> {
    const result = await this.fetchJson<{ ok: boolean }>('/api/plane1/ip01/view', {
      method: 'POST', body: { view }, signal: AbortSignal.timeout(8000),
    });
    if (!result.ok || !result.data?.ok) throw new Error('视图审计待核，请重试连接。');
  }

  private beginRead(region: ReadRegion): () => boolean {
    const version = ++this.readVersions[region];
    return () => this.readVersions[region] === version;
  }

  private async fetchProjection<T>(path: string, required = false): Promise<T | null> {
    const generation = this.accessGeneration;
    const response = await this.fetchJson<T>(path, this.ip01Detected ? { signal: AbortSignal.timeout(8000) } : undefined);
    if (response.ok) return response.data;
    if (required) {
      const error = new Error(`加载 ${path} 失败（HTTP ${response.status}）`);
      if (response.status === 401 || response.status === 403) {
        throw Object.assign(error, { clearDraft: true, revoked: true, accessGeneration: generation });
      }
      throw error;
    }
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
      const revokedCurrent =
        (error as { revoked?: boolean; accessGeneration?: number } | null)?.revoked === true &&
        (error as { accessGeneration?: number } | null)?.accessGeneration === this.accessGeneration;
      if (isCurrent() || revokedCurrent) throw error;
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
  async hydrateAll({ healthChecked = false }: { healthChecked?: boolean } = {}): Promise<Plane1CockpitClientState> {
    const hydrationCurrent = this.beginRead('hydration');
    const botsCurrent = this.beginRead('bots');
    const worktreesCurrent = this.beginRead('worktrees');
    const messagesCurrent = this.beginRead('messages');
    const diffCurrent = this.beginRead('diff');
    const decisionsCurrent = this.beginRead('decisions');
    const quotaCurrent = this.beginRead('quota');
    const { activeBotId, activeWorktreeId, activeSourceScope } = this.state;
    const activeConversationId =
      activeSourceScope && (!activeBotId || activeSourceScope.botId === activeBotId)
        ? activeSourceScope.conversationId
        : undefined;
    const generation = this.accessGeneration;
    const sameAccess = () => generation === this.accessGeneration;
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
      healthChecked ? undefined : this.applyLatest(
        () => hydrationCurrent() && this.executionModeVersion === modeVersion,
        () => this.fetchProjection<Plane1ClientHealthResponse>('/api/plane1/health', true),
        (data) => this.setState({ executionMode: data.executionMode, ip01: data.ip01 }),
      ),
      this.applyLatest(() => botsCurrent() && sameAccess(), () => bots, (data) => this.publishBotCatalog(data, true)),
      this.applyLatest(() => worktreesCurrent() && sameAccess(), () => worktrees, (data) => this.setState({ worktrees: data.worktrees })),
      this.applyLatest(
        () => quotaCurrent() && sameAccess(),
        () => this.fetchProjection<Plane1ClientQuotaResponse>('/api/plane1/quota', true),
        (data) => this.publishQuota(data),
      ),
      this.applyLatest(
        () => decisionsCurrent() && sameAccess(),
        () => this.fetchProjection<Plane1ClientDecisionsResponse>('/api/plane1/decisions', true),
        (data) => this.setState({ decisions: data.decisions }),
      ),
      this.loadBrowserPreview(true),
      (async () => {
        if (!messagesCurrent() || !sameAccess()) return;
        // A newer catalog read owns the list, but an available default can
        // still bootstrap messages while that list refresh is pending.
        const botId = activeBotId ?? (await bots.then((catalog) =>
          this.state.bots[0]?.id ?? catalog?.bots[0]?.id,
        ));
        if (botId && sameAccess()) {
          const conversationId =
            activeConversationId && (!activeSourceScope || activeSourceScope.botId === botId)
              ? activeConversationId
              : undefined;
          try {
            await this.loadMessages(botId, () => messagesCurrent() && sameAccess(), true, conversationId);
          } catch (error) {
            if (conversationId && sameAccess() && error instanceof Error && error.message.includes('HTTP 404')) {
              await this.loadMessages(botId, () => messagesCurrent() && sameAccess(), true);
            } else {
              throw error;
            }
          }
        }
      })(),
      (async () => {
        if (!diffCurrent() || !sameAccess()) return;
        const worktreeId = activeWorktreeId ?? (await worktrees.then((catalog) =>
          this.state.worktrees[0]?.id ?? catalog?.worktrees[0]?.id,
        ));
        if (worktreeId && sameAccess()) await this.loadDiff(worktreeId, () => diffCurrent() && sameAccess(), true);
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
    if (this.ip01WritesBlocked) return;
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

    const accessGeneration = this.accessGeneration;
    const streamController = new AbortController();
    this.activeStreamAbortController = streamController;
    const ownsStream = () => this.activeStreamAbortController === streamController;
    this.setState({
      isTurnRunning: true,
      messages: [...this.state.messages, pendingUserMsg, streamingAssistantMsg],
      errorMessage: null,
    });

    try {
      const response = await this.fetchRuntime('/api/plane1/turns', {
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
          if (accessGeneration === this.accessGeneration) this.observeIp01Access(response.status, errJson);
          if (errJson.message) errText = errJson.message;
        } catch {
          if (accessGeneration === this.accessGeneration) this.observeIp01Access(response.status);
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
    if (!res.ok || !res.data?.ok) {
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
    if (response.ok && response.data?.ok && response.data.state === state && response.data.receipt) return response.data.receipt;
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
    if (response.status === 401 || response.status === 403) {
      this.onSessionRevoked('查看权限已失效。');
      return { ok: false, httpStatus: response.status, code: 'ACCESS_LOST', message: '查看权限已失效。' };
    }
    if (!response.data?.ok && response.data?.code === 'ACCESS_LOST') {
      this.beginRead('decisions');
      this.setState({ decisions: this.state.decisions.filter(({ id }) => id !== decisionId) });
    }
    return response.data;
  };

  onSessionRevoked = (reason: string): void => {
    this.recordDraftRevocation();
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
