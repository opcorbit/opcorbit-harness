/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Cross-package integration bridges connecting the 6 physically isolated Wave 1
 * Plane 1 packages without introducing circular or Plane 2 dependencies.
 */

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  ByosDriverError,
  type BucketConcurrencyLock,
  type ByosDriverId,
  type ByosDriverRegistry,
  type ByosResumeTurnRequest,
  type ByosStreamEvent,
  type ByosTurnRequest,
  type ChannelAuthToken,
  type PolicyEpochProvider,
  type ProcessGroupController,
  type ProcessGroupHandle,
  type SessionFence,
  type SessionFenceSnapshot,
  type TokenSignatureVerifier,
} from '../../plane1-byos-drivers/src/index';
import {
  DoubleEscDetector,
  MAX_KILL_SLA_MS,
  QuotaVelocityGuard,
  SerialBucketMutex,
  SessionFenceRegistry,
  terminateProcessGroup,
  type DispatchGuardDecision,
  type ProcessGroupTerminationReport,
  type QuotaProviderFamily,
  type SerialBucketLease,
  type TerminationReason,
} from '../../plane1-runtime-guard/src/index.ts';
import {
  BrowserOpsEngine,
  BrowserOpsEventEmitter,
  FileBackedConsumedReceiptStore,
  type BrowserOpsEngineOptions,
  type ConsumedReceiptStore,
  type NeedsHumanConfirmationResult,
  type PreviewStateSuccessResult,
} from '../../plane1-browser-ops/src/index.ts';
import type {
  BlindReviewComparison,
  BlindReviewSeat,
  BlindReviewVerdict,
  BrowserActionTraceItem,
  BrowserOpsState,
  DecisionSubmitResult,
  NeedsYouDecisionItem,
} from '../../plane1-cockpit-ui/src/index';
import type {
  DecisionCard,
  OrchestrationRun,
  OrchestrationTask,
  SubmitDecisionResult,
} from '../../plane1-isolation-and-bots/src/index.js';

import {
  mapIp01DecisionSubmit, projectIp01Decision, type Ip01DecisionProjectionOptions,
} from './ip01-decision-mapping.js';
import type { Ip01TwoSeatReview } from '../../../src/orchestration/ip01-two-seat-review';

export function deliverIp01OfflineCall(
  observer: { observeCall(call: { channel: 'offline-stub'; callId: string }): void },
  callId: string,
): void {
  observer.observeCall({ channel: 'offline-stub', callId });
}

export function projectIp01ReportToCockpit(
  review: Awaited<ReturnType<Ip01TwoSeatReview['getReview']>>,
  createdAt: string,
): BlindReviewComparison {
  const { binding, receipts } = review;
  const verdicts = { approve: 'pass', request_changes: 'conditional', p0_block: 'block' } as const;
  const sha8 = binding.sha256.slice(0, 8);
  return {
    reviewId: binding.reportId,
    title: '内部报告复核',
    dossierSha8: sha8,
    dossierSha256: binding.sha256,
    createdAt,
    mode: 'ip01_two_seat',
    peerVerdictsHidden: review.revealedAt === null || !receipts,
    seats: receipts?.map((item) => ({
      seatId: item.seatId,
      label: item.seatId,
      engineLabel: item.actualModel ?? '模型待核',
      actualModel: item.actualModel,
      verdict: verdicts[item.verdict],
      summary: item.rationale,
      findings: item.findings.map((finding) => ({
        severity: finding.severity,
        text: finding.summary,
        evidenceRef: finding.evidenceRef,
      })),
      sha8,
      sha256: item.sha256,
      usageTokens: item.usageTokens,
      usageCostCents: item.usageCostCents,
    })) ?? [],
    divergencePoints: review.verdictsDiffer ? ['两席结论不同'] : [],
  };
}

export interface ActiveDriverProcessRecord {
  readonly runId: string;
  readonly driverId: ByosDriverId;
  readonly pid: number;
  readonly pgid: number;
  readonly sessionId?: string;
}

