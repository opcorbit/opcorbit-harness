/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Plane 1 Live HTTP/SSE Runtime Server (`node:http`, default bind `127.0.0.1`).
 * Unites all 8 physically isolated Plane 1 packages behind one real, non-synthetic
 * HTTP/SSE runtime surface with strict CSRF / Origin / local session token guards.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FileBackedConsumedTicketStore,
  HUMAN_CONFIRM_TICKET_PREFIX,
  verifyAndConsumeHumanConfirmTicket,
  type HumanConfirmActionKind,
} from './confirm-ticket.ts';
import {
  AgyByosDriver,
  ByosDriverError,
  ByosDriverRegistry,
  CodexByosDriver,
  GrokByosDriver,
  type AgyDriverOptions,
  type ByosDriverId,
  type ByosStreamEvent,
  type ByosTurnRequest,
  type ChannelAuthToken,
  type CodexDriverOptions,
  type GrokDriverOptions,
  type ReasoningEffort,
} from '../../plane1-byos-drivers/src/index';
import {
  AgyCliQuotaCollector,
  CodexCliQuotaCollector,
  GrokCliQuotaCollector,
  QuotaVelocityGuard,
  SerialBucketMutex,
  SessionFenceRegistry,
  type CliCommandRunner,
  type DispatchGuardDecision,
  type QuotaBucketStatusSnapshot,
  type QuotaCollectionResult,
  type QuotaCollector,
  type QuotaProviderFamily,
  type QuotaSourceCli,
  type QuotaTrafficLightSnapshot,
} from '../../plane1-runtime-guard/src/index.ts';
import {
  DiffReviewEngine,
  GhPrService,
  InMemoryGitWorktreeRepository,
  RepoRegistry,
  WorktreeManager,
  type DiffFile,
  type GitWorktreeRepository,
  type InlineDiffComment,
  type ProcessRunner,
} from '../../plane1-git-worktree/src/index';
import {
  issueHumanConfirmationReceipt,
  type BrowserOpsEngineOptions,
  type BrowserOpsPolicyConfig,
  type HumanConfirmationReceipt,
  type NeedsHumanConfirmationResult,
  type ScreenshotArtifact,
} from '../../plane1-browser-ops/src/index.ts';
import {
  BotWorkspaceLoader,
  CrossSessionSearchService,
  DecisionCardError,
  DecisionRevokedError,
  DoubleConfirmRequiredError,
  OptimisticLockError,
  OrchestrationEngine,
  OrchestrationError,
  StalePolicyEpochError,
  scaffoldDefaultBotFleet,
  type DecisionCard,
  type DecisionIntent,
  type LoadedBotWorkspace,
} from '../../plane1-isolation-and-bots/src/index.js';
import type {
  AutomationLeaseRecord,
  ManagedAutomationJob,
  SingleActiveLeaseCoordinator,
} from '../../plane1-automation-daemon/src/lease-coordinator.js';
import {
  CommuteRemoteStore,
  InMemoryPushTransport,
  MobilePushDispatcher,
  RemoteRunnerCoordinator,
  RunnerContainmentPolicyError,
  RunnerError,
  RunnerPlaneIsolationError,
  detectRunnerContainmentLevel,
  meetsContainmentPolicy,
  type CommuteBackendAdapter,
  type NeedsYouCard as MobileNeedsYouCard,
  type RunnerContainmentLevel,
} from '../../plane1-remote-and-push/src/index';
import type {
  BrowserOpsState,
  CockpitMessage,
  DecisionSubmitResult,
  DiffFileItem,
  DiffLineAnnotation,
  EngineOption,
  EngineSelection,
  ExecutionMode,
  NeedsYouDecisionItem,
  PersistentBotItem,
  QuotaBucketItem,
  SessionSummaryItem,
  SingleActiveOwnership,
  WorktreeItem,
} from '../../plane1-cockpit-ui/src/index';
import {
  GuardedByosRuntimeBridge,
  createGuardedBrowserOpsEngine,
  mapPreviewStateToBrowserOpsState,
  mapSubmitDecisionResultToUiResult,
  mapDecisionCardToNeedsYouItem,
  signChannelAuthToken,
  type GuardedBrowserOpsEngineBundle,
} from '../../plane1-integration-suite/src/bridges.ts';
import {
  FileBackedDecisionStore,
  type AtomicPersistWriter,
  type DecisionAttemptInput,
  type DecisionPermission,
} from './decision-persistence.ts';
import { Ip01LinkError } from './ip01-reports.ts';
import { Ip01Preview, type Ip01PreviewOptions } from './ip01-preview.ts';
import { IP01_INTERNAL_NOTICE, IP01_VIEWS, PLANE1_DISABLE_DEFAULT_SESSION_HEADER, type Ip01View } from './client-types.ts';
import { checkIp01HostAccess, ip01HealthStatus, ip01ReadonlyBody, recordIp01DiagnosticProbe, type Ip01Host } from './ip01-isolation.ts';
import { ByosBackedExecutor } from './wb30-byos-executor.ts';
import {
  createInMemoryWb30CoreHost,
  createWb30Runtime,
  wb30Err,
  type ModelConfigResult,
  type TransactionRunnerPort,
  type Wb30ActorContext,
  type Wb30Result,
  type Wb30Runtime,
  type Wb30RuntimeOptions,
} from './wb30/index.ts';
import { isValidWb30Identifier } from './wb30/core/index.ts';
import {
  PLANE1_CSRF_HEADER,
  PLANE1_HUMAN_CONFIRM_TOKEN_HEADER,
  PLANE1_SESSION_TOKEN_HEADER,
  type Plane1AutomationJobsResponse,
  type Plane1BotsResponse,
  type Plane1BrowserPreviewResponse,
  type Plane1DecisionsResponse,
  type Plane1DiffResponse,
  type Plane1HostBootstrapConfig,
  type Plane1MessagesResponse,
  type Plane1MobileCommuteResponse,
  type Plane1QuotaResponse,
  type Plane1RunnerDispatchHttpRequest,
  type Plane1RunnerNodesResponse,
  type Plane1RuntimeHealthResponse,
  type Plane1TurnRequestBody,
  type Plane1WorktreesResponse,
} from './types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGES_DIR = path.resolve(__dirname, '..', '..');
const COCKPIT_CSS_PATH = path.resolve(
  PACKAGES_DIR,
  'plane1-cockpit-ui',
  'src',
  'styles',
  'plane1-cockpit.css',
);
const HOST_ENTRY_PATH = path.resolve(__dirname, 'host-entry.tsx');

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_USED_RUN_IDS = 10_000;
const DEFAULT_USED_RUN_ID_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_QUOTA_COLLECTOR_TIMEOUT_MS = 10_000;
const DEFAULT_QUOTA_REFRESH_INTERVAL_MS = 60_000;
const DEFAULT_QUOTA_STOP_SETTLE_MS = 80;
const RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{3,128}$/;
const VALID_BYOS_DRIVER_IDS: ReadonlySet<string> = new Set<ByosDriverId>([
  'agy',
  'codex',
  'grok',
]);
const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set<ReasoningEffort>([
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
const LOOPBACK_IPV4_ORIGIN_PATTERN = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const LOOPBACK_LOCALHOST_ORIGIN_PATTERN = /^http:\/\/localhost:(\d{1,5})$/;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidPortNumber(portStr: string): boolean {
  const n = Number(portStr);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

const DEFAULT_DESKTOP_ORIGINS: readonly string[] = Object.freeze([
  'tauri://localhost',
  'http://tauri.localhost',
]);

const AUTOMATION_DAEMON_PACKAGE = '@opcorbit/plane1-automation-daemon';

const WIRED_PACKAGES: readonly string[] = Object.freeze([
  '@opcorbit/plane1-byos-drivers',
  '@opcorbit/plane1-runtime-guard',
  '@opcorbit/plane1-git-worktree',
  '@opcorbit/plane1-browser-ops',
  '@opcorbit/plane1-cockpit-ui',
  '@opcorbit/plane1-isolation-and-bots',
  AUTOMATION_DAEMON_PACKAGE,
  '@opcorbit/plane1-remote-and-push',
]);

const ISOLATED_WIRED_PACKAGES: readonly string[] = Object.freeze(
  WIRED_PACKAGES.filter((pkg) => pkg !== AUTOMATION_DAEMON_PACKAGE),
);

const DEFAULT_ENGINES: readonly EngineOption[] = Object.freeze([
  {
    id: 'agy',
    label: 'Antigravity (agy)',
    available: true,
    models: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        efforts: ['high', 'xhigh'],
      },
      {
        id: 'claude-opus-5-5',
        label: 'Claude Opus 5.5 (3p 串行)',
        efforts: ['high'],
        note: '3p 串行桶 concurrency=1',
      },
    ],
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    available: true,
    models: [
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3 Astra',
        efforts: ['medium', 'high', 'max'],
      },
    ],
  },
  {
    id: 'grok',
    label: 'Grok CLI (4.7 白名单)',
    available: true,
    models: [
      {
        id: 'grok-4.7',
        label: 'Grok 4.7',
        efforts: ['high', 'xhigh'],
      },
    ],
  },
]);

export interface Plane1RuntimeServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface Plane1QuotaRefreshStatus {
  state: 'idle' | 'refreshing' | 'ready' | 'degraded';
  refreshing: boolean;
  stale: boolean;
  lastCompletedAt: string | null;
  collectorErrors: Partial<Record<QuotaSourceCli, string>>;
}

export interface Plane1RuntimeServerOptions {
  readonly ip01?: Ip01PreviewOptions;
  /**
   * Explicit opt-in gate for WB30 Wave A1-A4 + Wave B1-B4 backend routes, default seeding,
   * and `wb30-state.json` persistence. Defaults strictly to
   * `process.env.OPCORBIT_UNIFIED_WORKSPACE === '1'` (OFF by default).
   */
  readonly enableWb30?: boolean;
  /** Server-owned WB30 only. Defaults to OPCORBIT_WB30_ENABLE_LIVE_BYOS === '1'. */
  readonly wb30EnableLiveByos?: boolean;
  /** Optional WB30 Wave A1-A4 + Wave B1-B4 runtime instance or creation options. */
  readonly wb30?: Wb30Runtime | Wb30RuntimeOptions;
  /**
   * Optional atomic JSON snapshot file for persistent WB30 state across server restarts.
   * Defaults to `<dataDir>/wb30-state.json` when a persistent `dataDir` is configured;
   * pass `null` to force pure in-memory mode with zero filesystem writes.
   */
  readonly wb30StateFile?: string | null;
  /** Default WB30 authorized projectId when running without IP01 options. */
  readonly wb30ProjectId?: string;
  /** Optional server-verified per-actor tokens mapped to Wb30ActorContext (used for multi-tenant/role HTTP tests). */
  readonly wb30ActorTokens?: Readonly<
    Record<
      string,
      Readonly<{
        actor: Wb30ActorContext;
        allowedProjectIds?: readonly string[];
      }>
    >
  >;
  /** Bind host. Defaults strictly to `127.0.0.1` (loopback only). */
  readonly host?: string;
  /** Bind port. Use `0` for ephemeral port. Defaults to `0`. */
  readonly port?: number;
  /** Persistent state directory for decisions, browser receipts, screenshots, bots. */
  readonly dataDir?: string;
  /** Explicit bots workspace root directory (auto-scaffolded with 5 standard bots if empty). */
  readonly botsRootDir?: string;
  /** Execution mode shown in top BYOS banner and enforced on turn authorization. */
  readonly executionMode?: ExecutionMode;
  /** Local session token required on ALL `/api/plane1/*` endpoints. Auto-generated CSPRNG if omitted. */
  readonly sessionToken?: string;
  /** Independent human-confirmation credential required for Browser Ops confirmation receipts & PR merge. */
  readonly humanConfirmToken?: string;
  /** Out-of-band HMAC-SHA256 secret shared with native Tauri Rust backend for signing single-use 60s action-bound confirm tickets. */
  readonly humanConfirmHmacSecret?: string;
  /** When true (set unconditionally by Tauri Desktop), ONLY signed single-use short-TTL action-bound HMAC tickets are accepted (static tokens forbidden). */
  readonly requireSignedHumanTicket?: boolean;
  /** Optional parent host PID for 2s liveness watchdog (auto-aborts all managed child groups & exits when host is SIGKILLed). */
  readonly parentPid?: number;
  /** Watchdog polling interval in ms (defaults to 2000ms). */
  readonly parentWatchdogIntervalMs?: number;
  /** Optional callback invoked after parent-death cleanup completes (e.g. process.exit(0) in standalone CLI). */
  readonly onParentDead?: () => void;
  /** Optional custom atomic persist writer for FileBackedDecisionStore (used in disk-failure tests). */
  readonly decisionPersistWriter?: AtomicPersistWriter;
  /** HMAC signing secret for ChannelAuthToken & browser confirmation receipts. */
  readonly signingSecret?: string;
  /** Additional allowed browser Origin values (e.g. `tauri://localhost`, `http://localhost:3000`). */
  readonly allowedOrigins?: readonly string[];
  /** Optional custom quota collectors (defaults to real CLI collectors with safe runner). */
  readonly quotaCollectors?: readonly QuotaCollector[];
  /** Optional CLI command runner for default quota collectors. */
  readonly quotaCliRunner?: CliCommandRunner;
  readonly quotaCollectorTimeoutMs?: number;
  readonly quotaRefreshIntervalMs?: number;
  readonly failClosedOnMissingTelemetry?: boolean;
  /** Optional custom BYOS driver options (e.g. custom binary paths for real subprocess E2E). */
  readonly byosDrivers?: {
    readonly agy?: Partial<AgyDriverOptions>;
    readonly codex?: Partial<CodexDriverOptions>;
    readonly grok?: Partial<GrokDriverOptions>;
  };
  /** Optional injected Git/Worktree allowed base directories & process runner. */
  readonly gitAllowedBaseDirs?: readonly string[];
  readonly gitProcessRunner?: ProcessRunner;
  readonly ghProcessRunner?: ProcessRunner;
  /** Optional explicit manual PR merge gate (strictly defaults to disabled / allowManualMerge=false). */
  readonly allowManualPrMerge?: boolean;
  /** Optional readiness flags for formal executors (BYOK / N1X). Defaults strictly to false (fail-closed). */
  readonly formalExecutorReady?: {
    readonly byok?: boolean;
    readonly n1x_vllm?: boolean;
  };
  /** Optional custom browser-ops policy / engine options. */
  readonly browserOpsPolicy?: Omit<BrowserOpsPolicyConfig, 'consumedReceiptStore'>;
  readonly browserOpsHeadless?: boolean;
  /** Optional custom RemoteRunnerCoordinator (or runner shared secret). */
  readonly runnerSharedSecret?: string;
  readonly runnerCoordinator?: RemoteRunnerCoordinator;
  /** Optional custom SingleActiveLeaseCoordinator. */
  readonly leaseCoordinator?: SingleActiveLeaseCoordinator;
  /** Optional initial automation job IDs tracked for read-only view. */
  readonly automationJobIds?: readonly string[];
  /** Enable serving the bundled thin host React cockpit UI on `GET /`. Defaults to true. */
  readonly serveHostApp?: boolean;
  /** Tenant ID & default actor ID for local self-use plane. */
  readonly tenantId?: string;
  readonly defaultActorId?: string;
  /** Initial policy & control epoch. */
  readonly initialPolicyEpoch?: number;
  readonly initialControlEpoch?: number;
  /** Bounded LRU capacity for deduplicating historical runIds (default 10000). */
  readonly maxUsedRunIds?: number;
  /** TTL in milliseconds for retaining historical runIds (default 24h). */
  readonly usedRunIdTtlMs?: number;
}

interface StoredScreenshotEntry {
  readonly id: string;
  readonly filePath: string;
  readonly sha256: string;
  readonly mimeType: string;
  readonly capturedAt: string;
  readonly sessionId: string;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1'
  );
}

const GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_PR_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/;

function extractGitHubRepoSlugFromRemoteUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl || typeof remoteUrl !== 'string') return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  // https://github.com/owner/repo(.git)
  const httpsMatch = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (httpsMatch?.[1] && GITHUB_SLUG_RE.test(httpsMatch[1])) {
    return httpsMatch[1];
  }
  // git@github.com:owner/repo(.git) or ssh://git@github.com/owner/repo(.git)
  const sshMatch =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  if (sshMatch?.[1] && GITHUB_SLUG_RE.test(sshMatch[1])) {
    return sshMatch[1];
  }
  return null;
}

function parsePrRefForMerge(rawPrRef: unknown):
  | { readonly ok: true; readonly prNumber: number; readonly urlRepoSlug: string | null }
  | { readonly ok: false; readonly message: string } {
  if (typeof rawPrRef === 'number') {
    if (!Number.isInteger(rawPrRef) || rawPrRef <= 0) {
      return { ok: false, message: 'PR number must be a positive integer.' };
    }
    return { ok: true, prNumber: rawPrRef, urlRepoSlug: null };
  }
  if (typeof rawPrRef !== 'string' || rawPrRef.trim().length === 0) {
    return { ok: false, message: 'prRef is required for PR merge.' };
  }
  const trimmed = rawPrRef.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return { ok: false, message: 'PR number must be a positive integer.' };
    }
    return { ok: true, prNumber: parsed, urlRepoSlug: null };
  }
  const urlMatch = GITHUB_PR_URL_RE.exec(trimmed);
  if (urlMatch?.[1] && urlMatch[2]) {
    const parsed = Number.parseInt(urlMatch[2], 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return { ok: false, message: 'PR URL number must be a positive integer.' };
    }
    return { ok: true, prNumber: parsed, urlRepoSlug: urlMatch[1] };
  }
  const slugRefMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(trimmed);
  if (slugRefMatch?.[1] && slugRefMatch[2]) {
    const parsed = Number.parseInt(slugRefMatch[2], 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return { ok: false, message: 'PR slug reference number must be positive.' };
    }
    return { ok: true, prNumber: parsed, urlRepoSlug: slugRefMatch[1] };
  }
  return {
    ok: false,
    message:
      'prRef for PR merge must be a positive PR number, owner/repo#number, or https://github.com/owner/repo/pull/number URL.',
  };
}

function resolveProviderFamily(
  driverId: ByosDriverId,
  model?: string,
): QuotaProviderFamily {
  if (driverId === 'codex') return 'codex';
  if (driverId === 'grok') return 'grok';
  if (model && model.includes('claude')) return '3p';
  return 'gemini';
}

function mapGitDiffFileToUi(file: DiffFile): DiffFileItem {
  const statusMap: Record<DiffFile['status'], DiffFileItem['status']> = {
    added: 'added',
    modified: 'modified',
    deleted: 'deleted',
    renamed: 'renamed',
    copied: 'copied',
    untracked: 'untracked',
  };
  return {
    filePath: file.newPath ?? file.oldPath ?? 'unknown',
    status: statusMap[file.status],
    additions: file.additions,
    deletions: file.deletions,
    hunks: file.hunks.map((h) => ({
      header: h.header,
      lines: h.lines.map((l) => ({
        type: l.kind === 'delete' ? 'del' : l.kind,
        kind: l.kind,
        oldLineNumber: l.oldLineNumber,
        newLineNumber: l.newLineNumber,
        content: l.content,
      })),
    })),
  };
}

function mapInlineCommentToUi(comment: InlineDiffComment): DiffLineAnnotation {
  return {
    id: comment.id,
    filePath: comment.filePath,
    side: comment.side,
    lineNumber: comment.lineNumber,
    comment: comment.body,
    createdAt: comment.createdAt,
    sentToWorker: comment.status === 'dispatched' || comment.status === 'resolved',
  };
}

function mapTrafficLightToUi(
  light: 'green' | 'yellow' | 'red',
): 'green' | 'amber' | 'red' {
  return light === 'yellow' ? 'amber' : light;
}

class Wb30FormalModeConflictError extends Error {}

export class Plane1RuntimeServer {
  readonly host: string;
  readonly requestedPort: number;
  readonly dataDir: string;
  readonly ownsTempDataDir: boolean;
  readonly sessionToken: string;
  readonly humanConfirmToken: string;
  readonly humanConfirmHmacSecret: string;
  readonly requireSignedHumanTicket: boolean;
  readonly signingSecret: string;
  readonly consumedConfirmTicketStore: FileBackedConsumedTicketStore;
  readonly tenantId: string;
  readonly defaultActorId: string;

  readonly quotaGuard: QuotaVelocityGuard;
  readonly serialMutex: SerialBucketMutex;
  readonly sessionFenceRegistry: SessionFenceRegistry;
  readonly byosBridge: GuardedByosRuntimeBridge;
  readonly byosRegistry: ByosDriverRegistry;

  readonly gitRepository: GitWorktreeRepository;
  readonly repoRegistry: RepoRegistry;
  readonly worktreeManager: WorktreeManager;
  readonly diffReviewEngine: DiffReviewEngine;
  readonly ghPrService: GhPrService;

  readonly browserOpsBundle: GuardedBrowserOpsEngineBundle;
  readonly botLoader: BotWorkspaceLoader;
  readonly orchestrationEngine: OrchestrationEngine;
  readonly searchService: CrossSessionSearchService;
  readonly decisionStore: FileBackedDecisionStore;

  private legacyLeaseCoordinator?: SingleActiveLeaseCoordinator;
  private loadingLegacyLeaseCoordinator?: Promise<SingleActiveLeaseCoordinator>;
  private readonly lazyLeaseCoordinator: Pick<SingleActiveLeaseCoordinator, keyof SingleActiveLeaseCoordinator> = {
    registerJob: async (input) => (await this.loadLegacyLeaseCoordinator()).registerJob(input),
    getJob: async (id) => (await this.loadLegacyLeaseCoordinator()).getJob(id),
    getLease: async (id) => (await this.loadLegacyLeaseCoordinator()).getLease(id),
    listRuns: async (id) => (await this.loadLegacyLeaseCoordinator()).listRuns(id),
    listCutoverAudit: async (id) => (await this.loadLegacyLeaseCoordinator()).listCutoverAudit(id),
    cutoverJobToPlane1: async (input) => (await this.loadLegacyLeaseCoordinator()).cutoverJobToPlane1(input),
    rollbackJobToLegacy: async (input) => (await this.loadLegacyLeaseCoordinator()).rollbackJobToLegacy(input),
    tryAcquireAndRun: async (input) => (await this.loadLegacyLeaseCoordinator()).tryAcquireAndRun(input),
    renewLease: async (input) => (await this.loadLegacyLeaseCoordinator()).renewLease(input),
    acknowledgeEvent: async (input) => (await this.loadLegacyLeaseCoordinator()).acknowledgeEvent(input),
  };

  get leaseCoordinator(): SingleActiveLeaseCoordinator {
    if (this.ip01) throw new Error('Automation leases are unavailable in IP01');
    // Legacy clients can register jobs before start(). The async public methods
    // share the same coordinator that start() will use.
    return this.legacyLeaseCoordinator ?? this.lazyLeaseCoordinator as SingleActiveLeaseCoordinator;
  }

  readonly runnerCoordinator: RemoteRunnerCoordinator;
  readonly pushDispatcher: MobilePushDispatcher;
  readonly commuteStore: CommuteRemoteStore;

