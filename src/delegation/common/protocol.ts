import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ExecutionAuditMetadataSchema,
  ExecutionModePolicySchema,
  INTERNAL_SELF_USE_NOTICE,
  type Actor,
  type ExecutionAuditMetadata,
  type ExecutionMode,
} from '@contracts/identity';
import {
  OFFICIAL_CLI_BYOS_PROFILE_NAME,
  type OfficialCliSandboxCompatFlag,
  buildOfficialCliByosSandboxPlan,
  generateDarwinByosSeatbeltProfile,
} from '@/worker/sandbox-profiles';
import {
  InvalidUpstreamProxyConfigError,
  parseValidatedUpstreamProxyUrl,
  startControlledByosEgressProxy,
  type ControlledEgressProxyHandle,
} from './egress-proxy';

export type ByosClientKind = 'agy' | 'codex';

export type ByosChannelAction = 'preselect' | 'execute_turn' | 'execute_rerun';

/**
 * Wave 0 -> Wave 1 (R1-01) BYOS Channel Policy Abstraction.
 *
 * Isolates per-client execution policy, role authorization, and Wave 1 unlock
 * requirements cleanly from transport execution so:
 * - Wave 0 enforces strict zero-relaxation (`agy` execution/rerun fail-closed,
 *   while server-side identity/role/session/epoch checks block all unauthorized
 *   channel escalations with HTTP 403).
 * - Wave 1 (R1-01) can safely unlock `agy` execution by supplying a verified
 *   sandbox profile + binary identity without weakening any auth/epoch gate.
 */
export interface ByosChannelPolicyRule {
  readonly client: ByosClientKind;
  readonly executionEnabled: boolean;
  readonly preselectAllowed: boolean;
  readonly allowedPreselectRoles: ReadonlySet<Actor['role']>;
  readonly allowedExecutionRoles: ReadonlySet<Actor['role']>;
  readonly disabledCode: string | null;
  readonly disabledReason: string | null;
  readonly wave1UnlockRequirements: readonly string[];
}

export const DEFAULT_BYOS_CHANNEL_POLICIES: Readonly<
  Record<ByosClientKind, ByosChannelPolicyRule>
> = {
  codex: {
    client: 'codex',
    executionEnabled: true,
    preselectAllowed: true,
    allowedPreselectRoles: new Set<Actor['role']>([
      'sme_owner',
      'opportunity_approver',
      'deliverable_reviewer',
      'operator',
    ]),
    allowedExecutionRoles: new Set<Actor['role']>([
      'sme_owner',
      'opportunity_approver',
      'deliverable_reviewer',
      'operator',
    ]),
    disabledCode: null,
    disabledReason: null,
    wave1UnlockRequirements: [],
  },
  agy: {
    client: 'agy',
    executionEnabled: false,
    preselectAllowed: false,
    allowedPreselectRoles: new Set<Actor['role']>([
      'sme_owner',
      'opportunity_approver',
    ]),
    allowedExecutionRoles: new Set<Actor['role']>([
      'sme_owner',
      'opportunity_approver',
    ]),
    disabledCode: 'AGY_STRICT_SANDBOX_DISABLED',
    disabledReason:
      'AGY_STRICT_SANDBOX_DISABLED: Local agy CLI is disabled under zero-relaxation policy (codex strict sandbox only)',
    wave1UnlockRequirements: [
      'verified_keychain_free_loopback_free_sandbox_profile',
      'pinned_binary_identity_verification',
      'bound_c01_revocation_checker',
      'server_side_role_and_session_channel_entitlement',
    ],
  },
};

export interface ByosChannelPolicyEvaluationInput {
  client: ByosClientKind;
  action: ByosChannelAction;
  actorRole?: Actor['role'];
  policyRegistry?: Readonly<Record<ByosClientKind, ByosChannelPolicyRule>>;
}

export type ByosChannelPolicyDecision =
  | {
      allowed: true;
      rule: ByosChannelPolicyRule;
    }
  | {
      allowed: false;
      httpStatus: 403 | 503;
      code:
        | 'FORBIDDEN_ROLE_CHANNEL_ESCALATION'
        | 'BYOS_CHANNEL_ESCALATION_FORBIDDEN'
        | 'BYOS_CHANNEL_EXECUTION_FORBIDDEN'
        | 'AGY_STRICT_SANDBOX_DISABLED';
      message: string;
      rule: ByosChannelPolicyRule;
    };

export function evaluateByosChannelPolicy(
  input: ByosChannelPolicyEvaluationInput,
): ByosChannelPolicyDecision {
  const registry = input.policyRegistry ?? DEFAULT_BYOS_CHANNEL_POLICIES;
  const rule = registry[input.client];

  if (input.actorRole === 'auditor_readonly') {
    return {
      allowed: false,
      httpStatus: 403,
      code: 'FORBIDDEN_ROLE_CHANNEL_ESCALATION',
      message: 'Read-only auditor role is forbidden from switching or executing BYOS channels',
      rule,
    };
  }

  if (input.action === 'preselect') {
    if (!rule.preselectAllowed) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'BYOS_CHANNEL_ESCALATION_FORBIDDEN',
        message: `Pre-selecting BYOS client "${input.client}" is forbidden by channel policy`,
        rule,
      };
    }
    if (input.actorRole && !rule.allowedPreselectRoles.has(input.actorRole)) {
      return {
        allowed: false,
        httpStatus: 403,
        code: 'BYOS_CHANNEL_ESCALATION_FORBIDDEN',
        message: `Role "${input.actorRole}" is not authorized to select restricted BYOS client "${input.client}"`,
        rule,
      };
    }
    return { allowed: true, rule };
  }

  // Execution or rerun path
  if (input.actorRole && !rule.allowedExecutionRoles.has(input.actorRole)) {
    return {
      allowed: false,
      httpStatus: 403,
      code: 'BYOS_CHANNEL_ESCALATION_FORBIDDEN',
      message: `Role "${input.actorRole}" is not authorized to execute on BYOS client "${input.client}"`,
      rule,
    };
  }

  if (!rule.executionEnabled) {
    return {
      allowed: false,
      httpStatus: input.action === 'execute_rerun' ? 403 : 503,
      code:
        input.action === 'execute_rerun'
          ? 'BYOS_CHANNEL_EXECUTION_FORBIDDEN'
          : 'AGY_STRICT_SANDBOX_DISABLED',
      message:
        rule.disabledReason ??
        `BYOS client "${input.client}" execution is disabled by channel policy`,
      rule,
    };
  }

  return { allowed: true, rule };
}

