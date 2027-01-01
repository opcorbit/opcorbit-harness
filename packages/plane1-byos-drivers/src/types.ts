import type { ByosDriverErrorCode } from './errors';

/**
 * Mandatory verbatim UI banner & audit notice for Plane 1 BYOS internal self-use mode.
 * Kept byte-identical to contracts/identity.ts without introducing a cross-package import.
 */
export const INTERNAL_SELF_USE_NOTICE =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）' as const;

export type ByosDriverId = 'agy' | 'codex' | 'grok';

export type ByosExecutionMode = 'byos_internal_self_use';

export type ByosProtocolKind = 'stream-json' | 'acp' | 'jsonl';

export type AgyProtocolMode = 'stream-json' | 'acp';

export type AgyModelBucket = 'google_primary' | '3p';

export type CodexSandboxMode = 'read-only' | 'workspace-write';

export type ReasoningEffort =
  | 'none'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type ByosActorRole =
  | 'sme_owner'
  | 'opportunity_approver'
  | 'deliverable_reviewer'
  | 'operator'
  | 'auditor_readonly';

export type ByosChannelAction = 'preselect' | 'execute_turn' | 'execute_rerun';

/**
 * W0-A -> Wave 1 Channel Authorization Token issued by server-side session/policy layer.
 */
export interface ChannelAuthToken {
  readonly tokenId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly actorRole: ByosActorRole;
  readonly sessionId: string;
  readonly allowedProvider: ByosDriverId;
  readonly allowedModels?: readonly string[];
  readonly policyEpoch: number;
  readonly controlEpoch: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly signature?: string;
}

/**
 * W0-A -> Wave 1 Channel Policy Decision consumed before dispatching into a BYOS driver.
 * Every agy invocation requires `allowed: true`, matching `allowedProvider`, matching
 * non-stale `policyEpoch`, and `switchModelVerified: true` (fail-closed otherwise).
 */
export interface ChannelPolicyDecision {
  readonly allowed: boolean;
  readonly allowedProvider: ByosDriverId;
  readonly action: ByosChannelAction;
  readonly policyEpoch: number;
  readonly controlEpoch?: number;
  readonly switchModelVerified: boolean;
  readonly actorRole?: ByosActorRole;
  readonly reasonCode?: string | null;
  readonly reason?: string | null;
  readonly decidedAt?: string;
  readonly wave1UnlockSatisfied?: boolean;
}

export interface AuthoritativeEpochSnapshot {
  readonly policyEpoch: number;
  readonly controlEpoch: number;
}

export type PolicyEpochProvider = () => AuthoritativeEpochSnapshot;

export type TokenSignatureVerifier = (token: ChannelAuthToken) => boolean;

export interface ChannelAuthorizationContext {
  readonly authToken: ChannelAuthToken;
  readonly policyDecision: ChannelPolicyDecision;
  readonly currentPolicyEpoch?: number;
  readonly currentControlEpoch?: number;
  readonly isRerun?: boolean;
  readonly verifyTokenSignature?: TokenSignatureVerifier;
}

export interface VerifiedChannelAuthorization {
  readonly tokenId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly actorRole: ByosActorRole;
  readonly sessionId: string;
  readonly allowedProvider: ByosDriverId;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
  readonly action: 'execute_turn' | 'execute_rerun';
  readonly switchModelVerified: true;
  readonly verifiedAt: string;
}

/**
 * Structural compatibility interface for W0-A `ByosChannelPolicyDecision` so Wave 1
 * integration can bridge W0-A policy output with zero tight coupling.
 */
export type W0AByosChannelPolicyDecisionLike =
  | {
      readonly allowed: true;
      readonly rule: {
        readonly client: 'agy' | 'codex';
        readonly executionEnabled: boolean;
        readonly wave1UnlockRequirements?: readonly string[];
      };
    }
  | {
      readonly allowed: false;
      readonly httpStatus: 403 | 503;
      readonly code: string;
      readonly message: string;
      readonly rule: {
        readonly client: 'agy' | 'codex';
        readonly executionEnabled: boolean;
        readonly wave1UnlockRequirements?: readonly string[];
      };
    };

/**
 * Zero-coupling injectable contract for `packages/plane1-runtime-guard` session_fence.
 */
