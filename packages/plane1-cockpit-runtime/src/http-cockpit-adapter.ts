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
  type AccessAuditResult,
  type AccessPatchResult,
  type AccessViewResult,
  type BotUsageResult,
  type ConfirmBotPreferenceCmd,
  type CopyBotCmd,
  type CopyBotResult,
  type CreateArtifactCmd,
  type CreateAttachmentCmd,
  type CreateAttachmentResult,
  type CreateBookmarkCmd,
  type CreateBookmarkResult,
  type CreateBotCmd,
  type CreateBotPreferenceCmd,
  type CreateBotPreferenceResult,
  type CreateBotPreviewCmd,
  type CreateBotPreviewResult,
  type CreateBotResult,
  type CreateBotTrialInput,
  type CreateBotTrialViewResult,
  type CreateBranchCmd,
  type CreateBranchResult,
  type CreateConversationCmd,
  type CreateConversationResult,
  type CreatePlanTasksCmd,
  type CreatePlanTasksResult,
  type CreateTurnCmd,
  type CreateTurnResult,
  type DecisionReconcileResult,
  type GetArtifactPlanResult,
  type GetArtifactResult,
  type GetAttachmentSelectionResult,
  type GetBotKnowledgeProjectionResult,
  type GetBotOverviewResult,
  type GetBotPreferenceAuditResult,
  type GetBotRoleViewResult,
  type GetBotTemplatesResult,
  type GetBotsResult,
  type GetDecisionSourceResult,
  type GetHomeResult,
  type GetMessageEvidenceResult,
  type GetPlanResult,
  type ModelConfigResult,
  type Wb30ThreadConversationResult,
  type PatchBotAccessCmd,
  type PatchBotKnowledgeCmd,
  type PatchBotKnowledgeResult,
  type PatchBotModelCmd,
  type PatchBotModelResult,
  type PatchBotRoleInput,
  type PatchBotRoleViewResult,
  type PauseBotCmd,
  type PauseBotResult,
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
  type ResumeBotCmd,
  type ResumeBotResult,
  type RevokeBotPreferenceCmd,
  type SetDecisionDeferralCmd,
  type SetDecisionDeferralResult,
  type SetTaskCompletionCmd,
  type SetTaskCompletionResult,
  type StageContextCmd,
  type StageContextResult,
  type StopRunCmd,
  type StopRunResult,
  type UpdateBotPreferenceStateResult,
  type Wb30AttachmentRange,
  type Wb30ClientErrorCode,
  type Wb30ClientResponse,
  type Wb30OperationRecord,
  type Wb30Receipt,
  type Wb30Space,
  type Wb30ThreadRunResult,
  type Wb30WireResponse,
  type WorkspaceIndex,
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
      if (!this.listeners.size) this.quotaTask?.abort();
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
    this.quotaTask?.abort();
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
        if (modeVersion === this.executionModeVersion) this.setState({ executionMode, wb30LiveByosEnabled: health.data.wb30LiveByosEnabled });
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

  private quotaTask?: AbortController;

  async probeQuota(signal: AbortSignal) {
    return this.fetchQuota(signal, false);
  }

  private async fetchQuota(signal: AbortSignal, manual: boolean) {
    signal.throwIfAborted();
    let cancel!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    try {
      const path = '/api/plane1/quota' + (manual ? '?refresh=1' : '');
      const { ok, data, status } = await Promise.race([this.fetchJson<Plane1ClientQuotaResponse>(path, { signal }), aborted]);
      const meta = data?.quotaRefresh;
      if (!ok || data?.ok !== true || !Array.isArray(data.buckets) || !data.singleActiveOwnership ||
        (meta && (typeof meta.refreshing !== 'boolean' || typeof meta.stale !== 'boolean' ||
          !meta.collectorErrors || typeof meta.collectorErrors !== 'object' || Array.isArray(meta.collectorErrors))) ||
        (data.snapshot && !Array.isArray(data.snapshot.buckets))) {
        throw Object.assign(new Error('配额读取失败 HTTP ' + status), { httpStatus: status, revoked: status === 401 || status === 403 });
      }
      return data;
    } finally { signal.removeEventListener('abort', cancel); }
  }

  private async readQuota(task: AbortController, manual: boolean, parent?: AbortSignal) {
    this.quotaTask?.abort();
    this.quotaTask = task;
    const current = this.beginRead('quota');
    const signal = parent ? AbortSignal.any([parent, task.signal]) : task.signal;
    if (signal.aborted) return;
    let delay: ReturnType<typeof setTimeout>;
    let remaining = 12;
    const failureNotice = '配额读取失败，请重试。';
    const failed = () => {
      const old = this.state.quotaRefresh;
      this.setState({
        errorMessage: failureNotice,
        quotaRefresh: old && { ...old, state: 'degraded', refreshing: false, stale: true },
      });
    };
    const expire = () => {
      if (current()) failed();
      task.abort(new DOMException('配额读取超时', 'TimeoutError'));
    };
    let deadline = setTimeout(expire, manual ? 5000 : 15000);
    signal.addEventListener('abort', () => {
      clearTimeout(deadline);
      clearTimeout(delay);
    }, { once: true });
    const read = async (first: boolean) => {
      try {
        const data = await this.fetchQuota(signal, first && manual);
        if (!current() || signal.aborted) return;
        const { buckets, singleActiveOwnership, quotaRefresh, snapshot } = data;
        const measuredQuota = snapshot?.buckets
          .filter(b => Number.isFinite(b.usedPercent))
          .map(b => b.sourceCli + '/' + b.providerFamily);
        this.setState({
          quotas: buckets, singleActiveOwnership, quotaRefresh, measuredQuota,
          ...(this.state.errorMessage === failureNotice && { errorMessage: null }),
        });
        if (signal.aborted || this.ip01Detected || this.state.ip01 || quotaRefresh?.refreshing !== true) return task.abort();
        if (!remaining--) return expire();
        if (first) {
          clearTimeout(deadline);
          deadline = setTimeout(expire, 15000);
        }
        delay = setTimeout(() => void read(false), 1000);
      } catch (error) {
        if (signal.aborted && signal.reason?.name !== 'TimeoutError') return;
        if (!signal.aborted && current()) failed();
        task.abort();
        if (first && !(manual && error instanceof Error && 'httpStatus' in error)) throw error;
      }
    };
    return read(true);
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
  async hydrateAll({ healthChecked = false, signal }: { healthChecked?: boolean; signal?: AbortSignal } = {}): Promise<Plane1CockpitClientState> {
    const hydrationCurrent = this.beginRead('hydration');
    const botsCurrent = this.beginRead('bots');
    const worktreesCurrent = this.beginRead('worktrees');
    const messagesCurrent = this.beginRead('messages');
    const diffCurrent = this.beginRead('diff');
    const decisionsCurrent = this.beginRead('decisions');
    const quota = new AbortController();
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
        (data) => this.setState({ executionMode: data.executionMode, ip01: data.ip01, wb30LiveByosEnabled: data.wb30LiveByosEnabled }),
      ),
      this.applyLatest(() => botsCurrent() && sameAccess(), () => bots, (data) => this.publishBotCatalog(data, true)),
      this.applyLatest(() => worktreesCurrent() && sameAccess(), () => worktrees, (data) => this.setState({ worktrees: data.worktrees })),
      this.readQuota(quota, false, signal),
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
    ]).catch(error => {
      quota.abort();
      throw error;
    });
    if (hydrationCurrent() && errorVersion === this.errorMessageVersion && this.state.errorMessage !== null) {
      this.setState({ errorMessage: null });
    }
    return this.state;
  }

  // Cold opening Today must never hydrate the first bot's private chat.
  async hydrateWorkspace(): Promise<void> {
    const access = this.accessGeneration;
    const botsCurrent = this.beginRead('bots');
    const decisionsCurrent = this.beginRead('decisions');
    const [bots, cards] = await Promise.all([
      this.fetchProjection<Plane1ClientBotsResponse>('/api/plane1/bots', true),
      this.fetchProjection<Plane1ClientDecisionsResponse>('/api/plane1/decisions', true),
    ]);
    if (!bots || !cards || access !== this.accessGeneration) throw new Error('项目访问状态已变更');
    if (botsCurrent()) this.publishBotCatalog(bots, true);
    if (decisionsCurrent()) this.setState({ decisions: cards.decisions });
  }

  async workspaceIndex(): Promise<WorkspaceIndex> {
    return this.privateIp01Request<WorkspaceIndex>('workspace');
  }

  async searchWorkspace(query: string): Promise<Array<Pick<CockpitMessage, 'id' | 'content' | 'timestamp'> & { botId: string; conversationId: string }>> {
    type Hit = Pick<CockpitMessage, 'id' | 'content' | 'timestamp'> & { botId: string; conversationId: string };
    return (await this.privateIp01Request<{ hits: Hit[] }>('workspace/search', { query })).hits;
  }

  // Reading history must not select a conversation or change the composer recipient.
  async readThread(botId: string, conversationId?: string): Promise<Plane1MessagesResponse> {
    const query = new URLSearchParams({ botId });
    if (conversationId) query.set('conversationId', conversationId);
    const data = await this.fetchProjection<Plane1MessagesResponse>('/api/plane1/messages?' + query, true);
    if (!data || data.botId !== botId || (conversationId && data.sourceScope?.conversationId !== conversationId)) {
      throw new Error('无法读取指定会话');
    }
    return data;
  }

  async selectThread(botId: string, conversationId?: string): Promise<void> {
    const current = this.beginRead('messages');
    const access = this.accessGeneration;
    const data = await this.readThread(botId, conversationId);
    if (!current() || access !== this.accessGeneration) throw new Error('会话已切换');
    ++this.botSelectionVersion;
    this.setState({
      activeBotId: botId, messages: data.messages, sessions: data.sessions,
      activeSourceScope: data.sourceScope, sourceLinksByMessageId: data.sourceLinksByMessageId, sourceTarget: null,
    });
  }

  async refreshQuota(): Promise<void> {
    return this.readQuota(new AbortController(), true);
  }

  async watchWb30Run(runId: string, signal: AbortSignal, onText: (text: string) => void) {
    signal.throwIfAborted();
    const generation = this.accessGeneration;
    const response = await this.fetchRuntime('/api/plane1/wb30/runs/' + encodeURIComponent(runId) + '/events', {
      method: 'GET', headers: this.buildHeaders(false, { Accept: 'text/event-stream' }), signal, credentials: 'same-origin',
    });
    const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.ok || mime !== 'text/event-stream' || !response.body) {
      const body = !response.ok && response.status !== 401 && mime === 'application/json'
        ? await response.json().catch(() => null) : null;
      const revoked = [body?.code, body?.error?.code].some(code => code === 'ACTOR_REVOKED' || code === 'ACCESS_LOST');
      if ((response.status === 401 || revoked) && !this.state.lastRevocationReason && generation === this.accessGeneration) {
        this.onSessionRevoked('查看权限已失效。');
      }
      void response.body?.cancel().catch(() => {});
      throw Error('运行流不可用');
    }
    const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
    const cancel = () => void reader.cancel().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    let pending = '', text = '';
    try {
      while (!signal.aborted && generation === this.accessGeneration) {
        const { value, done } = await reader.read();
        if (done || signal.aborted || generation !== this.accessGeneration) break;
        const frames = (pending + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
        pending = frames.pop()!;
        for (const frame of frames) {
          signal.throwIfAborted();
          const match = /^event: (\w+)\r?\ndata: (.+)$/.exec(frame);
          if (!match) throw Error('运行流格式错误');
          const event: Record<string, unknown> = JSON.parse(match[2]!);
          const { type, state, accumulatedText, delta } = event;
          if (event.runId !== runId || type !== match[1]) throw Error('运行流身份不符');
          if (type === 'run_state' && typeof state === 'string' && typeof accumulatedText === 'string') text = accumulatedText;
          else if (type === 'text_delta' && typeof delta === 'string') text += delta;
          else if (type === 'reasoning_delta' && typeof delta === 'string') continue;
          else if (type === 'usage' && event.usage && typeof event.usage === 'object') continue;
          else if ((type === 'run_completed' && state === 'completed') || (type === 'run_stopped' && state === 'stopped') ||
            (type === 'run_failed' && (state === 'failed' || state === 'stop_failed'))) return state;
          else throw Error('运行流字段错误');
          onText(text);
        }
      }
      throw Error('运行流中断');
    } finally {
      signal.removeEventListener('abort', cancel);
      cancel();
      reader.releaseLock();
    }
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
    payload: DecisionSubmitPayload & { readonly operationId?: string },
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
          ...(payload.operationId ? { operationId: payload.operationId } : {}),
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

  private async wb30Request<T>(
    relativePath: string,
    init?: {
      readonly method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    },
  ): Promise<Wb30ClientResponse<T>> {
    const method = init?.method ?? 'GET';
    const normalizedPath = relativePath.startsWith('/') ? relativePath : `/${relativePath}`;
    const fullPath = `/api/plane1/ip01/wb30${normalizedPath}`;
    const isIndependentStop = method === 'POST' && /^\/runs\/[^/]+\/stop$/.test(normalizedPath.split('?')[0] ?? '');

    if (this.ip01WritesBlocked && method !== 'GET' && !isIndependentStop) {
      return {
        ok: false,
        status: 423,
        code: 'LOCKED_PENDING_REVIEW',
        message: '宿主待核，已暂停新增操作。',
        retryable: false,
        error: {
          code: 'LOCKED_PENDING_REVIEW',
          httpStatus: 423,
          message: '宿主待核，已暂停新增操作。',
          retryable: false,
        },
      };
    }

    const generation = this.accessGeneration;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${fullPath}`, {
        method,
        headers: this.buildHeaders(method !== 'GET'),
        body: method !== 'GET' ? JSON.stringify(init?.body ?? {}) : undefined,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: init?.signal,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '网络请求失败，无法核实服务端结果。';
      return {
        ok: false,
        status: 0,
        code: 'NETWORK_ERROR',
        message,
        retryable: true,
        error: {
          code: 'NETWORK_ERROR',
          httpStatus: 0,
          message,
          retryable: true,
        },
      };
    }

    let parsed: Wb30WireResponse<T> | Record<string, unknown> | null = null;
    try {
      parsed = (await response.json()) as Wb30WireResponse<T> | Record<string, unknown>;
    } catch {
      parsed = null;
    }

    const parsedCode =
      parsed && typeof parsed === 'object' && typeof (parsed as { code?: unknown }).code === 'string'
        ? ((parsed as { code: string }).code as Wb30ClientErrorCode | 'ACCESS_LOST' | 'IP01_READ_ONLY')
        : undefined;

    if (response.status === 401 || parsedCode === 'ACTOR_REVOKED' || parsedCode === 'ACCESS_LOST') {
      this.recordDraftRevocation();
      if (generation === this.accessGeneration) {
        this.observeIp01Access(response.status);
      }
    } else if (response.status === 423) {
      this.recordDraftRevocation();
      if (generation === this.accessGeneration) {
        this.observeIp01Access(423, parsed);
      }
    }

    if (response.ok && parsed && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === true && 'data' in parsed) {
      const wire = parsed as Extract<Wb30WireResponse<T>, { ok: true }>;
      return {
        ok: true,
        status: response.status,
        code: 'OK',
        ...(wire.replayed !== undefined ? { replayed: wire.replayed } : {}),
        data: wire.data,
      };
    }

    const fallbackCode: Wb30ClientErrorCode =
      response.status === 401
        ? 'UNAUTHENTICATED'
        : response.status === 403
          ? 'FORBIDDEN'
          : response.status === 404
            ? 'NOT_FOUND'
            : response.status === 409
              ? 'REVISION_CONFLICT'
              : response.status === 422
                ? 'CAPABILITY_UNSUPPORTED'
                : response.status === 423
                  ? 'LOCKED_PENDING_REVIEW'
                  : response.status === 400
                    ? 'VALIDATION_ERROR'
                    : 'HTTP_ERROR';

    const wireError =
      parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : null;
    const code = (
      typeof wireError?.code === 'string'
        ? wireError.code
        : typeof parsedCode === 'string' && parsedCode !== 'ACCESS_LOST' && parsedCode !== 'IP01_READ_ONLY'
          ? parsedCode
          : fallbackCode
    ) as Wb30ClientErrorCode;
    const message =
      typeof wireError?.message === 'string'
        ? wireError.message
        : parsed && typeof parsed === 'object' && typeof (parsed as { message?: unknown }).message === 'string'
          ? (parsed as { message: string }).message
          : `WB30 request failed (HTTP ${response.status})`;
    const retryable =
      typeof wireError?.retryable === 'boolean'
        ? wireError.retryable
        : parsed && typeof parsed === 'object' && typeof (parsed as { retryable?: unknown }).retryable === 'boolean'
          ? (parsed as { retryable: boolean }).retryable
          : false;

    return {
      ok: false,
      status: response.status,
      code,
      message,
      retryable,
      error: {
        code,
        httpStatus: response.status,
        message,
        retryable,
        ...(wireError?.details && typeof wireError.details === 'object'
          ? { details: wireError.details as Readonly<Record<string, unknown>> }
          : {}),
        ...(typeof wireError?.currentRevision === 'string' || wireError?.currentRevision === null
          ? { currentRevision: wireError.currentRevision as string | null }
          : {}),
        ...(typeof wireError?.operationId === 'string'
          ? { operationId: wireError.operationId }
          : {}),
      },
    };
  }

  /**
   * Typed WB30 Wave A1-A4 client preserving exact HTTP statuses and distinct error codes
   * (`409` variants are NEVER collapsed into one generic error).
   */
  readonly wb30 = {
    // Core
    getOperation: (operationId: string): Promise<Wb30ClientResponse<Wb30OperationRecord>> =>
      this.wb30Request<Wb30OperationRecord>(`/operations/${encodeURIComponent(operationId)}`),

    // Wave A1 · THREAD
    createConversation: (cmd: CreateConversationCmd): Promise<Wb30ClientResponse<CreateConversationResult>> =>
      this.wb30Request<CreateConversationResult>('/conversations', { method: 'POST', body: cmd }),

    createTurn: (
      conversationId: string,
      cmd: CreateTurnCmd,
    ): Promise<Wb30ClientResponse<CreateTurnResult>> =>
      this.wb30Request<CreateTurnResult>(
        `/conversations/${encodeURIComponent(conversationId)}/turns`,
        { method: 'POST', body: cmd },
      ),

    getConversation: (
      conversationId: string,
      query?: Readonly<{ spaceKind?: 'personal' | 'project'; projectId?: string; botId?: string }>,
    ): Promise<Wb30ClientResponse<Wb30ThreadConversationResult>> => {
      const params = new URLSearchParams();
      if (query?.spaceKind) params.set('spaceKind', query.spaceKind);
      if (query?.projectId) params.set('projectId', query.projectId);
      if (query?.botId) params.set('botId', query.botId);
      const qs = params.toString();
      return this.wb30Request<Wb30ThreadConversationResult>(
        `/conversations/${encodeURIComponent(conversationId)}${qs ? `?${qs}` : ''}`,
      );
    },

    createBranch: (
      conversationId: string,
      cmd: CreateBranchCmd,
    ): Promise<Wb30ClientResponse<CreateBranchResult>> =>
      this.wb30Request<CreateBranchResult>(
        `/conversations/${encodeURIComponent(conversationId)}/branches`,
        { method: 'POST', body: cmd },
      ),

    getRun: (runId: string): Promise<Wb30ClientResponse<Wb30ThreadRunResult>> =>
      this.wb30Request<Wb30ThreadRunResult>(`/runs/${encodeURIComponent(runId)}`),

    stopRun: (runId: string, cmd: StopRunCmd): Promise<Wb30ClientResponse<StopRunResult>> =>
      this.wb30Request<StopRunResult>(`/runs/${encodeURIComponent(runId)}/stop`, {
        method: 'POST',
        body: cmd,
      }),

    // Wave A2 · HOME
    getHome: (
      query?: Readonly<{ day?: string; tz?: string }>,
    ): Promise<Wb30ClientResponse<GetHomeResult>> => {
      const params = new URLSearchParams();
      if (query?.day) params.set('day', query.day);
      if (query?.tz) params.set('tz', query.tz);
      const qs = params.toString();
      return this.wb30Request<GetHomeResult>(`/home${qs ? `?${qs}` : ''}`);
    },

    setTaskCompletion: (
      taskId: string,
      cmd: SetTaskCompletionCmd,
    ): Promise<Wb30ClientResponse<SetTaskCompletionResult>> =>
      this.wb30Request<SetTaskCompletionResult>(
        `/tasks/${encodeURIComponent(taskId)}/completion`,
        { method: 'POST', body: cmd },
      ),

    getDecisionSource: (decisionId: string): Promise<Wb30ClientResponse<GetDecisionSourceResult>> =>
      this.wb30Request<GetDecisionSourceResult>(
        `/decisions/${encodeURIComponent(decisionId)}/source`,
      ),

    setDecisionDeferral: (
      decisionId: string,
      cmd: SetDecisionDeferralCmd,
    ): Promise<Wb30ClientResponse<SetDecisionDeferralResult>> =>
      this.wb30Request<SetDecisionDeferralResult>(
        `/decisions/${encodeURIComponent(decisionId)}/deferral`,
        { method: 'POST', body: cmd },
      ),

    reconcileDecisionOperation: (
      decisionId: string,
      operationId: string,
      query: Readonly<{ expectedVersion: number; selectedOptionIds: readonly string[] }>,
    ): Promise<Wb30ClientResponse<DecisionReconcileResult>> => {
      const params = new URLSearchParams({
        expectedVersion: String(query.expectedVersion),
        selectedOptionIds: query.selectedOptionIds.join(','),
      });
      return this.wb30Request<DecisionReconcileResult>(
        `/decisions/${encodeURIComponent(decisionId)}/operations/${encodeURIComponent(operationId)}?${params.toString()}`,
      );
    },

    // Wave A3 · EVIDENCE
    createAttachment: (
      cmd: CreateAttachmentCmd,
    ): Promise<Wb30ClientResponse<CreateAttachmentResult>> =>
      this.wb30Request<CreateAttachmentResult>('/attachments', { method: 'POST', body: cmd }),

    getMessageEvidence: (
      messageId: string,
      query: Readonly<{
        space: Wb30Space;
        botId: string;
        conversationId: string;
        revision?: string;
        sourceLinkKey?: string | null;
      }>,
    ): Promise<Wb30ClientResponse<GetMessageEvidenceResult>> => {
      const params = new URLSearchParams({
        spaceKind: query.space.kind,
        botId: query.botId,
        conversationId: query.conversationId,
      });
      if (query.space.kind === 'project') params.set('projectId', query.space.projectId);
      if (query.revision) params.set('revision', query.revision);
      if (query.sourceLinkKey) params.set('sourceLinkKey', query.sourceLinkKey);
      return this.wb30Request<GetMessageEvidenceResult>(
        `/messages/${encodeURIComponent(messageId)}/evidence?${params.toString()}`,
      );
    },

    getAttachmentSelection: (
      attachmentId: string,
      query: Readonly<{
        fileRevision: string;
        sheet: string;
        range: Wb30AttachmentRange;
        space?: Wb30Space;
      }>,
    ): Promise<Wb30ClientResponse<GetAttachmentSelectionResult>> => {
      const params = new URLSearchParams({
        fileRevision: query.fileRevision,
        sheet: query.sheet,
      });
      if (query.range.kind === 'rows') {
        params.set('rangeKind', 'rows');
        params.set('from', String(query.range.from));
        params.set('to', String(query.range.to));
      } else {
        params.set('rangeKind', 'cells');
        params.set('a1', query.range.a1);
      }
      if (query.space) {
        params.set('spaceKind', query.space.kind);
        if (query.space.kind === 'project') params.set('projectId', query.space.projectId);
      }
      return this.wb30Request<GetAttachmentSelectionResult>(
        `/attachments/${encodeURIComponent(attachmentId)}/selection?${params.toString()}`,
      );
    },

    stageContext: (cmd: StageContextCmd): Promise<Wb30ClientResponse<StageContextResult>> =>
      this.wb30Request<StageContextResult>('/contexts', { method: 'POST', body: cmd }),

    createBookmark: (cmd: CreateBookmarkCmd): Promise<Wb30ClientResponse<CreateBookmarkResult>> =>
      this.wb30Request<CreateBookmarkResult>('/bookmarks', { method: 'POST', body: cmd }),

    listBookmarks: (): Promise<
      Wb30ClientResponse<Readonly<{ items: readonly unknown[]; validMessageIds: readonly string[] }>>
    > =>
      this.wb30Request<Readonly<{ items: readonly unknown[]; validMessageIds: readonly string[] }>>(
        '/bookmarks',
      ),

    getBookmark: (bookmarkId: string): Promise<Wb30ClientResponse<unknown>> =>
      this.wb30Request<unknown>(`/bookmarks/${encodeURIComponent(bookmarkId)}`),

    createArtifact: (
      cmd: CreateArtifactCmd,
    ): Promise<Wb30ClientResponse<Readonly<GetArtifactResult & { receipt: Wb30Receipt }>>> =>
      this.wb30Request<Readonly<GetArtifactResult & { receipt: Wb30Receipt }>>('/artifacts', {
        method: 'POST',
        body: cmd,
      }),

    getArtifact: (
      artifactId: string,
      revision?: string,
    ): Promise<Wb30ClientResponse<GetArtifactResult>> => {
      const qs = revision ? `?revision=${encodeURIComponent(revision)}` : '';
      return this.wb30Request<GetArtifactResult>(
        `/artifacts/${encodeURIComponent(artifactId)}${qs}`,
      );
    },

    getArtifactPlan: (
      artifactId: string,
      revision?: string,
    ): Promise<Wb30ClientResponse<GetArtifactPlanResult>> => {
      const qs = revision ? `?revision=${encodeURIComponent(revision)}` : '';
      return this.wb30Request<GetArtifactPlanResult>(
        `/artifacts/${encodeURIComponent(artifactId)}/plan${qs}`,
      );
    },

    createPlanTasks: (
      planId: string,
      cmd: CreatePlanTasksCmd,
    ): Promise<Wb30ClientResponse<CreatePlanTasksResult>> =>
      this.wb30Request<CreatePlanTasksResult>(
        `/plans/${encodeURIComponent(planId)}/tasks`,
        { method: 'POST', body: cmd },
      ),

    getPlan: (planId: string): Promise<Wb30ClientResponse<GetPlanResult>> =>
      this.wb30Request<GetPlanResult>(`/plans/${encodeURIComponent(planId)}`),

    // Wave A4 · DIRECTORY
    listBots: (
      query: Readonly<{ space: Wb30Space; query?: string }>,
    ): Promise<Wb30ClientResponse<GetBotsResult>> => {
      const params = new URLSearchParams({ space: query.space.kind });
      if (query.space.kind === 'project') params.set('projectId', query.space.projectId);
      if (query.query) params.set('query', query.query);
      return this.wb30Request<GetBotsResult>(`/bots?${params.toString()}`);
    },

    listBotTemplates: (query?: string): Promise<Wb30ClientResponse<GetBotTemplatesResult>> => {
      const qs = query ? `?query=${encodeURIComponent(query)}` : '';
      return this.wb30Request<GetBotTemplatesResult>(`/bot-templates${qs}`);
    },

    getBotOverview: (
      botId: string,
      space?: Wb30Space,
    ): Promise<Wb30ClientResponse<GetBotOverviewResult>> => {
      const params = new URLSearchParams();
      if (space) {
        params.set('space', space.kind);
        if (space.kind === 'project') params.set('projectId', space.projectId);
      }
      const qs = params.toString();
      return this.wb30Request<GetBotOverviewResult>(
        `/bots/${encodeURIComponent(botId)}/overview${qs ? `?${qs}` : ''}`,
      );
    },

    createBotPreview: (
      cmd: CreateBotPreviewCmd,
      signal?: AbortSignal,
    ): Promise<Wb30ClientResponse<CreateBotPreviewResult>> =>
      this.wb30Request<CreateBotPreviewResult>('/bot-previews', {
        method: 'POST',
        body: cmd,
        signal,
      }),

    createBot: (cmd: CreateBotCmd): Promise<Wb30ClientResponse<CreateBotResult>> =>
      this.wb30Request<CreateBotResult>('/bots', { method: 'POST', body: cmd }),

    pauseBot: (botId: string, cmd: PauseBotCmd): Promise<Wb30ClientResponse<PauseBotResult>> =>
      this.wb30Request<PauseBotResult>(`/bots/${encodeURIComponent(botId)}/pause`, {
        method: 'POST',
        body: cmd,
      }),

    resumeBot: (botId: string, cmd: ResumeBotCmd): Promise<Wb30ClientResponse<ResumeBotResult>> =>
      this.wb30Request<ResumeBotResult>(`/bots/${encodeURIComponent(botId)}/resume`, {
        method: 'POST',
        body: cmd,
      }),

    copyBot: (botId: string, cmd: CopyBotCmd): Promise<Wb30ClientResponse<CopyBotResult>> =>
      this.wb30Request<CopyBotResult>(`/bots/${encodeURIComponent(botId)}/copy`, {
        method: 'POST',
        body: cmd,
      }),

    // Wave B1 · ROLE (B09)
    getBotRole: (
      botId: string,
      space?: Wb30Space,
    ): Promise<Wb30ClientResponse<GetBotRoleViewResult>> => {
      const params = new URLSearchParams();
      if (space) {
        params.set('space', space.kind);
        if (space.kind === 'project') params.set('projectId', space.projectId);
      }
      const qs = params.toString();
      return this.wb30Request<GetBotRoleViewResult>(
        `/bots/${encodeURIComponent(botId)}/role${qs ? `?${qs}` : ''}`,
      );
    },

    patchBotRole: (
      botId: string,
      cmd: PatchBotRoleInput,
    ): Promise<Wb30ClientResponse<PatchBotRoleViewResult>> =>
      this.wb30Request<PatchBotRoleViewResult>(
        `/bots/${encodeURIComponent(botId)}/role`,
        { method: 'PATCH', body: cmd },
      ),

    createBotTrial: (
      botId: string,
      cmd: CreateBotTrialInput,
      signal?: AbortSignal,
    ): Promise<Wb30ClientResponse<CreateBotTrialViewResult>> =>
      this.wb30Request<CreateBotTrialViewResult>(
        `/bots/${encodeURIComponent(botId)}/trials`,
        { method: 'POST', body: cmd, signal },
      ),

    // Wave B2 · ACCESS (B10)
    getBotAccess: (
      botId: string,
      space?: Wb30Space,
    ): Promise<Wb30ClientResponse<AccessViewResult>> => {
      const params = new URLSearchParams();
      if (space) {
        params.set('space', space.kind);
        if (space.kind === 'project') params.set('projectId', space.projectId);
      }
      const qs = params.toString();
      return this.wb30Request<AccessViewResult>(
        `/bots/${encodeURIComponent(botId)}/access${qs ? `?${qs}` : ''}`,
      );
    },

    patchBotAccess: (
      botId: string,
      cmd: PatchBotAccessCmd,
    ): Promise<Wb30ClientResponse<AccessPatchResult>> =>
      this.wb30Request<AccessPatchResult>(
        `/bots/${encodeURIComponent(botId)}/access`,
        { method: 'PATCH', body: cmd },
      ),

    getBotAccessAudit: (
      botId: string,
      space?: Wb30Space,
    ): Promise<Wb30ClientResponse<AccessAuditResult>> => {
      const params = new URLSearchParams();
      if (space) {
        params.set('space', space.kind);
        if (space.kind === 'project') params.set('projectId', space.projectId);
      }
      const qs = params.toString();
      return this.wb30Request<AccessAuditResult>(
        `/bots/${encodeURIComponent(botId)}/access/audit${qs ? `?${qs}` : ''}`,
      );
    },

    // Wave B3 · MODEL (B11)
    getBotModel: (
      botId: string,
      space?: Wb30Space,
      signal?: AbortSignal,
    ): Promise<Wb30ClientResponse<ModelConfigResult>> => {
      const params = new URLSearchParams();
      if (space) {
        params.set('space', space.kind);
        if (space.kind === 'project') params.set('projectId', space.projectId);
      }
      const qs = params.toString();
      return this.wb30Request<ModelConfigResult>(
        `/bots/${encodeURIComponent(botId)}/model${qs ? `?${qs}` : ''}`, { signal },
      );
    },

    patchBotModel: (
      botId: string,
      cmd: PatchBotModelCmd,
    ): Promise<Wb30ClientResponse<PatchBotModelResult>> =>
      this.wb30Request<PatchBotModelResult>(
        `/bots/${encodeURIComponent(botId)}/model`,
        { method: 'PATCH', body: cmd },
      ),

    getBotUsage: (
      botId: string,
      query: Readonly<{ from: string; to: string; space?: Wb30Space }>,
    ): Promise<Wb30ClientResponse<BotUsageResult>> => {
      const params = new URLSearchParams({
        from: query.from,
        to: query.to,
      });
      if (query.space) {
        params.set('space', query.space.kind);
        if (query.space.kind === 'project') {
          params.set('projectId', query.space.projectId);
        }
      }
      return this.wb30Request<BotUsageResult>(
        `/bots/${encodeURIComponent(botId)}/usage?${params.toString()}`,
      );
    },

    // Wave B4 · KNOWLEDGE (B12)
    getBotKnowledge: (
      botId: string,
      space?: Wb30Space,
    ): Promise<Wb30ClientResponse<GetBotKnowledgeProjectionResult>> => {
      const params = new URLSearchParams();
      if (space) {
        params.set('space', space.kind);
        if (space.kind === 'project') params.set('projectId', space.projectId);
      }
      const qs = params.toString();
      return this.wb30Request<GetBotKnowledgeProjectionResult>(
        `/bots/${encodeURIComponent(botId)}/knowledge${qs ? `?${qs}` : ''}`,
      );
    },

    getBotKnowledgeAudit: (
      botId: string,
      query?: Readonly<{ space?: Wb30Space; preferenceId?: string }>,
    ): Promise<Wb30ClientResponse<GetBotPreferenceAuditResult>> => {
      const params = new URLSearchParams();
      if (query?.space) {
        params.set('space', query.space.kind);
        if (query.space.kind === 'project') {
          params.set('projectId', query.space.projectId);
        }
      }
      if (query?.preferenceId) {
        params.set('preferenceId', query.preferenceId);
      }
      const qs = params.toString();
      return this.wb30Request<GetBotPreferenceAuditResult>(
        `/bots/${encodeURIComponent(botId)}/knowledge/audit${qs ? `?${qs}` : ''}`,
      );
    },

    patchBotKnowledge: (
      botId: string,
      cmd: PatchBotKnowledgeCmd,
    ): Promise<Wb30ClientResponse<PatchBotKnowledgeResult>> =>
      this.wb30Request<PatchBotKnowledgeResult>(
        `/bots/${encodeURIComponent(botId)}/knowledge`,
        { method: 'PATCH', body: cmd },
      ),

    createBotPreference: (
      botId: string,
      cmd: CreateBotPreferenceCmd,
    ): Promise<Wb30ClientResponse<CreateBotPreferenceResult>> =>
      this.wb30Request<CreateBotPreferenceResult>(
        `/bots/${encodeURIComponent(botId)}/preferences`,
        { method: 'POST', body: cmd },
      ),

    confirmBotPreference: (
      botId: string,
      preferenceId: string,
      cmd: ConfirmBotPreferenceCmd,
    ): Promise<Wb30ClientResponse<UpdateBotPreferenceStateResult>> =>
      this.wb30Request<UpdateBotPreferenceStateResult>(
        `/bots/${encodeURIComponent(botId)}/preferences/${encodeURIComponent(preferenceId)}/confirm`,
        { method: 'POST', body: cmd },
      ),

    revokeBotPreference: (
      botId: string,
      preferenceId: string,
      cmd: RevokeBotPreferenceCmd,
    ): Promise<Wb30ClientResponse<UpdateBotPreferenceStateResult>> =>
      this.wb30Request<UpdateBotPreferenceStateResult>(
        `/bots/${encodeURIComponent(botId)}/preferences/${encodeURIComponent(preferenceId)}/revoke`,
        { method: 'POST', body: cmd },
      ),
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
    this.quotaTask?.abort();
    this.setState({ lastRevocationReason: reason, decisions: [], messages: [], activeSourceScope: null, sourceLinksByMessageId: [],
      sourceTarget: null, activeBotId: null, quotas: [], singleActiveOwnership: DEFAULT_SINGLE_ACTIVE,
      measuredQuota: undefined, quotaRefresh: undefined, wb30LiveByosEnabled: undefined });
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