export function assertByosChannelExecutionAllowed(params: {
  client: ByosClientKind;
  actorRole?: Actor['role'];
  action?: 'execute_turn' | 'execute_rerun';
  policyRegistry?: Readonly<Record<ByosClientKind, ByosChannelPolicyRule>>;
}): void {
  const decision = evaluateByosChannelPolicy({
    client: params.client,
    action: params.action ?? 'execute_turn',
    actorRole: params.actorRole,
    policyRegistry: params.policyRegistry,
  });
  if (!decision.allowed) {
    throw new ByosPolicyViolationError(decision.message);
  }
}

export type DelegationDeploymentProfile =
  | 'byos_internal_self_use'
  | 'enterprise_external';

export type ByosTerminalStatus =
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'revoked'
  | 'aborted'
  | 'output_limit_exceeded';

export class ByosFallbackForbiddenError extends Error {
  readonly code = 'BYOS_FALLBACK_FORBIDDEN';
  readonly sourceClient: ByosClientKind;
  readonly attemptedTarget: string;

  constructor(sourceClient: ByosClientKind, attemptedTarget: string) {
    super(
      `Silent or cross-channel fallback forbidden: "${sourceClient}" MUST NEVER fall back to "${attemptedTarget}" (#10/#16/#17). Explicit re-authorization and a brand-new runId are required.`,
    );
    this.name = 'ByosFallbackForbiddenError';
    this.sourceClient = sourceClient;
    this.attemptedTarget = attemptedTarget;
  }
}

export class ByosPolicyViolationError extends Error {
  readonly code = 'BYOS_POLICY_VIOLATION';

  constructor(message: string) {
    super(message);
    this.name = 'ByosPolicyViolationError';
  }
}

export class ByosRevocationAbortedError extends Error {
  readonly code = 'CONTROL_EPOCH_REVOKED';
  readonly terminalStatus: 'revoked' | 'aborted';
  readonly heartbeatExpired: boolean;
  readonly durationMs: number;
  readonly sandboxProfileName: string | null;
  readonly sandboxProfileDigest: string | null;

  constructor(
    message: string,
    options?:
      | boolean
      | {
          heartbeatExpired?: boolean;
          terminalStatus?: 'revoked' | 'aborted';
          durationMs?: number;
          sandboxProfileName?: string | null;
          sandboxProfileDigest?: string | null;
        },
  ) {
    super(message);
    this.name = 'ByosRevocationAbortedError';
    if (typeof options === 'boolean') {
      this.heartbeatExpired = options;
      this.terminalStatus = 'revoked';
      this.durationMs = 0;
      this.sandboxProfileName = null;
      this.sandboxProfileDigest = null;
    } else {
      this.heartbeatExpired = Boolean(options?.heartbeatExpired);
      this.terminalStatus = options?.terminalStatus ?? 'revoked';
      this.durationMs = options?.durationMs ?? 0;
      this.sandboxProfileName = options?.sandboxProfileName ?? null;
      this.sandboxProfileDigest = options?.sandboxProfileDigest ?? null;
    }
  }
}

export class ByosTimeoutError extends Error {
  readonly code = 'BYOS_EXECUTION_TIMEOUT';
  readonly terminalStatus = 'timed_out' as const;
  readonly durationMs: number;
  readonly sandboxProfileName: string | null;
  readonly sandboxProfileDigest: string | null;

  constructor(
    message: string,
    meta?: {
      durationMs?: number;
      sandboxProfileName?: string | null;
      sandboxProfileDigest?: string | null;
    },
  ) {
    super(message);
    this.name = 'ByosTimeoutError';
    this.durationMs = meta?.durationMs ?? 0;
    this.sandboxProfileName = meta?.sandboxProfileName ?? null;
    this.sandboxProfileDigest = meta?.sandboxProfileDigest ?? null;
  }
}

export class ByosOutputLimitError extends Error {
  readonly code = 'BYOS_OUTPUT_LIMIT_EXCEEDED';
  readonly terminalStatus = 'output_limit_exceeded' as const;
  readonly durationMs: number;
  readonly sandboxProfileName: string | null;
  readonly sandboxProfileDigest: string | null;

  constructor(
    message: string,
    meta?: {
      durationMs?: number;
      sandboxProfileName?: string | null;
      sandboxProfileDigest?: string | null;
    },
  ) {
    super(message);
    this.name = 'ByosOutputLimitError';
    this.durationMs = meta?.durationMs ?? 0;
    this.sandboxProfileName = meta?.sandboxProfileName ?? null;
    this.sandboxProfileDigest = meta?.sandboxProfileDigest ?? null;
  }
}

export class ByosProcessGroupCleanupError extends Error {
  readonly code = 'BYOS_PROCESS_GROUP_CLEANUP_FAILED';
  readonly terminalStatus = 'failed' as const;
  readonly pgid: number;

  constructor(pgid: number, message: string) {
    super(message);
    this.name = 'ByosProcessGroupCleanupError';
    this.pgid = pgid;
  }
}

export interface ByosCapabilityEvidence {
  client: ByosClientKind;
  binaryPath: string;
  available: boolean;
  versionOutput: string;
  probeExitCode: number | null;
  probedAt: string;
  retryInterceptionGuaranteed: false;
  isolatedWorkspaceSupported: true;
  internalSelfUseNotice: typeof INTERNAL_SELF_USE_NOTICE;
}

export interface ManualHandoffDraft {
  kind: 'manual_handoff_draft';
  deploymentProfile: 'enterprise_external';
  targetClient: ByosClientKind;
  runId: string;
  tenantId: string;
  actorId: string;
  spawnedProcess: false;
  handoffMode: 'manual_draft_only';
  sanitizedPrompt: string;
  redactedSecretCount: number;
  reason: string;
  generatedAt: string;
}

export interface ByosExecutionReceipt {
  kind: 'byos_execution_receipt';
  deploymentProfile: 'byos_internal_self_use';
  executionMode: 'byos_internal_self_use';
  client: ByosClientKind;
  runId: string;
  tenantId: string;
  actorId: string;
  internalSelfUseNotice: typeof INTERNAL_SELF_USE_NOTICE;
  retryInterceptionGuaranteed: false;
  externalCustomerDeliveryBlocked: true;
  fallbackAttempted: false;
  isolatedWorkDir: string;
  isolatedWorkDirCleaned: boolean;
  scrubbedEnvKeys: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  auditRecord: ExecutionAuditMetadata;
}