export interface SessionFenceSnapshot {
  readonly sessionId: string;
  readonly fenceEpoch: number;
  readonly revoked: boolean;
  readonly heartbeatExpired?: boolean;
  readonly reason?: string;
}

export interface SessionFence {
  readonly fenceId: string;
  checkSync(): SessionFenceSnapshot;
  onRevoke?(listener: (snapshot: SessionFenceSnapshot) => void): () => void;
}

/**
 * Zero-coupling injectable contract for `packages/plane1-runtime-guard` ProcessGroupController.
 */
export interface ProcessGroupHandle {
  readonly pid: number;
  readonly pgid: number;
  readonly driverId: ByosDriverId;
  readonly runId: string;
  terminate(signal?: NodeJS.Signals, graceMs?: number): Promise<void>;
}

export interface ProcessGroupController {
  registerProcess(params: {
    readonly pid: number;
    readonly pgid: number;
    readonly driverId: ByosDriverId;
    readonly runId: string;
    readonly sessionId?: string;
  }): ProcessGroupHandle;
  terminateRun(runId: string, reason: string): Promise<void>;
  terminateAll?(reason: string): Promise<void>;
  getActiveCount?(): number;
}

/**
 * Optional serial concurrency lock injected by Wave 1 scheduler for `agy` `bucket: '3p'`
 * models (e.g. `claude-opus-5-5`), ensuring strict non-concurrent execution.
 */
export interface BucketConcurrencyLock {
  acquire(params: {
    readonly bucket: AgyModelBucket;
    readonly driverId: ByosDriverId;
    readonly modelId: string;
    readonly runId: string;
    readonly signal?: AbortSignal;
  }): Promise<() => void | Promise<void>>;
}

export interface CliVersionSpec {
  readonly driverId: ByosDriverId;
  readonly supportedVersionRange: string;
  readonly pinnedBaseline: string;
  readonly supportedProtocols: readonly ByosProtocolKind[];
  readonly acpProtocolVersion?: number;
}

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
  readonly raw: string;
}

export interface ByosUsageSummary {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens?: number | null;
  readonly totalTokens?: number | null;
}

interface ByosStreamEventBase {
  readonly driverId: ByosDriverId;
  readonly runId: string;
  readonly sequence: number;
  readonly timestamp: string;
  readonly sessionId?: string | null;
  readonly protocol: ByosProtocolKind;
}

export type ByosStreamEvent =
  | (ByosStreamEventBase & {
      readonly type: 'session_started';
      readonly sessionId: string | null;
      readonly modelId: string;
      readonly reportedModelId?: string | null;
      readonly bucket?: AgyModelBucket;
      readonly sandboxMode?: CodexSandboxMode;
      readonly executionMode: ByosExecutionMode;
      readonly internalSelfUseNotice: typeof INTERNAL_SELF_USE_NOTICE;
    })
  | (ByosStreamEventBase & {
      readonly type: 'text_delta';
      readonly delta: string;
    })
  | (ByosStreamEventBase & {
      readonly type: 'reasoning_delta';
      readonly delta: string;
    })
  | (ByosStreamEventBase & {
      readonly type: 'tool_call';
      readonly callId: string;
      readonly toolName: string;
      readonly input?: unknown;
      readonly status: 'started' | 'in_progress';
    })
  | (ByosStreamEventBase & {
      readonly type: 'tool_result';
      readonly callId: string;
      readonly toolName?: string;
      readonly output?: unknown;
      readonly isError: boolean;
    })
  | (ByosStreamEventBase & {
      readonly type: 'command_output';
      readonly callId?: string;
      readonly command: string;
      readonly stdout: string;
      readonly stderr?: string;
      readonly exitCode: number | null;
      readonly status: 'running' | 'completed' | 'failed';
    })
  | (ByosStreamEventBase & {
      readonly type: 'usage';
      readonly usage: ByosUsageSummary;
    })
  | (ByosStreamEventBase & {
      readonly type: 'notice';
      readonly code: string;
      readonly message: string;
      readonly severity: 'info' | 'warning';
      readonly metadata?: Readonly<Record<string, unknown>>;
    })
  | (ByosStreamEventBase & {
      readonly type: 'error';
      readonly code: ByosDriverErrorCode;
      readonly message: string;
      readonly recoverable: false;
    })
  | (ByosStreamEventBase & {
      readonly type: 'turn_completed';
      readonly sessionId: string | null;
      readonly finalText: string;
      readonly exitCode: number;
      readonly durationMs: number;
      readonly modelId: string;
      readonly reportedModelId: string | null;
      readonly usage: ByosUsageSummary;
      readonly bucket?: AgyModelBucket;
      readonly sandboxMode?: CodexSandboxMode;
      readonly executionMode: ByosExecutionMode;
      readonly internalSelfUseNotice: typeof INTERNAL_SELF_USE_NOTICE;
    });