  private executionMode: ExecutionMode;
  private readonly ip01?: Ip01Preview;
  private readonly wb30Enabled: boolean;
  private readonly wb30Runtime: Wb30Runtime | undefined;
  private readonly wb30LiveExecutor?: ByosBackedExecutor;
  private readonly wb30Write = new AsyncLocalStorage<{
    tenantId: string;
    bindingBotId?: string;
    assertAllowed?: () => void;
  } | undefined>();
  private wb30PersistenceClosed = false;
  private readonly wb30EventStreams = new Set<ServerResponse>();
  private readonly wb30ProjectId: string;
  private readonly wb30ActorTokens: ReadonlyArray<
    readonly [
      string,
      Readonly<{
        actor: Wb30ActorContext;
        allowedProjectIds?: readonly string[];
      }>,
    ]
  >;
  private readonly formalExecutorReady: {
    readonly byok: boolean;
    readonly n1x_vllm: boolean;
  };
  private server: Server | null = null;
  private boundAddress: Plane1RuntimeServerAddress | null = null;
  private readonly parentPid: number | null;
  private readonly parentWatchdogIntervalMs: number;
  private readonly onParentDead: (() => void) | null;
  private parentWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private parentShutdownTriggered = false;
  private readonly quotaCollectors: readonly QuotaCollector[];
  private readonly quotaCollectorTimeoutMs: number;
  private readonly quotaRefreshIntervalMs: number;
  private readonly failClosedOnMissingTelemetry: boolean | undefined;
  private readonly inFlightCollectorBySource = new Map<QuotaSourceCli, Promise<void>>();
  private readonly latestCollectorState = new Map<
    QuotaSourceCli,
    { status: QuotaCollectionResult['status']; error: string | null; collectedAt: string }
  >();
  private quotaRefreshTimer: NodeJS.Timeout | null = null;
  private quotaRefreshAbortController: AbortController | null = null;
  private lastQuotaRefreshCompletedAt: string | null = null;
  private stopped = false;
  private readonly startedAtMs = Date.now();
  private readonly serveHostApp: boolean;
  private readonly extraAllowedOrigins: Set<string>;
  private readonly loadedWorkspaces: LoadedBotWorkspace[];
  private readonly messagesByBotId = new Map<string, CockpitMessage[]>();
  private readonly sessions: SessionSummaryItem[] = [];
  /** Bounded insertion-order LRU + TTL map (`runId -> recordedAtMs`) preventing unbounded memory growth. */
  private readonly usedRunIds = new Map<string, number>();
  private readonly maxUsedRunIds: number;
  private readonly usedRunIdTtlMs: number;
  private readonly activeRunAbortControllers = new Map<
    string,
    {
      readonly runId: string;
      readonly botId: string;
      readonly sessionId: string;
      readonly driverId: ByosDriverId;
      readonly controller: AbortController;
    }
  >();
  private readonly screenshotsById = new Map<string, StoredScreenshotEntry>();
  private readonly pendingBrowserConfirmations = new Map<
    string,
    {
      readonly sessionId: string;
      readonly pending: NeedsHumanConfirmationResult;
    }
  >();
  private readonly trackedAutomationJobIds = new Set<string>();
  private cachedHostBundleJs: string | null = null;
  private cachedCockpitCss: string | null = null;