export type ByosDelegationOutcome = ByosExecutionReceipt | ManualHandoffDraft;

export interface ByosTransportRequest {
  client: ByosClientKind;
  binaryPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  prompt: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  /**
   * Explicit opt-in for the dedicated `official_cli_byos` Seatbelt allowlist profile.
   * Defaults to `false` (strict deny-all-network BYOS Seatbelt profile).
   * When `true`, `checkRevocationSync` is MANDATORY (fail-closed otherwise, P1-15).
   */
  allowOfficialCliRuntime?: boolean;
  /**
   * P1-3 + D03: Mandatory verified file identity for real CLI transport (re-verified immediately
   * before spawn after async proxy setup to close TOCTOU windows).
   */
  binaryIdentity?: {
    resolvedRealPath: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    sha256: string;
    identityMethod?: 'apple_codesign_openai' | 'pinned_sha256';
  } | null;
  /** Allows opting out of per-run HTTP CONNECT proxy (e.g. offline kernel negative tests). */
  disableEgressProxy?: boolean;
  /** Real host HOME for read-only minimal auth symlink when isolating child HOME into cwd. */
  hostRealHomeDir?: string;
  extraDeniedReadPaths?: readonly string[];
  deniedPgPorts?: readonly number[];
  /** Bounded stream limits (P2-5). */
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  /** Real-time stdout/stderr chunk listeners; return `false` to pause stdout for backpressure. */
  onStdoutChunk?: (chunk: string) => boolean | void;
  onStderrChunk?: (chunk: string) => void;
  /** Registers pause/resume handles for downstream SSE backpressure control. */
  onStreamControlReady?: (ctrl: { pause: () => void; resume: () => void }) => void;
  /** Synchronous C01 control-plane revocation & heartbeat checker polled during execution. */
  checkRevocationSync?: () => {
    revoked: boolean;
    heartbeatExpired?: boolean;
    reason?: string;
  };
  revocationPollIntervalMs?: number;
}

export interface ByosTransportResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  sandboxed?: boolean;
  sandboxMechanism?: 'darwin_seatbelt';
  sandboxProfileName?:
    | 'byos_strict_deny_network'
    | typeof OFFICIAL_CLI_BYOS_PROFILE_NAME;
  sandboxProfileDigest?: string;
  sandboxCompatFlags?: readonly OfficialCliSandboxCompatFlag[];
  lowPrivUserActive?: boolean;
  terminatedByRevocation?: boolean;
  terminalStatus?: ByosTerminalStatus;
}

export type ByosTransport = (
  req: ByosTransportRequest,
) => Promise<ByosTransportResponse>;

export interface ByosRunRequest {
  runId: string;
  tenantId: string;
  actorId: string;
  prompt: string;
  deploymentProfile: DelegationDeploymentProfile;
  executionMode?: ExecutionMode;
  policyEpoch?: number;
  controlEpoch?: number;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  sourceEnv?: Record<string, string | undefined>;
  baseTmpDir?: string;
  allowRealCliSpawn?: boolean;
  /** Explicit opt-in for `official_cli_byos` network runtime (default false, P1-15). */
  allowOfficialCliRuntime?: boolean;
  checkRevocationSync?: () => {
    revoked: boolean;
    heartbeatExpired?: boolean;
    reason?: string;
  };
  binaryPath?: string;
  transport?: ByosTransport;
  fallbackClient?: ByosClientKind;
  fallbackToPaidApi?: boolean;
  fallbackExecutionMode?: ExecutionMode;
}

export const DEFAULT_BYOS_MAX_STDOUT_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_BYOS_MAX_STDERR_BYTES = 256 * 1024; // 256 KiB

export const EXPLICITLY_STRIPPED_BYOS_ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENROUTER_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'OPCORBIT_BYOK_API_KEY',
  'OPCORBIT_AUTH_SECRET',
  'OPCORBIT_CONTROL_TOKEN',
  'OPCORBIT_ACTOR_PASSCODES_JSON',
  'OPCORBIT_CONTROL_DATABASE_URL',
  'DATABASE_URL',
  'DATABASE_URL_TEST',
  'CONTROL_DATABASE_URL',
  'CONTROL_DATABASE_URL_TEST',
  'PGPASSWORD',
  'PGUSER',
  'PGHOST',
  'PGPORT',
  'PGDATABASE',
  'PGPASSFILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
] as const;

const SAFE_PASSTHROUGH_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
]);

const PROXY_ENV_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]);

const SENSITIVE_ENV_KEY_PATTERN =
  /(API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|^PG[A-Z_]*$|^DATABASE_|^CONTROL_DATABASE_|^OPCORBIT_)/i;

/**
 * Validates that a proxy URL has no embedded credentials, no query parameters,
 * no fragments, no paths, and uses http:// or https:// on a valid non-PG port (P1-1).
 */
function isSafeProxyValue(value: string): boolean {
  return parseValidatedUpstreamProxyUrl(value) !== null;
}

// Some callers scrub before choosing the runtime. Keep only a rejection bit across
// object spreads, never the rejected URL or a string key visible to the child.
const rejectedUpstream = Symbol('rejectedUpstream');

function rawUpstreamProxy(env: Record<string, string | undefined>): string | undefined {
  // Empty strings are unset. Whitespace and malformed URLs must win and fail validation.
  return env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || undefined;
}

/**
 * Scrubs environment variables before launching a BYOS subscription CLI (`#10`/`#16`/`#17`).
 * Guarantees `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DATABASE_URL`,
 * `PGPASSWORD`, `OPCORBIT_*` secrets/auth keys, and any credentialed/query-param proxy vars
 * are stripped so the CLI cannot silently switch to paid API or access host DB/control plane.
 */