export interface AgyModelSpec {
  readonly modelId: string;
  readonly allowedEfforts: readonly ReasoningEffort[];
  readonly defaultEffort: ReasoningEffort;
  readonly bucket: AgyModelBucket;
  readonly requiresSerialBucketLock: boolean;
}

export interface WorktreeVerificationResult {
  readonly valid: boolean;
  readonly resolvedCwd: string;
  readonly isLinkedWorktree: boolean;
  readonly isMainBranch: boolean;
  readonly branchName: string | null;
  readonly gitDir: string | null;
  readonly reasonCode?:
    | 'ERR_CODEX_INVALID_CWD'
    | 'ERR_CODEX_WORKTREE_REQUIRED'
    | 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN';
  readonly reason?: string;
}

export type WorktreeVerifier = (cwd: string) => WorktreeVerificationResult;

export interface GrokModelRejectionRecord {
  readonly event: 'grok_model_rejected';
  readonly code: 'ERR_GROK_MODEL_FORBIDDEN';
  readonly rejectionKind:
    | 'model_not_in_whitelist'
    | 'third_party_model_blocked'
    | 'extra_args_model_injection'
    | 'upstream_reported_forbidden_model';
  readonly requestedModel: string;
  readonly rejectedArg?: string;
  readonly allowedModels: readonly string[];
  readonly runId: string;
  readonly sessionId?: string;
  readonly timestamp: string;
  readonly reason: string;
}

export interface AgyTurnOptions {
  readonly protocol?: AgyProtocolMode;
  readonly effort?: ReasoningEffort;
  readonly sandbox?: boolean;
  readonly addDirs?: readonly string[];
  readonly logFilePath?: string;
  readonly disableTelemetry?: boolean;
}

export interface CodexTurnOptions {
  readonly sandboxMode?: CodexSandboxMode;
  readonly effort?: ReasoningEffort;
  /**
   * When true in read-only mode, omits `--ephemeral` so session can be resumed later.
   * Always persisted in `workspace-write` mode.
   */
  readonly persistSession?: boolean;
  /**
   * Explicit caller metadata flags checked fail-closed alongside filesystem worktree inspection.
   */
  readonly isMainBranch?: boolean;
  readonly isMainWorktree?: boolean;
  readonly branchName?: string;
}

export interface GrokTurnOptions {
  readonly effort?: ReasoningEffort;
  readonly includePartialMessages?: boolean;
  readonly disableSubagents?: boolean;
  readonly sandboxProfile?: string;
  /**
   * Extra CLI flags passed to grok; strictly scanned BEFORE spawn to block any
   * `--model` / `-m` / provider bypass injection.
   */
  readonly extraArgs?: readonly string[];
}

export interface ByosTurnRequest {
  readonly runId: string;
  readonly prompt: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
  readonly authContext?: ChannelAuthorizationContext;
  readonly sessionFence?: SessionFence;
  readonly processGroupController?: ProcessGroupController;
  readonly bucketLock?: BucketConcurrencyLock;
  readonly agy?: AgyTurnOptions;
  readonly codex?: CodexTurnOptions;
  readonly grok?: GrokTurnOptions;
}

export interface ByosResumeTurnRequest extends ByosTurnRequest {
  readonly sessionId: string;
}

export interface ProbeCapabilitiesOptions {
  readonly abortSignal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
}

