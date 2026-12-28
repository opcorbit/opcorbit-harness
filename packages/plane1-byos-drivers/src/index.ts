// Core types & constants
export {
  INTERNAL_SELF_USE_NOTICE,
  type AbortTurnResult,
  type AgyModelBucket,
  type AgyModelSpec,
  type AgyProtocolMode,
  type AgyTurnOptions,
  type AuthoritativeEpochSnapshot,
  type BucketConcurrencyLock,
  type ByosActorRole,
  type ByosChannelAction,
  type ByosDriver,
  type ByosDriverId,
  type ByosExecutionMode,
  type ByosProtocolKind,
  type ByosResumeTurnRequest,
  type ByosStreamEvent,
  type ByosTurnRequest,
  type ByosUsageSummary,
  type ChannelAuthorizationContext,
  type ChannelAuthToken,
  type ChannelPolicyDecision,
  type CircuitBreakerAlert,
  type CircuitBreakerFallbackDecision,
  type CircuitBreakerState,
  type CliVersionSpec,
  type CodexSandboxMode,
  type CodexTurnOptions,
  type ContractFailureKind,
  type DriverCapabilities,
  type DriverCircuitSnapshot,
  type DriverHealthCheckResult,
  type FallbackTargetDescriptor,
  type GrokModelRejectionRecord,
  type GrokTurnOptions,
  type ParsedSemver,
  type PolicyEpochProvider,
  type ProbeCapabilitiesOptions,
  type ProcessGroupController,
  type ProcessGroupHandle,
  type ReasoningEffort,
  type SessionFence,
  type SessionFenceSnapshot,
  type TokenSignatureVerifier,
  type VerifiedChannelAuthorization,
  type W0AByosChannelPolicyDecisionLike,
  type WorktreeVerificationResult,
  type WorktreeVerifier,
} from './types';

// Errors
export {
  ByosDriverError,
  isByosDriverError,
  type ByosDriverErrorCode,
  type ByosDriverErrorOptions,
  type ByosHttpStatus,
} from './errors';

// W0-A / Wave 1 Channel Authorization Guard
export {
  adaptW0AChannelPolicyDecision,
  validateChannelAuthorization,
} from './auth-guard';

// SemVer CLI Version Pinning (R1-07)
export {
  DEFAULT_CLI_VERSION_SPECS,
  assertCliVersionSupported,
  compareSemver,
  parseCliVersionOutput,
  parseSemver,
  satisfiesVersionRange,
} from './semver-pin';

// NDJSON Chunk Framer
export {
  DEFAULT_MAX_LINE_BYTES,
  NdjsonLineFramer,
} from './ndjson-framer';

// Process Runner, Env Scrubbing & Runtime Guard Defaults
export {
  AsyncEventQueue,
  DefaultProcessGroupController,
  EXPLICITLY_STRIPPED_ENV_KEYS,
  assertNoNulBytes,
  assertSessionFenceActive,
  probeBinaryVersion,
  scrubDriverEnvironment,
  spawnManagedSubprocess,
  type BinaryProbeResult,
  type ManagedRunRegistration,
} from './process-runner';

// R1-01: agy BYOS Driver
export {
  AGY_DEFAULT_MODEL,
  AGY_SUPPORTED_MODELS,
  AgyByosDriver,
  buildAgyAcpArgs,
  buildAgyStreamJsonArgs,
  formatAgyStreamJsonStdinMessage,
  parseAgyStreamJsonFrame,
  resolveAgyModelSelection,
  type AgyDriverOptions,
  type ResolvedAgyModelSelection,
} from './drivers/agy-driver';

// R1-02: codex Dual-Mode BYOS Driver
export {
  CODEX_DEFAULT_MODEL,
  CODEX_SUPPORTED_MODELS,
  CodexByosDriver,
  assertCodexWorkspaceAllowed,
  assertValidCodexSessionId,
  buildCodexExecArgs,
  buildCodexResumeArgs,
  parseCodexJsonlFrame,
  verifyIsolatedGitWorktree,
  type CodexDriverOptions,
} from './drivers/codex-driver';

// R1-03: grok Strict Whitelist BYOS Driver
export {
  GROK_DEFAULT_ALLOWED_MODELS,
  GROK_DEFAULT_MODEL,
  GROK_XAI_NATIVE_MODEL_CATALOG,
  GrokByosDriver,
  assertGrokModelAndArgsAllowed,
  buildGrokExecArgs,
  parseGrokStreamJsonFrame,
  validateGrokAllowlistConfiguration,
  type GrokDriverOptions,
} from './drivers/grok-driver';

// R1-07: Circuit Breaker & Explicit Non-Silent Fallback
export {
  DEFAULT_FALLBACK_TARGETS,
  DriverCircuitBreaker,
  assertExplicitFallbackNotice,
  classifyContractFailure,
  type ClassifiedContractFailure,
  type DriverCircuitBreakerOptions,
} from './circuit-breaker';

// Unified Registry
export {
  ByosDriverRegistry,
  createDefaultByosDriverRegistry,
  type ByosDriverRegistryOptions,
  type CreateDefaultRegistryOptions,
  type RegistryTurnOutcome,
} from './registry';