export function scrubByosEnvironment(
  sourceEnv: Record<string, string | undefined>,
  isolatedTmpDir: string,
  extraSafeEnv?: Record<string, string>,
  options?: { strictUpstreamProxy?: boolean },
): { env: Record<string, string>; strippedKeys: string[] } {
  const env: Record<string, string> & { [rejectedUpstream]?: true } = {};
  const primary = rawUpstreamProxy(sourceEnv);
  if (rejectedUpstream in sourceEnv) env[rejectedUpstream] = true;
  if (options?.strictUpstreamProxy) {
    if (env[rejectedUpstream]) throw new InvalidUpstreamProxyConfigError('Invalid upstream proxy');
    parseValidatedUpstreamProxyUrl(primary ?? rawUpstreamProxy(process.env), { strict: true });
  }
  const strippedSet = new Set<string>();
  const explicitStripSet = new Set<string>(EXPLICITLY_STRIPPED_BYOS_ENV_KEYS);

  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined) continue;
    if (explicitStripSet.has(key) || SENSITIVE_ENV_KEY_PATTERN.test(key)) {
      strippedSet.add(key);
      continue;
    }
    if (SAFE_PASSTHROUGH_ENV_KEYS.has(key)) {
      if (PROXY_ENV_KEYS.has(key) && !isSafeProxyValue(val)) {
        if (val === primary) env[rejectedUpstream] = true;
        strippedSet.add(key);
        continue;
      }
      env[key] = val;
    }
  }

  env.TMPDIR = isolatedTmpDir;
  env.TEMP = isolatedTmpDir;
  env.TMP = isolatedTmpDir;

  if (extraSafeEnv) {
    for (const [key, val] of Object.entries(extraSafeEnv)) {
      if (key !== 'CODEX_HOME' && key !== 'OPCORBIT_BYOS_RUN_ID') {
        throw new ByosPolicyViolationError(
          'BYOS_ENV_OVERRIDE_FORBIDDEN: Unsupported override for scrubbed BYOS environment',
        );
      }
      env[key] = val;
    }
  }

  return {
    env,
    strippedKeys: Array.from(strippedSet).sort(),
  };
}

/**
 * Rejects NUL bytes (`\u0000`) in prompt/arguments before any temp dir allocation (P2-2).
 */
export function assertNoNulBytes(value: string, label: string): void {
  if (value.includes('\u0000')) {
    throw new ByosPolicyViolationError(
      `Invalid ${label}: NUL character (\\u0000) is strictly forbidden`,
    );
  }
}

export function createIsolatedByosWorkspace(
  client: ByosClientKind,
  baseTmpDir: string = os.tmpdir(),
): string {
  const dir = fs.mkdtempSync(path.join(baseTmpDir, `opcorbit-byos-${client}-`));
  fs.chmodSync(dir, 0o700);
  return dir;
}

export function cleanupIsolatedByosWorkspace(dir: string): boolean {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
  return !fs.existsSync(dir);
}

function sendSignalToProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, signal);
    } else {
      process.kill(pid, signal);
    }
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already exited
    }
  }
}

type ProcessGroupProbeStatus = 'gone_esrch' | 'alive' | 'error';

function probeProcessGroupStatus(pgid: number): {
  status: ProcessGroupProbeStatus;
  errorCode?: string;
} {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    return { status: 'gone_esrch' };
  }
  try {
    if (process.platform !== 'win32') {
      process.kill(-pgid, 0);
    } else {
      process.kill(pgid, 0);
    }
    return { status: 'alive' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return { status: 'gone_esrch' };
    }
    if (code === 'EPERM') {
      return { status: 'error', errorCode: 'EPERM' };
    }
    return { status: 'error', errorCode: code ?? 'UNKNOWN' };
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  return probeProcessGroupStatus(pgid).status !== 'gone_esrch';
}

/**
 * D05 + P1-8: Independent POSIX process-group lifecycle supervisor.
 * Resolves ONLY when `process.kill(-pgid, 0)` throws `ESRCH`!
 * If the deadline expires while descendants remain alive, OR on `EPERM`/unexpected error,
 * throws `ByosProcessGroupCleanupError` (NEVER silently reports success!).
 */
export async function waitForProcessGroupExit(
  pgid: number | undefined,
  graceMs = 150,
  maxWaitMs = 1_500,
): Promise<void> {
  if (!pgid || !Number.isInteger(pgid) || pgid <= 0) return;

  let probe = probeProcessGroupStatus(pgid);
  if (probe.status === 'gone_esrch') return;
  if (probe.status === 'error') {
    throw new ByosProcessGroupCleanupError(
      pgid,
      `Process group ${pgid} liveness probe failed with ${probe.errorCode}`,
    );
  }

  sendSignalToProcessGroup(pgid, 'SIGTERM');
  const start = Date.now();
  let escalatedToKill = false;

  while (true) {
    probe = probeProcessGroupStatus(pgid);
    if (probe.status === 'gone_esrch') {
      return;
    }
    if (probe.status === 'error') {
      throw new ByosProcessGroupCleanupError(
        pgid,
        `Process group ${pgid} cleanup probe failed with ${probe.errorCode}`,
      );
    }
    const elapsed = Date.now() - start;
    if (!escalatedToKill && elapsed >= graceMs) {
      escalatedToKill = true;
      sendSignalToProcessGroup(pgid, 'SIGKILL');
    }
    if (elapsed >= maxWaitMs) {
      throw new ByosProcessGroupCleanupError(
        pgid,
        `Process group ${pgid} still alive after ${maxWaitMs}ms cleanup deadline`,
      );
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Terminates a detached child process and its entire POSIX process group with a
 * single cancellable SIGKILL escalation timer (P1-8: cleared on exit to prevent
 * signaling a reused PID).
 */
export function terminateProcessTreeManaged(
  pid: number | undefined,
  graceMs = 150,
): { cancelEscalation: () => void } {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return { cancelEscalation: () => {} };
  }
  sendSignalToProcessGroup(pid, 'SIGTERM');
  const timer = setTimeout(() => {
    if (isProcessGroupAlive(pid)) {
      sendSignalToProcessGroup(pid, 'SIGKILL');
    }
  }, graceMs);
  timer.unref();
  return {
    cancelEscalation: () => {
      clearTimeout(timer);
    },
  };
}

export function terminateProcessTree(pid: number | undefined): void {
  terminateProcessTreeManaged(pid, 150);
}

const SECRET_REDACTION_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk)-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bpostgres(?:ql)?:\/\/[^\s'"]+/gi,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|DATABASE_URL|PGPASSWORD)\s*=\s*[^\s'"]+/gi,
];

export function sanitizeManualHandoffText(text: string): {
  sanitized: string;
  redactedCount: number;
} {
  let sanitized = text;
  let redactedCount = 0;
  for (const pattern of SECRET_REDACTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, () => {
      redactedCount += 1;
      return '[REDACTED_SECRET]';
    });
  }
  return { sanitized, redactedCount };
}