export interface DriverCapabilities {
  readonly driverId: ByosDriverId;
  readonly binaryPath: string;
  readonly available: boolean;
  readonly versionRaw: string | null;
  readonly parsedVersion: ParsedSemver | null;
  readonly versionSupported: boolean;
  readonly supportedVersionRange: string;
  readonly pinnedBaseline: string;
  readonly protocols: readonly ByosProtocolKind[];
  readonly supportsResume: boolean;
  readonly supportedModels: readonly string[];
  readonly modelBuckets?: Readonly<Record<string, AgyModelBucket>>;
  readonly sandboxModes?: readonly CodexSandboxMode[];
  readonly errorCode?: ByosDriverErrorCode | null;
  readonly errorMessage?: string | null;
  readonly probedAt: string;
}

export interface DriverHealthCheckResult {
  readonly driverId: ByosDriverId;
  readonly healthy: boolean;
  readonly circuitState: CircuitBreakerState;
  readonly versionSupported: boolean;
  readonly versionRaw: string | null;
  readonly activeRunCount: number;
  readonly errorCode: ByosDriverErrorCode | null;
  readonly message: string;
  readonly checkedAt: string;
}

export interface AbortTurnResult {
  readonly driverId: ByosDriverId;
  readonly runId: string;
  readonly aborted: boolean;
  readonly reason: string;
  readonly abortedAt: string;
}

export interface ByosDriver {
  readonly driverId: ByosDriverId;
  readonly versionSpec: CliVersionSpec;
  probeCapabilities(options?: ProbeCapabilitiesOptions): Promise<DriverCapabilities>;
  runTurn(request: ByosTurnRequest): AsyncIterable<ByosStreamEvent>;
  resumeTurn(request: ByosResumeTurnRequest): AsyncIterable<ByosStreamEvent>;
  abortTurn(runId: string, reason?: string): Promise<AbortTurnResult>;
  healthCheck(options?: ProbeCapabilitiesOptions): Promise<DriverHealthCheckResult>;
}

export type ContractFailureKind =
  | 'malformed_json'
  | 'unknown_event_schema'
  | 'protocol_version_drift'
  | 'incomplete_stream'
  | 'contradictory_terminal'
  | 'non_zero_exit'
  | 'timeout'
  | 'unsupported_cli_version'
  | 'line_limit_exceeded';

export type CircuitBreakerState = 'closed' | 'open' | 'half_open';

export interface FallbackTargetDescriptor {
  readonly channel: 'byos' | 'byok' | 'n1x_vllm' | 'manual_handoff';
  readonly driverId?: ByosDriverId;
  readonly modelId?: string;
  readonly label: string;
}

export interface CircuitBreakerAlert {
  readonly alertId: string;
  readonly severity: 'warning' | 'critical';
  readonly driverId: ByosDriverId;
  readonly failureKind: ContractFailureKind;
  readonly errorCode: ByosDriverErrorCode;
  readonly consecutiveFailures: number;
  readonly fallbackTarget: FallbackTargetDescriptor;
  readonly fallbackReason: string;
  readonly explicitDowngradeNotice: string;
  readonly emittedAt: string;
}

export interface CircuitBreakerFallbackDecision {
  readonly driverId: ByosDriverId;
  readonly state: 'open';
  readonly trippedAt: string;
  readonly cooldownUntil: string;
  readonly consecutiveFailures: number;
  readonly lastFailureKind: ContractFailureKind;
  readonly lastErrorCode: ByosDriverErrorCode;
  readonly fallbackTarget: FallbackTargetDescriptor;
  readonly fallbackReason: string;
  readonly explicitDowngradeNotice: string;
  readonly silentDowngradeForbidden: true;
  readonly requiresExplicitConfirmation: true;
  readonly alert: CircuitBreakerAlert;
}

export interface DriverCircuitSnapshot {
  readonly driverId: ByosDriverId;
  readonly state: CircuitBreakerState;
  readonly consecutiveFailures: number;
  readonly totalFailures: number;
  readonly totalTrips: number;
  readonly lastFailureAt: string | null;
  readonly lastFailureKind: ContractFailureKind | null;
  readonly lastErrorCode: ByosDriverErrorCode | null;
  readonly openedAt: string | null;
  readonly cooldownUntil: string | null;
  readonly lastFallbackDecision: CircuitBreakerFallbackDecision | null;
}