  constructor(options: Plane1RuntimeServerOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    if (!isLoopbackHost(this.host)) {
      throw new Error(
        `Plane1RuntimeServer refuses non-loopback bind host "${this.host}". Bind 127.0.0.1 or localhost only.`,
      );
    }
    this.requestedPort = options.port ?? 0;
    this.executionMode = options.ip01 ? 'byos_internal_self_use' : options.executionMode ?? 'byos_internal_self_use';
    this.formalExecutorReady = {
      byok: options.formalExecutorReady?.byok === true,
      n1x_vllm: options.formalExecutorReady?.n1x_vllm === true,
    };
    const liveRequested = options.wb30EnableLiveByos === undefined
      ? process.env.OPCORBIT_WB30_ENABLE_LIVE_BYOS === '1'
      : options.wb30EnableLiveByos === true;
    // start-host supplies options.ip01 for an IP01 deployment. A test database URL alone is not a host.
    if (liveRequested && (options.ip01 || process.env.IP01_CHANNELS !== undefined || process.env.IP01_ROOT !== undefined)) {
      throw new Error('ERR_IP01_LIVE_BYOS_FORBIDDEN: IP01 isolation mode forbids live BYOS execution.');
    }
    this.wb30Enabled = options.enableWb30 ?? process.env.OPCORBIT_UNIFIED_WORKSPACE === '1';
    const isExistingWb30Runtime = options.wb30 !== undefined && typeof (options.wb30 as Wb30Runtime).dispatch === 'function';
    const enableLive = liveRequested && this.wb30Enabled && !isExistingWb30Runtime && !this.wb30FormalMode;
    this.sessionToken =
      options.sessionToken ?? `p1tok_${crypto.randomBytes(24).toString('hex')}`;
    this.humanConfirmToken =
      options.humanConfirmToken ??
      `p1hcfm_${crypto.randomBytes(24).toString('hex')}`;
    this.humanConfirmHmacSecret =
      options.humanConfirmHmacSecret ??
      `p1hcsec_${crypto.randomBytes(32).toString('hex')}`;
    this.requireSignedHumanTicket = options.requireSignedHumanTicket ?? false;
    this.signingSecret =
      options.signingSecret ?? `p1sig_${crypto.randomBytes(32).toString('hex')}`;
    this.parentPid =
      typeof options.parentPid === 'number' &&
      Number.isInteger(options.parentPid) &&
      options.parentPid > 1
        ? options.parentPid
        : null;
    this.parentWatchdogIntervalMs = Math.max(
      100,
      Math.floor(options.parentWatchdogIntervalMs ?? 2_000),
    );
    this.onParentDead = options.onParentDead ?? null;
    this.tenantId = options.tenantId ?? 'tenant_plane1_local';
    this.defaultActorId = options.defaultActorId ?? 'operator_local';
    this.serveHostApp = options.serveHostApp ?? true;
    this.maxUsedRunIds = Math.max(
      1,
      Math.floor(options.maxUsedRunIds ?? DEFAULT_MAX_USED_RUN_IDS),
    );
    this.usedRunIdTtlMs = Math.max(
      1,
      Math.floor(options.usedRunIdTtlMs ?? DEFAULT_USED_RUN_ID_TTL_MS),
    );
    this.extraAllowedOrigins = new Set([
      ...DEFAULT_DESKTOP_ORIGINS,
      ...(options.allowedOrigins ?? []),
    ]);

    if (options.dataDir) {
      this.dataDir = path.resolve(options.dataDir);
      fs.mkdirSync(this.dataDir, { recursive: true });
      this.ownsTempDataDir = false;
    } else {
      this.dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'opcorbit-plane1-runtime-'),
      );
      this.ownsTempDataDir = true;
    }
    this.consumedConfirmTicketStore = new FileBackedConsumedTicketStore(
      path.join(this.dataDir, 'consumed-confirm-tickets.json'),
    );

    // 1. Runtime Guard: QuotaVelocityGuard + SerialBucketMutex + SessionFenceRegistry
    this.serialMutex = new SerialBucketMutex();
    this.sessionFenceRegistry = new SessionFenceRegistry();
    this.quotaCollectorTimeoutMs =
      typeof options.quotaCollectorTimeoutMs === 'number' && Number.isFinite(options.quotaCollectorTimeoutMs) && options.quotaCollectorTimeoutMs > 0
        ? Math.floor(options.quotaCollectorTimeoutMs)
        : DEFAULT_QUOTA_COLLECTOR_TIMEOUT_MS;
    this.quotaRefreshIntervalMs =
      typeof options.quotaRefreshIntervalMs === 'number' && Number.isFinite(options.quotaRefreshIntervalMs)
        ? Math.floor(options.quotaRefreshIntervalMs)
        : DEFAULT_QUOTA_REFRESH_INTERVAL_MS;
    this.failClosedOnMissingTelemetry = options.failClosedOnMissingTelemetry;
    const collectorCfg = { runner: options.quotaCliRunner, timeoutMs: this.quotaCollectorTimeoutMs };
    const collectors: readonly QuotaCollector[] = options.ip01
      ? []
      : options.quotaCollectors ?? [
          new AgyCliQuotaCollector(collectorCfg),
          ...(enableLive ? [] : [new CodexCliQuotaCollector(collectorCfg)]),
          new GrokCliQuotaCollector(collectorCfg),
        ];
    this.quotaCollectors = collectors;
    this.quotaGuard = new QuotaVelocityGuard({
      collectors,
      serialMutex: this.serialMutex,
    });

    // 2. Guarded BYOS Bridge + 3-Engine Registry (mandatory policyEpochProvider + tokenSignatureVerifier)
    this.byosBridge = new GuardedByosRuntimeBridge({
      quotaGuard: this.quotaGuard,
      serialMutex: this.serialMutex,
      sessionFenceRegistry: this.sessionFenceRegistry,
      initialPolicyEpoch: options.initialPolicyEpoch ?? 1,
      initialControlEpoch: options.initialControlEpoch ?? 1,
    });
    const processGroupController = this.byosBridge.createProcessGroupController({
      gracePeriodMs: 250,
    });
    const bucketLock = this.byosBridge.createBucketLockAdapter('reject');

    this.byosRegistry = new ByosDriverRegistry({ processGroupController, bucketLock });
    if (!options.ip01) {
      const agyDriver = new AgyByosDriver({
        ...(options.byosDrivers?.agy ?? {}),
        policyEpochProvider: this.byosBridge.createPolicyEpochProvider(),
        tokenSignatureVerifier: this.byosBridge.createTokenSignatureVerifier(
          this.signingSecret,
        ),
        bucketLock,
        processGroupController,
      });
      const codexDriver = new CodexByosDriver({
        ...(options.byosDrivers?.codex ?? {}),
        processGroupController,
      });
      const grokDriver = new GrokByosDriver({
        ...(options.byosDrivers?.grok ?? {}),
        processGroupController,
      });
      this.byosRegistry.register(agyDriver).register(codexDriver).register(grokDriver);
    }

    // 3. Git Worktree & Diff Review & GH PR
    this.gitRepository = new InMemoryGitWorktreeRepository();
    const allowedBaseDirs = options.gitAllowedBaseDirs
      ? [...options.gitAllowedBaseDirs, this.dataDir]
      : undefined;
    this.repoRegistry = new RepoRegistry({
      repository: this.gitRepository,
      runner: options.gitProcessRunner,
      allowedBaseDirs,
    });
    this.worktreeManager = new WorktreeManager({
      repository: this.gitRepository,
      runner: options.gitProcessRunner,
      allowedBaseDirs,
    });
    this.diffReviewEngine = new DiffReviewEngine({
      repository: this.gitRepository,
      runner: options.gitProcessRunner,
      allowedBaseDirs,
    });
    this.ghPrService = new GhPrService({
      repository: this.gitRepository,
      runner: options.ghProcessRunner ?? options.gitProcessRunner,
      allowManualMerge: options.allowManualPrMerge === true,
      verifyHumanConfirmationToken:
        options.allowManualPrMerge === true
          ? async (token) => token.trim().length > 0
          : undefined,
    });

    // 4. Guarded Browser Ops Engine with persistent FileBackedConsumedReceiptStore
    const browserArtifactDir = path.join(this.dataDir, 'browser-ops');
    fs.mkdirSync(browserArtifactDir, { recursive: true });
    const browserEngineOptions: Omit<BrowserOpsEngineOptions, 'policy'> & {
      policy?: Omit<BrowserOpsPolicyConfig, 'consumedReceiptStore'>;
      receiptStorePath: string;
    } = {
      artifactDir: browserArtifactDir,
      headless: options.browserOpsHeadless ?? true,
      receiptStorePath: path.join(browserArtifactDir, 'consumed-receipts.json'),
      policy: {
        confirmationSecret: this.signingSecret,
        allowLocalhost: true,
        ...(options.browserOpsPolicy ?? {}),
      },
    };
    this.browserOpsBundle = createGuardedBrowserOpsEngine(browserEngineOptions);

    // 5. Isolation & Bots: BotWorkspaceLoader + OrchestrationEngine + CrossSessionSearchService + FileBackedDecisionStore
    const botsRootDir =
      options.botsRootDir ?? path.join(this.dataDir, 'bots-fleet');
    if (!fs.existsSync(path.join(botsRootDir, 'cos', 'SOUL.md'))) {
      scaffoldDefaultBotFleet(botsRootDir);
    }
    this.botLoader = new BotWorkspaceLoader(botsRootDir);
    this.loadedWorkspaces = this.botLoader.loadStandardFleet({
      failOnSensitiveWarning: true,
    });
    for (const ws of this.loadedWorkspaces) {
      this.messagesByBotId.set(ws.id, []);
      this.sessions.push({
        id: `sess_${ws.slug}_primary`,
        title: `${ws.displayName} 主会话`,
        botId: ws.id,
        updatedAt: ws.loadedAt,
        status: 'active',
      });
    }

    this.orchestrationEngine = new OrchestrationEngine();
    this.searchService = new CrossSessionSearchService();
    this.decisionStore = new FileBackedDecisionStore(
      path.join(this.dataDir, 'decisions-state.json'),
      {
        initialPolicyEpoch: options.initialPolicyEpoch ?? 1,
        initialControlEpoch: options.initialControlEpoch ?? 1,
        persistWriter: options.decisionPersistWriter,
      },
    );

    // Legacy cockpit automation views have their own coordinator. IP01 dispatch never uses it.
    if (!options.ip01) {
      this.legacyLeaseCoordinator = options.leaseCoordinator;
      for (const jobId of options.automationJobIds ?? []) {
        this.trackedAutomationJobIds.add(jobId);
      }
    }

    // 7. Remote Runner Coordinator (Plane 1 only, containment policy enforced)
    this.runnerCoordinator =
      options.runnerCoordinator ??
      new RemoteRunnerCoordinator({
        sharedSecret:
          options.runnerSharedSecret ??
          `runner_secret_${crypto.randomBytes(16).toString('hex')}`,
        dispatchLedgerDir: this.ownsTempDataDir
          ? undefined
          : path.join(this.dataDir, 'runner-dispatch-ledger'),
      });

    this.wb30ProjectId = options.ip01?.projectId ?? options.wb30ProjectId ?? 'proj_default';
    this.wb30ActorTokens = Object.entries(options.wb30ActorTokens ?? {});
    if (this.wb30Enabled) {
      if (enableLive) {
        this.wb30LiveExecutor = new ByosBackedExecutor({
          byosRegistry: this.byosRegistry,
          byosBridge: this.byosBridge,
          quotaGuard: this.quotaGuard,
          serialMutex: this.serialMutex,
          channelAuthSecret: this.signingSecret,
          getExecutionMode: () => this.executionMode,
          resolveCwd: ({ tenantId, botId, space }) => {
            // Keep CLI working files out of the directory containing the runtime snapshot.
            const key = crypto.createHash('sha256').update(JSON.stringify([tenantId, botId, space])).digest('hex');
            const cwd = path.join(this.dataDir, 'wb30-cli', key);
            fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
            return cwd;
          },
          waitForSourceQuota: async ({ driverId, providerFamily }) => {
            const family = providerFamily === '3p' ? '3p' : driverId === 'agy' ? 'gemini' : 'grok';
            await this.initialSourceQuota(driverId, family);
          },
          // A missing collector is itself missing telemetry. Only an explicit opt-out relaxes WB30.
          failClosedMissingTelemetrySources: new Set(this.failClosedOnMissingTelemetry === false ? [] : ['agy', 'grok']),
        });
      }
      const resolvedWb30StateFile =
        options.wb30StateFile === null
          ? undefined
          : options.wb30StateFile ??
            (this.ownsTempDataDir ? undefined : path.join(this.dataDir, 'wb30-state.json'));
      const wb30RuntimeOptions: Wb30RuntimeOptions | undefined = isExistingWb30Runtime
        ? undefined
        : {
            ...(options.wb30 as Wb30RuntimeOptions | undefined),
            liveExecutor: this.wb30LiveExecutor,
            ...(resolvedWb30StateFile && !(options.wb30 as Wb30RuntimeOptions | undefined)?.stateFile
              ? { stateFile: resolvedWb30StateFile }
              : {}),
          };
      const wb30Runtime = wb30RuntimeOptions
        ? this.createHostedWb30Runtime(wb30RuntimeOptions)
        : (options.wb30 as Wb30Runtime);
      this.wb30Runtime = wb30Runtime;
      if (!isExistingWb30Runtime) this.initializeLiveByosConnections(wb30Runtime, Boolean(options.ip01));

      const ownerWb30Actor: Wb30ActorContext = {
        tenantId: this.tenantId,
        actorId: this.defaultActorId,
        role: 'owner',
        deploymentId: options.ip01 ? options.ip01.host.status().deploymentId : 'plane1-local',
        bootGeneration: options.ip01 ? options.ip01.host.status().bootGeneration : 1,
        policyEpoch: this.decisionStore.getCurrentPolicyEpoch(),
        controlEpoch: this.decisionStore.getCurrentControlEpoch(),
      };
      if (
        !isExistingWb30Runtime &&
        !wb30Runtime.restoredFromSnapshot &&
        !wb30Runtime.host.isActorRevoked(ownerWb30Actor.tenantId, ownerWb30Actor.actorId)
      ) {
        wb30Runtime.host.grantActor(ownerWb30Actor, {
          allowedProjectIds: [this.wb30ProjectId],
        });
      }
      for (const [, entry] of this.wb30ActorTokens) {
        if (!wb30Runtime.host.isActorRevoked(entry.actor.tenantId, entry.actor.actorId)) {
          wb30Runtime.host.grantActor(entry.actor, {
            allowedProjectIds: entry.allowedProjectIds ?? [],
          });
        }
      }
      if (!isExistingWb30Runtime && !wb30Runtime.restoredFromSnapshot) {
        const projectSpace = { kind: 'project' as const, projectId: this.wb30ProjectId };
        const personalSpace = { kind: 'personal' as const };
        const seededAt = wb30Runtime.host.clock.nowIso();
        wb30Runtime.accessStore.setSubjectPolicy({
          tenantId: this.tenantId,
          actorId: this.defaultActorId,
          toolModes: {
            attachment: 'allow',
            web: 'allow',
            write: 'allow',
            send: 'deny',
          },
        });
        for (const space of [projectSpace, personalSpace]) {
          wb30Runtime.accessStore.setProjectPolicy({
            tenantId: this.tenantId,
            space,
            toolModes: {
              attachment: 'allow',
              web: 'allow',
              write: 'allow',
              send: 'deny',
            },
          });
        }
        wb30Runtime.modelStore.seedConnection({
          tenantId: this.tenantId,
          connectionId: 'conn-offline-stub',
          label: '本地离线模拟连接',
          status: 'available',
          executionChannel: 'offline-stub',
          supportedModelIds: ['gemini-4-neon', 'gpt-6.3-astra', 'claude-opus-5.5', 'offline-stub-default'],
          allowedBillingOwners: ['owner_personal', 'team_project'],
          supportedCurrencies: ['CNY', 'USD'],
          updatedAt: seededAt,
        });
        wb30Runtime.modelStore.seedOwnerBudget({
          tenantId: this.tenantId,
          billingOwner: 'owner_personal',
          currency: 'CNY',
          limitCents: 50_000,
          updatedAt: seededAt,
        });
        wb30Runtime.modelStore.seedOwnerBudget({
          tenantId: this.tenantId,
          billingOwner: 'team_project',
          currency: 'CNY',
          limitCents: 200_000,
          updatedAt: seededAt,
        });
        for (const ws of this.loadedWorkspaces) {
          const defaultPrompt = `你是 ${ws.displayName}（${ws.slug}），严格基于已核对依据输出结论。`;
          wb30Runtime.directoryStore.seedBot({
            botId: ws.id,
            tenantId: this.tenantId,
            ownerActorId: this.defaultActorId,
            space: projectSpace,
            allowedSpaces: [projectSpace, personalSpace],
            name: ws.displayName,
            responsibility: ws.slug,
            systemPrompt: defaultPrompt,
            outputFormat: '结构化摘要',
            lifecycle: 'active',
            runtime: 'idle',
            botRevision: 'botrev-1',
            permissionRevision: 'perm-v1',
            modelRevision: 'modelrev-1',
            knowledgeRevision: 'kbrev-1',
            policyEpoch: ownerWb30Actor.policyEpoch,
            defaultModelId: 'gemini-4-neon',
            sourceMode: 'seeded',
            createdByActorId: this.defaultActorId,
            createdAt: seededAt,
            updatedAt: seededAt,
          });
          wb30Runtime.roleStore.seedRole({
            botId: ws.id,
            tenantId: this.tenantId,
            ownerActorId: this.defaultActorId,
            space: projectSpace,
            allowedSpaces: [projectSpace, personalSpace],
            botVersion: 1,
            botRevision: 'botrev-1',
            name: ws.displayName,
            description: ws.slug,
            instruction: defaultPrompt,
            roleLabel: ws.slug,
            policyEpoch: ownerWb30Actor.policyEpoch,
            createdByActorId: this.defaultActorId,
            createdAt: seededAt,
            updatedAt: seededAt,
          });
          wb30Runtime.accessStore.seedBotAccess({
            botId: ws.id,
            tenantId: this.tenantId,
            ownerActorId: this.defaultActorId,
            permissionVersion: 1,
            permissionRevision: 'perm-v1',
            policyEpoch: ownerWb30Actor.policyEpoch,
            skills: [
              { skillId: 'verify', label: '资料核查', description: '核对选定资料，附上出处。', enabled: true, editable: true },
              { skillId: 'compare', label: '方案对比', description: '整理差异、风险和待确认项。', enabled: true, editable: true },
            ],
            tools: [
              { toolId: 'attachment', label: '读取附件', description: '只读取当前会话中选择的材料。', mode: 'allow', ceilingMode: 'allow', requiresWriteRole: false },
              { toolId: 'web', label: '联网查证', description: '使用获准的搜索工具。', mode: 'confirm', ceilingMode: 'allow', requiresWriteRole: false },
              { toolId: 'write', label: '写入项目文件', description: '仅限已加入的项目。', mode: 'allow', ceilingMode: 'allow', requiresWriteRole: true },
              { toolId: 'send', label: '对外发送', description: '包括邮件和邀请。', mode: 'deny', ceilingMode: 'deny', requiresWriteRole: true },
            ],
            locations: [projectSpace, personalSpace],
            createdAt: seededAt,
            updatedAt: seededAt,
          });
          wb30Runtime.modelStore.seedBotModel({
            botId: ws.id,
            tenantId: this.tenantId,
            ownerActorId: this.defaultActorId,
            space: projectSpace,
            allowedSpaces: [projectSpace, personalSpace],
            modelVersion: 1,
            modelRevision: 'modelrev-1',
            policyEpoch: ownerWb30Actor.policyEpoch,
            defaultModelId: 'gemini-4-neon',
            connectionId: 'conn-offline-stub',
            budgetCents: 5_000,
            currency: 'CNY',
            billingOwner: 'owner_personal',
            unavailablePolicyId: 'ask',
            createdAt: seededAt,
            updatedAt: seededAt,
          });
          wb30Runtime.knowledgeStore.seedBot({
            tenantId: this.tenantId,
            botId: ws.id,
            ownerActorId: this.defaultActorId,
            allowedSpaces: [projectSpace, personalSpace],
            knowledgeVersion: 1,
            knowledgeRevision: 'kbrev-1',
            policyEpoch: ownerWb30Actor.policyEpoch,
            updatedAt: seededAt,
          });
        }
        wb30Runtime.flushSnapshot();
      }
    } else {
      this.wb30Runtime = undefined;
    }

    if (options.ip01) {
      this.ip01 = new Ip01Preview(options.ip01, this.tenantId, this.defaultActorId, this.dataDir,
        this.decisionStore, (botId) => this.loadedWorkspaces.some((bot) => bot.id === botId),
        this.wb30Runtime);
    }

    // 8. Mobile Push Dispatcher + CommuteRemoteStore (F07 / C01 guarded)
    this.pushDispatcher = new MobilePushDispatcher({
      transports: [new InMemoryPushTransport('expo')],
    });
    const commuteBackend: CommuteBackendAdapter = {
      fetchAuthoritativeState: async () => {
        const currentEpoch = this.decisionStore.getCurrentControlEpoch();
        const cards: MobileNeedsYouCard[] = [];
        for (const card of this.decisionStore.listCards()) {
          cards.push(await this.mapDecisionCardToMobileCard(card));
        }
        return {
          ok: true,
          httpStatus: 200,
          serverVersion: Date.now(),
          controlEpoch: currentEpoch,
          syncedAt: new Date().toISOString(),
          cards,
          runs: Array.from(this.activeRunAbortControllers.values()).map(
            (r) => ({
              dispatchId: r.runId,
              nodeId: 'local-plane1',
              title: `${this.resolveBotName(r.botId)} (${r.driverId})`,
              status: 'running' as const,
              controlEpoch: currentEpoch,
              startedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          ),
        };
      },
      submitNeedsYouDecision: async (params) => {
        try {
          const card = this.decisionStore.getCard(params.cardId);
          // P0-2: NEVER auto-initiate double confirmation on the server!
          // High-risk irreversible cards require explicit two-stage challenge-response.
          if (params.decision === 'approve' && card.requiresDoubleConfirm) {
            return {
              ok: false,
              httpStatus: 403,
              errorCode: 'DOUBLE_CONFIRM_REQUIRED',
              message:
                'High-risk irreversible decision requires explicit two-stage challenge-response via /initiate-confirm + /submit.',
            };
          }
          const attempt = this.recordDecision(card, {
            entry: 'mobile',
            sourceOperationId: params.operationId,
            reportSource: await this.ip01?.decisionSource(card.id),
            intent: params.decision,
            expectedVersion: params.ifMatchVersion,
            expectedPolicyEpoch: params.expectedPolicyEpoch ?? card.policyEpoch,
            rationale: params.note,
            byosEvidence: {
              displayedNotice: params.displayedNotice,
              audit: {
                internalSelfUseNotice: IP01_INTERNAL_NOTICE,
                retryInterceptionSupported: false,
                externalCustomerDeliveryBlocked: true,
              },
            },
          });
          const original = this.decisionStore.getCard(card.id);
          await this.ip01?.formal.applyDecision(original, attempt);
          if (!attempt.decisionId || attempt.outcome !== 'committed') {
            const status = attempt.freezeReason ? 412 : 409;
            return { ok: false, httpStatus: status, errorCode: attempt.code ?? 'DECISION_RECEIPT_UNVERIFIED', message: '请查询原决定。' };
          }
          return {
            ok: true,
            httpStatus: 200,
            receipt: {
              persisted: true,
              receiptId: attempt.decisionId,
              cardId: original.id,
              operationId: params.operationId,
              decision: params.decision,
              persistedAt: original.decidedAt ?? original.updatedAt,
              serverVersion: original.version,
              controlEpoch: original.controlEpoch,
            },
          };
        } catch (err) {
          if (
            err instanceof DecisionRevokedError ||
            err instanceof StalePolicyEpochError
          ) {
            return {
              ok: false,
              httpStatus: 401,
              revoked: true,
              clearClientCache: true,
              errorCode: err.code,
              message: err.message,
            };
          }
          return {
            ok: false,
            httpStatus: 409,
            errorCode:
              err instanceof DecisionCardError
                ? err.code
                : 'DECISION_SUBMIT_FAILED',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },
    };
    this.commuteStore = new CommuteRemoteStore({
      backend: commuteBackend,
      auditCompetingAnswers: Boolean(this.ip01),
      pushDispatcher: this.pushDispatcher,
    });
  }

  getAddress(): Plane1RuntimeServerAddress | null {
    return this.boundAddress;
  }

  getExecutionMode(): ExecutionMode {
    return this.executionMode;
  }

  setExecutionMode(mode: ExecutionMode): void {
    // Catalog visibility is an HTTP projection. Never replace a transactional model snapshot here.
    this.executionMode = mode;
  }

  private get wb30FormalMode(): boolean {
    return this.executionMode !== 'byos_internal_self_use' || this.formalExecutorReady.byok || this.formalExecutorReady.n1x_vllm;
  }

  private get wb30LiveByosEnabled(): boolean {
    return Boolean(this.wb30LiveExecutor) && !this.wb30FormalMode && !this.stopped;
  }

  private createHostedWb30Runtime(options: Wb30RuntimeOptions): Wb30Runtime {
    if (!options.liveExecutor) return createWb30Runtime(options);
    const { stateFile } = options;
    const snapshot = options.snapshot ?? (stateFile && fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : undefined);
    const host = options.host ?? createInMemoryWb30CoreHost({ ...options, snapshot });
    const transactionRunner: TransactionRunnerPort = {
      runInTransaction: fn => host.transactionRunner.runInTransaction(async tx => {
        const write = this.wb30Write.getStore();
        if (!write) return fn(tx);
        // Take the baseline under the queue lock. Only a new write can advance a model
        // revision or append a run. Replays, denied audits and terminal callbacks stay valid.
        const { tenantId, bindingBotId } = write;
        const { thread, modelStore } = runtime;
        const revision = bindingBotId && (await modelStore.getBotModel(tenantId, bindingBotId))?.modelRevision;
        const runCount = bindingBotId ? 0 : thread.getRunCount(tenantId);
        const assertAllowed = () => {
          if (!this.wb30FormalMode) return;
          const changed = bindingBotId
            ? modelStore.captureSnapshot().botModels.some(m => m.tenantId === tenantId && m.botId === bindingBotId &&
              m.modelRevision !== revision && m.connectionId.startsWith('conn-byos-'))
            : thread.getRunCount(tenantId) > runCount && thread.captureSnapshot().runs
              .filter(r => r.tenantId === tenantId).slice(runCount).some(r => r.actualExecutionChannel === 'byos_internal_self_use');
          if (changed) throw new Wb30FormalModeConflictError();
        };
        const result = await this.wb30Write.run({ ...write, assertAllowed }, () => fn(tx));
        if (!stateFile) assertAllowed();
        return result;
      }),
    };
    const runtime = createWb30Runtime({
      ...options, snapshot,
      host: {
        ...host, transactionRunner,
        serializeSnapshot: () => {
          // Check before synchronous publication, never after a successful rename.
          if (stateFile && this.wb30PersistenceClosed) throw new Error('ERR_WB30_PERSISTENCE_CLOSED');
          if (stateFile) this.wb30Write.getStore()?.assertAllowed?.();
          return host.serializeSnapshot();
        },
      },
    });
    return runtime;
  }

  private initializeLiveByosConnections(runtime: Wb30Runtime, ip01: boolean): void {
    const { modelStore } = runtime;
    const drivers = [
      { connectionId: 'conn-byos-agy', label: 'Agy CLI', supportedModelIds: ['gemini-4-neon', 'claude-opus-5-5'] },
      { connectionId: 'conn-byos-grok', label: 'Grok CLI', supportedModelIds: ['grok-4.7'] },
    ];
    // A snapshot is never an opt-in. Keep old bindings for readback but never silently reroute them.
    if (runtime.restoredFromSnapshot || ip01 || this.wb30FormalMode) {
      const snapshot = modelStore.captureSnapshot();
      const connections = snapshot.connections.filter(c => {
        if (c.executionChannel !== 'byos_internal_self_use' && !c.connectionId.startsWith('conn-byos-')) return true;
        return !ip01 && c.tenantId === this.tenantId && drivers.some(d => d.connectionId === c.connectionId);
      });
      if (connections.length !== snapshot.connections.length) modelStore.restoreSnapshot({ ...snapshot, connections });
      if (!this.wb30LiveByosEnabled) {
        for (const c of connections) {
          if (c.connectionId.startsWith('conn-byos-')) {
            modelStore.setConnectionStatus(c.tenantId, c.connectionId, 'unavailable', 'live_byos_disabled');
          }
        }
      }
    }
    if (!this.wb30LiveByosEnabled) return;
    for (const driver of drivers) {
      modelStore.seedConnection({
        ...driver, tenantId: this.tenantId, status: 'available', executionChannel: 'byos_internal_self_use',
        allowedSpaces: [{ kind: 'project', projectId: this.wb30ProjectId }, { kind: 'personal' }],
        allowedBillingOwners: ['owner_personal', 'team_project'],
      });
    }
  }

  trackAutomationJobId(jobId: string): void {
    this.trackedAutomationJobIds.add(jobId);
  }

  private async loadLegacyLeaseCoordinator(): Promise<SingleActiveLeaseCoordinator> {
    if (!this.ip01 && !this.legacyLeaseCoordinator) {
      this.loadingLegacyLeaseCoordinator ??= (async () => {
        const { SingleActiveLeaseCoordinator } = await import('../../plane1-automation-daemon/src/lease-coordinator.js');
        this.legacyLeaseCoordinator = new SingleActiveLeaseCoordinator();
        return this.legacyLeaseCoordinator;
      })();
      return this.loadingLegacyLeaseCoordinator;
    }
    if (!this.legacyLeaseCoordinator) throw new Error('Automation leases are unavailable in IP01');
    return this.legacyLeaseCoordinator;
  }

  async start(): Promise<Plane1RuntimeServerAddress>;
  async start(verifyStartup: (initialize: () => void) => boolean): Promise<Plane1RuntimeServerAddress | null>;
  async start(verifyStartup?: (initialize: () => void) => boolean): Promise<Plane1RuntimeServerAddress | null> {
    if (this.stopped) throw new Error('ERR_PLANE1_RUNTIME_STOPPED');
    if (this.server && this.boundAddress) {
      return this.boundAddress;
    }

    if (!this.ip01) await this.loadLegacyLeaseCoordinator();

    // Non-IP01 initial quota refresh runs asynchronously after listen so start() never stalls
    if (this.ip01) this.ip01.host.recordStartupRefreshSuppressed();

    let startupVerified = verifyStartup === undefined;
    const srv = createServer((req, res) => {
      if (!startupVerified) {
        this.sendJson(res, 423, { ok: false, code: 'IP01_STARTUP_UNVERIFIED' });
        return;
      }
      void this.handleRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          if (this.ip01?.host.status().state === 'readonly_pending_verification') {
            this.sendJson(res, 423, ip01ReadonlyBody(this.ip01.host));
            return;
          }
          this.sendJson(res, 500, {
            ok: false,
            code: 'ERR_INTERNAL_SERVER_ERROR',
            message: this.ip01 ? '状态待核。' : err instanceof Error ? err.message : String(err),
          });
        } else {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.requestedPort, this.host, () => {
        srv.off('error', reject);
        resolve();
      });
    });

    if (verifyStartup) {
      try {
        startupVerified = verifyStartup(() => this.ip01?.formal.start());
      } finally {
        if (!startupVerified) {
          await new Promise<void>((resolve) => {
            srv.close(() => resolve());
            srv.closeAllConnections();
          });
        }
      }
      if (!startupVerified) return null;
    }

    const addr = srv.address() as AddressInfo;
    this.server = srv;
    this.boundAddress = {
      host: this.host,
      port: addr.port,
      url: `http://${this.host}:${addr.port}`,
    };
    if (!verifyStartup && this.ip01?.host.status().state === 'ready') this.ip01.formal.start();
    if (!this.ip01 && this.quotaCollectors.length > 0) {
      this.quotaRefreshAbortController = new AbortController();
      void this.triggerQuotaRefresh();
      this.startQuotaRefreshTimer();
    }
    this.startParentWatchdog();
    return this.boundAddress;
  }

  private startQuotaRefreshTimer(): void {
    if (this.ip01 || this.quotaCollectors.length === 0 || this.quotaRefreshIntervalMs <= 0 || this.quotaRefreshTimer) return;
    this.quotaRefreshTimer = setInterval(() => {
      if (!this.stopped) void this.triggerQuotaRefresh();
    }, this.quotaRefreshIntervalMs);
    this.quotaRefreshTimer.unref();
  }

  private triggerQuotaRefresh(sources?: readonly QuotaSourceCli[]): Promise<void> {
    if (this.stopped || this.ip01 || this.quotaCollectors.length === 0) return Promise.resolve();
    const targets = sources ? this.quotaCollectors.filter((c) => sources.includes(c.sourceCli)) : this.quotaCollectors;
    if (targets.length === 0) return Promise.resolve();
    if (!this.quotaRefreshAbortController || this.quotaRefreshAbortController.signal.aborted) {
      this.quotaRefreshAbortController = new AbortController();
    }
    const abortSignal = this.quotaRefreshAbortController.signal;
    const tasks: Promise<void>[] = [];
    for (const collector of targets) {
      const sourceCli = collector.sourceCli;
      const existing = this.inFlightCollectorBySource.get(sourceCli);
      if (existing) { tasks.push(existing); continue; }
      let task!: Promise<void>;
      task = (async () => {
        const startedAt = Date.now();
        let result: QuotaCollectionResult;
        try {
          result = await collector.collect({ timeoutMs: this.quotaCollectorTimeoutMs, signal: abortSignal });
        } catch (err) {
          result = {
            sourceCli, collectedAt: new Date().toISOString(), status: 'degraded', buckets: [],
            latencyMs: Math.max(0, Date.now() - startedAt),
            degradedReason: err instanceof Error ? err.message : String(err),
          };
        }
        if (this.stopped || abortSignal.aborted) return;
        this.quotaGuard.ingestCollectionResult(result);
        this.latestCollectorState.set(sourceCli, {
          status: result.status,
          error: result.status === 'ok' ? null : (result.degradedReason ?? `collector_${result.status}`),
          collectedAt: result.collectedAt || new Date().toISOString(),
        });
        this.lastQuotaRefreshCompletedAt = new Date().toISOString();
      })().finally(() => {
        if (this.inFlightCollectorBySource.get(sourceCli) === task) this.inFlightCollectorBySource.delete(sourceCli);
      });
      this.inFlightCollectorBySource.set(sourceCli, task);
      tasks.push(task);
    }
    return Promise.all(tasks).then(() => undefined);
  }

  private getLatestCollectorHealth(sourceCli: QuotaSourceCli, snapshot: QuotaTrafficLightSnapshot) {
    const latest = this.latestCollectorState.get(sourceCli);
    if (latest) return latest;
    const snap = snapshot.collectors.find((c) => c.sourceCli === sourceCli);
    return snap
      ? { status: snap.status, error: snap.status === 'ok' ? null : (snap.degradedReason ?? `collector_${snap.status}`), collectedAt: snap.collectedAt }
      : null;
  }

  private isQuotaCacheExpired(): boolean {
    if (this.ip01 || this.quotaCollectors.length === 0) return false;
    const ttl = this.quotaRefreshIntervalMs > 0 ? this.quotaRefreshIntervalMs : DEFAULT_QUOTA_REFRESH_INTERVAL_MS;
    const lastMs = this.lastQuotaRefreshCompletedAt ? Date.parse(this.lastQuotaRefreshCompletedAt) : Number.NaN;
    return Number.isNaN(lastMs) || Date.now() - lastMs >= ttl;
  }

  private buildQuotaRefreshStatus(snapshot: QuotaTrafficLightSnapshot): Plane1QuotaRefreshStatus {
    const refreshing = this.inFlightCollectorBySource.size > 0;
    const sources = new Set<QuotaSourceCli>([
      ...this.quotaCollectors.map((c) => c.sourceCli),
      ...this.latestCollectorState.keys(),
      ...snapshot.collectors.map((c) => c.sourceCli),
    ]);
    const collectorErrors: Partial<Record<QuotaSourceCli, string>> = {};
    let hasError = false;
    for (const sourceCli of sources) {
      const health = this.getLatestCollectorHealth(sourceCli, snapshot);
      if (health && health.status !== 'ok') {
        hasError = true;
        collectorErrors[sourceCli] = health.error ?? `collector_${health.status}`;
      }
    }
    const state: Plane1QuotaRefreshStatus['state'] = refreshing
      ? 'refreshing'
      : hasError ? 'degraded'
        : this.lastQuotaRefreshCompletedAt !== null || snapshot.buckets.length > 0 ? 'ready' : 'idle';
    return { state, refreshing, stale: hasError || this.isQuotaCacheExpired(), lastCompletedAt: this.lastQuotaRefreshCompletedAt, collectorErrors };
  }

  private shouldFailClosedForSource(sourceCli: QuotaSourceCli): boolean {
    if (this.failClosedOnMissingTelemetry !== undefined) return this.failClosedOnMissingTelemetry;
    return sourceCli !== 'codex' && this.quotaCollectors.some(c => c.sourceCli === sourceCli);
  }

  // Both HTTP paths join the same initial collection. Cancelling one waiter never aborts the shared refresh.
  private initialSourceQuota(source: QuotaSourceCli, family: QuotaProviderFamily): Promise<void> | undefined {
    if (!this.quotaCollectors.some(c => c.sourceCli === source) ||
        this.quotaGuard.getTrafficLightSnapshot().buckets.some(b => b.sourceCli === source && b.providerFamily === family)) {
      return undefined;
    }
    if (!this.inFlightCollectorBySource.has(source) && !this.latestCollectorState.has(source)) {
      void this.triggerQuotaRefresh([source]);
    }
    return this.inFlightCollectorBySource.get(source);
  }

  private isResponseDisconnected(res: ServerResponse): boolean {
    return res.destroyed || res.writableEnded || Boolean(res.socket?.destroyed);
  }

  private async waitForQuotaWithCancel(
    promise: Promise<void>,
    res: ServerResponse,
  ): Promise<'completed' | 'disconnected' | 'stopped'> {
    if (this.stopped) return 'stopped';
    if (this.isResponseDisconnected(res)) return 'disconnected';
    const abortSignal = this.quotaRefreshAbortController?.signal;
    if (abortSignal?.aborted) return 'stopped';
    let settled = false;
    let onResClose: (() => void) | null = null;
    let onAbort: (() => void) | null = null;
    try {
      return await new Promise<'completed' | 'disconnected' | 'stopped'>((resolve) => {
        const finish = (outcome: 'completed' | 'disconnected' | 'stopped') => {
          if (!settled) { settled = true; resolve(outcome); }
        };
        onResClose = () => { if (!res.writableEnded) finish('disconnected'); };
        res.once('close', onResClose);
        if (abortSignal) {
          onAbort = () => finish('stopped');
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }
        void promise.then(
          () => finish(this.stopped || abortSignal?.aborted ? 'stopped' : this.isResponseDisconnected(res) ? 'disconnected' : 'completed'),
          () => finish(this.stopped ? 'stopped' : 'completed'),
        );
      });
    } finally {
      if (onResClose) res.off('close', onResClose);
      if (abortSignal && onAbort) abortSignal.removeEventListener('abort', onAbort);
    }
  }

  private startParentWatchdog(): void {
    if (!this.parentPid || this.parentWatchdogTimer) {
      return;
    }
    const targetParentPid = this.parentPid;
    const initialPpid = process.ppid;
    const isParentAlive = (): boolean => {
      // If our original direct parent died and OS reparented us to PID 1, parent is dead.
      if (initialPpid === targetParentPid && process.ppid !== targetParentPid) {
        return false;
      }
      try {
        process.kill(targetParentPid, 0);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return code === 'EPERM';
      }
    };

    const timer = setInterval(() => {
      if (this.parentShutdownTriggered) return;
      if (!isParentAlive()) {
        this.parentShutdownTriggered = true;
        this.stopParentWatchdog();
        void this.stop().finally(() => {
          this.onParentDead?.();
        });
      }
    }, this.parentWatchdogIntervalMs);
    timer.unref();
    this.parentWatchdogTimer = timer;
  }

  private stopParentWatchdog(): void {
    if (this.parentWatchdogTimer) {
      clearInterval(this.parentWatchdogTimer);
      this.parentWatchdogTimer = null;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopParentWatchdog();
    for (const res of this.wb30EventStreams) {
      if (!this.isResponseDisconnected(res)) res.end();
    }
    this.wb30EventStreams.clear();
    if (this.quotaRefreshTimer) { clearInterval(this.quotaRefreshTimer); this.quotaRefreshTimer = null; }
    this.quotaRefreshAbortController?.abort('server_shutdown');
    this.quotaRefreshAbortController = null;
    const srv = this.server;
    this.server = null;
    this.boundAddress = null;
    const httpClosed = srv && new Promise<void>((resolve) => {
      srv.close(() => resolve());
      if (this.ip01 || this.wb30LiveExecutor) srv.closeAllConnections();
    });
    let shutdownError: unknown;
    const shutdown = this.wb30LiveExecutor?.shutdownAll()
      .catch(error => { shutdownError = error; })
      .finally(() => { this.wb30PersistenceClosed = true; });
    if (this.inFlightCollectorBySource.size > 0) {
      let settleTimer: NodeJS.Timeout | null = null;
      const settle = new Promise<void>((r) => { settleTimer = setTimeout(r, DEFAULT_QUOTA_STOP_SETTLE_MS); settleTimer.unref(); });
      await Promise.race([Promise.allSettled(this.inFlightCollectorBySource.values()).then(() => undefined), settle]).catch(() => {});
      if (settleTimer) clearTimeout(settleTimer);
      this.inFlightCollectorBySource.clear();
    }
    await shutdown;
    await this.ip01?.formal.stop();
    // Abort any active turns & terminate managed child process groups
    for (const active of this.activeRunAbortControllers.values()) {
      active.controller.abort('server_shutdown');
    }
    this.activeRunAbortControllers.clear();
    const procs = this.byosBridge.getActiveProcesses();
    await Promise.all(
      procs.map((rec) =>
        this.byosBridge
          .revokeAndKillProcessGroup(rec, 'manual_kill')
          .catch(() => {}),
      ),
    );

    // Close BrowserOps sessions & Chromium browser cleanly
    await this.browserOpsBundle.engine.closeAllSessions().catch(() => {});

    // Stop runner heartbeat monitor if active
    this.runnerCoordinator.stopHeartbeatMonitor();

    await httpClosed;

    if (this.ownsTempDataDir && fs.existsSync(this.dataDir)) {
      fs.rmSync(this.dataDir, { recursive: true, force: true });
    }
    if (shutdownError) throw shutdownError;
  }

  private resolveBotName(botId: string): string {
    const ws = this.loadedWorkspaces.find((b) => b.id === botId || b.slug === botId);
    return ws?.displayName ?? botId;
  }

  private async mapDecisionCardToMobileCard(card: DecisionCard): Promise<MobileNeedsYouCard> {
    const statusMap: Record<DecisionCard['status'], MobileNeedsYouCard['status']> = {
      read: 'pending',
      pending_verify: 'pending',
      approved_persisted: 'approved',
      rejected: 'rejected',
      revoked: 'invalidated',
    };
    let decisionState: MobileNeedsYouCard['decisionState'];
    if (card.status === 'revoked') decisionState = 'execution_revoked';
    if (card.status === 'rejected') decisionState = 'rejected';
    if (card.status === 'approved_persisted') {
      const { intent, adoptionVerified } = await this.decisionProjection(card);
      if (intent === 'adopt_report' && adoptionVerified !== false) decisionState = 'report_adopted';
      else if (intent === 'review_report') decisionState = 'report_review_authorized';
      else if (intent === 'defer') decisionState = 'deferred';
      else decisionState = 'recorded_execution_pending';
    }
    return {
      cardId: card.id,
      sessionId: `sess_${card.botId}`,
      title: card.title,
      summary: card.summary,
      actionKind:
        card.riskLevel === 'high_irreversible' ? 'release' : 'approve',
      status: statusMap[card.status],
      decisionState,
      version: card.version,
      serverReceiptId: card.serverReceiptId,
      updatedAt: card.updatedAt,
    };
  }

  private async listAllTenantWorktrees() {
    const repos = await this.gitRepository.listRepos(this.tenantId);
    const all = [];
    for (const repo of repos) {
      const wts = await this.gitRepository.listWorktreesByRepo(repo.id, {
        tenantId: this.tenantId,
      });
      all.push(...wts);
    }
    return { repos, worktrees: all };
  }

  private decisionPermission(cardId: string): DecisionPermission {
    // The authenticated local runtime token grants only its configured owner principal.
    return {
      cardId,
      canView: true,
      canDecide: true,
      checkedAt: new Date().toISOString(),
      policyEpoch: this.decisionStore.getCurrentPolicyEpoch(),
      controlEpoch: this.decisionStore.getCurrentControlEpoch(),
    };
  }

  private decisionIntent(card: DecisionCard): DecisionIntent | undefined {
    const lookup = this.decisionStore.lookupDecision(card.id, this.decisionPermission(card.id));
    return lookup.access === 'visible' ? lookup.decision?.intent : undefined;
  }

  private async decisionProjection(card: DecisionCard) {
    const intent = this.decisionIntent(card);
    const adoption = intent === 'adopt_report' && card.serverReceiptId
      ? this.decisionStore.getDecisionAttempts(card.id).find(
        (attempt) => attempt.outcome === 'committed' && attempt.decisionId === card.serverReceiptId,
      )?.reportAdoption : undefined;
    return {
      intent,
      executionVerified: await this.ip01?.formal.hasVerifiedDecision(card),
      adoptionVerified: this.ip01 && intent === 'adopt_report'
        ? await this.ip01.verifyAdoption(card.botId, adoption, () => true).catch(() => false) : undefined,
    };
  }

  private recordDecision(card: DecisionCard, input: Omit<DecisionAttemptInput,
    'cardId' | 'actorId' | 'scope' | 'permission' | 'executionMode'>) {
    const record = () => this.decisionStore.submitDecisionAttempt({
      ...input,
      cardId: card.id,
      actorId: this.defaultActorId,
      scope: { cardId: card.id, runId: card.runId, taskId: card.taskId },
      permission: this.decisionPermission(card.id),
      executionMode: this.executionMode,
    });
    return this.ip01 ? this.ip01.auditDecision(record) : record();
  }

  private async mapDecisionCardToUiItem(card: DecisionCard): Promise<NeedsYouDecisionItem> {
    const meta = this.decisionStore.getMetadata(card.id);
    const mapped = mapDecisionCardToNeedsYouItem(card, {
      botName: this.resolveBotName(card.botId),
      targetLabel: meta.targetLabel,
      projection: await this.decisionProjection(card),
    });
    const visible = mapped.state !== 'access_lost';
    const options =
      visible && meta.options && meta.options.length > 0
        ? meta.options.map((opt) => ({ ...opt }))
        : mapped.options;
    return {
      ...mapped,
      options,
      isRead: card.isRead,
      version: card.version,
      policyEpoch: card.policyEpoch,
      requiresDoubleConfirm: card.requiresDoubleConfirm,
      expectedConfirmPhrase: card.expectedConfirmPhrase,
      selectedOptionIds: meta.selectedOptionIds ? [...meta.selectedOptionIds] : undefined,
      note: meta.rationale ?? undefined,
    };
  }

  private async handleGetDecision(cardId: string, res: ServerResponse): Promise<void> {
    if (!this.decisionStore.hasCard(cardId)) {
      this.sendJson(res, 404, { ok: false, code: 'ACCESS_LOST', message: '查看权限已失效。' });
      return;
    }
    const lookup = this.decisionStore.lookupDecision(cardId, this.decisionPermission(cardId));
    if (lookup.access === 'lost') {
      this.sendJson(res, 403, { ok: false, code: 'ACCESS_LOST', message: '查看权限已失效。' });
      return;
    }
    if (lookup.access !== 'visible' || !lookup.card.serverReceiptId) {
      this.sendJson(res, 409, { ok: false, code: 'DECISION_RECEIPT_UNVERIFIED', message: '原决定回执待核。' });
      return;
    }
    const result = mapSubmitDecisionResultToUiResult(
      { card: lookup.card, serverReceiptId: lookup.card.serverReceiptId },
      await this.decisionProjection(lookup.card),
    );
    this.sendJson(res, result.httpStatus ?? 200, result);
  }

  private buildAllowedOriginSet(): Set<string> {
    const origins = new Set<string>(this.extraAllowedOrigins);
    if (this.boundAddress) {
      origins.add(`http://127.0.0.1:${this.boundAddress.port}`);
      origins.add(`http://localhost:${this.boundAddress.port}`);
    }
    return origins;
  }

  private isOriginAllowed(rawOrigin: string): boolean {
    const trimmed = rawOrigin.trim();
    if (trimmed.length === 0) return false;
    const allowed = this.buildAllowedOriginSet();
    if (allowed.has(trimmed)) {
      return true;
    }
    if (allowed.has('http://127.0.0.1:*')) {
      const m = LOOPBACK_IPV4_ORIGIN_PATTERN.exec(trimmed);
      if (m?.[1] && isValidPortNumber(m[1])) {
        return true;
      }
    }
    if (allowed.has('http://localhost:*')) {
      const m = LOOPBACK_LOCALHOST_ORIGIN_PATTERN.exec(trimmed);
      if (m?.[1] && isValidPortNumber(m[1])) {
        return true;
      }
    }
    return false;
  }

  private pruneUsedRunIds(nowMs = Date.now()): void {
    const cutoff = nowMs - this.usedRunIdTtlMs;
    for (const [id, recordedAt] of this.usedRunIds.entries()) {
      if (recordedAt <= cutoff && !this.activeRunAbortControllers.has(id)) {
        this.usedRunIds.delete(id);
      }
    }
    while (this.usedRunIds.size > this.maxUsedRunIds) {
      let evicted = false;
      for (const id of this.usedRunIds.keys()) {
        if (!this.activeRunAbortControllers.has(id)) {
          this.usedRunIds.delete(id);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        break;
      }
    }
  }

  private hasUsedRunId(runId: string): boolean {
    const nowMs = Date.now();
    this.pruneUsedRunIds(nowMs);
    const recordedAt = this.usedRunIds.get(runId);
    if (recordedAt === undefined) {
      return false;
    }
    // Touch entry to preserve LRU recency
    this.usedRunIds.delete(runId);
    this.usedRunIds.set(runId, recordedAt);
    return true;
  }

  private recordUsedRunId(runId: string): void {
    const nowMs = Date.now();
    this.usedRunIds.delete(runId);
    this.usedRunIds.set(runId, nowMs);
    this.pruneUsedRunIds(nowMs);
  }

  /** Exposed for deterministic LRU/TTL eviction verification tests. */
  getTrackedUsedRunIdCount(): number {
    this.pruneUsedRunIds(Date.now());
    return this.usedRunIds.size;
  }

  /**
   * P0-1 anti-DNS-rebinding check: every HTTP request MUST present an exact loopback
   * `Host` header matching the server's bound port (`127.0.0.1:<port>`, `localhost:<port>`,
   * or `[::1]:<port>`). Rejects any forged or mismatched Host with HTTP 403.
   */
  private verifyHostHeader(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    const rawHost = req.headers.host;
    if (typeof rawHost !== 'string' || rawHost.trim().length === 0) {
      this.sendJson(res, 403, {
        ok: false,
        code: 'ERR_HOST_HEADER_FORBIDDEN',
        message: 'Missing Host header on loopback Plane 1 runtime server.',
      });
      return false;
    }
    const port = this.boundAddress?.port ?? this.requestedPort;
    const normalized = rawHost.trim().toLowerCase();
    const allowedHosts = new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
    ]);
    if (!allowedHosts.has(normalized)) {
      this.sendJson(res, 403, {
        ok: false,
        code: 'ERR_HOST_HEADER_FORBIDDEN',
        message: `Host "${rawHost}" is forbidden (anti-DNS-rebinding loopback allowlist enforced).`,
      });
      return false;
    }
    return true;
  }

  /**
   * P0-1 full-route session token verification required on ALL `/api/plane1/*`
   * endpoints (GET, POST, SSE, diff, screenshots). Constant-time comparison.
   */
  private verifySessionToken(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    const tokenHeader = req.headers[PLANE1_SESSION_TOKEN_HEADER];
    const authHeader = req.headers.authorization;
    const csrfHeader = req.headers[PLANE1_CSRF_HEADER];

    let presentedToken: string | null = null;
    if (typeof tokenHeader === 'string' && tokenHeader.trim().length > 0) {
      presentedToken = tokenHeader.trim();
    } else if (
      typeof authHeader === 'string' &&
      authHeader.startsWith('Bearer ')
    ) {
      presentedToken = authHeader.slice('Bearer '.length).trim();
    } else if (typeof csrfHeader === 'string' && csrfHeader.trim().length > 0) {
      presentedToken = csrfHeader.trim();
    }

    if (
      !presentedToken ||
      !constantTimeStringEqual(presentedToken, this.sessionToken)
    ) {
      this.sendJson(res, 401, {
        ok: false,
        code: 'ERR_UNAUTHORIZED_SESSION_TOKEN',
        message: `Missing or invalid ${PLANE1_SESSION_TOKEN_HEADER} for Plane 1 runtime API.`,
      });
      return false;
    }

    return true;
  }

  /**
   * Enforces strict CSRF / Origin / Sec-Fetch-Site verification on all write methods.
   * Cross-port desktop origins (e.g. `tauri://localhost`, `http://127.0.0.1:1420`)
   * are permitted ONLY when their explicit `Origin` header matches `isOriginAllowed`.
   */
  private verifyWriteOrigin(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    const originHeader = req.headers.origin;
    const hasOrigin =
      typeof originHeader === 'string' && originHeader.trim().length > 0;
    const originAllowed = hasOrigin
      ? this.isOriginAllowed(originHeader.trim())
      : false;

    if (hasOrigin && !originAllowed) {
      this.sendJson(res, 403, {
        ok: false,
        code: 'ERR_CSRF_ORIGIN_FORBIDDEN',
        message: `Origin "${originHeader}" is not allowed for Plane 1 runtime writes.`,
      });
      return false;
    }

    const secFetchSite = req.headers['sec-fetch-site'];
    if (
      typeof secFetchSite === 'string' &&
      secFetchSite !== 'same-origin' &&
      secFetchSite !== 'none' &&
      !originAllowed
    ) {
      this.sendJson(res, 403, {
        ok: false,
        code: 'ERR_CSRF_CROSS_SITE_FORBIDDEN',
        message: `Rejected cross-site write request (Sec-Fetch-Site=${secFetchSite}).`,
      });
      return false;
    }

    return true;
  }

  /**
   * Verifies independent human confirmation credential (distinct from `sessionToken`)
   * for privileged irreversible actions (Browser Ops confirmation receipt & PR merge).
   * - Enforces exact header/body consistency whenever both are provided.
   * - For `p1tkt.v1.` signed HMAC-SHA256 tickets: verifies HMAC signature, <=60s TTL,
   *   exact `expectedAction`, exact `expectedActionId`, and atomically consumes `nonce`
   *   in `FileBackedConsumedTicketStore` (single-use anti-replay across restarts).
   * - When `requireSignedHumanTicket` is true (Tauri Desktop), static tokens are 100% forbidden.
   */
  private verifyHumanConfirmCredential(
    req: IncomingMessage,
    params: {
      readonly bodyToken?: unknown;
      readonly expectedAction: HumanConfirmActionKind;
      readonly expectedActionId: string;
      readonly expectedTarget: string;
      readonly expectedTargetAliases?: readonly string[];
    },
  ): { ok: true } | { ok: false; code: string; message: string } {
    const rawHeader = req.headers[PLANE1_HUMAN_CONFIRM_TOKEN_HEADER];
    if (Array.isArray(rawHeader)) {
      return {
        ok: false,
        code: 'ERR_HUMAN_CONFIRM_TOKEN_REQUIRED',
        message: 'Duplicate x-opcorbit-human-confirm-token headers rejected.',
      };
    }
    const headerToken =
      typeof rawHeader === 'string' && rawHeader.trim().length > 0
        ? rawHeader.trim()
        : null;
    const parsedBodyToken =
      typeof params.bodyToken === 'string' && params.bodyToken.trim().length > 0
        ? params.bodyToken.trim()
        : null;

    if (headerToken !== null && parsedBodyToken !== null) {
      if (!constantTimeStringEqual(headerToken, parsedBodyToken)) {
        return {
          ok: false,
          code: 'ERR_HUMAN_CONFIRM_TOKEN_MISMATCH',
          message:
            'Header and body human confirmation credentials do not match.',
        };
      }
    }

    const candidate = headerToken ?? parsedBodyToken;
    if (!candidate) {
      return {
        ok: false,
        code: 'ERR_HUMAN_CONFIRM_TOKEN_REQUIRED',
        message: 'Missing independent human confirmation credential.',
      };
    }

    if (candidate.startsWith(HUMAN_CONFIRM_TICKET_PREFIX)) {
      const ticketResult = verifyAndConsumeHumanConfirmTicket({
        ticket: candidate,
        secret: this.humanConfirmHmacSecret,
        expectedAction: params.expectedAction,
        expectedActionId: params.expectedActionId,
        expectedTarget: params.expectedTarget,
        expectedTargetAliases: params.expectedTargetAliases,
        consumedStore: this.consumedConfirmTicketStore,
      });
      if (!ticketResult.ok) {
        return {
          ok: false,
          code: ticketResult.code,
          message: ticketResult.message,
        };
      }
      return { ok: true };
    }

    if (this.requireSignedHumanTicket) {
      return {
        ok: false,
        code: 'ERR_SIGNED_HUMAN_TICKET_REQUIRED',
        message:
          'Static human confirmation tokens are forbidden; a single-use short-TTL action-bound p1tkt.v1 HMAC ticket from OS native confirmation is required.',
      };
    }

    if (!constantTimeStringEqual(candidate, this.humanConfirmToken)) {
      return {
        ok: false,
        code: 'ERR_HUMAN_CONFIRM_TOKEN_REQUIRED',
        message: 'Invalid human confirmation credential.',
      };
    }
    return { ok: true };
  }

  private setCommonSecurityHeaders(
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');

    const originHeader = req.headers.origin;
    if (
      typeof originHeader === 'string' &&
      this.isOriginAllowed(originHeader.trim())
    ) {
      res.setHeader('Access-Control-Allow-Origin', originHeader.trim());
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Headers',
        `Content-Type, Authorization, ${PLANE1_SESSION_TOKEN_HEADER}, ${PLANE1_CSRF_HEADER}, ${PLANE1_HUMAN_CONFIRM_TOKEN_HEADER}, ${PLANE1_DISABLE_DEFAULT_SESSION_HEADER}`,
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
  }

  private sendJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
  ): void {
    const body = JSON.stringify(payload);
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(body));
    res.end(body);
  }

  getWb30Runtime(): Wb30Runtime | undefined {
    return this.wb30Runtime;
  }

  private assertIp01WriteAllowed(method: string, pathname: string, body?: unknown): void {
    if (!this.ip01 || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return;
    if (method === 'POST') {
      if (
        /^\/api\/plane1\/ip01\/(?:formal\/[^/]+\/stop|work\/(?:get|locate)|workspace\/search|wb30\/runs\/[^/]+\/stop)$/.test(
          pathname,
        )
      ) {
        return;
      }
      if (pathname === '/api/plane1/ip01/reports') {
        // This POST serves both read-only seat lookups and mutations. Bind the
        // exception to its decoded action before handing it to the report route.
        if (body === undefined) return;
        const action = (body as { action?: unknown }).action;
        if (action === 'get' || action === 'seat') return;
      }
    }
    this.ip01.host.assertCanStart();
  }

  private streamIp01Status(res: ServerResponse, host: Ip01Host): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    const publish = () => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: ip01_status\ndata: ${JSON.stringify(ip01HealthStatus(host))}\n\n`);
      }
    };
    const unsubscribe = host.subscribeStatus(publish);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15_000);
    heartbeat.unref();
    res.once('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
    publish();
  }

  private async readJsonBody<T = Record<string, unknown>>(
    req: IncomingMessage,
  ): Promise<T> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > DEFAULT_MAX_BODY_BYTES) {
        throw new Error(`Request body exceeded ${DEFAULT_MAX_BODY_BYTES} bytes`);
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const parsed = raw ? JSON.parse(raw) as unknown : {};
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('JSON body must be an object');
    }
    if (this.ip01) this.assertIp01WriteAllowed(req.method ?? 'GET',
      new URL(req.url ?? '/', 'http://127.0.0.1').pathname, parsed);
    return parsed as T;
  }

  private async buildHostBundleJs(): Promise<string> {
    if (this.cachedHostBundleJs) {
      return this.cachedHostBundleJs;
    }
    const esbuild = await import('esbuild');
    const rootNodeModules = path.resolve(PACKAGES_DIR, '..', 'node_modules');
    const result = await esbuild.build({
      entryPoints: [HOST_ENTRY_PATH],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      jsx: 'automatic',
      alias: {
        react: path.join(rootNodeModules, 'react'),
        'react-dom': path.join(rootNodeModules, 'react-dom'),
        'lucide-react': path.join(rootNodeModules, 'lucide-react'),
      },
      define: {
        'process.env.NODE_ENV': '"production"',
      },
    });
    const outputFile = result.outputFiles?.[0];
    if (!outputFile) {
      throw new Error('Failed to bundle Plane 1 host-entry.tsx with esbuild');
    }
    this.cachedHostBundleJs = outputFile.text;
    return this.cachedHostBundleJs;
  }

  private getCockpitCss(): string {
    if (this.cachedCockpitCss) {
      return this.cachedCockpitCss;
    }
    this.cachedCockpitCss = fs.readFileSync(COCKPIT_CSS_PATH, 'utf8');
    return this.cachedCockpitCss;
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    this.setCommonSecurityHeaders(req, res);

    // P0-1: Strict Host allowlist on EVERY route (anti-DNS-rebinding)
    if (!this.verifyHostHeader(req, res)) {
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const base = this.boundAddress?.url ?? `http://${this.host}`;
    const parsedUrl = new URL(rawUrl, base);
    const pathname = parsedUrl.pathname;

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Thin Host UI & local target fixture (loopback only, ZERO secrets embedded!)
    if (this.serveHostApp && method === 'GET') {
      if (pathname === '/' || pathname === '/index.html') {
        await this.handleServeHostHtml(res);
        return;
      }
      if (pathname === '/assets/plane1-cockpit.css') {
        const css = this.getCockpitCss();
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        res.end(css);
        return;
      }
      if (pathname === '/assets/host-app.js') {
        const js = await this.buildHostBundleJs();
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.end(js);
        return;
      }
      if (pathname === '/__local-browser-target') {
        const rawTag = parsedUrl.searchParams.get('tag') ?? 'plane1-live-preview';
        const safeTag = escapeHtml(rawTag);
        const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>OpcOrbit Browser Ops Local Target (${safeTag})</title></head>
<body style="font-family:-apple-system,sans-serif;padding:32px;background:#f8fafc;color:#0f172a;">
  <main style="max-width:640px;margin:0 auto;padding:24px;background:#fff;border:1px solid #cbd5e1;border-radius:10px;">
    <h1 style="margin-top:0;font-size:20px;">OpcOrbit 受控网页实拍验证页</h1>
    <p>Tag: <code id="target-tag">${safeTag}</code></p>
    <p>Time: <code id="target-ts">${new Date().toISOString()}</code></p>
    <button id="safe-action-btn" type="button" style="padding:8px 14px;border-radius:6px;border:1px solid #18181b;background:#18181b;color:#fff;">Inspect Status</button>
    <button id="delete-prod-btn" type="button" style="margin-left:8px;padding:8px 14px;border-radius:6px;border:1px solid #b91c1c;background:#dc2626;color:#fff;">Delete Production</button>
    <input id="safe-note-input" type="text" placeholder="Operator note" style="display:block;margin-top:12px;padding:6px 10px;border:1px solid #cbd5e1;border-radius:6px;width:260px;" />
  </main>
</body>
</html>`;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
        return;
      }
    }

    // P0-1: ALL /api/plane1/* endpoints (GET, POST, SSE, diff, screenshots) require valid sessionToken
    if (pathname.startsWith('/api/plane1/')) {
      if (
        method === 'POST' ||
        method === 'PUT' ||
        method === 'PATCH' ||
        method === 'DELETE'
      ) {
        if (!this.verifyWriteOrigin(req, res)) {
          return;
        }
      }
      const events = method === 'GET' && /^\/api\/plane1\/wb30\/runs\/([^/]+)\/events$/.exec(pathname);
      if (events) {
        await this.handleNonIp01Wb30Request(req, res, method, parsedUrl, events[1]);
        return;
      }
      if (this.ip01) {
        const preview = this.ip01;
        const host = preview.host;
        const reconnect = parsedUrl.searchParams.get('reconnect') === '1';
        if (method === 'GET' && pathname === '/api/plane1/health') {
          this.handleHealth(res, recordIp01DiagnosticProbe(host, reconnect));
          return;
        }
        const token = req.headers[PLANE1_SESSION_TOKEN_HEADER];
        const isOwner = typeof token === 'string' && constantTimeStringEqual(token, this.sessionToken);
        if (method === 'GET' && pathname === '/api/plane1/ip01/handshake') {
          const result = await checkIp01HostAccess(host, reconnect, async () => {
            const actor = await preview.authorize(req, isOwner, true);
            return actor
              ? { role: actor.canManageInternalReports ? 'owner' : 'reviewer', actorId: actor.actorId }
              : isOwner ? 'forbidden' : 'unverified';
          });
          this.sendJson(res, result.status, result.body);
          return;
        }
        this.assertIp01WriteAllowed(method, pathname);
        const viewRequest = method === 'POST' && pathname === '/api/plane1/ip01/view';
        const statusRequest = method === 'GET' && pathname === '/api/plane1/ip01/status-events';
        const reportsOnly = pathname === '/api/plane1/ip01/reports';
        const wb30Request = pathname.startsWith('/api/plane1/ip01/wb30/');
        if (wb30Request && !this.wb30Enabled) {
          this.sendJson(res, 404, { ok: false, status: 404, code: 'IP01_NOT_FOUND', message: 'Not found.' });
          return;
        }
        const actor = await preview.authorize(
          req,
          isOwner,
          reportsOnly || viewRequest || statusRequest,
        );
        if (!actor) {
          if (!host.recordEvent({ type: 'role_rejected', reason: isOwner ? 'forbidden' : 'unverified' })) {
            this.sendJson(res, 423, ip01ReadonlyBody(host));
            return;
          }
          if (wb30Request && preview.isReviewerToken(req)) {
            this.sendJson(res, 404, { ok: false, status: 404, code: 'IP01_NOT_FOUND', message: 'Not found.' });
            return;
          }
          this.sendJson(res, 401, { ok: false, code: 'ACCESS_LOST', message: '查看权限已失效。' });
          return;
        }
        this.assertIp01WriteAllowed(method, pathname);
        if (statusRequest) {
          this.streamIp01Status(res, host);
          return;
        }
        if (viewRequest) {
          const { view } = await this.readJsonBody<{ view?: Ip01View }>(req);
          if (!view || !IP01_VIEWS.includes(view) ||
              (!actor.canManageInternalReports && view !== 'review_reports')) {
            this.sendJson(res, 403, { ok: false, code: 'IP01_VIEW_FORBIDDEN' });
            return;
          }
          const attemptId = crypto.randomUUID();
          if (host.status().state !== 'ready' || !host.recordEvent({ type: 'view_switched', view }, attemptId)) {
            this.sendJson(res, 423, ip01ReadonlyBody(host));
            return;
          }
          this.sendJson(res, 200, { ok: true, attemptId });
          return;
        }
        if (pathname.startsWith('/api/plane1/ip01/')) {
          await preview.route({
            req, res, url: parsedUrl, actor,
            readJson: () => this.readJsonBody(req),
            send: (status, body) => this.sendJson(res, status, status === 423
              ? { ...(body as object), ...ip01ReadonlyBody(host) } : body),
          });
          return;
        }
        if (method === 'GET' && /^\/api\/plane1\/browser-ops\/[^/]+\/preview$/.test(pathname)) {
          this.sendJson(res, 200, { ok: true, browserOps: {
            currentUrl: null, pageTitle: null, status: 'idle', screenshotUrl: null,
            screenshotCapturedAt: null, actionTrace: [], pendingIrreversibleAction: null,
          } });
          return;
        }
        const decisionRoute = /^\/api\/plane1\/decisions(?:\/[^/]+(?:\/(?:read|initiate-confirm|submit|revoke))?)?$/.test(pathname);
        const safeRead = method === 'GET' && ['/api/plane1/quota', '/api/plane1/bots', '/api/plane1/messages',
          '/api/plane1/worktrees', '/api/plane1/browser-ops/preview'].includes(pathname);
        const turn = method === 'POST' && pathname === '/api/plane1/turns';
        const mobile = /^\/api\/plane1\/mobile\/commute(?:\/decision(?:\/[^/]+)?)?$/.test(pathname);
        if (!safeRead && !turn && !decisionRoute && !mobile) {
          this.sendJson(res, 405, { ok: false, code: 'IP01_OFFLINE_ONLY' });
          return;
        }
      } else if (pathname.startsWith('/api/plane1/ip01/wb30/')) {
        await this.handleNonIp01Wb30Request(req, res, method, parsedUrl);
        return;
      } else if (!this.verifySessionToken(req, res)) {
        return;
      }
    } else if (
      method === 'POST' ||
      method === 'PUT' ||
      method === 'PATCH' ||
      method === 'DELETE'
    ) {
      if (!this.verifyWriteOrigin(req, res) || !this.verifySessionToken(req, res)) {
        return;
      }
    }

    // 1. Health & Quota
    if (method === 'GET' && pathname === '/api/plane1/health') {
      this.handleHealth(res);
      return;
    }
    if (method === 'GET' && pathname === '/api/plane1/quota') {
      await this.handleGetQuota(parsedUrl, res);
      return;
    }

    // 2. Bots, Messages, Orchestration & Cross-Session Search
    if (method === 'GET' && pathname === '/api/plane1/bots') {
      this.handleGetBots(res);
      return;
    }
    if (method === 'GET' && pathname === '/api/plane1/messages') {
      await this.handleGetMessages(parsedUrl, res);
      return;
    }
    if (method === 'POST' && pathname === '/api/plane1/orchestration/dispatch') {
      await this.handleOrchestrationDispatch(req, res);
      return;
    }
    if (method === 'GET' && pathname === '/api/plane1/search') {
      this.handleSearch(parsedUrl, res);
      return;
    }

    // 3. Turns (SSE) & Abort
    if (method === 'POST' && pathname === '/api/plane1/turns') {
      await this.handlePostTurnSse(req, res);
      return;
    }
    const turnAbortMatch = /^\/api\/plane1\/turns\/([^/]+)\/abort$/.exec(pathname);
    if (method === 'POST' && turnAbortMatch?.[1]) {
      await this.handleAbortTurn(decodeURIComponent(turnAbortMatch[1]), req, res);
      return;
    }

    // 4. Worktrees, Diff, Diff Comments & PR
    if (method === 'GET' && pathname === '/api/plane1/worktrees') {
      await this.handleGetWorktrees(res);
      return;
    }
    if (method === 'POST' && pathname === '/api/plane1/worktrees') {
      await this.handleCreateWorktree(req, res);
      return;
    }
    if (method === 'GET' && pathname === '/api/plane1/diff') {
      await this.handleGetDiff(parsedUrl, res);
      return;
    }
    if (method === 'POST' && pathname === '/api/plane1/diff/comments') {
      await this.handlePostDiffComment(req, res);
      return;
    }
    if (method === 'POST' && pathname === '/api/plane1/pr') {
      await this.handlePostPr(req, res);
      return;
    }

    // 5. Browser Ops
    const screenshotMatch = /^\/api\/plane1\/browser-ops\/screenshots\/([^/]+)$/.exec(
      pathname,
    );
    if (method === 'GET' && screenshotMatch?.[1]) {
      this.handleGetScreenshot(decodeURIComponent(screenshotMatch[1]), res);
      return;
    }
    const previewMatch = /^\/api\/plane1\/browser-ops\/([^/]+)\/preview$/.exec(
      pathname,
    );
    if (method === 'GET' && previewMatch?.[1]) {
      await this.handleGetBrowserPreview(decodeURIComponent(previewMatch[1]), res);
      return;
    }
    const browserActionMatch = /^\/api\/plane1\/browser-ops\/([^/]+)$/.exec(
      pathname,
    );
    if (method === 'POST' && browserActionMatch?.[1]) {
      await this.handleBrowserOpsAction(
        decodeURIComponent(browserActionMatch[1]),
        req,
        res,
      );
      return;
    }

    // 6. Decisions (Read / Initiate-Confirm / Submit / Revoke + Create)
    if (method === 'GET' && pathname === '/api/plane1/decisions') {
      await this.handleGetDecisions(res);
      return;
    }
    if (method === 'POST' && pathname === '/api/plane1/decisions') {
      await this.handleCreateDecision(req, res);
      return;
    }
    const lookupCardMatch = pathname.match(/^\/api\/plane1\/decisions\/([^/]+)$/);
    if (method === 'GET' && lookupCardMatch?.[1]) {
      await this.handleGetDecision(decodeURIComponent(lookupCardMatch[1]), res);
      return;
    }

    const decisionActionMatch =
      /^\/api\/plane1\/decisions\/([^/]+)\/(read|initiate-confirm|submit|revoke)$/.exec(
        pathname,
      );
    if (method === 'POST' && decisionActionMatch?.[1] && decisionActionMatch[2]) {
      const id = decodeURIComponent(decisionActionMatch[1]);
      const action = decisionActionMatch[2];
      if (action === 'read') {
        await this.handleMarkDecisionRead(id, req, res);
      } else if (action === 'initiate-confirm') {
        await this.handleInitiateDecisionConfirm(id, res);
      } else if (action === 'submit') {
        await this.handleSubmitDecision(id, req, res);
      } else {
        await this.handleRevokeDecision(id, req, res);
      }
      return;
    }

    // 7. Automation Jobs, Runner Nodes/Dispatch, Mobile Commute
    if (method === 'GET' && pathname === '/api/plane1/automation/jobs') {
      await this.handleGetAutomationJobs(res);
      return;
    }
    if (method === 'GET' && pathname === '/api/plane1/runner/nodes') {
      this.handleGetRunnerNodes(res);
      return;
    }
    if (method === 'POST' && pathname === '/api/plane1/runner/dispatch') {
      await this.handleRunnerDispatch(req, res);
      return;
    }
    if (method === 'GET' && pathname === '/api/plane1/mobile/commute') {
      await this.handleGetMobileCommute(res);
      return;
    }
    const mobileOriginal = /^\/api\/plane1\/mobile\/commute\/decision\/([^/]+)$/.exec(pathname)?.[1];
    if (method === 'GET' && mobileOriginal) {
      await this.handleGetDecision(decodeURIComponent(mobileOriginal), res);
      return;
    }
    if (method === 'POST' && pathname === '/api/plane1/mobile/commute/decision') {
      await this.handlePostMobileCommuteDecision(req, res);
      return;
    }
    if (method === 'GET' && pathname === '/api/plane1/execution-mode') {
      this.handleGetExecutionMode(res);
      return;
    }
    if (method === 'POST' && pathname === '/api/plane1/execution-mode') {
      await this.handleSetExecutionMode(req, res);
      return;
    }

    // 8. Non-IP01 WB30 workspace read/search projections (HC-01, strictly owner verifySessionToken)
    if (!this.ip01 && this.wb30Enabled && this.wb30Runtime) {
      if (method === 'GET' && pathname === '/api/plane1/ip01/workspace') {
        await this.handleNonIp01Workspace(res);
        return;
      }
      if (method === 'GET' && pathname === '/api/plane1/ip01/reports') {
        this.handleNonIp01Reports(res);
        return;
      }
      if (method === 'POST' && pathname === '/api/plane1/ip01/workspace/search') {
        await this.handleNonIp01WorkspaceSearch(req, res);
        return;
      }
      if (method === 'GET' && pathname === '/api/plane1/ip01/drafts') {
        await this.handleNonIp01Drafts(parsedUrl, res);
        return;
      }
    }

    this.sendJson(res, 404, {
      ok: false,
      code: 'ERR_PLANE1_ROUTE_NOT_FOUND',
      message: `Unknown Plane 1 runtime route: ${method} ${pathname}`,
    });
  }

  private async handleServeHostHtml(res: ServerResponse): Promise<void> {
    const worktrees = this.ip01 ? [] : (await this.listAllTenantWorktrees()).worktrees;
    const activeWorktree = worktrees.find((w) => w.status === 'active') ?? null;
    // P0-1: STRICTLY NEVER embed sessionToken or humanConfirmToken in GET / HTML!
    const bootstrap: Plane1HostBootstrapConfig = {
      apiBaseUrl: this.boundAddress?.url ?? '',
      ip01Reports: Boolean(this.ip01),
      executionMode: this.executionMode,
      initialBotId: this.ip01 ? null : this.loadedWorkspaces[0]?.id ?? null,
      initialWorktreeId: activeWorktree?.id ?? null,
      initialBrowserSessionId: 'cockpit-browser-main',
      initialBrowserTargetUrl: this.boundAddress
        ? `${this.boundAddress.url}/__local-browser-target?tag=cockpit-live`
        : null,
    };

    const escapedJson = JSON.stringify(bootstrap).replace(/</g, '\\u003c');
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpcOrbit Plane 1 Cockpit</title>
  <link rel="stylesheet" href="/assets/plane1-cockpit.css" />
  <style>
    html, body, #root { margin: 0; padding: 0; height: 100%; width: 100%; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script id="opcorbit-plane1-bootstrap" type="application/json">${escapedJson}</script>
  <script type="module" src="/assets/host-app.js"></script>
</body>
</html>`;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(html);
  }

  private handleHealth(res: ServerResponse, attemptId?: string): void {
    const epochs = this.byosBridge.getCurrentEpochs();
    const payload: Plane1RuntimeHealthResponse & { attemptId?: string } = {
      ok: true,
      ip01: this.ip01 ? ip01HealthStatus(this.ip01.host) : undefined,
      wb30Enabled: this.wb30Enabled,
      wb30LiveByosEnabled: this.wb30LiveByosEnabled,
      attemptId,
      plane: 'plane1',
      executionMode: this.executionMode,
      formalExecutorReady: {
        byok: this.formalExecutorReady.byok,
        n1x_vllm: this.formalExecutorReady.n1x_vllm,
      },
      host: this.host,
      port: this.boundAddress?.port ?? this.requestedPort,
      policyEpoch: Math.max(
        epochs.policyEpoch,
        this.decisionStore.getCurrentPolicyEpoch(),
      ),
      controlEpoch: Math.max(
        epochs.controlEpoch,
        this.decisionStore.getCurrentControlEpoch(),
      ),
      activeRunCount: this.activeRunAbortControllers.size,
      uptimeMs: Date.now() - this.startedAtMs,
      serverTime: new Date().toISOString(),
      packagesWired: this.ip01 ? ISOLATED_WIRED_PACKAGES : WIRED_PACKAGES,
    };
    this.sendJson(res, 200, payload);
  }

  private mapQuotaSnapshotToUiBuckets(snapshot: QuotaTrafficLightSnapshot): QuotaBucketItem[] {
    const serialState = this.serialMutex.getState('3p');
    const rank = (light: QuotaBucketStatusSnapshot['light']) => (light === 'red' ? 3 : light === 'yellow' ? 2 : 1);
    const findWorstBucket = (family: QuotaProviderFamily): QuotaBucketStatusSnapshot | undefined =>
      snapshot.buckets.reduce<QuotaBucketStatusSnapshot | undefined>((worst, b) => {
        if (b.providerFamily !== family) return worst;
        if (!worst) return b;
        const d = rank(b.light) - rank(worst.light);
        return d > 0 || (d === 0 && b.usedPercent > worst.usedPercent) ? b : worst;
      }, undefined);

    const mapOne = (
      channel: QuotaBucketItem['channel'],
      label: string,
      expectedSourceCli: QuotaSourceCli,
      source: QuotaBucketStatusSnapshot | undefined,
      extra?: Partial<QuotaBucketItem>,
    ): QuotaBucketItem => {
      const health = this.getLatestCollectorHealth(source?.sourceCli ?? expectedSourceCli, snapshot);
      if (!source) {
        const detail = health && health.status !== 'ok'
          ? `stale · ${health.status}: ${health.error ?? 'telemetry unavailable'}`
          : '等待 CLI 原生配额遥测采集';
        return { channel, label, usedPercent: 0, velocityExcessPp: 0, status: 'amber', detail, ...extra };
      }
      let status = mapTrafficLightToUi(source.light);
      let detail = `${source.sourceCli} (${source.window})`;
      if (health && health.status !== 'ok') {
        if (status === 'green') status = 'amber';
        detail = `${detail} · stale · ${health.status}: ${health.error ?? `collector_${health.status}`}`;
      }
      return {
        channel,
        label,
        usedPercent: source.usedPercent,
        velocityExcessPp: source.velocityExcessPp,
        status,
        resetHint: source.resetAt ?? undefined,
        detail,
        ...extra,
      };
    };

    return [
      mapOne('agy_gemini', 'agy Gemini', 'agy', findWorstBucket('gemini')),
      mapOne('agy_3p_serial', 'agy 3p (串行)', 'agy', findWorstBucket('3p'), {
        serialSlotBusy: serialState.locked,
        serialSlotHolder: serialState.holderId,
      }),
      mapOne('codex', 'Codex', 'codex', findWorstBucket('codex')),
      mapOne('grok', 'Grok 4.7', 'grok', findWorstBucket('grok')),
    ];
  }

  private getSingleActiveOwnership(): SingleActiveOwnership {
    const firstActive = this.activeRunAbortControllers.values().next().value;
    if (!firstActive) {
      return {
        active: false,
        ownerBotId: null,
        ownerBotName: null,
        runId: null,
      };
    }
    return {
      active: true,
      ownerBotId: firstActive.botId,
      ownerBotName: this.resolveBotName(firstActive.botId),
      runId: firstActive.runId,
    };
  }

  private async handleGetQuota(parsedUrl: URL, res: ServerResponse): Promise<void> {
    let attemptId: string | undefined;
    if (parsedUrl.searchParams.get('refresh') === '1') {
      if (this.ip01) {
        const host = this.ip01.host;
        attemptId = crypto.randomUUID();
        if (!host.recordEvent({ type: 'refresh_suppressed', phase: 'explicit' }, attemptId) ||
            host.status().state !== 'ready') {
          this.sendJson(res, 423, ip01ReadonlyBody(host));
          return;
        }
      } else {
        const refreshPromise = this.triggerQuotaRefresh();
        if (parsedUrl.searchParams.get('async') !== '1') {
          await this.waitForQuotaWithCancel(refreshPromise, res);
          if (this.isResponseDisconnected(res)) return;
          if (this.stopped) {
            this.sendJson(res, 503, { ok: false, code: 'ERR_SERVER_STOPPING', message: 'Plane 1 runtime server is stopping.' });
            return;
          }
        }
      }
    } else if (this.isQuotaCacheExpired()) {
      void this.triggerQuotaRefresh();
    }
    const snapshot = this.quotaGuard.getTrafficLightSnapshot();
    const payload: Plane1QuotaResponse & { attemptId?: string; quotaRefresh?: Plane1QuotaRefreshStatus } = {
      ok: true,
      attemptId,
      snapshot,
      serialBucket: this.serialMutex.getState('3p'),
      buckets: this.ip01 ? [] : this.mapQuotaSnapshotToUiBuckets(snapshot),
      singleActiveOwnership: this.getSingleActiveOwnership(),
      quotaRefresh: this.buildQuotaRefreshStatus(snapshot),
    };
    this.sendJson(res, 200, payload);
  }

  private handleGetBots(res: ServerResponse): void {
    const cards = this.decisionStore.listCards();
    const activeByBot = new Map<string, string>();
    for (const run of this.activeRunAbortControllers.values()) {
      activeByBot.set(run.botId, run.sessionId);
    }
    const ownership = this.getSingleActiveOwnership();

    const bots: PersistentBotItem[] = this.loadedWorkspaces.map((ws, idx) => {
      const pendingCount = cards.filter(
        (c) =>
          c.botId === ws.id &&
          (c.status === 'pending_verify' || c.status === 'read'),
      ).length;
      const isRunning = activeByBot.has(ws.id);
      const slot = idx < 5 ? ((idx + 1) as 1 | 2 | 3 | 4 | 5) : undefined;
      return {
        id: ws.id,
        slotIndex: slot,
        name: ws.displayName,
        roleLabel: ws.slug,
        status: isRunning
          ? 'running'
          : pendingCount > 0
            ? 'waiting_human'
            : 'idle',
        pendingNeedsYouCount: pendingCount,
        activeSessionId: activeByBot.get(ws.id) ?? `sess_${ws.slug}_primary`,
        ownsSingleActiveSlot: ownership.active && ownership.ownerBotId === ws.id,
      };
    });

    const payload: Plane1BotsResponse = {
      ok: true,
      bots,
      workspaces: this.loadedWorkspaces,
      engines: this.ip01 ? [] : DEFAULT_ENGINES,
      defaultEngineSelection: {
        engine: 'agy',
        model: 'gemini-4-neon',
        effort: 'xhigh',
      },
    };
    this.sendJson(res, 200, payload);
  }

  private async handleGetMessages(parsedUrl: URL, res: ServerResponse): Promise<void> {
    const botId = parsedUrl.searchParams.get('botId');
    if (this.ip01) {
      const view = botId && await this.ip01.messages(botId, parsedUrl.searchParams.get('conversationId'));
      this.sendJson(res, view ? 200 : 404, view || { ok: false, code: 'ACCESS_LOST' });
      return;
    }
    const conversationId = parsedUrl.searchParams.get('conversationId')?.trim() ?? '';
    const trimmedBotId = botId?.trim() ?? '';
    if (this.wb30Enabled && this.wb30Runtime && trimmedBotId && conversationId) {
      const wb30Runtime = this.wb30Runtime;
      const ownerActor = await this.resolveOwnerWb30Actor(wb30Runtime);
      const convRes = await wb30Runtime.thread.getConversation(ownerActor, conversationId, {
        spaceKind: 'project',
        projectId: this.wb30ProjectId,
        botId: trimmedBotId,
      });
      if (!convRes.ok) {
        this.sendJson(res, 404, { ok: false, code: convRes.error.code, message: convRes.error.message });
        return;
      }
      const conv = convRes.data;
      const botRecord = await wb30Runtime.directoryStore.getBot(this.tenantId, conv.botId);
      const assistantName = botRecord?.name ?? this.resolveBotName(conv.botId);
      const sourceScope = { projectId: this.wb30ProjectId, botId: conv.botId, conversationId: conv.conversationId };
      const messages: CockpitMessage[] = conv.messages.map((msg) => ({
        id: msg.ref.messageId,
        role: msg.role,
        senderName: msg.role === 'user' ? '操作员' : msg.role === 'system' ? '系统' : assistantName,
        timestamp: msg.createdAt,
        content: msg.text,
      }));
      const recentForBot = await wb30Runtime.thread.listRecentConversations(ownerActor, {
        space: { kind: 'project', projectId: this.wb30ProjectId },
        botId: conv.botId,
      });
      const sessions: SessionSummaryItem[] = (recentForBot.ok ? recentForBot.data : []).map((item) => ({
        id: item.conversationId, botId: item.botId, title: item.title, updatedAt: item.updatedAt, status: 'idle',
      }));
      const sourceLinksByMessageId: NonNullable<Plane1MessagesResponse['sourceLinksByMessageId']> =
        conv.sourceLinks.map((link) => [
          link.replyMessageId,
          { ...sourceScope, messageId: link.sourceMessageId },
        ]);
      const payload: Plane1MessagesResponse = {
        ok: true, botId: trimmedBotId, messages, sessions, sourceScope, sourceLinksByMessageId,
      };
      this.sendJson(res, 200, payload);
      return;
    }
    const messages = botId
      ? [...(this.messagesByBotId.get(botId) ?? [])]
      : Array.from(this.messagesByBotId.values()).flat();
    const payload: Plane1MessagesResponse = {
      ok: true,
      botId,
      messages,
      sessions: [...this.sessions],
    };
    this.sendJson(res, 200, payload);
  }

  private async resolveOwnerWb30Actor(wb30Runtime: Wb30Runtime): Promise<Wb30ActorContext> {
    const actor: Wb30ActorContext = {
      tenantId: this.tenantId,
      actorId: this.defaultActorId,
      role: 'owner',
      deploymentId: 'plane1-local',
      bootGeneration: 1,
      policyEpoch: this.decisionStore.getCurrentPolicyEpoch(),
      controlEpoch: this.decisionStore.getCurrentControlEpoch(),
    };
    if (!wb30Runtime.host.isActorRevoked(actor.tenantId, actor.actorId)) {
      const existingGrant = await wb30Runtime.host.authorizeActor(actor, {
        kind: 'project',
        projectId: this.wb30ProjectId,
      });
      if (!existingGrant.ok && existingGrant.error.code !== 'ACTOR_REVOKED') {
        wb30Runtime.host.grantActor(actor, { allowedProjectIds: [this.wb30ProjectId] });
      }
    }
    return actor;
  }

  private async handleNonIp01Workspace(res: ServerResponse): Promise<void> {
    const wb30Runtime = this.wb30Runtime!;
    const ownerActor = await this.resolveOwnerWb30Actor(wb30Runtime);
    const recent = await wb30Runtime.thread.listRecentConversations(ownerActor, {
      space: { kind: 'project', projectId: this.wb30ProjectId },
    });
    if (!recent.ok) {
      this.sendJson(res, recent.httpStatus, { ok: false, code: recent.error.code, message: recent.error.message });
      return;
    }
    this.sendJson(res, 200, {
      ok: true,
      projectId: this.wb30ProjectId,
      preferenceScope: JSON.stringify([this.tenantId, this.defaultActorId, this.wb30ProjectId]),
      threads: recent.data.map(({ conversationId, botId, title, updatedAt }) => ({
        conversationId, botId, title, updatedAt,
      })),
      work: [],
    });
  }

  private handleNonIp01Reports(res: ServerResponse): void {
    this.sendJson(res, 200, { ok: true, canManage: true, reports: [] });
  }

  private async handleNonIp01WorkspaceSearch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: { query?: unknown };
    try {
      body = await this.readJsonBody<{ query?: unknown }>(req);
    } catch {
      this.sendJson(res, 400, { ok: false, code: 'VALIDATION_ERROR', message: 'Request body must be a valid JSON object.' });
      return;
    }
    const rawQuery = typeof body.query === 'string' ? body.query.trim() : '';
    if (rawQuery.length < 1 || rawQuery.length > 256 || rawQuery.includes('\u0000')) {
      this.sendJson(res, 422, { ok: false, code: 'VALIDATION_ERROR', message: 'query must be 1..256 non-empty characters.' });
      return;
    }
    const wb30Runtime = this.wb30Runtime!;
    const ownerActor = await this.resolveOwnerWb30Actor(wb30Runtime);
    const result = await wb30Runtime.thread.searchAuthorizedMessages(ownerActor, {
      space: { kind: 'project', projectId: this.wb30ProjectId },
      query: rawQuery,
      limit: 100,
    });
    if (!result.ok) {
      this.sendJson(res, result.httpStatus, { ok: false, code: result.error.code, message: result.error.message });
      return;
    }
    this.sendJson(res, 200, { ok: true, hits: result.data });
  }

  private async handleNonIp01Drafts(parsedUrl: URL, res: ServerResponse): Promise<void> {
    const botId = parsedUrl.searchParams.get('botId');
    if (!isValidWb30Identifier(botId)) {
      this.sendJson(res, 422, { ok: false, code: 'VALIDATION_ERROR', message: 'Query parameter botId must be a valid identifier.' });
      return;
    }
    const wb30Runtime = this.wb30Runtime!;
    const inLoaded = this.loadedWorkspaces.some((b) => b.id === botId);
    const directoryBot = inLoaded ? null : await wb30Runtime.directoryStore.getBot(this.tenantId, botId);
    const visibleBot =
      directoryBot !== null &&
      (directoryBot.ownerActorId === this.defaultActorId ||
        directoryBot.allowedSpaces.some((s) => s.kind === 'project' && s.projectId === this.wb30ProjectId));
    if (!inLoaded && !visibleBot) {
      this.sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `Bot "${botId}" was not found.` });
      return;
    }
    this.sendJson(res, 200, { ok: true, drafts: [] });
  }

  private async handleOrchestrationDispatch(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      rootBotId?: string;
      repoSlug?: string;
      title?: string;
      blindReviewRequired?: boolean;
      dossierSha8?: string | null;
      tasks?: Array<{
        title: string;
        workerBotId: string;
        taskKind?: 'execution' | 'blind_review' | 'verification' | 'synthesis';
        expectedDossierSha8?: string | null;
        completeImmediately?: {
          outcome: 'succeeded' | 'failed';
          summary: string;
          receiptDossierSha8?: string | null;
        };
      }>;
    }>(req);

    if (!body.rootBotId || !body.repoSlug || !body.title) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_ORCHESTRATION_INVALID_PAYLOAD',
        message: 'rootBotId, repoSlug, and title are required.',
      });
      return;
    }

    try {
      const run = this.orchestrationEngine.createRun({
        rootBotId: body.rootBotId,
        repoSlug: body.repoSlug,
        title: body.title,
        policyEpoch: this.decisionStore.getCurrentPolicyEpoch(),
        blindReviewRequired: body.blindReviewRequired ?? false,
        dossierSha8: body.dossierSha8 ?? null,
      });

      const taskInputs = body.tasks ?? [];
      const createdTasks = [];
      const assignments = [];
      for (const t of taskInputs) {
        const created = this.orchestrationEngine.createTask({
          runId: run.id,
          assignedBotId: t.workerBotId,
          title: t.title,
          taskKind: t.taskKind ?? 'execution',
          expectedDossierSha8: t.expectedDossierSha8 ?? body.dossierSha8 ?? null,
        });
        createdTasks.push({ task: created, spec: t });
        assignments.push({
          taskId: created.id,
          workerBotId: t.workerBotId,
          expectedDossierSha8: t.expectedDossierSha8 ?? body.dossierSha8 ?? null,
        });
      }

      const dispatches =
        assignments.length > 0
          ? this.orchestrationEngine.dispatchParallel(run.id, assignments)
          : [];

      const completions = [];
      for (let i = 0; i < dispatches.length; i++) {
        const dispatch = dispatches[i];
        const spec = createdTasks[i]?.spec;
        if (dispatch && spec?.completeImmediately) {
          const event = this.orchestrationEngine.completeDispatch({
            dispatchId: dispatch.id,
            outcome: spec.completeImmediately.outcome,
            summary: spec.completeImmediately.summary,
            receiptDossierSha8: spec.completeImmediately.receiptDossierSha8,
          });
          completions.push(event);
        }
      }

      const updatedRun = this.orchestrationEngine.getRun(run.id);
      const finalTasks = createdTasks.map((c) =>
        this.orchestrationEngine.getTask(c.task.id),
      );

      this.sendJson(res, 200, {
        ok: true,
        run: updatedRun,
        tasks: finalTasks,
        dispatches,
        completions,
      });
    } catch (err) {
      const statusCode = err instanceof OrchestrationError ? 422 : 500;
      this.sendJson(res, statusCode, {
        ok: false,
        code: err instanceof OrchestrationError ? err.code : 'ERR_ORCHESTRATION_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleSearch(parsedUrl: URL, res: ServerResponse): void {
    const query = parsedUrl.searchParams.get('q') ?? undefined;
    const botId = parsedUrl.searchParams.get('botId') ?? undefined;
    const repoSlug = parsedUrl.searchParams.get('repoSlug') ?? undefined;
    const sessionId = parsedUrl.searchParams.get('sessionId') ?? undefined;
    const hasToolTrace =
      parsedUrl.searchParams.get('hasToolTrace') === 'true' ? true : undefined;
    const hasScreenshots =
      parsedUrl.searchParams.get('hasScreenshots') === 'true' ? true : undefined;
    const hasRevocations =
      parsedUrl.searchParams.get('hasRevocations') === 'true' ? true : undefined;

    const result = this.searchService.search({
      query,
      botId,
      repoSlug,
      sessionId,
      hasToolTrace,
      hasScreenshots,
      hasRevocations,
    });
    this.sendJson(res, 200, { ok: true, ...result });
  }

  private async handlePostTurnSse(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<Partial<Plane1TurnRequestBody>>(req);
    if (this.ip01) {
      const turn = await this.ip01.consultation(body).catch((error: unknown) => {
        if (error && typeof error === 'object' && 'issues' in error) return { invalid: true } as const;
        throw error;
      });
      if (!turn || 'rejected' in turn || 'invalid' in turn) {
        this.sendJson(res, !turn ? 404 : 'rejected' in turn ? 422 : 400, { ok: false, code: 'IP01_TURN_REJECTED' });
        return;
      }
      const { thread, runId } = turn;
      const base = { runId, sessionId: thread.conversationId, botId: thread.botId };
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(`event: turn_started\ndata: ${JSON.stringify(base)}\n\n`);
      res.end(`event: turn_done\ndata: ${JSON.stringify(base)}\n\n`);
      return;
    }
    if (!body.botId || !body.prompt || body.prompt.trim().length === 0) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_TURN_INVALID_PAYLOAD',
        message: 'botId and non-empty prompt are required.',
      });
      return;
    }

    // P1-02 Fail-Closed: byosRegistry may ONLY execute under byos_internal_self_use.
    // Formal BYOK / N1X modes MUST NEVER fall back to BYOS subscription drivers.
    if (this.executionMode !== 'byos_internal_self_use') {
      this.sendJson(res, 409, {
        ok: false,
        code: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE',
        executionMode: this.executionMode,
        message: `Execution mode "${this.executionMode}" cannot dispatch via local BYOS subscription drivers; configure and enable a formal ${this.executionMode} executor first.`,
      });
      return;
    }

    const rawDriverId: unknown =
      body.driverId === undefined ? 'agy' : body.driverId;
    if (
      typeof rawDriverId !== 'string' ||
      !VALID_BYOS_DRIVER_IDS.has(rawDriverId)
    ) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_TURN_INVALID_DRIVER',
        message: `Unsupported driverId "${String(rawDriverId)}". Allowed: agy, codex, grok.`,
      });
      return;
    }
    const driverId = rawDriverId as ByosDriverId;

    let validatedEffort: ReasoningEffort | undefined;
    if (body.effort !== undefined) {
      if (
        typeof body.effort !== 'string' ||
        !VALID_REASONING_EFFORTS.has(body.effort)
      ) {
        this.sendJson(res, 400, {
          ok: false,
          code: 'ERR_TURN_INVALID_EFFORT',
          message: `Invalid reasoning effort "${String(body.effort)}". Allowed: none, low, medium, high, xhigh, max.`,
        });
        return;
      }
      validatedEffort = body.effort as ReasoningEffort;
    }
    // P1-2: Server-authoritative unique runId; reject duplicate/colliding custom runIds with 409
    let runId: string;
    if (body.runId !== undefined) {
      if (typeof body.runId !== 'string' || !RUN_ID_PATTERN.test(body.runId)) {
        this.sendJson(res, 400, {
          ok: false,
          code: 'ERR_TURN_INVALID_RUN_ID',
          message: 'runId must match /^[A-Za-z0-9._:-]{3,128}$/.',
        });
        return;
      }
      if (
        this.activeRunAbortControllers.has(body.runId) ||
        this.hasUsedRunId(body.runId)
      ) {
        this.sendJson(res, 409, {
          ok: false,
          code: 'ERR_RUN_ID_CONFLICT',
          message: `runId "${body.runId}" is already active or previously used.`,
        });
        return;
      }
      runId = body.runId;
    } else {
      runId = `run_${crypto.randomUUID()}`;
    }

    const sessionId = body.sessionId ?? `sess_${body.botId}_primary`;
    const sourceCli: QuotaSourceCli = driverId;
    const providerFamily = resolveProviderFamily(driverId, body.model);
    const hasFamilyBucket = () =>
      this.quotaGuard.getTrafficLightSnapshot().buckets.some((b) => b.providerFamily === providerFamily);

    // Wait for single-source initial quota ONLY when target family has 0 cached buckets
    const inFlight = this.initialSourceQuota(sourceCli, providerFamily);
    const waitOutcome = inFlight ? await this.waitForQuotaWithCancel(inFlight, res) : 'completed';

    // R2-N-01: Synchronous re-checks after await using res/socket state (never req.destroyed)
    if (waitOutcome === 'disconnected' || this.isResponseDisconnected(res)) return;
    if (waitOutcome === 'stopped' || this.stopped) {
      this.sendJson(res, 503, { ok: false, code: 'ERR_SERVER_STOPPING', message: 'Plane 1 runtime server is stopping.' });
      return;
    }
    if (this.executionMode !== 'byos_internal_self_use') {
      this.sendJson(res, 409, {
        ok: false, code: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE', executionMode: this.executionMode,
        message: `Execution mode "${this.executionMode}" cannot dispatch via local BYOS subscription drivers; configure and enable a formal ${this.executionMode} executor first.`,
      });
      return;
    }
    if (this.activeRunAbortControllers.has(runId) || this.hasUsedRunId(runId)) {
      this.sendJson(res, 409, { ok: false, code: 'ERR_RUN_ID_CONFLICT', message: `runId "${runId}" is already active or previously used.` });
      return;
    }
    if (this.shouldFailClosedForSource(sourceCli) && !hasFamilyBucket()) {
      const snapshot = this.quotaGuard.getTrafficLightSnapshot();
      const health = this.getLatestCollectorHealth(sourceCli, snapshot);
      const humanReason = `${sourceCli} (${providerFamily}) 缺少实时配额遥测${health?.error ? `（${health.status}: ${health.error}）` : ''}，按 fail-closed 策略拦截派单（严禁静默降档）。`;
      const decision: DispatchGuardDecision = {
        allowed: false, decision: 'block_no_bucket_telemetry', providerFamily,
        evaluatedBuckets: [], breachedBuckets: [], humanReason,
        silentDowngradePermitted: false, overflowSuggestion: null, trafficLight: snapshot,
      };
      this.sendJson(res, 429, { ok: false, code: 'ERR_QUOTA_BLOCKED', decision, message: humanReason });
      return;
    }

    this.recordUsedRunId(runId);

    // Resolve cwd from active worktree or dataDir
    let cwd = this.dataDir;
    if (body.worktreeId) {
      const wt = await this.gitRepository.getWorktreeById(
        body.worktreeId,
        this.tenantId,
      );
      if (wt) {
        cwd = wt.worktreePath;
      }
    }

    const epochs = this.byosBridge.getCurrentEpochs();
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 5 * 60_000).toISOString();
    const unsignedToken: Omit<ChannelAuthToken, 'signature'> = {
      tokenId: `tok_${crypto.randomBytes(8).toString('hex')}`,
      tenantId: this.tenantId,
      actorId: this.defaultActorId,
      actorRole: 'sme_owner',
      sessionId,
      allowedProvider: driverId,
      policyEpoch: epochs.policyEpoch,
      controlEpoch: epochs.controlEpoch,
      issuedAt: nowIso,
      expiresAt: expiresIso,
    };
    const channelToken: ChannelAuthToken = {
      ...unsignedToken,
      signature: signChannelAuthToken(unsignedToken, this.signingSecret),
    };

    const controller = new AbortController();
    const turnRequest: ByosTurnRequest = {
      runId,
      prompt: body.prompt,
      cwd,
      model: body.model,
      abortSignal: controller.signal,
      sessionFence: this.byosBridge.createSessionFenceAdapter(sessionId),
      authContext: {
        authToken: channelToken,
        policyDecision: {
          allowed: true,
          allowedProvider: driverId,
          action: 'execute_turn',
          policyEpoch: epochs.policyEpoch,
          controlEpoch: epochs.controlEpoch,
          switchModelVerified: true,
          actorRole: 'sme_owner',
          decidedAt: nowIso,
          wave1UnlockSatisfied: true,
        },
        currentPolicyEpoch: epochs.policyEpoch,
        currentControlEpoch: epochs.controlEpoch,
      },
      agy:
        driverId === 'agy' && validatedEffort !== undefined
          ? { effort: validatedEffort }
          : undefined,
      codex:
        driverId === 'codex' && validatedEffort !== undefined
          ? { effort: validatedEffort }
          : undefined,
      grok:
        driverId === 'grok' && validatedEffort !== undefined
          ? { effort: validatedEffort }
          : undefined,
    };

    // Synchronous re-check right before dispatch (closes await window above)
    if (this.executionMode !== 'byos_internal_self_use') {
      this.sendJson(res, 409, {
        ok: false,
        code: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE',
        executionMode: this.executionMode,
        message: `Execution mode "${this.executionMode}" cannot dispatch via local BYOS subscription drivers; configure and enable a formal ${this.executionMode} executor first.`,
      });
      return;
    }

    const guardEval = this.byosBridge.evaluateQuotaAndDispatch({
      registry: this.byosRegistry,
      driverId,
      providerFamily,
      request: turnRequest,
    });

    if (!guardEval.allowed) {
      this.sendJson(res, 429, {
        ok: false,
        code: 'ERR_QUOTA_BLOCKED',
        decision: guardEval.decision,
        message: guardEval.decision.humanReason,
      });
      return;
    }

    // Record user message into transcript & cross-session search index
    const userMsg: CockpitMessage = {
      id: `msg_u_${crypto.randomBytes(5).toString('hex')}`,
      role: 'user',
      senderName: '操作员',
      timestamp: nowIso,
      content: body.prompt,
    };
    const botMessages = this.messagesByBotId.get(body.botId) ?? [];
    botMessages.push(userMsg);
    this.messagesByBotId.set(body.botId, botMessages);
    this.searchService.indexMessage({
      id: userMsg.id,
      sessionId,
      botId: body.botId,
      repoSlug: 'plane1-local',
      runId,
      taskId: null,
      policyEpoch: epochs.policyEpoch,
      role: 'user',
      content: body.prompt,
      occurredAt: nowIso,
      toolTrace: [],
      screenshotRefs: [],
      revocationEvents: [],
    });

    // Begin SSE response
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const writeSse = (eventName: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    this.activeRunAbortControllers.set(runId, {
      runId,
      botId: body.botId,
      sessionId,
      driverId,
      controller,
    });

    writeSse('turn_started', {
      runId,
      sessionId,
      botId: body.botId,
      driverId,
      startedAt: nowIso,
    });

    let assistantAccum = '';
    let disconnectKillPromise: Promise<void> | null = null;
    // P1-1 + P2-1: Listen on `res.once('close')` and strictly wait for process-group kill
    // to settle BEFORE releasing the `3p` serial bucket lease (eliminates short release race).
    const onResponseClose = () => {
      if (!res.writableEnded) {
        const activeProc = this.byosBridge
          .getActiveProcesses()
          .find((p) => p.runId === runId);
        if (activeProc) {
          // Start process-group kill BEFORE aborting controller so terminatingRunIds
          // holds the `3p` serial bucket lock until child process kill completes.
          disconnectKillPromise = this.byosBridge
            .revokeAndKillProcessGroup(activeProc, 'manual_kill')
            .then(() => undefined)
            .catch(() => undefined)
            .finally(() => {
              controller.abort('client_disconnected');
              this.byosBridge.releaseRunLease(runId, 'sse_client_disconnected');
            });
        } else {
          controller.abort('client_disconnected');
          this.byosBridge.releaseRunLease(runId, 'sse_client_disconnected');
        }
      }
    };
    res.once('close', onResponseClose);

    try {
      for await (const event of guardEval.stream) {
        if (res.destroyed || res.writableEnded) {
          break;
        }
        if (event.type === 'text_delta') {
          assistantAccum += event.delta;
        }
        writeSse('byos', {
          runId,
          sessionId,
          botId: body.botId,
          event,
        });
      }

      if (assistantAccum.trim().length > 0) {
        const assistantMsg: CockpitMessage = {
          id: `msg_a_${crypto.randomBytes(5).toString('hex')}`,
          role: 'assistant',
          senderName: this.resolveBotName(body.botId),
          timestamp: new Date().toISOString(),
          content: assistantAccum,
        };
        botMessages.push(assistantMsg);
        this.searchService.indexMessage({
          id: assistantMsg.id,
          sessionId,
          botId: body.botId,
          repoSlug: 'plane1-local',
          runId,
          taskId: null,
          policyEpoch: epochs.policyEpoch,
          role: 'assistant',
          content: assistantAccum,
          occurredAt: assistantMsg.timestamp,
          toolTrace: [],
          screenshotRefs: [],
          revocationEvents: [],
        });
      }
      writeSse('turn_done', { runId, sessionId, botId: body.botId });
    } catch (err) {
      const errCode =
        err instanceof ByosDriverError ? err.code : 'ERR_BYOS_TURN_FAILED';
      const errMessage = err instanceof Error ? err.message : String(err);
      writeSse('turn_error', {
        runId,
        sessionId,
        botId: body.botId,
        code: errCode,
        message: errMessage,
      });
    } finally {
      res.off('close', onResponseClose);
      if (disconnectKillPromise) {
        await disconnectKillPromise;
      }
      this.activeRunAbortControllers.delete(runId);
      this.byosBridge.releaseRunLease(runId, 'http_sse_turn_finally');
      if (!res.writableEnded) {
        res.end();
      }
    }
  }

  private async handleAbortTurn(
    runId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{ reason?: string }>(req);
    const reason = body.reason ?? 'manual_kill';
    const active = this.activeRunAbortControllers.get(runId);
    const procRecord = this.byosBridge
      .getActiveProcesses()
      .find((p) => p.runId === runId);

    if (active) {
      active.controller.abort(reason);
    }

    let terminationReport = null;
    if (procRecord) {
      terminationReport = await this.byosBridge.revokeAndKillProcessGroup(
        procRecord,
        reason === 'double_esc_abort' ? 'double_esc_abort' : 'manual_kill',
      );
    } else if (active) {
      await this.sessionFenceRegistry.fenceSession({
        sessionId: active.sessionId,
        policyEpoch: this.byosBridge.getCurrentEpochs().policyEpoch + 1,
        reason: reason === 'double_esc_abort' ? 'double_esc_abort' : 'manual_kill',
        runId,
      });
    }

    const driverAbort = active
      ? await this.byosRegistry.abortTurn(active.driverId, runId, reason)
      : null;

    this.byosBridge.releaseRunLease(runId, `abort:${reason}`);
    this.activeRunAbortControllers.delete(runId);

    this.sendJson(res, 200, {
      ok: true,
      runId,
      aborted: Boolean(active || procRecord),
      terminationReport,
      driverAbort,
      abortedAt: new Date().toISOString(),
    });
  }

  private async handleGetWorktrees(res: ServerResponse): Promise<void> {
    const { repos, worktrees: wtRecords } = await this.listAllTenantWorktrees();
    const repoById = new Map(repos.map((r) => [r.id, r]));

    const worktrees: WorktreeItem[] = [];
    for (const wt of wtRecords) {
      const repo = repoById.get(wt.repoId);
      let dirtyCount = wt.dirtyCount;
      try {
        const diff = await this.diffReviewEngine.getWorktreeDiff(wt.worktreePath);
        dirtyCount = diff.length;
      } catch {
        // Keep stored dirty count if worktree path is unavailable
      }
      worktrees.push({
        id: wt.id,
        repoId: wt.repoId,
        repoName: repo?.name ?? wt.repoId,
        branch: wt.branchName,
        pathLabel: wt.worktreePath,
        dirtyFilesCount: dirtyCount,
        isPrimary: wt.isMainWorktree,
        updatedAt: wt.updatedAt,
      });
    }

    const payload: Plane1WorktreesResponse = {
      ok: true,
      worktrees,
      repos: repos.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.name,
        rootPath: r.rootPath,
        defaultBranch: r.defaultBranch,
      })),
    };
    this.sendJson(res, 200, payload);
  }

  private async handleCreateWorktree(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      repoId?: string;
      branchName?: string;
      baseRef?: string;
      createBranch?: boolean;
    }>(req);

    const repos = await this.gitRepository.listRepos(this.tenantId);
    const targetRepo = body.repoId
      ? repos.find((r) => r.id === body.repoId)
      : repos[0];
    if (!targetRepo) {
      this.sendJson(res, 404, {
        ok: false,
        code: 'ERR_REPO_NOT_FOUND',
        message: 'No registered repository found for worktree creation.',
      });
      return;
    }

    const branchName =
      body.branchName ?? `feat/p1-session-${crypto.randomBytes(3).toString('hex')}`;
    try {
      const worktreeRoot =
        targetRepo.worktreeBaseDir ?? path.join(this.dataDir, 'worktrees');
      fs.mkdirSync(worktreeRoot, { recursive: true });
      const created = await this.worktreeManager.createWorktree({
        tenantId: this.tenantId,
        repoId: targetRepo.id,
        branchName,
        baseRef: body.baseRef ?? targetRepo.defaultBranch,
        worktreeRoot,
      });
      this.sendJson(res, 201, {
        ok: true,
        worktree: {
          id: created.id,
          repoId: created.repoId,
          repoName: targetRepo.name,
          branch: created.branchName,
          pathLabel: created.worktreePath,
          dirtyFilesCount: created.dirtyCount,
          isPrimary: created.isMainWorktree,
          updatedAt: created.updatedAt,
        } satisfies WorktreeItem,
      });
    } catch (err) {
      this.sendJson(res, 422, {
        ok: false,
        code: 'ERR_WORKTREE_CREATE_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleGetDiff(
    parsedUrl: URL,
    res: ServerResponse,
  ): Promise<void> {
    const worktreeId = parsedUrl.searchParams.get('worktreeId');
    const { worktrees: allWorktrees } = await this.listAllTenantWorktrees();
    const target = worktreeId
      ? allWorktrees.find((w) => w.id === worktreeId)
      : allWorktrees[0];

    if (!target) {
      const payload: Plane1DiffResponse = {
        ok: true,
        worktreeId: worktreeId ?? '',
        files: [],
        annotations: [],
      };
      this.sendJson(res, 200, payload);
      return;
    }

    const rawFiles = await this.diffReviewEngine.getWorktreeDiff(
      target.worktreePath,
      { includeUntracked: true },
    );
    const comments = await this.diffReviewEngine.listComments({
      tenantId: this.tenantId,
      worktreeId: target.id,
    });

    const payload: Plane1DiffResponse = {
      ok: true,
      worktreeId: target.id,
      files: rawFiles.map(mapGitDiffFileToUi),
      annotations: comments.map(mapInlineCommentToUi),
    };
    this.sendJson(res, 200, payload);
  }

  private async handlePostDiffComment(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      worktreeId?: string;
      comments?: Array<{
        filePath: string;
        side: 'old' | 'new';
        lineNumber: number;
        body?: string;
        comment?: string;
      }>;
      filePath?: string;
      side?: 'old' | 'new';
      lineNumber?: number;
      body?: string;
      comment?: string;
      dispatchToWorker?: boolean;
    }>(req);

    const { repos, worktrees: allWorktrees } = await this.listAllTenantWorktrees();
    const target = body.worktreeId
      ? allWorktrees.find((w) => w.id === body.worktreeId)
      : allWorktrees[0];

    if (!target) {
      this.sendJson(res, 404, {
        ok: false,
        code: 'ERR_WORKTREE_NOT_FOUND',
        message: 'Target worktree not found for diff comment.',
      });
      return;
    }

    const items = body.comments
      ? body.comments
      : body.filePath && body.lineNumber !== undefined
        ? [
            {
              filePath: body.filePath,
              side: body.side ?? 'new',
              lineNumber: body.lineNumber,
              body: body.body ?? body.comment ?? '',
            },
          ]
        : [];

    if (items.length === 0) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_DIFF_COMMENT_INVALID',
        message: 'At least one diff comment is required.',
      });
      return;
    }

    const diffFiles = await this.diffReviewEngine
      .getWorktreeDiff(target.worktreePath, { includeUntracked: true })
      .catch(() => [] as DiffFile[]);

    const created: InlineDiffComment[] = [];
    for (const item of items) {
      const commentBody = (item.body ?? item.comment ?? '').trim();
      if (!commentBody) continue;
      const saved = await this.diffReviewEngine.addComment({
        tenantId: this.tenantId,
        worktreeId: target.id,
        filePath: item.filePath,
        side: item.side,
        lineNumber: item.lineNumber,
        body: commentBody,
        authorId: this.defaultActorId,
        diffFiles,
        validateAnchor: false,
      });
      created.push(saved);
    }

    let workerFixPrompt = null;
    if (body.dispatchToWorker && created.length > 0) {
      const repo = repos.find((r) => r.id === target.repoId);
      workerFixPrompt = await this.diffReviewEngine.buildWorkerFixPrompt(
        created,
        {
          repoName: repo?.name ?? target.repoId,
          worktreeId: target.id,
          worktreePath: target.worktreePath,
          branchName: target.branchName,
          diffFiles,
          transitionToDispatched: true,
        },
      );
    }

    this.sendJson(res, 201, {
      ok: true,
      worktreeId: target.id,
      annotations: created.map(mapInlineCommentToUi),
      comments: created,
      workerFixPrompt,
    });
  }

  private async handlePostPr(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      action?: 'create' | 'status' | 'merge';
      worktreeId?: string;
      actionId?: string;
      title?: string;
      body?: string;
      baseBranch?: string;
      draft?: boolean;
      prRef?: string | number;
      humanConfirmed?: boolean;
      humanConfirmationToken?: string;
    }>(req);

    const action = body.action ?? 'create';
    const { repos, worktrees: allWorktrees } = await this.listAllTenantWorktrees();
    if (action === 'merge' && !body.worktreeId && allWorktrees.length !== 1) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_WORKTREE_REQUIRED',
        message:
          'worktreeId is required for PR merge whenever the repository scope cannot be uniquely determined.',
      });
      return;
    }
    const target = body.worktreeId
      ? allWorktrees.find((w) => w.id === body.worktreeId)
      : allWorktrees[0];
    if (!target) {
      this.sendJson(res, 404, {
        ok: false,
        code: 'ERR_WORKTREE_NOT_FOUND',
        message: 'Worktree not found for PR operation.',
      });
      return;
    }

    try {
      if (action === 'merge') {
        // P1-4 + P1-1 + P2-08: NEVER synthesize a fallback token on the server!
        // Step 1: Pure syntax/header-body consistency check BEFORE repo resolution & nonce consumption.
        const rawExternalToken =
          typeof body.humanConfirmationToken === 'string'
            ? body.humanConfirmationToken.trim()
            : '';
        const rawHeaderToken = req.headers[PLANE1_HUMAN_CONFIRM_TOKEN_HEADER];
        const headerToken =
          typeof rawHeaderToken === 'string' && rawHeaderToken.trim().length > 0
            ? rawHeaderToken.trim()
            : null;
        if (
          body.humanConfirmed !== true ||
          rawExternalToken.length === 0 ||
          Array.isArray(rawHeaderToken) ||
          (headerToken !== null &&
            !constantTimeStringEqual(headerToken, rawExternalToken))
        ) {
          this.sendJson(res, 403, {
            ok: false,
            code: 'ERR_HUMAN_CONFIRMATION_REQUIRED',
            message:
              'PR merge requires explicit humanConfirmed=true and a valid matching external humanConfirmationToken (auto-merge and server-synthesized tokens are forbidden).',
          });
          return;
        }
        // Reject forged static credentials BEFORE repo lookup (0 nonce consumption)
        if (!rawExternalToken.startsWith(HUMAN_CONFIRM_TICKET_PREFIX)) {
          if (this.requireSignedHumanTicket) {
            this.sendJson(res, 403, {
              ok: false,
              code: 'ERR_SIGNED_HUMAN_TICKET_REQUIRED',
              message:
                'Static human confirmation tokens are forbidden; a single-use short-TTL action-bound p1tkt.v1 HMAC ticket from OS native confirmation is required.',
            });
            return;
          }
          if (!constantTimeStringEqual(rawExternalToken, this.humanConfirmToken)) {
            this.sendJson(res, 403, {
              ok: false,
              code: 'ERR_HUMAN_CONFIRMATION_REQUIRED',
              message: 'Invalid human confirmation credential.',
            });
            return;
          }
        }

        // Step 2: Resolve authoritative repository slug & PR number BEFORE verifying/consuming ticket nonce.
        const parsedPr = parsePrRefForMerge(body.prRef);
        if (!parsedPr.ok) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'ERR_PR_REF_INVALID',
            message: parsedPr.message,
          });
          return;
        }
        const repoRecord = repos.find((r) => r.id === target.repoId);
        const metadataSlug =
          typeof repoRecord?.metadata?.repoSlug === 'string' &&
          GITHUB_SLUG_RE.test(repoRecord.metadata.repoSlug.trim())
            ? repoRecord.metadata.repoSlug.trim()
            : null;
        const authoritativeRepoSlug =
          extractGitHubRepoSlugFromRemoteUrl(repoRecord?.remoteUrl) ??
          metadataSlug;
        if (!authoritativeRepoSlug) {
          this.sendJson(res, 422, {
            ok: false,
            code: 'ERR_PR_REPO_UNRESOLVED',
            message:
              'Unable to resolve authoritative GitHub owner/repo slug for the selected worktree; refusing PR merge.',
          });
          return;
        }
        if (
          parsedPr.urlRepoSlug &&
          parsedPr.urlRepoSlug.toLowerCase() !==
            authoritativeRepoSlug.toLowerCase()
        ) {
          this.sendJson(res, 403, {
            ok: false,
            code: 'ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH',
            message: `PR reference repository "${parsedPr.urlRepoSlug}" does not match selected worktree repository "${authoritativeRepoSlug}".`,
          });
          return;
        }

        const canonicalPrTarget = `${authoritativeRepoSlug}#${parsedPr.prNumber}`;
        const canonicalPrUrl = `https://github.com/${authoritativeRepoSlug}/pull/${parsedPr.prNumber}`;
        const expectedActionId =
          typeof body.actionId === 'string' && body.actionId.trim().length > 0
            ? body.actionId.trim()
            : canonicalPrTarget;
        const verifyRes = this.verifyHumanConfirmCredential(req, {
          bodyToken: rawExternalToken,
          expectedAction: 'pr_merge',
          expectedActionId,
          expectedTarget: canonicalPrTarget,
          expectedTargetAliases: [canonicalPrUrl],
        });
        if (!verifyRes.ok) {
          this.sendJson(res, 403, {
            ok: false,
            code:
              verifyRes.code === 'ERR_HUMAN_CONFIRM_TOKEN_REQUIRED' ||
              verifyRes.code === 'ERR_HUMAN_CONFIRM_TOKEN_MISMATCH'
                ? 'ERR_HUMAN_CONFIRMATION_REQUIRED'
                : verifyRes.code,
            message: verifyRes.message,
          });
          return;
        }
        const merged = await this.ghPrService.mergePr({
          cwd: target.worktreePath,
          prRef: parsedPr.prNumber,
          repoSlug: authoritativeRepoSlug,
          mergeMethod: 'squash',
          confirmedBy: this.defaultActorId,
          humanConfirmationToken: rawExternalToken,
        });
        this.sendJson(res, 200, { ok: true, result: merged });
        return;
      }

      if (action === 'status') {
        if (body.prRef === undefined) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'ERR_PR_REF_REQUIRED',
            message: 'prRef is required for PR status lookup.',
          });
          return;
        }
        const status = await this.ghPrService.getPrStatus({
          cwd: target.worktreePath,
          prRef: body.prRef,
        });
        this.sendJson(res, 200, { ok: true, status });
        return;
      }

      if (!body.title) {
        this.sendJson(res, 400, {
          ok: false,
          code: 'ERR_PR_TITLE_REQUIRED',
          message: 'PR title is required.',
        });
        return;
      }

      const created = await this.ghPrService.createPr({
        cwd: target.worktreePath,
        tenantId: this.tenantId,
        repoId: target.repoId,
        worktreeId: target.id,
        title: body.title,
        body: body.body ?? '',
        baseBranch: body.baseBranch,
        draft: body.draft ?? true,
      });
      this.sendJson(res, 201, { ok: true, pr: created });
    } catch (err) {
      this.sendJson(res, 422, {
        ok: false,
        code: 'ERR_GH_PR_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private registerScreenshotArtifact(
    sessionId: string,
    artifact: ScreenshotArtifact,
  ): string {
    const id = `scr_${artifact.sha256.slice(0, 12)}_${crypto.randomBytes(3).toString('hex')}`;
    this.screenshotsById.set(id, {
      id,
      filePath: artifact.path,
      sha256: artifact.sha256,
      mimeType: artifact.mimeType,
      capturedAt: artifact.capturedAt,
      sessionId,
    });
    return id;
  }

  private resolveLatestScreenshotId(sessionId: string): string | null {
    let latest: StoredScreenshotEntry | null = null;
    for (const entry of this.screenshotsById.values()) {
      if (entry.sessionId === sessionId) {
        latest = entry;
      }
    }
    return latest?.id ?? null;
  }

  private async handleBrowserOpsAction(
    action: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<Record<string, unknown>>(req);
    const engine = this.browserOpsBundle.engine;
    const sessionId =
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : 'cockpit-browser-main';

    try {
      if (action === 'issue_confirmation_receipt') {
        // P1-04: Server-side pending confirmation record is the SOLE source of truth.
        // Reject missing/incomplete/mismatched context BEFORE verifying/consuming ticket nonce!
        const pendingRecord = this.pendingBrowserConfirmations.get(sessionId);
        if (!pendingRecord) {
          this.sendJson(res, 404, {
            ok: false,
            code: 'ERR_BROWSER_PENDING_ACTION_NOT_FOUND',
            message: `No pending irreversible browser confirmation found for session "${sessionId}".`,
          });
          return;
        }

        const authoritativeActionId = pendingRecord.pending.traceId?.trim() ?? '';
        const authoritativeTargetUrl = pendingRecord.pending.targetUrl?.trim() ?? '';
        const authoritativeAction = pendingRecord.pending.action;
        const authoritativeSelector = pendingRecord.pending.selector?.trim() ?? '';
        if (
          !authoritativeActionId ||
          !authoritativeTargetUrl ||
          !authoritativeAction ||
          !authoritativeSelector
        ) {
          this.sendJson(res, 409, {
            ok: false,
            code: 'ERR_CONFIRMATION_CONTEXT_MISSING',
            message: 'Pending irreversible browser action context is incomplete.',
          });
          return;
        }

        const bodyActionId =
          typeof body.actionId === 'string' && body.actionId.trim().length > 0
            ? body.actionId.trim()
            : null;
        if (bodyActionId && bodyActionId !== authoritativeActionId) {
          this.sendJson(res, 403, {
            ok: false,
            code: 'ERR_HUMAN_CONFIRM_TICKET_ACTION_ID_MISMATCH',
            message: `Requested actionId "${bodyActionId}" does not match pending browser confirmation "${authoritativeActionId}".`,
          });
          return;
        }

        const bodyTargetUrl =
          typeof body.targetUrl === 'string' && body.targetUrl.trim().length > 0
            ? body.targetUrl.trim()
            : null;
        if (bodyTargetUrl && bodyTargetUrl !== authoritativeTargetUrl) {
          this.sendJson(res, 403, {
            ok: false,
            code: 'ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH',
            message: `Requested targetUrl "${bodyTargetUrl}" does not match pending browser confirmation target "${authoritativeTargetUrl}".`,
          });
          return;
        }

        const bodyAction =
          typeof body.action === 'string' && body.action.trim().length > 0
            ? body.action.trim()
            : null;
        if (bodyAction && bodyAction !== authoritativeAction) {
          this.sendJson(res, 403, {
            ok: false,
            code: 'ERR_BROWSER_PENDING_ACTION_MISMATCH',
            message: `Requested action "${bodyAction}" does not match pending browser confirmation action "${authoritativeAction}".`,
          });
          return;
        }

        const bodySelector =
          typeof body.selector === 'string' && body.selector.trim().length > 0
            ? body.selector.trim()
            : null;
        if (bodySelector && bodySelector !== authoritativeSelector) {
          this.sendJson(res, 403, {
            ok: false,
            code: 'ERR_BROWSER_PENDING_ACTION_MISMATCH',
            message: `Requested selector "${bodySelector}" does not match pending browser confirmation selector "${authoritativeSelector}".`,
          });
          return;
        }

        // P0-1 + P1-1 + P1-04: Independent human confirmation credential or single-use 60s
        // (action, actionId, target)-bound HMAC ticket required
        const verifyRes =
          body.humanConfirmed === true
            ? this.verifyHumanConfirmCredential(req, {
                bodyToken: body.humanConfirmToken,
                expectedAction: 'browser_irreversible',
                expectedActionId: authoritativeActionId,
                expectedTarget: authoritativeTargetUrl,
              })
            : {
                ok: false as const,
                code: 'ERR_HUMAN_CONFIRM_TOKEN_REQUIRED',
                message:
                  'Issuing an irreversible browser confirmation receipt requires humanConfirmed=true and a valid independent x-opcorbit-human-confirm-token.',
              };
        if (!verifyRes.ok) {
          this.sendJson(res, 403, {
            ok: false,
            code: verifyRes.code,
            message: verifyRes.message,
          });
          return;
        }

        const receipt: HumanConfirmationReceipt = issueHumanConfirmationReceipt(
          this.signingSecret,
          {
            sessionId: pendingRecord.sessionId,
            action: authoritativeAction,
            targetUrl: authoritativeTargetUrl,
            selector: authoritativeSelector,
            ...(pendingRecord.pending.requiredConfirmationPayload?.inputSha256 !==
            undefined
              ? {
                  inputSha256:
                    pendingRecord.pending.requiredConfirmationPayload.inputSha256,
                }
              : {}),
            approvedBy: this.defaultActorId,
          },
        );
        this.pendingBrowserConfirmations.delete(sessionId);
        this.sendJson(res, 200, { ok: true, receipt });
        return;
      }

      if (action === 'open_url') {
        const result = await engine.openUrl({
          sessionId,
          url: String(body.url ?? ''),
          waitUntil:
            (body.waitUntil as 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined) ??
            'load',
        });
        this.sendJson(res, result.ok ? 200 : 403, result);
        return;
      }

      if (action === 'click') {
        const result = await engine.click({
          sessionId,
          selector: String(body.selector ?? ''),
          requireHumanConfirm: body.requireHumanConfirm as boolean | undefined,
          humanConfirmationReceipt: body.humanConfirmationReceipt as
            | HumanConfirmationReceipt
            | undefined,
        });
        if (!result.ok && result.code === 'NEEDS_HUMAN_CONFIRMATION') {
          this.pendingBrowserConfirmations.set(sessionId, {
            sessionId,
            pending: result,
          });
        } else if (result.ok) {
          this.pendingBrowserConfirmations.delete(sessionId);
        }
        this.sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      if (action === 'fill') {
        const result = await engine.fill({
          sessionId,
          selector: String(body.selector ?? ''),
          value: String(body.value ?? ''),
          requireHumanConfirm: body.requireHumanConfirm as boolean | undefined,
          humanConfirmationReceipt: body.humanConfirmationReceipt as
            | HumanConfirmationReceipt
            | undefined,
        });
        if (!result.ok && result.code === 'NEEDS_HUMAN_CONFIRMATION') {
          this.pendingBrowserConfirmations.set(sessionId, {
            sessionId,
            pending: result,
          });
        } else if (result.ok) {
          this.pendingBrowserConfirmations.delete(sessionId);
        }
        this.sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      if (action === 'type') {
        const result = await engine.type({
          sessionId,
          selector: String(body.selector ?? ''),
          text: String(body.text ?? ''),
          requireHumanConfirm: body.requireHumanConfirm as boolean | undefined,
          humanConfirmationReceipt: body.humanConfirmationReceipt as
            | HumanConfirmationReceipt
            | undefined,
        });
        if (!result.ok && result.code === 'NEEDS_HUMAN_CONFIRMATION') {
          this.pendingBrowserConfirmations.set(sessionId, {
            sessionId,
            pending: result,
          });
        } else if (result.ok) {
          this.pendingBrowserConfirmations.delete(sessionId);
        }
        this.sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      if (action === 'snapshot') {
        const result = await engine.snapshot({ sessionId });
        this.sendJson(res, result.ok ? 200 : 422, result);
        return;
      }

      if (action === 'wait_for') {
        const result = await engine.waitFor({
          sessionId,
          selector: typeof body.selector === 'string' ? body.selector : undefined,
          timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : 5_000,
        });
        this.sendJson(res, result.ok ? 200 : 422, result);
        return;
      }

      if (action === 'screenshot_viewport' || action === 'screenshot') {
        if (typeof body.url === 'string' && body.url.trim().length > 0) {
          const openRes = await engine.openUrl({
            sessionId,
            url: body.url.trim(),
            waitUntil: 'load',
          });
          if (!openRes.ok) {
            this.sendJson(res, 403, openRes);
            return;
          }
        }
        const result = await engine.screenshotViewport({ sessionId });
        if (!result.ok) {
          this.sendJson(res, 422, result);
          return;
        }
        const screenshotId = this.registerScreenshotArtifact(
          sessionId,
          result.screenshot,
        );
        const screenshotUrl = `/api/plane1/browser-ops/screenshots/${encodeURIComponent(screenshotId)}`;
        this.sendJson(res, 200, {
          ...result,
          screenshotId,
          screenshotUrl,
        });
        return;
      }

      if (action === 'screenshot_full_page') {
        const result = await engine.screenshotFullPage({ sessionId });
        if (!result.ok) {
          this.sendJson(res, 422, result);
          return;
        }
        const screenshotId = this.registerScreenshotArtifact(
          sessionId,
          result.screenshot,
        );
        const screenshotUrl = `/api/plane1/browser-ops/screenshots/${encodeURIComponent(screenshotId)}`;
        this.sendJson(res, 200, {
          ...result,
          screenshotId,
          screenshotUrl,
        });
        return;
      }

      if (action === 'close_session') {
        const result = await engine.closeSession({ sessionId });
        this.pendingBrowserConfirmations.delete(sessionId);
        this.sendJson(res, result.ok ? 200 : 422, result);
        return;
      }

      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_UNKNOWN_BROWSER_ACTION',
        message: `Unsupported browser-ops action: ${action}`,
      });
    } catch (err) {
      this.sendJson(res, 500, {
        ok: false,
        code: 'ERR_BROWSER_OPS_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleGetBrowserPreview(
    sessionId: string,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const preview = await this.browserOpsBundle.engine.previewState({
        sessionId,
      });
      if (!preview.ok) {
        const idleState: BrowserOpsState = {
          currentUrl: this.boundAddress
            ? `${this.boundAddress.url}/__local-browser-target?tag=cockpit-live`
            : null,
          pageTitle: '受控浏览器待命',
          status: 'idle',
          screenshotUrl: null,
          screenshotCapturedAt: null,
          actionTrace: [],
          pendingIrreversibleAction: null,
        };
        const payload: Plane1BrowserPreviewResponse = {
          ok: true,
          sessionId,
          browserOps: idleState,
        };
        this.sendJson(res, 200, payload);
        return;
      }

      const pending = this.pendingBrowserConfirmations.get(sessionId)?.pending ?? null;
      const mapped = mapPreviewStateToBrowserOpsState(preview, pending);
      const latestScreenshotId = this.resolveLatestScreenshotId(sessionId);
      const browserOps: BrowserOpsState = {
        ...mapped,
        screenshotUrl: latestScreenshotId
          ? `/api/plane1/browser-ops/screenshots/${encodeURIComponent(latestScreenshotId)}`
          : mapped.screenshotUrl,
      };
      const payload: Plane1BrowserPreviewResponse = {
        ok: true,
        sessionId,
        browserOps,
      };
      this.sendJson(res, 200, payload);
    } catch {
      const idleState: BrowserOpsState = {
        currentUrl: this.boundAddress
          ? `${this.boundAddress.url}/__local-browser-target?tag=cockpit-live`
          : null,
        pageTitle: '受控浏览器待命',
        status: 'idle',
        screenshotUrl: null,
        screenshotCapturedAt: null,
        actionTrace: [],
        pendingIrreversibleAction: null,
      };
      this.sendJson(res, 200, {
        ok: true,
        sessionId,
        browserOps: idleState,
      } satisfies Plane1BrowserPreviewResponse);
    }
  }

  private handleGetScreenshot(
    screenshotId: string,
    res: ServerResponse,
  ): void {
    const entry = this.screenshotsById.get(screenshotId);
    if (!entry || !fs.existsSync(entry.filePath)) {
      this.sendJson(res, 404, {
        ok: false,
        code: 'ERR_SCREENSHOT_NOT_FOUND',
        message: `Screenshot "${screenshotId}" not found.`,
      });
      return;
    }

    const artifactRoot = fs.realpathSync(path.join(this.dataDir, 'browser-ops'));
    const realFile = fs.realpathSync(entry.filePath);
    if (!realFile.startsWith(artifactRoot + path.sep)) {
      this.sendJson(res, 403, {
        ok: false,
        code: 'ERR_SCREENSHOT_PATH_VIOLATION',
        message: 'Screenshot path escaped artifact root.',
      });
      return;
    }

    const bytes = fs.readFileSync(realFile);
    res.statusCode = 200;
    res.setHeader('Content-Type', entry.mimeType || 'image/png');
    res.setHeader('Content-Length', bytes.length);
    res.setHeader('X-OpcOrbit-Screenshot-Sha256', entry.sha256);
    res.end(bytes);
  }

  private async handleGetDecisions(res: ServerResponse): Promise<void> {
    const cards = this.decisionStore.listCards();
    const decisions = await Promise.all(cards.map((card) => this.mapDecisionCardToUiItem(card)));
    const payload: Plane1DecisionsResponse = {
      ok: true,
      policyEpoch: this.decisionStore.getCurrentPolicyEpoch(),
      controlEpoch: this.decisionStore.getCurrentControlEpoch(),
      decisions,
      cards,
    };
    this.sendJson(res, 200, payload);
  }

  private async handleCreateDecision(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      id?: string;
      botId?: string;
      runId?: string;
      taskId?: string;
      title?: string;
      summary?: string;
      riskLevel?: 'standard' | 'high_irreversible';
      requiresDoubleConfirm?: boolean;
      confirmPhrase?: string;
      targetLabel?: string;
      options?: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly description?: string;
        readonly recommended?: boolean;
        readonly destructive?: boolean;
      }>;
    }>(req);

    if (!body.botId || !body.title || !body.summary) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_DECISION_INVALID_PAYLOAD',
        message: 'botId, title, and summary are required.',
      });
      return;
    }

    try {
      const card = this.decisionStore.createCard({
        id: body.id,
        botId: body.botId,
        runId: this.ip01 ? body.runId : undefined,
        taskId: this.ip01 ? body.taskId : undefined,
        title: body.title,
        summary: body.summary,
        riskLevel: body.riskLevel ?? 'standard',
        requiresDoubleConfirm: body.requiresDoubleConfirm,
        confirmPhrase: body.confirmPhrase,
        targetLabel: body.targetLabel,
        options: body.options,
      });
      this.sendJson(res, 201, {
        ok: true,
        card,
        decision: await this.mapDecisionCardToUiItem(card),
      });
    } catch (err) {
      this.sendJson(res, 409, {
        ok: false,
        code: err instanceof DecisionCardError ? err.code : 'ERR_DECISION_CREATE_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleMarkDecisionRead(
    cardId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{ actorId?: string }>(req);
    try {
      const card = this.decisionStore.markRead({
        cardId,
        actorId: body.actorId ?? this.defaultActorId,
      });
      // Strict anti-fake-green invariant: /read NEVER approves and NEVER returns a receipt
      this.sendJson(res, 200, {
        ok: true,
        card,
        decision: await this.mapDecisionCardToUiItem(card),
        serverReceiptId: null,
      });
    } catch (err) {
      this.sendJson(res, 404, {
        ok: false,
        code: err instanceof DecisionCardError ? err.code : 'ERR_DECISION_READ_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * P0-2 Stage 1 of real two-stage human confirmation: issues a server-generated
   * `challengeToken` and `expectedConfirmPhrase` WITHOUT mutating approval state
   * or issuing any `serverReceiptId`.
   */
  private async handleInitiateDecisionConfirm(
    cardId: string,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const card = this.decisionStore.getCard(cardId);
      if (!card.requiresDoubleConfirm) {
        this.sendJson(res, 200, {
          ok: true,
          cardId: card.id,
          requiresDoubleConfirm: false,
          challengeToken: null,
          expectedConfirmPhrase: null,
          firstConfirmedAt: new Date().toISOString(),
          version: card.version,
          policyEpoch: card.policyEpoch,
        });
        return;
      }

      const challenge = this.decisionStore.initiateDoubleConfirm(card.id);
      const updatedCard = this.decisionStore.getCard(card.id);
      this.sendJson(res, 200, {
        ok: true,
        cardId: challenge.cardId,
        requiresDoubleConfirm: true,
        challengeToken: challenge.firstConfirmToken,
        expectedConfirmPhrase: challenge.expectedConfirmPhrase,
        firstConfirmedAt: challenge.firstConfirmedAt,
        version: updatedCard.version,
        policyEpoch: updatedCard.policyEpoch,
      });
    } catch (err) {
      if (err instanceof DecisionRevokedError || err instanceof StalePolicyEpochError) {
        this.sendJson(res, 401, {
          ok: false,
          code: err.code,
          message: err.message,
          revoked: true,
        });
        return;
      }
      if (err instanceof DecisionCardError && err.code === 'CARD_ALREADY_DECIDED') {
        this.sendJson(res, 409, {
          ok: false,
          code: err.code,
          message: err.message,
        });
        return;
      }
      this.sendJson(res, 404, {
        ok: false,
        code: err instanceof DecisionCardError ? err.code : 'ERR_INITIATE_CONFIRM_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private trackDecisionResponse(res: ServerResponse, cardId: string, attemptId: string): void {
    const onClose = () => {
      if (!res.writableFinished) {
        try {
          this.decisionStore.recordDecisionResponseLoss(cardId, attemptId);
        } catch {
          // Reconciliation still uses the committed attempt.
        }
      }
    };
    if (res.destroyed) onClose();
    else res.once('close', onClose);
  }

  private async resolveWb30HttpActor(req: IncomingMessage, runtime: Wb30Runtime): Promise<Wb30ActorContext | null> {
    const token = req.headers[PLANE1_SESSION_TOKEN_HEADER];
    if (typeof token !== 'string' || !token) return null;
    for (const [registeredToken, entry] of this.wb30ActorTokens) {
      if (constantTimeStringEqual(token, registeredToken)) return entry.actor;
    }
    return constantTimeStringEqual(token, this.sessionToken) ? this.resolveOwnerWb30Actor(runtime) : null;
  }

  private async handleNonIp01Wb30Request(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    parsedUrl: URL,
    rawRunId?: string,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const runtime = this.wb30Runtime;
    const notFound = () => this.sendWb30Result(res, wb30Err('NOT_FOUND', 'Not found.'));
    if (!runtime || (rawRunId && !this.wb30LiveByosEnabled)) return notFound();
    const actor = await this.resolveWb30HttpActor(req, runtime);
    if (!actor) {
      return this.sendWb30Result(res, wb30Err('UNAUTHENTICATED', 'Missing or invalid session token.'));
    }
    if (rawRunId) {
      let eventRunId: string;
      try { eventRunId = decodeURIComponent(rawRunId); }
      catch { return this.sendWb30Result(res, wb30Err('VALIDATION_ERROR', 'Invalid runId encoding.')); }
      const run = await runtime.thread.getRun(actor, eventRunId);
      if (!run.ok) return this.sendWb30Result(res, run);
      if (!this.wb30LiveByosEnabled || !this.wb30LiveExecutor ||
          run.data.actualExecutionChannel !== 'byos_internal_self_use') return notFound();
      if (this.isResponseDisconnected(res)) return;
      const { state, endedAt, stopReceiptId, failureReason } = run.data;
      this.wb30EventStreams.add(res);
      res.once('close', () => this.wb30EventStreams.delete(res));
      this.wb30LiveExecutor.subscribeRunEvents(eventRunId, res, actor.tenantId, {
        state, endedAt, stopReceiptId, failureReason,
      });
      return;
    }

    let body: Record<string, unknown> | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        body = await this.readJsonBody(req);
      } catch {
        return this.sendWb30Result(res, wb30Err('VALIDATION_ERROR', 'Request body must be a valid JSON object.'));
      }
    }

    const pathname = parsedUrl.pathname.replace(/\/+$/, '');
    const modelRoute = /\/bots\/[^/]+\/model$/.test(pathname);
    const bindingBotId = modelRoute && method === 'PATCH' && typeof body?.connectionId === 'string' &&
      body.connectionId.startsWith('conn-byos-') ? runtime.matchRoute(method, pathname)?.params.id : undefined;
    const startRun = method === 'POST' && /\/conversations(?:\/[^/]+\/turns)?$/.test(pathname);
    const write = bindingBotId || startRun ? { tenantId: actor.tenantId, bindingBotId } : undefined;
    // On Node 24 the request stream may already be destroyed after a successful JSON read.
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort('client_disconnected');
    };
    res.once('close', onClose);
    try {
      if (this.isResponseDisconnected(res)) return;
      const result = await this.wb30Write.run(write, () => runtime.dispatch({
        method, pathname: modelRoute ? pathname : parsedUrl.pathname, query: parsedUrl.searchParams, body, actor, signal: ac.signal,
      }));
      if (this.isResponseDisconnected(res)) return;
      if (result.ok && modelRoute && method === 'GET' && this.wb30FormalMode) {
        const data = result.data as ModelConfigResult;
        const availableConnections = data.availableConnections?.filter(c => !c.connectionId.startsWith('conn-byos-'));
        const disabled = data.connectionId.startsWith('conn-byos-') || data.executionChannel === 'byos_internal_self_use';
        return this.sendWb30Result(res, { ...result, data: { ...data, availableConnections,
          ...(disabled && { connectionStatus: 'unavailable', connectionStatusReason: 'live_byos_disabled' }),
        } });
      }
      // Model validation precedes execution. Translate only these specific B11 denials AFTER
      // authorization, revision checks and audit. Core replays preserve the message but omit details.
      if (!result.ok && this.wb30LiveByosEnabled && method === 'PATCH' && modelRoute) {
        const { code, details, message, operationId } = result.error;
        if (body?.connectionId === 'conn-byos-codex' && code === 'NOT_FOUND' &&
            (details?.reason === 'connection_not_found' || message === 'Connection "conn-byos-codex" was not found.')) {
          return this.sendWb30Result(res, wb30Err('CAPABILITY_UNSUPPORTED', 'Codex is frozen.', {
            operationId, details: { reason: 'codex_frozen', silentFallbackBlocked: true },
          }));
        }
        if (body?.connectionId === 'conn-byos-grok' && code === 'CAPABILITY_UNSUPPORTED' &&
            (details?.reason === 'model_not_supported_by_connection' || message.endsWith('is not supported by connection "conn-byos-grok".'))) {
          return this.sendWb30Result(res, wb30Err('FORBIDDEN', 'ERR_GROK_MODEL_FORBIDDEN', {
            operationId, details: { upstreamCode: 'ERR_GROK_MODEL_FORBIDDEN', upstreamHttpStatus: 403 },
          }));
        }
      }
      this.sendWb30Result(res, result);
    } catch (error) {
      if (!(error instanceof Wb30FormalModeConflictError)) throw error;
      if (!this.isResponseDisconnected(res)) this.sendWb30Result(res, wb30Err('REVISION_CONFLICT', 'ERR_FORMAL_EXECUTOR_UNAVAILABLE', {
        details: { upstreamHttpStatus: 409, upstreamCode: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE' },
      }));
    } finally {
      res.off('close', onClose);
    }
  }

  private sendWb30Result(res: ServerResponse, result: Wb30Result<unknown>): void {
    if (result.ok) {
      this.sendJson(res, result.httpStatus, {
        ok: true, status: result.httpStatus, code: 'OK', replayed: Boolean(result.replayed), data: result.data,
      });
      return;
    }
    const upstream = result.error.details?.upstreamHttpStatus;
    const status = typeof upstream === 'number' && [403, 409, 429, 499, 502, 503].includes(upstream) ? upstream : result.httpStatus;
    this.sendJson(res, status, {
      ok: false, status: result.httpStatus, code: result.error.code, message: result.error.message,
      retryable: result.error.retryable, error: result.error,
    });
  }

  private async handleSubmitDecision(
    cardId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      actorId?: string;
      operationId?: string;
      action?: DecisionIntent;
      displayedNotice?: string;
      reportBinding?: unknown;
      selectedOptionIds?: string[];
      rationale?: string;
      expectedVersion?: number;
      expectedPolicyEpoch?: number;
      confirmedStage1At?: string;
      confirmedStage2At?: string;
      challengeToken?: string;
      confirmationPhrase?: string;
      doubleConfirm?: {
        firstConfirmToken: string;
        secondConfirmPhrase: string;
      };
    }>(req);

    // P1-5: Require explicit integer `expectedVersion` for optimistic locking (NEVER default!)
    if (
      typeof body.expectedVersion !== 'number' ||
      !Number.isInteger(body.expectedVersion) ||
      body.expectedVersion < 1
    ) {
      this.sendJson(res, 400, {
        ok: false,
        httpStatus: 400,
        code: 'ERR_EXPECTED_VERSION_REQUIRED',
        message: 'Explicit integer expectedVersion (>= 1) is required for optimistic locking.',
      } satisfies DecisionSubmitResult);
      return;
    }

    try {
      const card = this.decisionStore.getCard(cardId);
      const action = body.action ?? (['reject', 'review_report', 'adopt_report', 'defer'] as const)
        .find((intent) => body.selectedOptionIds?.includes(intent)) ?? 'approve';
      if (!['approve', 'reject', 'review_report', 'adopt_report', 'defer'].includes(action)) {
        this.sendJson(res, 422, { ok: false, code: 'INVALID_DECISION_ACTION', message: '请提供有效答复。' });
        return;
      }

      // Enforce two-stage confirmation timestamps from the Cockpit UI
      if (action === 'approve') {
        if (!body.confirmedStage1At || !body.confirmedStage2At) {
          this.sendJson(res, 400, {
            ok: false,
            httpStatus: 400,
            code: 'DOUBLE_CONFIRM_TIMESTAMPS_REQUIRED',
            message:
              'Two-stage confirmation timestamps (confirmedStage1At, confirmedStage2At) are required.',
          } satisfies DecisionSubmitResult);
          return;
        }
        const t1 = Date.parse(body.confirmedStage1At);
        const t2 = Date.parse(body.confirmedStage2At);
        if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 <= t1) {
          this.sendJson(res, 400, {
            ok: false,
            httpStatus: 400,
            code: 'INVALID_DOUBLE_CONFIRM_ORDER',
            message: 'confirmedStage2At must be strictly after confirmedStage1At.',
          } satisfies DecisionSubmitResult);
          return;
        }
      }

      // P0-2: NEVER auto-initiate double confirmation inside /submit!
      // Caller MUST supply challengeToken + confirmationPhrase obtained from /initiate-confirm.
      const resolvedDoubleConfirm =
        body.doubleConfirm ??
        (typeof body.challengeToken === 'string' &&
        typeof body.confirmationPhrase === 'string'
          ? {
              firstConfirmToken: body.challengeToken,
              secondConfirmPhrase: body.confirmationPhrase,
            }
          : undefined);

      if (action === 'approve' && card.requiresDoubleConfirm) {
        if (
          !resolvedDoubleConfirm ||
          !resolvedDoubleConfirm.firstConfirmToken.trim() ||
          !resolvedDoubleConfirm.secondConfirmPhrase.trim()
        ) {
          this.sendJson(res, 400, {
            ok: false,
            httpStatus: 400,
            code: 'DOUBLE_CONFIRM_REQUIRED',
            message:
              'High-risk irreversible decision requires challengeToken + confirmationPhrase from POST /api/plane1/decisions/:id/initiate-confirm.',
          } satisfies DecisionSubmitResult);
          return;
        }
      }

      const expectedVersion = body.expectedVersion;
      const reportSource = await this.ip01?.decisionSource(card.id);
      if (action === 'review_report' && !reportSource) throw new Ip01LinkError('IP01_SOURCE_PENDING', 412);
      const commit = (reportAdoption?: DecisionAttemptInput['reportAdoption']) => this.recordDecision(card, {
        entry: 'cockpit',
        reportSource,
        reportAdoption,
        intent: action,
        expectedVersion,
        expectedPolicyEpoch: body.expectedPolicyEpoch ?? card.policyEpoch,
        doubleConfirm: resolvedDoubleConfirm,
        selectedOptionIds: body.selectedOptionIds,
        rationale: body.rationale ?? null,
        confirmedStage1At: body.confirmedStage1At ?? null,
        confirmedStage2At: body.confirmedStage2At ?? null,
        byosEvidence: {
          displayedNotice: typeof body.displayedNotice === 'string' ? body.displayedNotice : undefined,
          audit: {
            internalSelfUseNotice: IP01_INTERNAL_NOTICE,
            retryInterceptionSupported: false,
            externalCustomerDeliveryBlocked: true,
          },
        },
      });
      const attempt = action === 'adopt_report' && this.ip01
        ? await this.ip01.verifyAdoption(card.botId, body.reportBinding, commit)
        : commit();
      const wb30OperationId =
        typeof body.operationId === 'string' && body.operationId.trim().length > 0
          ? body.operationId.trim()
          : undefined;
      if (attempt.outcome !== 'committed' || !attempt.decisionId) {
        const code = attempt.code ?? 'DECISION_RECEIPT_UNVERIFIED';
        const status = code === 'ACCESS_LOST' || code === 'DECISION_PERMISSION_DENIED' || code === 'DOUBLE_CONFIRM_REQUIRED' ? 403 : 409;
        if (this.wb30Runtime && wb30OperationId && code !== 'DECISION_RECEIPT_UNVERIFIED') {
          try {
            const existingHomeDecision = await this.wb30Runtime.homeStore.getDecision(this.tenantId, card.id);
            if (existingHomeDecision) {
              const ownerActor: Wb30ActorContext = {
                tenantId: this.tenantId,
                actorId: this.defaultActorId,
                role: 'owner',
                deploymentId: this.ip01 ? this.ip01.host.status().deploymentId : 'plane1-local',
                bootGeneration: this.ip01 ? this.ip01.host.status().bootGeneration : 1,
                policyEpoch: this.decisionStore.getCurrentPolicyEpoch(),
                controlEpoch: this.decisionStore.getCurrentControlEpoch(),
              };
              await this.wb30Runtime.home.recordDecisionSubmission(ownerActor, {
                operationId: wb30OperationId,
                space: existingHomeDecision.space,
                expectedRevision: existingHomeDecision.revision,
                expectedPolicyEpoch: body.expectedPolicyEpoch ?? card.policyEpoch,
                decisionId: card.id,
                expectedDecisionVersion: expectedVersion,
                selectedOptionIds: body.selectedOptionIds ?? [action],
                rejectWithError: {
                  code: status === 403 ? 'FORBIDDEN' : 'REVISION_CONFLICT',
                  message: `Decision submission rejected with ${code}.`,
                  retryable: status !== 403,
                },
              });
            }
          } catch {
            // Never mask legacy decision response behind optional WB30 bridge sync.
          }
        }
        this.sendJson(res, status, { ok: false, httpStatus: status, code, message: '请查询原决定。' });
        return;
      }

      this.trackDecisionResponse(res, cardId, attempt.attemptId);
      const settled = this.decisionStore.getCard(card.id);
      await this.ip01?.formal.applyDecision(settled, attempt);
      if (this.wb30Runtime && wb30OperationId) {
        try {
          const existingHomeDecision = await this.wb30Runtime.homeStore.getDecision(this.tenantId, card.id);
          if (existingHomeDecision) {
            const ownerActor: Wb30ActorContext = {
              tenantId: this.tenantId,
              actorId: this.defaultActorId,
              role: 'owner',
              deploymentId: this.ip01 ? this.ip01.host.status().deploymentId : 'plane1-local',
              bootGeneration: this.ip01 ? this.ip01.host.status().bootGeneration : 1,
              policyEpoch: this.decisionStore.getCurrentPolicyEpoch(),
              controlEpoch: this.decisionStore.getCurrentControlEpoch(),
            };
            await this.wb30Runtime.home.recordDecisionSubmission(ownerActor, {
              operationId: wb30OperationId,
              space: existingHomeDecision.space,
              expectedRevision: existingHomeDecision.revision,
              expectedPolicyEpoch: body.expectedPolicyEpoch ?? card.policyEpoch,
              decisionId: card.id,
              expectedDecisionVersion: expectedVersion,
              selectedOptionIds: body.selectedOptionIds ?? [action],
            });
          }
        } catch {
          // Never mask legacy decision response behind optional WB30 bridge sync.
        }
      }
      const uiResult = mapSubmitDecisionResultToUiResult(
        { card: settled, serverReceiptId: attempt.decisionId },
        await this.decisionProjection(settled),
      );
      this.sendJson(res, uiResult.httpStatus ?? 200, {
        ...uiResult,
        card: settled,
        decision: await this.mapDecisionCardToUiItem(settled),
      });
    } catch (err) {
      if (err instanceof Ip01LinkError) {
        this.sendJson(res, err.status, { ok: false, httpStatus: err.status, code: err.code, message: '内部报告同源待核。' });
        return;
      }
      if (err instanceof DecisionRevokedError || err instanceof StalePolicyEpochError) {
        const failPayload: DecisionSubmitResult = {
          ok: false,
          httpStatus: 401,
          code: err.code,
          message: err.message,
          revoked: true,
          revokedReason: err.message,
        };
        this.sendJson(res, 401, failPayload);
        return;
      }
      if (err instanceof DoubleConfirmRequiredError) {
        const failPayload: DecisionSubmitResult = {
          ok: false,
          httpStatus: 403,
          code: err.code,
          message: err.message,
        };
        this.sendJson(res, 403, failPayload);
        return;
      }
      if (err instanceof OptimisticLockError) {
        const failPayload: DecisionSubmitResult = {
          ok: false,
          httpStatus: 409,
          code: err.code,
          message: err.message,
        };
        this.sendJson(res, 409, failPayload);
        return;
      }
      const failPayload: DecisionSubmitResult = {
        ok: false,
        httpStatus: err instanceof DecisionCardError ? 404 : 500,
        code: err instanceof DecisionCardError ? err.code : 'ERR_DECISION_SUBMIT_FAILED',
        message: err instanceof Error ? err.message : String(err),
      };
      this.sendJson(res, failPayload.httpStatus ?? 500, failPayload);
    }
  }

  private async handleRevokeDecision(
    cardId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      actorId?: string;
      reason?: string;
      advancePolicyEpoch?: boolean;
    }>(req);

    try {
      const card = this.decisionStore.revokeCard({
        cardId,
        actorId: body.actorId ?? this.defaultActorId,
        reason: body.reason ?? 'manual_revocation',
      });
      if (body.advancePolicyEpoch) {
        this.decisionStore.advancePolicyEpoch(
          this.decisionStore.getCurrentPolicyEpoch() + 1,
          body.reason ?? 'manual_revocation',
        );
      }
      this.sendJson(res, 200, {
        ok: true,
        card,
        decision: await this.mapDecisionCardToUiItem(card),
        policyEpoch: this.decisionStore.getCurrentPolicyEpoch(),
      });
    } catch (err) {
      this.sendJson(res, 404, {
        ok: false,
        code: err instanceof DecisionCardError ? err.code : 'ERR_DECISION_REVOKE_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleGetAutomationJobs(res: ServerResponse): Promise<void> {
    const jobs: ManagedAutomationJob[] = [];
    const leases: AutomationLeaseRecord[] = [];
    for (const jobId of this.trackedAutomationJobIds) {
      const job = await this.leaseCoordinator.getJob(jobId);
      const lease = await this.leaseCoordinator.getLease(jobId);
      if (job) jobs.push(job);
      if (lease) leases.push(lease);
    }
    const payload: Plane1AutomationJobsResponse = {
      ok: true,
      jobs,
      leases,
    };
    this.sendJson(res, 200, payload);
  }

  private handleGetRunnerNodes(res: ServerResponse): void {
    const nodes = this.runnerCoordinator.listNodes();
    const eligible = this.runnerCoordinator
      .listEligiblePlane1Nodes()
      .map((n) => n.nodeId);
    const excluded = nodes
      .filter((n) => n.role === 'plane2_inference' || n.plane !== 'plane1')
      .map((n) => n.nodeId);

    const payload: Plane1RunnerNodesResponse = {
      ok: true,
      nodes,
      eligiblePlane1NodeIds: eligible,
      excludedPlane2NodeIds: excluded,
    };
    this.sendJson(res, 200, payload);
  }

  private async handleRunnerDispatch(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<Partial<Plane1RunnerDispatchHttpRequest>>(req);
    if (!body.nodeId || !body.dispatchId || !body.command) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_RUNNER_PAYLOAD_INVALID',
        message: 'nodeId, dispatchId, and command are required.',
      });
      return;
    }

    const node = this.runnerCoordinator.getNode(body.nodeId);
    if (!node) {
      this.sendJson(res, 404, {
        ok: false,
        code: 'ERR_RUNNER_NODE_NOT_FOUND',
        message: `Runner node "${body.nodeId}" is not registered.`,
      });
      return;
    }

    // Explicit HTTP-layer containment policy check (fail-closed BEFORE dispatch)
    if (body.requiredContainmentLevel !== undefined) {
      if (
        body.requiredContainmentLevel !== 'kernel_cgroup_v2' &&
        body.requiredContainmentLevel !== 'posix_pgid_fd_fence'
      ) {
        this.sendJson(res, 400, {
          ok: false,
          code: 'ERR_RUNNER_PAYLOAD_INVALID',
          message: `Invalid requiredContainmentLevel: ${String(body.requiredContainmentLevel)}`,
        });
        return;
      }
      const actual: RunnerContainmentLevel =
        node.lastHealth?.containmentLevel ??
        node.containmentLevel ??
        detectRunnerContainmentLevel();
      if (!meetsContainmentPolicy(actual, body.requiredContainmentLevel)) {
        this.sendJson(res, 403, {
          ok: false,
          code: 'ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION',
          nodeId: node.nodeId,
          actualContainmentLevel: actual,
          requiredContainmentLevel: body.requiredContainmentLevel,
          message: `Containment policy fail-closed: node "${node.nodeId}" provides "${actual}", which does not satisfy required "${body.requiredContainmentLevel}".`,
        });
        return;
      }
    }

    try {
      const dispatchResult = await this.runnerCoordinator.dispatch(body.nodeId, {
        dispatchId: body.dispatchId,
        plane: 'plane1',
        command: body.command,
        args: body.args,
        cwd: body.cwd,
        env: body.env,
        controlEpoch:
          body.controlEpoch ?? this.decisionStore.getCurrentControlEpoch(),
        timeoutMs: body.timeoutMs,
        gracePeriodMs: body.gracePeriodMs,
        requiredContainmentLevel: body.requiredContainmentLevel,
      });
      this.sendJson(res, 200, dispatchResult);
    } catch (err) {
      if (
        err instanceof RunnerContainmentPolicyError ||
        err instanceof RunnerPlaneIsolationError
      ) {
        this.sendJson(res, 403, {
          ok: false,
          code: err.code,
          message: err.message,
          details: err.details,
        });
        return;
      }
      if (err instanceof RunnerError) {
        this.sendJson(res, err.statusCode, {
          ok: false,
          code: err.code,
          message: err.message,
          details: err.details,
        });
        return;
      }
      this.sendJson(res, 500, {
        ok: false,
        code: 'ERR_RUNNER_DISPATCH_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleGetMobileCommute(res: ServerResponse): Promise<void> {
    if (this.ip01) {
      const session = this.commuteStore.getSnapshot();
      if (session.revoked) {
        this.sendJson(res, 401, { ok: false, code: 'ACCESS_LOST' });
        return;
      }
      if (session.authStatus === 'UNAUTHENTICATED') {
        this.commuteStore.authenticateSession({
          sessionToken: this.sessionToken, tenantId: this.tenantId, actorId: this.defaultActorId,
          deviceId: 'ip01-mobile', controlEpoch: this.decisionStore.getCurrentControlEpoch(),
        });
      }
      const refreshed = await this.commuteStore.rehydrateFromServer();
      if (!refreshed.ok) {
        this.sendJson(res, refreshed.revoked ? 401 : 503, { ok: false, code: 'IP01_PENDING_VERIFICATION' });
        return;
      }
    }
    const payload: Plane1MobileCommuteResponse = {
      ok: true,
      snapshot: this.commuteStore.getSnapshot(),
      byosNotice: this.executionMode === 'byos_internal_self_use' ? IP01_INTERNAL_NOTICE : undefined,
      registeredPushDeviceCount: this.pushDispatcher.listActiveTokens().length,
    };
    this.sendJson(res, 200, payload);
  }

  private async handlePostMobileCommuteDecision(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      cardId?: string;
      decision?: 'approve' | 'reject';
      note?: string;
      displayedNotice?: string;
      expectedVersion?: number;
      expectedPolicyEpoch?: number;
    }>(req);
    if (!body.cardId || (body.decision !== 'approve' && body.decision !== 'reject')) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_COMMUTE_DECISION_INVALID',
        message: 'cardId and decision ("approve" | "reject") are required.',
      });
      return;
    }

    const outcome = await this.commuteStore.submitNeedsYouDecision({
      cardId: body.cardId,
      decision: body.decision,
      note: body.note,
      displayedNotice: typeof body.displayedNotice === 'string' ? body.displayedNotice : undefined,
      expectedVersion: Number.isInteger(body.expectedVersion) ? body.expectedVersion : undefined,
      expectedPolicyEpoch: Number.isInteger(body.expectedPolicyEpoch) ? body.expectedPolicyEpoch : undefined,
    });
    if (outcome.ok && outcome.operationId && this.decisionStore.hasCard(body.cardId)) {
      const attempt = this.decisionStore.getDecisionAttempts(body.cardId).find(
        (item) => item.entry === 'mobile' && item.outcome === 'committed' && item.sourceOperationId === outcome.operationId,
      );
      if (attempt) this.trackDecisionResponse(res, body.cardId, attempt.attemptId);
    }
    this.sendJson(res, outcome.httpStatus || (outcome.ok ? 200 : 409), {
      ...outcome,
      snapshot: this.commuteStore.getSnapshot(),
      byosNotice: this.executionMode === 'byos_internal_self_use' ? IP01_INTERNAL_NOTICE : undefined,
    });
  }

  private isFormalExecutorReady(mode: ExecutionMode): boolean {
    if (mode === 'byok') return this.formalExecutorReady.byok;
    if (mode === 'n1x_vllm') return this.formalExecutorReady.n1x_vllm;
    return true;
  }

  private handleGetExecutionMode(res: ServerResponse): void {
    this.sendJson(res, 200, {
      ok: true,
      executionMode: this.executionMode,
      formalExecutorReady: {
        byok: this.formalExecutorReady.byok,
        n1x_vllm: this.formalExecutorReady.n1x_vllm,
      },
    });
  }

  private async handleSetExecutionMode(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await this.readJsonBody<{ executionMode?: ExecutionMode }>(req);
    if (
      body.executionMode !== 'byos_internal_self_use' &&
      body.executionMode !== 'byok' &&
      body.executionMode !== 'n1x_vllm'
    ) {
      this.sendJson(res, 400, {
        ok: false,
        code: 'ERR_INVALID_EXECUTION_MODE',
        message: 'executionMode must be byos_internal_self_use | byok | n1x_vllm.',
      });
      return;
    }
    if (
      body.executionMode !== 'byos_internal_self_use' &&
      !this.isFormalExecutorReady(body.executionMode)
    ) {
      this.sendJson(res, 409, {
        ok: false,
        code: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE',
        executionMode: this.executionMode,
        message: `正式执行器（${body.executionMode}）在当前本地运行时未就绪，已拒绝切换并保持 ${this.executionMode}。`,
      });
      return;
    }
    this.setExecutionMode(body.executionMode);
    this.sendJson(res, 200, {
      ok: true,
      executionMode: this.executionMode,
    });
  }
}