export function assertNoCrossFallback(
  client: ByosClientKind,
  req: ByosRunRequest,
): void {
  if (req.fallbackClient && req.fallbackClient !== client) {
    throw new ByosFallbackForbiddenError(client, req.fallbackClient);
  }
  if (req.fallbackToPaidApi) {
    throw new ByosFallbackForbiddenError(client, 'paid_api');
  }
  if (
    req.fallbackExecutionMode &&
    req.fallbackExecutionMode !== 'byos_internal_self_use'
  ) {
    throw new ByosFallbackForbiddenError(client, req.fallbackExecutionMode);
  }
  if (
    req.deploymentProfile === 'byos_internal_self_use' &&
    req.executionMode &&
    req.executionMode !== 'byos_internal_self_use'
  ) {
    throw new ByosFallbackForbiddenError(client, req.executionMode);
  }
}

export function buildEnterpriseManualHandoffDraft(
  client: ByosClientKind,
  req: ByosRunRequest,
): ManualHandoffDraft {
  const { sanitized, redactedCount } = sanitizeManualHandoffText(req.prompt);
  return {
    kind: 'manual_handoff_draft',
    deploymentProfile: 'enterprise_external',
    targetClient: client,
    runId: req.runId,
    tenantId: req.tenantId,
    actorId: req.actorId,
    spawnedProcess: false,
    handoffMode: 'manual_draft_only',
    sanitizedPrompt: sanitized,
    redactedSecretCount: redactedCount,
    reason:
      'Enterprise external delivery disables automatic BYOS delegation (RC8 G03/G04 default-off); use sanitized manual handoff draft (US-098) or switch to formal BYOK / N1X.',
    generatedAt: new Date().toISOString(),
  };
}

export function buildValidatedByosAuditRecord(params: {
  tenantId: string;
  actorId: string;
  policyEpoch: number;
  controlEpoch: number;
}): ExecutionAuditMetadata {
  return ExecutionAuditMetadataSchema.parse({
    auditEventId: `aud_byos_${randomUUID().replace(/-/g, '')}`,
    tenantId: params.tenantId,
    actorId: params.actorId,
    executionMode: 'byos_internal_self_use',
    internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
    retryInterceptionSupported: false,
    externalCustomerDeliveryBlocked: true,
    policyEpoch: params.policyEpoch,
    controlEpoch: params.controlEpoch,
    recordedAt: new Date().toISOString(),
  });
}

export function assertInternalSelfUsePolicy(client: ByosClientKind): void {
  ExecutionModePolicySchema.parse({
    executionMode: 'byos_internal_self_use',
    byosClient: client,
    internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
    retryInterceptionSupported: false,
    rawProviderCaptureRequired: false,
    externalCustomerDeliveryBlocked: true,
    explicitReauthRequiredOnSwitch: true,
    silentFallbackForbidden: true,
  });
}

/**
 * Prepares a per-run isolated `HOME` inside `workDir` so official CLI writes (logs,
 * crashes, caches, conversation state) NEVER touch real `$HOME` (P1-2), while symlinking
 * strictly read-only auth references without ever reading their contents.
 */