/**
 * Bridges `plane1-runtime-guard` (`QuotaVelocityGuard`, `SerialBucketMutex`,
 * `SessionFenceRegistry`, POSIX `terminateProcessGroup`, `DoubleEscDetector`)
 * into `plane1-byos-drivers` (`ByosDriverRegistry`).
 */
export function signChannelAuthToken(
  token: Omit<ChannelAuthToken, 'signature'>,
  secret: string,
): string {
  const payload = [
    token.tokenId,
    token.tenantId,
    token.actorId,
    token.actorRole,
    token.sessionId,
    token.allowedProvider,
    String(token.policyEpoch),
    String(token.controlEpoch),
    token.issuedAt,
    token.expiresAt,
  ].join('\n');
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export class GuardedByosRuntimeBridge {
  readonly quotaGuard: QuotaVelocityGuard;
  readonly serialMutex: SerialBucketMutex;
  readonly sessionFenceRegistry: SessionFenceRegistry;

  private readonly activeProcesses = new Map<string, ActiveDriverProcessRecord>();
  private readonly activeLeasesByRunId = new Map<string, SerialBucketLease>();
  private readonly inFlightTerminations = new Map<
    string,
    Promise<ProcessGroupTerminationReport>
  >();
  private readonly terminatingRunIds = new Set<string>();
  private readonly revokeListenersBySession = new Map<
    string,
    Set<(snapshot: SessionFenceSnapshot) => void>
  >();
  private readonly terminationReports: ProcessGroupTerminationReport[] = [];
  private policyEpoch = 1;
  private controlEpoch = 1;

  constructor(params: {
    readonly quotaGuard: QuotaVelocityGuard;
    readonly serialMutex?: SerialBucketMutex;
    readonly sessionFenceRegistry?: SessionFenceRegistry;
    readonly initialPolicyEpoch?: number;
    readonly initialControlEpoch?: number;
  }) {
    this.quotaGuard = params.quotaGuard;
    this.serialMutex = params.serialMutex ?? params.quotaGuard.serialMutex;
    this.sessionFenceRegistry =
      params.sessionFenceRegistry ?? new SessionFenceRegistry();
    this.policyEpoch = params.initialPolicyEpoch ?? 1;
    this.controlEpoch = params.initialControlEpoch ?? 1;
  }

  getCurrentEpochs(): { readonly policyEpoch: number; readonly controlEpoch: number } {
    return {
      policyEpoch: this.policyEpoch,
      controlEpoch: this.controlEpoch,
    };
  }

  /**
   * Authoritative `PolicyEpochProvider` injected into `AgyByosDriver` (P0-1).
   */
  createPolicyEpochProvider(): PolicyEpochProvider {
    return () => ({
      policyEpoch: this.policyEpoch,
      controlEpoch: this.controlEpoch,
    });
  }

  /**
   * Authoritative HMAC-SHA256 `TokenSignatureVerifier` injected into `AgyByosDriver` (P0-1).
   */
  createTokenSignatureVerifier(secret: string): TokenSignatureVerifier {
    return (token: ChannelAuthToken): boolean => {
      if (!token.signature || !/^[a-f0-9]{64}$/i.test(token.signature)) {
        return false;
      }
      const expected = signChannelAuthToken(token, secret);
      const actualBuf = Buffer.from(token.signature, 'hex');
      const expectedBuf = Buffer.from(expected, 'hex');
      if (actualBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    };
  }

  /**
   * Deterministically releases any tracked `3p` `SerialBucketLease` for `runId` (idempotent).
   * While a process-group termination is actively in flight (`terminatingRunIds.has(runId)`),
   * early caller/stream releases are deferred until termination completes so the `3p` serial
   * lock can never reopen before child processes are confirmed dead.
   */
  releaseRunLease(
    runId: string,
    reason = 'bridge_finally_release',
    options?: { readonly forceDuringTermination?: boolean },
  ): boolean {
    if (
      !options?.forceDuringTermination &&
      this.terminatingRunIds.has(runId)
    ) {
      return false;
    }
    const lease = this.activeLeasesByRunId.get(runId);
    if (!lease) return false;
    this.activeLeasesByRunId.delete(runId);
    if (!lease.isReleased()) {
      lease.release(reason);
      return true;
    }
    return false;
  }

  private async *wrapStreamWithLeaseCleanup(
    runId: string,
    stream: AsyncIterable<ByosStreamEvent>,
  ): AsyncGenerator<ByosStreamEvent> {
    try {
      for await (const event of stream) {
        yield event;
      }
    } finally {
      this.activeProcesses.delete(runId);
      this.releaseRunLease(runId, 'bridge_stream_finally');
    }
  }

  getTerminationReports(): readonly ProcessGroupTerminationReport[] {
    return [...this.terminationReports];
  }

  getActiveProcesses(): readonly ActiveDriverProcessRecord[] {
    return [...this.activeProcesses.values()];
  }

  /**
   * Adapts `SerialBucketMutex` (`plane1-runtime-guard`) into `BucketConcurrencyLock`
   * (`plane1-byos-drivers`) for strict concurrency=1 `3p` models.
   */
  createBucketLockAdapter(mode: 'reject' | 'queue' = 'reject'): BucketConcurrencyLock {
    return {
      acquire: async ({ bucket, runId, modelId, driverId, signal }) => {
        if (bucket !== '3p') {
          return () => {};
        }
        const lease = await this.serialMutex.acquire({
          bucketKey: '3p',
          holderId: runId,
          mode,
          signal,
          metadata: { driverId, modelId },
        });
        this.activeLeasesByRunId.set(runId, lease);
        return () => {
          this.releaseRunLease(runId, 'byos_turn_completed');
        };
      },
    };
  }

  /**
   * Adapts `SessionFenceRegistry` (`plane1-runtime-guard`) into `SessionFence`
   * (`plane1-byos-drivers`) with synchronous check + immediate revocation push.
   */
  createSessionFenceAdapter(sessionId: string): SessionFence {
    return {
      fenceId: `fence:${sessionId}`,
      checkSync: (): SessionFenceSnapshot => {
        const fenced = this.sessionFenceRegistry.isFencedSync(sessionId);
        return {
          sessionId,
          fenceEpoch: this.policyEpoch,
          revoked: fenced,
          reason: fenced ? 'session_fenced_by_runtime_guard' : undefined,
        };
      },
      onRevoke: (listener) => {
        let listeners = this.revokeListenersBySession.get(sessionId);
        if (!listeners) {
          listeners = new Set();
          this.revokeListenersBySession.set(sessionId, listeners);
        }
        listeners.add(listener);
        return () => {
          listeners?.delete(listener);
        };
      },
    };
  }

  /**
   * Adapts `plane1-runtime-guard`'s POSIX `terminateProcessGroup` (<5s SLA, 0-orphan
   * verification) into `plane1-byos-drivers`'s `ProcessGroupController`.
   */
  createProcessGroupController(options?: {
    readonly gracePeriodMs?: number;
    readonly maxTotalSlaMs?: number;
  }): ProcessGroupController {
    const gracePeriodMs = options?.gracePeriodMs ?? 250;
    const maxTotalSlaMs = options?.maxTotalSlaMs ?? MAX_KILL_SLA_MS;

    return {
      registerProcess: (params): ProcessGroupHandle => {
        const record: ActiveDriverProcessRecord = {
          runId: params.runId,
          driverId: params.driverId,
          pid: params.pid,
          pgid: params.pgid,
          sessionId: params.sessionId,
        };
        this.activeProcesses.set(params.runId, record);

        return {
          pid: params.pid,
          pgid: params.pgid,
          driverId: params.driverId,
          runId: params.runId,
          terminate: async (_signal, customGraceMs) => {
            const existing = this.inFlightTerminations.get(params.runId);
            if (existing) {
              await existing;
              return;
            }
            this.terminatingRunIds.add(params.runId);
            const task = (async (): Promise<ProcessGroupTerminationReport> => {
              try {
                const raw = await terminateProcessGroup(params.pgid, {
                  gracePeriodMs: customGraceMs ?? gracePeriodMs,
                  maxTotalSlaMs,
                  reason: 'manual_kill',
                });
                const full: ProcessGroupTerminationReport = {
                  ...raw,
                  runId: params.runId,
                  sessionId: params.sessionId ?? null,
                };
                this.terminationReports.push(full);
                return full;
              } finally {
                this.terminatingRunIds.delete(params.runId);
                this.activeProcesses.delete(params.runId);
                this.releaseRunLease(params.runId, 'process_group_terminated', {
                  forceDuringTermination: true,
                });
              }
            })();
            this.inFlightTerminations.set(params.runId, task);
            await task;
          },
        };
      },
      terminateRun: async (runId, reason) => {
        const rec = this.activeProcesses.get(runId);
        if (!rec) return;
        await this.revokeAndKillProcessGroup(rec, reason as TerminationReason);
      },
      terminateAll: async (reason) => {
        const all = [...this.activeProcesses.values()];
        await Promise.all(
          all.map((rec) =>
            this.revokeAndKillProcessGroup(rec, reason as TerminationReason),
          ),
        );
      },
      getActiveCount: () => this.activeProcesses.size,
    };
  }

  /**
   * Atomically fences `sessionId` in `SessionFenceRegistry`, notifies live driver
   * `SessionFence` subscribers, and terminates the entire POSIX process tree (`-pgid`)
   * with 0-orphan verification within `<5s` SLA.
   */
  async revokeAndKillProcessGroup(
    record: ActiveDriverProcessRecord,
    reason: TerminationReason,
    options?: {
      readonly sessionIdOverride?: string;
      readonly verifyPids?: readonly number[];
      readonly gracePeriodMs?: number;
    },
  ): Promise<ProcessGroupTerminationReport> {
    const existing = this.inFlightTerminations.get(record.runId);
    if (existing) {
      return await existing;
    }

    const effectiveSessionId =
      options?.sessionIdOverride ?? record.sessionId ?? `run:${record.runId}`;
    this.policyEpoch += 1;

    this.terminatingRunIds.add(record.runId);
    const task = (async (): Promise<ProcessGroupTerminationReport> => {
      try {
        const fencedRecord = await this.sessionFenceRegistry.fenceSession({
          sessionId: effectiveSessionId,
          policyEpoch: this.policyEpoch,
          reason,
          runId: record.runId,
          pgid: record.pgid,
        });

        const snapshot: SessionFenceSnapshot = {
          sessionId: effectiveSessionId,
          fenceEpoch: this.policyEpoch,
          revoked: true,
          reason,
        };
        const listeners = this.revokeListenersBySession.get(effectiveSessionId);
        if (listeners) {
          for (const listener of listeners) {
            listener(snapshot);
          }
        }

        const rawReport = await terminateProcessGroup(record.pgid, {
          gracePeriodMs: options?.gracePeriodMs ?? 250,
          maxTotalSlaMs: MAX_KILL_SLA_MS,
          reason,
          verifyPids: options?.verifyPids,
        });

        const fullReport: ProcessGroupTerminationReport = {
          ...rawReport,
          runId: record.runId,
          sessionId: effectiveSessionId,
          fencedRecord,
        };
        this.terminationReports.push(fullReport);
        return fullReport;
      } finally {
        this.terminatingRunIds.delete(record.runId);
        this.activeProcesses.delete(record.runId);
        this.releaseRunLease(record.runId, `terminated:${reason}`, {
          forceDuringTermination: true,
        });
      }
    })();

    this.inFlightTerminations.set(record.runId, task);
    return await task;
  }

  /**
   * Creates a `DoubleEscDetector` wired to kill every active driver process group
   * and permanently fence their sessions.
   */
  createDoubleEscAbortDetector(params?: {
    readonly windowMs?: number;
    readonly resolveSessionId?: (rec: ActiveDriverProcessRecord) => string | undefined;
    readonly resolveVerifyPids?: (rec: ActiveDriverProcessRecord) => readonly number[];
    readonly onKilled?: (reports: readonly ProcessGroupTerminationReport[]) => void;
  }): DoubleEscDetector {
    return new DoubleEscDetector({
      windowMs: params?.windowMs,
      onDoubleEsc: async () => {
        const snapshot = [...this.activeProcesses.values()];
        const reports = await Promise.all(
          snapshot.map((rec) =>
            this.revokeAndKillProcessGroup(rec, 'double_esc_abort', {
              sessionIdOverride: params?.resolveSessionId?.(rec),
              verifyPids: params?.resolveVerifyPids?.(rec),
            }),
          ),
        );
        params?.onKilled?.(reports);
      },
    });
  }

  /**
   * Evaluates `QuotaVelocityGuard` before dispatching a turn into `ByosDriverRegistry`.
   * Never silently downgrades; returns `blocked_by_quota` with explicit overflow suggestion.
   */
  evaluateQuotaAndDispatch(params: {
    readonly registry: ByosDriverRegistry;
    readonly driverId: ByosDriverId;
    readonly providerFamily: QuotaProviderFamily;
    readonly request: ByosTurnRequest;
    readonly nowMs?: number;
  }):
    | {
        readonly allowed: false;
        readonly decision: DispatchGuardDecision;
      }
    | {
        readonly allowed: true;
        readonly decision: DispatchGuardDecision;
        readonly stream: AsyncIterable<ByosStreamEvent>;
      } {
    const decision = this.quotaGuard.evaluateDispatch({
      requestId: params.request.runId,
      providerFamily: params.providerFamily,
      nowMs: params.nowMs,
    });

    if (!decision.allowed) {
      return { allowed: false, decision };
    }

    return {
      allowed: true,
      decision,
      stream: this.wrapStreamWithLeaseCleanup(
        params.request.runId,
        params.registry.runTurn(params.driverId, params.request),
      ),
    };
  }

  /**
   * Guards `resumeTurn` through `SessionFenceRegistry` + `ByosDriverRegistry` so a
   * permanently fenced session can NEVER respawn a subprocess, and guarantees 3p
   * serial lease release in `finally`.
   */
  async *guardedResumeTurn(
    registry: ByosDriverRegistry,
    driverId: ByosDriverId,
    request: ByosResumeTurnRequest,
  ): AsyncGenerator<ByosStreamEvent> {
    try {
      await this.sessionFenceRegistry.assertResumeAllowed(request.sessionId);
      const fencedRequest: ByosResumeTurnRequest = {
        ...request,
        sessionFence:
          request.sessionFence ?? this.createSessionFenceAdapter(request.sessionId),
      };
      for await (const event of registry.resumeTurn(driverId, fencedRequest)) {
        yield event;
      }
    } finally {
      this.activeProcesses.delete(request.runId);
      this.releaseRunLease(request.runId, 'guarded_resume_finally');
    }
  }
}

export interface GuardedBrowserOpsEngineOptions
  extends Omit<BrowserOpsEngineOptions, 'policy'> {
  readonly policy?: Omit<NonNullable<BrowserOpsEngineOptions['policy']>, 'consumedReceiptStore'> & {
    readonly consumedReceiptStore?: ConsumedReceiptStore;
  };
  /**
   * Persistent file path for `FileBackedConsumedReceiptStore`.
   * Defaults to `<artifactDir>/consumed-receipts.json` (NEVER falls back to in-memory).
   */
  readonly receiptStorePath?: string;
}

export interface GuardedBrowserOpsEngineBundle {
  readonly engine: BrowserOpsEngine;
  readonly events: BrowserOpsEventEmitter;
  readonly consumedReceiptStore: ConsumedReceiptStore;
  readonly receiptStorePath: string;
}

/**
 * Bridge factory for `BrowserOpsEngine` (`W1-D`) that ALWAYS wires a persistent
 * `FileBackedConsumedReceiptStore` into `BrowserActionGuard` so consumed single-use
 * `humanConfirmationReceipt` tokens can NEVER be replayed across process restarts.
 */
export function createGuardedBrowserOpsEngine(
  options: GuardedBrowserOpsEngineOptions = {},
  events: BrowserOpsEventEmitter = new BrowserOpsEventEmitter(),
): GuardedBrowserOpsEngineBundle {
  const artifactDir =
    options.artifactDir ?? path.join(os.tmpdir(), 'opcorbit-browser-ops');
  const receiptStorePath = path.resolve(
    options.receiptStorePath ?? path.join(artifactDir, 'consumed-receipts.json'),
  );
  const consumedReceiptStore =
    options.policy?.consumedReceiptStore ??
    new FileBackedConsumedReceiptStore(receiptStorePath);

  const engine = new BrowserOpsEngine(
    {
      ...options,
      artifactDir,
      policy: {
        ...options.policy,
        consumedReceiptStore,
      },
    },
    events,
  );

  return {
    engine,
    events,
    consumedReceiptStore,
    receiptStorePath,
  };
}

/**
 * Maps `BrowserOpsEngine.previewState()` (`W1-D`) into `BrowserOpsDrawerTab`'s
 * `BrowserOpsState` (`W1-E`).
 */
export function mapPreviewStateToBrowserOpsState(
  preview: PreviewStateSuccessResult,
  pendingConfirmation?: NeedsHumanConfirmationResult | null,
): BrowserOpsState {
  const statusMap: Record<
    PreviewStateSuccessResult['status'],
    BrowserOpsState['status']
  > = {
    active: 'active',
    waiting_human_confirmation: 'awaiting_confirmation',
    paused_captcha: 'awaiting_confirmation',
    closed: 'disconnected',
  };

  const actionTrace: BrowserActionTraceItem[] = preview.recentActions.map(
    (entry) => ({
      id: entry.traceId,
      timestamp: entry.timestamp,
      kind: entry.action,
      target: entry.selector ? `${entry.url} (${entry.selector})` : entry.url,
      status:
        entry.status === 'succeeded'
          ? 'ok'
          : entry.status === 'failed'
            ? 'failed'
            : 'blocked',
      detail: entry.summary,
    }),
  );

  const pendingAction = pendingConfirmation
    ? (() => {
        const inputLen = pendingConfirmation.requiredConfirmationPayload?.inputLength;
        const inputHash = pendingConfirmation.requiredConfirmationPayload?.inputSha256;
        const inputDigestSummary =
          inputHash !== undefined
            ? ` · 输入摘要 len=${inputLen ?? 0} sha256=${inputHash.slice(0, 12)}…（已脱敏）`
            : '';
        return {
          actionId: pendingConfirmation.traceId,
          title: `放行 ${pendingConfirmation.action} (${pendingConfirmation.selector})`,
          targetUrl: pendingConfirmation.targetUrl,
          actionSummary: `${pendingConfirmation.action} ${pendingConfirmation.selector}${inputDigestSummary} — ${pendingConfirmation.reason}`,
          riskNote: `命中不可逆特征：${pendingConfirmation.matchedSignals.join(', ') || 'explicit_requireHumanConfirm'}`,
        };
      })()
    : null;

  // P1-04: NEVER fabricate a pending action from preview.pendingHumanConfirmation / preview.traceId.
  // Authoritative server pendingConfirmation Map is the SOLE source of truth for awaiting_confirmation cards.
  const effectiveStatus: BrowserOpsState['status'] = pendingAction
    ? 'awaiting_confirmation'
    : preview.status === 'waiting_human_confirmation'
      ? 'active'
      : statusMap[preview.status];

  return {
    currentUrl: preview.url || null,
    pageTitle: preview.title || null,
    status: effectiveStatus,
    screenshotUrl: preview.latestScreenshot?.inlinePreview.dataUri ?? null,
    screenshotCapturedAt: preview.latestScreenshot?.capturedAt ?? null,
    actionTrace,
    pendingIrreversibleAction: pendingAction,
  };
}

/** Maps persisted card facts to the same projection used by submission reconciliation. */
export function mapDecisionCardToNeedsYouItem(
  card: DecisionCard,
  params: {
    readonly botName: string;
    readonly targetLabel?: string;
    readonly projection?: Ip01DecisionProjectionOptions;
  },
): NeedsYouDecisionItem {
  const projection = projectIp01Decision(card, params.projection);
  const visible = projection.state !== 'access_lost';
  return {
    id: card.id,
    botId: visible ? card.botId : '',
    botName: visible ? params.botName : '',
    title: visible ? card.title : '',
    summary: visible ? card.summary : '',
    targetLabel: visible ? params.targetLabel : undefined,
    mode: 'single',
    riskLevel: card.riskLevel === 'high_irreversible' ? 'critical' : 'medium',
    ...projection,
    options: visible ? [
      { id: 'approve', label: '确认放行并记录服务端审计回执', destructive: card.riskLevel === 'high_irreversible' },
      { id: 'reject', label: '拒绝执行' },
    ] : [],
    revokedReason: visible ? card.revocationReason : undefined,
    controlEpoch: visible ? card.controlEpoch : undefined,
    createdAt: visible ? card.createdAt : '',
  };
}

export function mapSubmitDecisionResultToUiResult(
  result: SubmitDecisionResult,
  projection?: Ip01DecisionProjectionOptions,
): DecisionSubmitResult {
  return mapIp01DecisionSubmit(result, projection);
}

/**
 * Projects `OrchestrationEngine` (`W1-F`) blind-review run & tasks into
 * `BlindReviewComparison` (`W1-E`) for `BlindReviewCompareView`.
 */
export function projectBlindReviewToCockpitView(params: {
  readonly run: OrchestrationRun;
  readonly tasks: readonly OrchestrationTask[];
  readonly seatMetadata: Readonly<
    Record<
      string,
      {
        readonly label: string;
        readonly engineLabel: string;
        readonly verdict: BlindReviewVerdict;
        readonly findings: BlindReviewSeat['findings'];
        readonly latencyMs?: number;
      }
    >
  >;
  readonly divergencePoints?: readonly string[];
  readonly conclusion?: string;
}): BlindReviewComparison {
  const blindTasks = params.tasks.filter((t) => t.taskKind === 'blind_review');
  const dossierSha8 = params.run.dossierSha8 ?? '00000000';

  const seats: BlindReviewSeat[] = blindTasks.map((task) => {
    const meta = params.seatMetadata[task.id] ?? {
      label: task.title,
      engineLabel: task.assignedBotId ?? 'unknown-worker',
      verdict:
        task.status === 'succeeded'
          ? 'pass'
          : task.status === 'blind_review_rejected'
            ? 'block'
            : 'abstain',
      findings: [],
    };
    const isRejected = task.status === 'blind_review_rejected';
    return {
      seatId: task.id,
      label: meta.label,
      engineLabel: meta.engineLabel,
      verdict: isRejected ? 'block' : meta.verdict,
      summary: task.resultSummary ?? '无摘要',
      findings: isRejected && task.redFlagReason
        ? [{ severity: 'P0', text: task.redFlagReason }, ...meta.findings]
        : meta.findings,
      sha8: task.receivedDossierSha8 ?? 'missing',
      latencyMs: meta.latencyMs,
    };
  });

  const autoDivergences = [...(params.divergencePoints ?? [])];
  for (const task of blindTasks) {
    if (task.redFlagReason) {
      autoDivergences.push(`${task.id}: ${task.redFlagReason}`);
    }
  }

  return {
    reviewId: params.run.id,
    title: params.run.title,
    dossierSha8,
    createdAt: params.run.createdAt,
    seats,
    divergencePoints: autoDivergences,
    conclusion: params.conclusion,
  };
}

export { ByosDriverError };