function prepareIsolatedCliHome(
  client: ByosClientKind,
  workDir: string,
  hostRealHome: string,
): { isoHome: string; xdgCache: string; xdgState: string } {
  const realWork = fs.realpathSync(workDir);
  const isoHome = path.join(realWork, 'iso-home');
  const xdgCache = path.join(realWork, 'xdg-cache');
  const xdgState = path.join(realWork, 'xdg-state');
  fs.mkdirSync(isoHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(xdgCache, { recursive: true, mode: 0o700 });
  fs.mkdirSync(xdgState, { recursive: true, mode: 0o700 });

  if (client === 'codex') {
    fs.mkdirSync(path.join(isoHome, '.codex'), {
      recursive: true,
      mode: 0o700,
    });
    for (const rel of ['auth.json', 'config.toml']) {
      const src = path.join(hostRealHome, '.codex', rel);
      if (fs.existsSync(src)) {
        try {
          fs.symlinkSync(src, path.join(isoHome, '.codex', rel));
        } catch {
          // ignore
        }
      }
    }
  }

  return { isoHome, xdgCache, xdgState };
}

/**
 * P0-3 + PR #2 Fix Round 1: Spawns a real local BYOS CLI strictly inside an OS sandbox:
 * - Default (`allowOfficialCliRuntime` unset/false): strict `(deny default)` + `(deny network*)`
 *   + `(deny process-fork)` Seatbelt profile.
 * - `allowOfficialCliRuntime: true`:
 *   - MANDATES bound `checkRevocationSync` checker (P1-15 fail-closed).
 *   - Starts a per-run controlled HTTP CONNECT egress proxy (`127.0.0.1:<ephemeralPort>`)
 *     enforcing exact provider host allowlist + private/loopback/metadata IP block (P1-1).
 *   - Isolates `HOME` / `XDG_CACHE_HOME` / `XDG_STATE_HOME` / `TMPDIR` inside `req.cwd` with
 *     ZERO write access to real `$HOME` or `~/Library/Keychains` (P1-2).
 *   - Pins execution to `realpathSync(req.binaryPath)` (`shell: false`, `detached: true`).
 *   - Locks single terminal state (`timed_out` / `revoked` / `aborted` / `output_limit_exceeded` /
 *     `completed` / `failed`), verifies revocation on pre-spawn + 50ms monitor + EVERY stdout chunk,
 *     cancels single SIGKILL escalation timer on exit (P1-8), handles stdin errors + stdout/stderr
 *     byte bounds + backpressure (P2-5), and guarantees cleanup of `profileDir` + proxy via outer
 *     `try/finally` without masking original errors (P2-2).
 */
export async function executeRealByosCliTransport(
  req: ByosTransportRequest,
): Promise<ByosTransportResponse> {
  // P2-2: Reject NUL bytes BEFORE creating any temp directory or proxy
  assertNoNulBytes(req.binaryPath, 'binaryPath');
  assertNoNulBytes(req.prompt, 'prompt');
  for (let i = 0; i < req.args.length; i += 1) {
    assertNoNulBytes(req.args[i]!, `args[${i}]`);
  }

  // Policy-driven BYOS channel execution gate (replaces ad-hoc hardcoded client check;
  // preserves AGY_STRICT_SANDBOX_DISABLED under Wave 0 while providing a clean R1-01 unlock point).
  assertByosChannelExecutionAllowed({
    client: req.client,
    action: 'execute_turn',
  });

  // P1-15: Official network runtime REQUIRES an explicit bound revocation checker
  if (req.allowOfficialCliRuntime && !req.checkRevocationSync) {
    throw new ByosPolicyViolationError(
      'BYOS_REVOCATION_CHECKER_REQUIRED: allowOfficialCliRuntime=true requires a bound checkRevocationSync checker',
    );
  }

  // P1-3: Production real CLI transport unconditionally requires verified binaryIdentity (no optional skip!)
  if (
    !req.binaryIdentity ||
    typeof req.binaryIdentity.resolvedRealPath !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(req.binaryIdentity.sha256)
  ) {
    throw new ByosPolicyViolationError(
      'BYOS_BINARY_IDENTITY_REQUIRED: Verified binaryIdentity (realpath + dev/ino/size + sha256) is mandatory before spawning real BYOS CLI transport',
    );
  }

  if (req.checkRevocationSync) {
    const preCheck = req.checkRevocationSync();
    if (preCheck.revoked || preCheck.heartbeatExpired) {
      throw new ByosRevocationAbortedError(
        preCheck.reason ??
          'BYOS CLI spawn blocked by C01 control plane revocation/heartbeat fail-closed',
        {
          heartbeatExpired: Boolean(preCheck.heartbeatExpired),
          terminalStatus: 'revoked',
          durationMs: 0,
        },
      );
    }
  }

  if (req.abortSignal?.aborted) {
    throw new ByosRevocationAbortedError(
      'BYOS CLI spawn aborted prior to launch',
      { terminalStatus: 'aborted', durationMs: 0 },
    );
  }

  const startedAt = Date.now();
  // P1-3: Never fall back to path.resolve if realpathSync fails!
  let pinnedBinaryPath: string;
  try {
    pinnedBinaryPath = fs.realpathSync(req.binaryPath);
  } catch {
    throw new ByosPolicyViolationError(
      'BYOS_BINARY_REALPATH_RESOLUTION_FAILED: Refusing to spawn unresolved binary path',
    );
  }

  let profileDir: string | null = null;
  let egressProxy: ControlledEgressProxyHandle | null = null;

  try {
    let sandboxExecPath = '/usr/bin/sandbox-exec';
    let seatbeltProfileText: string;
    let sandboxProfileName:
      | 'byos_strict_deny_network'
      | typeof OFFICIAL_CLI_BYOS_PROFILE_NAME;
    let sandboxProfileDigest: string;
    let sandboxCompatFlags: readonly OfficialCliSandboxCompatFlag[] = [];

    const hostRealHome = path.resolve(
      req.hostRealHomeDir ?? req.env.HOME ?? os.homedir(),
    );

    // Prepare child env (and per-run controlled proxy + isolated HOME when official runtime)
    const childEnv: Record<string, string> = { ...req.env };

    if (req.allowOfficialCliRuntime) {
      // Strip any external proxy env vars before injecting ONLY our controlled per-run proxy
      for (const k of PROXY_ENV_KEYS) {
        delete childEnv[k];
      }
      delete childEnv.NO_PROXY;
      delete childEnv.no_proxy;

      if (!req.disableEgressProxy) {
        if (rejectedUpstream in req.env) {
          throw new InvalidUpstreamProxyConfigError('Invalid upstream proxy');
        }
        egressProxy = await startControlledByosEgressProxy({
          client: req.client,
          upstreamProxyUrl: rawUpstreamProxy(req.env) ?? rawUpstreamProxy(process.env),
          checkRevocationSync: req.checkRevocationSync,
        });
        childEnv.HTTPS_PROXY = egressProxy.proxyUrl;
        childEnv.HTTP_PROXY = egressProxy.proxyUrl;
        childEnv.ALL_PROXY = egressProxy.proxyUrl;
        childEnv.NO_PROXY = 'localhost,127.0.0.1,::1';
      }

      const iso = prepareIsolatedCliHome(
        req.client,
        req.cwd,
        hostRealHome,
      );
      childEnv.HOME = iso.isoHome;
      childEnv.XDG_CACHE_HOME = iso.xdgCache;
      childEnv.XDG_STATE_HOME = iso.xdgState;
      childEnv.TMPDIR = req.cwd;
      if (req.client === 'codex') {
        childEnv.CODEX_HOME = path.join(iso.isoHome, '.codex');
        // Point Rust TLS verification at the read-only system PEM bundle so codex NEVER
        // needs macOS SecurityServer / login.keychain-db access under zero-relaxation Seatbelt!
        if (process.platform === 'darwin' && fs.existsSync('/etc/ssl/cert.pem')) {
          childEnv.SSL_CERT_FILE = '/etc/ssl/cert.pem';
          childEnv.CODEX_CA_CERTIFICATE = '/etc/ssl/cert.pem';
        }
      }

      const plan = buildOfficialCliByosSandboxPlan({
        client: req.client,
        isolatedWorkDir: req.cwd,
        homeDir: hostRealHome,
        cliBinaryPath: pinnedBinaryPath,
        extraDeniedReadPaths: req.extraDeniedReadPaths,
        deniedPgPorts: req.deniedPgPorts,
        allowedProxyPort: egressProxy?.port ?? null,
      });
      if (!plan.supported || !plan.seatbeltProfileText || !plan.sandboxExecPath) {
        throw new ByosPolicyViolationError(
          `BYOS_SANDBOX_UNSUPPORTED_FAIL_CLOSED: ${plan.reason ?? 'official_cli_byos sandbox unavailable'}`,
        );
      }
      sandboxExecPath = plan.sandboxExecPath;
      seatbeltProfileText = plan.seatbeltProfileText;
      sandboxProfileName = OFFICIAL_CLI_BYOS_PROFILE_NAME;
      sandboxProfileDigest =
        plan.seatbeltProfileDigest ??
        createHash('sha256').update(seatbeltProfileText, 'utf8').digest('hex');
      sandboxCompatFlags = plan.sandboxCompatFlags;
    } else {
      if (process.platform !== 'darwin') {
        throw new ByosPolicyViolationError(
          `BYOS_SANDBOX_UNSUPPORTED_FAIL_CLOSED: Real BYOS CLI execution requires OS sandbox wrapper (unsupported platform "${process.platform}")`,
        );
      }
      if (!fs.existsSync(sandboxExecPath)) {
        throw new ByosPolicyViolationError(
          `BYOS_SANDBOX_UNSUPPORTED_FAIL_CLOSED: macOS Seatbelt binary missing at ${sandboxExecPath}`,
        );
      }
      seatbeltProfileText = generateDarwinByosSeatbeltProfile({
        isolatedWorkDir: req.cwd,
        homeDir: hostRealHome,
        cliBinaryPath: pinnedBinaryPath,
        extraDeniedReadPaths: req.extraDeniedReadPaths,
      });
      sandboxProfileName = 'byos_strict_deny_network';
      sandboxProfileDigest = createHash('sha256')
        .update(seatbeltProfileText, 'utf8')
        .digest('hex');
    }

    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-byos-sb-'));
    fs.chmodSync(profileDir, 0o700);
    const profilePath = path.join(profileDir, `byos-${req.client}.sb`);
    fs.writeFileSync(profilePath, seatbeltProfileText, {
      encoding: 'utf8',
      mode: 0o400,
    });

    const spawnEnv: NodeJS.ProcessEnv = {
      ...childEnv,
      ...(!req.allowOfficialCliRuntime && !childEnv.NODE_ENV
        ? { NODE_ENV: process.env.NODE_ENV ?? 'production' }
        : {}),
    } as NodeJS.ProcessEnv;

    const maxStdoutBytes = req.maxStdoutBytes ?? DEFAULT_BYOS_MAX_STDOUT_BYTES;
    const maxStderrBytes = req.maxStderrBytes ?? DEFAULT_BYOS_MAX_STDERR_BYTES;

    // P1-3 + D03: Unconditionally re-verify native Mach-O format + binary identity
    // (realpath + dev/ino/size + SHA-256) AFTER async proxy setup and IMMEDIATELY BEFORE spawn!
    {
      let identityValid = false;
      try {
        const recheckReal = fs.realpathSync(pinnedBinaryPath);
        const st = fs.statSync(recheckReal);
        let formatOk = true;
        if (process.platform === 'darwin') {
          const fd = fs.openSync(recheckReal, 'r');
          try {
            const hdr = Buffer.alloc(4);
            const n = fs.readSync(fd, hdr, 0, 4, 0);
            const magic = n === 4 ? hdr.readUInt32BE(0) : 0;
            formatOk =
              magic === 0xfeedface ||
              magic === 0xcefaedfe ||
              magic === 0xfeedfacf ||
              magic === 0xcffaedfe ||
              magic === 0xcafebabe ||
              magic === 0xbebafeca ||
              magic === 0xcafebabf ||
              magic === 0xbfbafeca;
          } finally {
            fs.closeSync(fd);
          }
        }
        if (
          formatOk &&
          recheckReal === req.binaryIdentity.resolvedRealPath &&
          st.isFile() &&
          st.dev === req.binaryIdentity.dev &&
          st.ino === req.binaryIdentity.ino &&
          st.size === req.binaryIdentity.size
        ) {
          const sha = createHash('sha256')
            .update(fs.readFileSync(recheckReal))
            .digest('hex');
          identityValid = sha === req.binaryIdentity.sha256.toLowerCase();
        }
      } catch {
        identityValid = false;
      }
      if (!identityValid) {
        egressProxy?.revoke();
        throw new ByosPolicyViolationError(
          'BYOS_BINARY_IDENTITY_TOCTOU_MISMATCH: Pinned binary identity or native Mach-O check failed prior to spawn',
        );
      }
    }

    // P1-20: Re-check revocation & AbortSignal IMMEDIATELY before spawning child (after async proxy setup!)
    if (req.abortSignal?.aborted) {
      egressProxy?.revoke();
      throw new ByosRevocationAbortedError(
        'BYOS CLI execution aborted prior to spawn',
        {
          terminalStatus: 'aborted',
          durationMs: Date.now() - startedAt,
          sandboxProfileName,
          sandboxProfileDigest,
        },
      );
    }
    if (req.checkRevocationSync) {
      const preSpawnRev = req.checkRevocationSync();
      if (preSpawnRev.revoked || preSpawnRev.heartbeatExpired) {
        egressProxy?.revoke();
        throw new ByosRevocationAbortedError(
          preSpawnRev.reason ?? 'BYOS CLI blocked immediately before spawn by C01',
          {
            heartbeatExpired: Boolean(preSpawnRev.heartbeatExpired),
            terminalStatus: 'revoked',
            durationMs: Date.now() - startedAt,
            sandboxProfileName,
            sandboxProfileDigest,
          },
        );
      }
    }

    return await new Promise<ByosTransportResponse>((resolve, reject) => {
      const child = spawn(
        sandboxExecPath,
        ['-f', profilePath, pinnedBinaryPath, ...req.args],
        {
          cwd: req.cwd,
          env: spawnEnv,
          detached: true,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );

      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let lockedTerminal:
        | null
        | {
            status:
              | 'timed_out'
              | 'revoked'
              | 'aborted'
              | 'output_limit_exceeded'
              | 'failed';
            reason: string;
            heartbeatExpired?: boolean;
          } = null;
      let escalationHandle: { cancelEscalation: () => void } | null = null;

      const clearWatchers = () => {
        clearTimeout(timeoutTimer);
        if (revocationInterval) clearInterval(revocationInterval);
        if (escalationHandle) {
          escalationHandle.cancelEscalation();
          escalationHandle = null;
        }
        if (req.abortSignal) {
          req.abortSignal.removeEventListener('abort', onAbort);
        }
      };

      const lockAndTerminate = (
        status:
          | 'timed_out'
          | 'revoked'
          | 'aborted'
          | 'output_limit_exceeded'
          | 'failed',
        reason: string,
        heartbeatExpired = false,
      ) => {
        if (lockedTerminal) return;
        lockedTerminal = { status, reason, heartbeatExpired };
        // P1-20: Immediately stop forwarding output & irreversibly close/destroy proxy
        egressProxy?.revoke();
        if (!escalationHandle && child.pid) {
          escalationHandle = terminateProcessTreeManaged(child.pid, 150);
        }
      };

      req.onStreamControlReady?.({
        pause: () => {
          if (!lockedTerminal) child.stdout.pause();
        },
        resume: () => {
          if (!lockedTerminal) child.stdout.resume();
        },
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (lockedTerminal) return;

        // P0-1: Check bound revocation synchronously BEFORE emitting EVERY stdout chunk!
        if (req.checkRevocationSync) {
          const rev = req.checkRevocationSync();
          if (rev.revoked || rev.heartbeatExpired) {
            lockAndTerminate(
              'revoked',
              rev.reason ?? 'BYOS CLI revoked during stdout emission',
              Boolean(rev.heartbeatExpired),
            );
            return;
          }
        }

        const chunkBytes = Buffer.byteLength(chunk, 'utf8');
        if (stdoutBytes + chunkBytes > maxStdoutBytes) {
          lockAndTerminate(
            'output_limit_exceeded',
            `BYOS CLI stdout exceeded hard limit (${maxStdoutBytes} bytes)`,
          );
          return;
        }
        stdoutBytes += chunkBytes;

        stdout += chunk;
        // P1-17: Catch ALL synchronous parser/line-limit exceptions inside stdout event callback
        // so they NEVER escape as uncaughtException!
        try {
          const keepFlowing = req.onStdoutChunk?.(chunk);
          if (keepFlowing === false) {
            child.stdout.pause();
          }
        } catch (cbErr) {
          const isLimit = cbErr instanceof ByosOutputLimitError;
          lockAndTerminate(
            isLimit ? 'output_limit_exceeded' : 'failed',
            cbErr instanceof Error
              ? cbErr.message
              : 'BYOS CLI stdout parser error',
          );
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (lockedTerminal) return;
        const chunkBytes = Buffer.byteLength(chunk, 'utf8');
        if (stderrBytes + chunkBytes <= maxStderrBytes) {
          stderrBytes += chunkBytes;
          stderr += chunk;
          try {
            req.onStderrChunk?.(chunk);
          } catch {
            // never allow stderr listener error to escape event loop
          }
        }
      });

      // P2-5: Never allow EPIPE on stdin when child exits early
      child.stdin.on('error', () => {
        // ignore broken pipe on early child exit
      });

      const onAbort = () => {
        lockAndTerminate('aborted', 'BYOS CLI execution aborted by AbortSignal');
      };
      if (req.abortSignal) {
        if (req.abortSignal.aborted) {
          onAbort();
        } else {
          req.abortSignal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const revocationInterval = req.checkRevocationSync
        ? setInterval(() => {
            if (settled || lockedTerminal || !req.checkRevocationSync) return;
            const status = req.checkRevocationSync();
            if (status.revoked || status.heartbeatExpired) {
              lockAndTerminate(
                'revoked',
                status.reason ??
                  'BYOS CLI terminated immediately by C01 control plane revocation',
                Boolean(status.heartbeatExpired),
              );
            }
          }, Math.max(25, req.revocationPollIntervalMs ?? 50))
        : null;
      revocationInterval?.unref();

      const timeoutTimer = setTimeout(() => {
        lockAndTerminate(
          'timed_out',
          `BYOS CLI execution timed out after ${req.timeoutMs}ms`,
        );
      }, req.timeoutMs);

      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearWatchers();
        egressProxy?.revoke();
        void waitForProcessGroupExit(child.pid).finally(() => reject(err));
      });

      // D05 + P1-8: Confirm entire POSIX process group `-pgid` exited with ESRCH before settling!
      // Any cleanup timeout or EPERM error propagates as ByosProcessGroupCleanupError (NEVER silently succeeds!).
      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        const durationMs = Date.now() - startedAt;
        const hadLocked = lockedTerminal;
        clearWatchers();
        egressProxy?.revoke();

        void waitForProcessGroupExit(child.pid, 150, 1_500).then(
          () => {
            if (hadLocked) {
              if (hadLocked.status === 'timed_out') {
                reject(
                  new ByosTimeoutError(hadLocked.reason, {
                    durationMs,
                    sandboxProfileName,
                    sandboxProfileDigest,
                  }),
                );
                return;
              }
              if (hadLocked.status === 'output_limit_exceeded') {
                reject(
                  new ByosOutputLimitError(hadLocked.reason, {
                    durationMs,
                    sandboxProfileName,
                    sandboxProfileDigest,
                  }),
                );
                return;
              }
              if (hadLocked.status === 'failed') {
                reject(new ByosPolicyViolationError(hadLocked.reason));
                return;
              }
              reject(
                new ByosRevocationAbortedError(hadLocked.reason, {
                  heartbeatExpired: hadLocked.heartbeatExpired,
                  terminalStatus: hadLocked.status,
                  durationMs,
                  sandboxProfileName,
                  sandboxProfileDigest,
                }),
              );
              return;
            }

            if (req.checkRevocationSync) {
              const finalRev = req.checkRevocationSync();
              if (finalRev.revoked || finalRev.heartbeatExpired) {
                reject(
                  new ByosRevocationAbortedError(
                    finalRev.reason ??
                      'BYOS CLI revoked prior to completion handoff',
                    {
                      heartbeatExpired: Boolean(finalRev.heartbeatExpired),
                      terminalStatus: 'revoked',
                      durationMs,
                      sandboxProfileName,
                      sandboxProfileDigest,
                    },
                  ),
                );
                return;
              }
            }

            resolve({
              exitCode: code ?? 1,
              stdout,
              stderr,
              durationMs,
              sandboxed: true,
              sandboxMechanism: 'darwin_seatbelt',
              sandboxProfileName,
              sandboxProfileDigest,
              sandboxCompatFlags,
              lowPrivUserActive: false,
              terminatedByRevocation: false,
              terminalStatus: (code ?? 1) === 0 ? 'completed' : 'failed',
            });
          },
          (cleanupErr) => {
            reject(
              cleanupErr instanceof Error
                ? cleanupErr
                : new ByosProcessGroupCleanupError(
                    child.pid ?? -1,
                    'Process group cleanup failed',
                  ),
            );
          },
        );
      });

      // P1-20: Re-check revocation immediately before writing prompt to stdin
      if (req.checkRevocationSync) {
        const preStdinRev = req.checkRevocationSync();
        if (preStdinRev.revoked || preStdinRev.heartbeatExpired) {
          lockAndTerminate(
            'revoked',
            preStdinRev.reason ?? 'BYOS CLI revoked immediately before stdin write',
            Boolean(preStdinRev.heartbeatExpired),
          );
          if (!child.stdin.destroyed) child.stdin.destroy();
          return;
        }
      }

      if (req.prompt.length > 0 && !child.stdin.destroyed && !lockedTerminal) {
        child.stdin.write(req.prompt, 'utf8');
      }
      if (!child.stdin.destroyed) {
        child.stdin.end();
      }
    });
  } finally {
    // P2-2: Guaranteed cleanup of both proxy & profileDir without masking original errors
    if (egressProxy) {
      try {
        await egressProxy.close();
      } catch {
        // never mask original error
      }
    }
    if (profileDir) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch {
        // never mask original error
      }
    }
  }
}
