import { validateChannelAuthorization } from '../auth-guard';
import { ByosDriverError } from '../errors';
import { NdjsonLineFramer } from '../ndjson-framer';
import {
  AsyncEventQueue,
  DefaultProcessGroupController,
  assertNoNulBytes,
  assertSessionFenceActive,
  probeBinaryVersion,
  scrubDriverEnvironment,
  spawnManagedSubprocess,
} from '../process-runner';
import {
  DEFAULT_CLI_VERSION_SPECS,
  parseCliVersionOutput,
  satisfiesVersionRange,
} from '../semver-pin';
import {
  INTERNAL_SELF_USE_NOTICE,
  type AbortTurnResult,
  type AgyModelBucket,
  type AgyModelSpec,
  type AgyProtocolMode,
  type BucketConcurrencyLock,
  type ByosDriver,
  type ByosResumeTurnRequest,
  type ByosStreamEvent,
  type ByosTurnRequest,
  type ByosUsageSummary,
  type CliVersionSpec,
  type DriverCapabilities,
  type DriverHealthCheckResult,
  type PolicyEpochProvider,
  type ProbeCapabilitiesOptions,
  type ProcessGroupController,
  type ReasoningEffort,
  type TokenSignatureVerifier,
} from '../types';

export const AGY_DEFAULT_MODEL = 'gemini-4-neon' as const;

export const AGY_SUPPORTED_MODELS: Readonly<Record<string, AgyModelSpec>> =
  Object.freeze({
    'gemini-4-neon': Object.freeze({
      modelId: 'gemini-4-neon',
      allowedEfforts: Object.freeze(['high', 'xhigh'] as const),
      defaultEffort: 'xhigh',
      bucket: 'google_primary',
      requiresSerialBucketLock: false,
    }),
    'claude-opus-5-5': Object.freeze({
      modelId: 'claude-opus-5-5',
      allowedEfforts: Object.freeze(['high'] as const),
      defaultEffort: 'high',
      bucket: '3p',
      requiresSerialBucketLock: true,
    }),
  });

const AGY_MODEL_ALIAS_MAP: Readonly<
  Record<string, { readonly modelId: string; readonly effort: ReasoningEffort }>
> = Object.freeze({
  'gemini-4-neon-xhigh': { modelId: 'gemini-4-neon', effort: 'xhigh' },
  'gemini-4-neon-high': { modelId: 'gemini-4-neon', effort: 'high' },
  'claude-opus-5-5-high': { modelId: 'claude-opus-5-5', effort: 'high' },
});

const AGY_SESSION_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,127}$/;

const SUPPORTED_ACP_PROTOCOL_VERSION = 1;

export interface ResolvedAgyModelSelection {
  readonly modelId: string;
  readonly effort: ReasoningEffort;
  readonly bucket: AgyModelBucket;
  readonly requiresSerialBucketLock: boolean;
}

export function resolveAgyModelSelection(
  requestedModel?: string,
  requestedEffort?: ReasoningEffort,
): ResolvedAgyModelSelection {
  const rawModel = (requestedModel ?? AGY_DEFAULT_MODEL).trim();
  const alias = AGY_MODEL_ALIAS_MAP[rawModel];
  const canonicalModelId = alias ? alias.modelId : rawModel;
  const spec = AGY_SUPPORTED_MODELS[canonicalModelId];

  if (!spec) {
    throw new ByosDriverError(
      'ERR_AGY_MODEL_UNSUPPORTED',
      `Unsupported agy model "${rawModel}". Supported models: ${Object.keys(AGY_SUPPORTED_MODELS).join(', ')}`,
      {
        driverId: 'agy',
        httpStatus: 422,
        details: {
          requestedModel: rawModel,
          supportedModels: Object.keys(AGY_SUPPORTED_MODELS),
        },
      },
    );
  }

  const effectiveEffort = requestedEffort ?? alias?.effort ?? spec.defaultEffort;
  if (!spec.allowedEfforts.includes(effectiveEffort)) {
    throw new ByosDriverError(
      'ERR_AGY_EFFORT_UNSUPPORTED',
      `Effort "${effectiveEffort}" is not supported for agy model "${spec.modelId}" (allowed: ${spec.allowedEfforts.join(', ')})`,
      {
        driverId: 'agy',
        httpStatus: 422,
        details: {
          modelId: spec.modelId,
          requestedEffort: effectiveEffort,
          allowedEfforts: [...spec.allowedEfforts],
        },
      },
    );
  }

  return {
    modelId: spec.modelId,
    effort: effectiveEffort,
    bucket: spec.bucket,
    requiresSerialBucketLock: spec.requiresSerialBucketLock,
  };
}

export function formatAgyStreamJsonStdinMessage(prompt: string): string {
  assertNoNulBytes(prompt, 'agy prompt', 'agy');
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}

export function buildAgyStreamJsonArgs(params: {
  readonly modelId: string;
  readonly effort: ReasoningEffort;
  readonly timeoutMs: number;
  readonly sessionId?: string;
  readonly sandbox?: boolean;
  readonly addDirs?: readonly string[];
  readonly logFilePath?: string;
}): string[] {
  const timeoutSec = Math.max(5, Math.min(600, Math.ceil(params.timeoutMs / 1000)));
  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--no-server',
    '--model',
    params.modelId,
    '--effort',
    params.effort,
    '--print-timeout',
    `${timeoutSec}s`,
  ];
  if (params.sandbox !== false) {
    args.push('--sandbox');
  }
  if (params.sessionId) {
    if (!AGY_SESSION_ID_REGEX.test(params.sessionId)) {
      throw new ByosDriverError(
        'ERR_CHANNEL_POLICY_DENIED',
        `Invalid agy sessionId format: "${params.sessionId}"`,
        { driverId: 'agy', httpStatus: 422 },
      );
    }
    args.push('--conversation', params.sessionId);
  }
  if (params.addDirs) {
    for (const dir of params.addDirs) {
      assertNoNulBytes(dir, 'agy addDir', 'agy');
      args.push('--add-dir', dir);
    }
  }
  if (params.logFilePath) {
    assertNoNulBytes(params.logFilePath, 'agy logFilePath', 'agy');
    args.push('--log-file', params.logFilePath);
  }
  args.push('-p', '');
  return args;
}

export function buildAgyAcpArgs(params?: {
  readonly addDirs?: readonly string[];
  readonly logFilePath?: string;
  readonly disableTelemetry?: boolean;
}): string[] {
  const args = ['acp', '--stdio', '--sandbox', '--process-per-session'];
  if (params?.addDirs) {
    for (const dir of params.addDirs) {
      assertNoNulBytes(dir, 'agy acp addDir', 'agy');
      args.push('--add-dir', dir);
    }
  }
  if (params?.logFilePath) {
    assertNoNulBytes(params.logFilePath, 'agy acp logFilePath', 'agy');
    args.push('--log-file', params.logFilePath);
  }
  if (params?.disableTelemetry !== false) {
    args.push('--disable-telemetry');
  }
  return args;
}

export interface AgyDriverOptions {
  readonly binaryPath?: string;
  readonly defaultProtocol?: AgyProtocolMode;
  readonly defaultTimeoutMs?: number;
  readonly maxLineBytes?: number;
  readonly versionSpec?: CliVersionSpec;
  readonly processGroupController?: ProcessGroupController;
  readonly bucketLock?: BucketConcurrencyLock;
  readonly requireBucketLockFor3p?: boolean;
  /**
   * Authoritative server-side policy/control epoch source. Mandatory for every
   * `runTurn` / `resumeTurn` execution (fail-closed when absent).
   */
  readonly policyEpochProvider?: PolicyEpochProvider;
  /**
   * Authoritative cryptographic verifier for `ChannelAuthToken.signature`.
   * Mandatory for every `runTurn` / `resumeTurn` execution (fail-closed when absent).
   */
  readonly tokenSignatureVerifier?: TokenSignatureVerifier;
  /**
   * When true, constructor immediately throws `ERR_CHANNEL_AUTH_REQUIRED` if
   * `policyEpochProvider` or `tokenSignatureVerifier` is omitted.
   */
  readonly strictConstructorAuth?: boolean;
}

interface ParsedAgyStreamFrame {
  readonly kind:
    | 'session_started'
    | 'step_update'
    | 'result'
    | 'heartbeat';
  readonly sessionId?: string;
  readonly reportedModelId?: string;
  readonly stepType?: string;
  readonly textDelta?: string;
  readonly reasoningDelta?: string;
  readonly toolCall?: {
    readonly callId: string;
    readonly toolName: string;
    readonly input?: unknown;
  };
  readonly toolResult?: {
    readonly callId: string;
    readonly toolName?: string;
    readonly output?: unknown;
    readonly isError: boolean;
  };
  readonly resultStatus?: 'SUCCESS' | 'ERROR';
  readonly finalResponse?: string;
  readonly errorMessage?: string;
  readonly usage?: ByosUsageSummary;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function readFirstDefinedNonNegInt(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null) {
      return readNonNegInt(value);
    }
  }
  return null;
}

function readUsageObject(raw: unknown): ByosUsageSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const inputTokens = readFirstDefinedNonNegInt(obj, [
    'input_tokens',
    'inputTokens',
  ]);
  const outputTokens = readFirstDefinedNonNegInt(obj, [
    'output_tokens',
    'outputTokens',
  ]);
  const cachedInputTokens = readFirstDefinedNonNegInt(obj, [
    'cache_read_tokens',
    'cached_input_tokens',
    'cache_read_input_tokens',
    'cachedInputTokens',
  ]);
  if (inputTokens === null && outputTokens === null) return undefined;
  const totalTokens =
    inputTokens !== null && outputTokens !== null
      ? inputTokens + outputTokens
      : readFirstDefinedNonNegInt(obj, ['total_tokens', 'totalTokens']);
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens,
  };
}

export function parseAgyStreamJsonFrame(line: string): ParsedAgyStreamFrame {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_MALFORMED_JSON',
      `Malformed NDJSON line from agy stream-json: ${line.slice(0, 120)}`,
      { driverId: 'agy', httpStatus: 502, cause: err },
    );
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_UNKNOWN_EVENT',
      'Expected JSON object frame from agy stream-json',
      { driverId: 'agy', httpStatus: 502 },
    );
  }

  const obj = raw as Record<string, unknown>;
  const protocolVersion = obj.protocol_version ?? obj.protocolVersion;
  if (
    typeof protocolVersion === 'number' &&
    protocolVersion > 1
  ) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_VERSION_DRIFT',
      `Unsupported agy stream-json protocol_version=${protocolVersion} (expected <= 1)`,
      {
        driverId: 'agy',
        httpStatus: 502,
        details: { protocolVersion },
      },
    );
  }

  const event = typeof obj.event === 'string' ? obj.event : '';
  if (!event) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_UNKNOWN_EVENT',
      'Missing "event" discriminator in agy stream-json frame',
      { driverId: 'agy', httpStatus: 502 },
    );
  }

  if (event === 'session_started' || event === 'init') {
    const initObj =
      obj.init && typeof obj.init === 'object' && !Array.isArray(obj.init)
        ? (obj.init as Record<string, unknown>)
        : null;
    return {
      kind: 'session_started',
      sessionId:
        readNonEmptyString(obj.conversation_id) ??
        readNonEmptyString(obj.session_id) ??
        readNonEmptyString(initObj?.conversation_id) ??
        readNonEmptyString(initObj?.session_id),
      reportedModelId:
        readNonEmptyString(initObj?.model) ?? readNonEmptyString(obj.model),
    };
  }

  if (event === 'heartbeat' || event === 'ping') {
    return { kind: 'heartbeat' };
  }

  if (event === 'step_update') {
    if (!obj.step_update || typeof obj.step_update !== 'object') {
      throw new ByosDriverError(
        'ERR_PROTOCOL_UNKNOWN_EVENT',
        'agy step_update frame missing step_update payload',
        { driverId: 'agy', httpStatus: 502 },
      );
    }
    const su = obj.step_update as Record<string, unknown>;
    const stepType = typeof su.step_type === 'string' ? su.step_type : '';
    const sessionId =
      typeof su.conversation_id === 'string'
        ? su.conversation_id
        : typeof obj.conversation_id === 'string'
          ? obj.conversation_id
          : undefined;
    const reportedModelId =
      typeof su.model === 'string'
        ? su.model
        : typeof obj.model === 'string'
          ? obj.model
          : undefined;

    return {
      kind: 'step_update',
      stepType,
      sessionId,
      reportedModelId,
      textDelta:
        stepType === 'agent_response' && typeof su.text_delta === 'string'
          ? su.text_delta
          : undefined,
      reasoningDelta:
        stepType === 'thinking' && typeof su.text_delta === 'string'
          ? su.text_delta
          : undefined,
      toolCall:
        stepType === 'tool_call' && typeof su.tool_name === 'string'
          ? {
              callId:
                typeof su.tool_call_id === 'string'
                  ? su.tool_call_id
                  : `agy_call_${Date.now()}`,
              toolName: su.tool_name,
              input: su.tool_input,
            }
          : undefined,
      toolResult:
        stepType === 'tool_result'
          ? {
              callId:
                typeof su.tool_call_id === 'string'
                  ? su.tool_call_id
                  : `agy_call_${Date.now()}`,
              toolName:
                typeof su.tool_name === 'string' ? su.tool_name : undefined,
              output: su.tool_output,
              isError: Boolean(su.is_error),
            }
          : undefined,
      usage: readUsageObject(su.usage),
    };
  }

  if (event === 'result') {
    if (!obj.result || typeof obj.result !== 'object') {
      throw new ByosDriverError(
        'ERR_PROTOCOL_UNKNOWN_EVENT',
        'agy result frame missing result payload',
        { driverId: 'agy', httpStatus: 502 },
      );
    }
    const res = obj.result as Record<string, unknown>;
    const rawStatus =
      typeof res.status === 'string' ? res.status.toUpperCase() : '';
    if (rawStatus !== 'SUCCESS' && rawStatus !== 'ERROR') {
      throw new ByosDriverError(
        'ERR_PROTOCOL_UNKNOWN_EVENT',
        `Unrecognized agy result status "${String(res.status)}"`,
        { driverId: 'agy', httpStatus: 502 },
      );
    }
    return {
      kind: 'result',
      resultStatus: rawStatus,
      finalResponse:
        typeof res.response === 'string' ? res.response : undefined,
      errorMessage: typeof res.error === 'string' ? res.error : undefined,
      sessionId:
        typeof res.conversation_id === 'string'
          ? res.conversation_id
          : typeof obj.conversation_id === 'string'
            ? obj.conversation_id
            : undefined,
      reportedModelId:
        typeof res.model === 'string' ? res.model : undefined,
      usage: readUsageObject(res.usage),
    };
  }

  throw new ByosDriverError(
    'ERR_PROTOCOL_UNKNOWN_EVENT',
    `Unsupported agy stream-json event type "${event}"`,
    {
      driverId: 'agy',
      httpStatus: 502,
      details: { event },
    },
  );
}

/**
 * R1-01: Unified Antigravity (`agy`) BYOS Driver.
 *
 * Enforces:
 * - Mandatory W0-A `ChannelAuthToken` + `ChannelPolicyDecision` verification on EVERY call
 *   (`allowedProvider === 'agy'`, non-stale `policyEpoch`, `switchModelVerified === true`).
 * - Dual protocol support: `stream-json` NDJSON and `acp --stdio --sandbox --process-per-session`.
 * - Models: `gemini-4-neon` (`high`/`xhigh`, `google_primary`) & `claude-opus-5-5` (`high`, `3p`
 *   with explicit `bucket: '3p'` metadata and injectable serial lock hook).
 */
export class AgyByosDriver implements ByosDriver {
  readonly driverId = 'agy' as const;
  readonly versionSpec: CliVersionSpec;

  private readonly binaryPath: string;
  private readonly defaultProtocol: AgyProtocolMode;
  private readonly defaultTimeoutMs: number;
  private readonly maxLineBytes?: number;
  private readonly processGroupController: ProcessGroupController;
  private readonly bucketLock?: BucketConcurrencyLock;
  private readonly requireBucketLockFor3p: boolean;
  private readonly policyEpochProvider?: PolicyEpochProvider;
  private readonly tokenSignatureVerifier?: TokenSignatureVerifier;
  private readonly activeAbortHandlers = new Map<
    string,
    (reason: string) => Promise<void>
  >();

  constructor(options?: AgyDriverOptions) {
    this.binaryPath = options?.binaryPath ?? 'agy';
    this.defaultProtocol = options?.defaultProtocol ?? 'stream-json';
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 120_000;
    this.maxLineBytes = options?.maxLineBytes;
    this.versionSpec = options?.versionSpec ?? DEFAULT_CLI_VERSION_SPECS.agy;
    this.processGroupController =
      options?.processGroupController ?? new DefaultProcessGroupController();
    this.bucketLock = options?.bucketLock;
    this.requireBucketLockFor3p = options?.requireBucketLockFor3p ?? false;
    this.policyEpochProvider = options?.policyEpochProvider;
    this.tokenSignatureVerifier = options?.tokenSignatureVerifier;

    if (
      options?.strictConstructorAuth === true &&
      (typeof this.policyEpochProvider !== 'function' ||
        typeof this.tokenSignatureVerifier !== 'function')
    ) {
      throw new ByosDriverError(
        'ERR_CHANNEL_AUTH_REQUIRED',
        'AgyByosDriver requires authoritative policyEpochProvider and tokenSignatureVerifier',
        { driverId: 'agy', httpStatus: 401 },
      );
    }
  }

  async probeCapabilities(
    options?: ProbeCapabilitiesOptions,
  ): Promise<DriverCapabilities> {
    const probedAt = new Date().toISOString();
    const probe = await probeBinaryVersion({
      driverId: 'agy',
      binaryPath: this.binaryPath,
      args: ['--version'],
      timeoutMs: options?.timeoutMs ?? 5_000,
      sourceEnv: options?.sourceEnv,
    });

    const versionRaw = probe.available
      ? (probe.stdout.trim() || probe.stderr.trim() || null)
      : null;
    const parsedVersion = versionRaw
      ? parseCliVersionOutput('agy', versionRaw)
      : null;
    const versionSupported = parsedVersion
      ? satisfiesVersionRange(parsedVersion, this.versionSpec.supportedVersionRange)
      : false;

    const modelBuckets: Record<string, AgyModelBucket> = {};
    for (const [modelId, spec] of Object.entries(AGY_SUPPORTED_MODELS)) {
      modelBuckets[modelId] = spec.bucket;
    }

    return {
      driverId: 'agy',
      binaryPath: this.binaryPath,
      available: probe.available,
      versionRaw,
      parsedVersion,
      versionSupported,
      supportedVersionRange: this.versionSpec.supportedVersionRange,
      pinnedBaseline: this.versionSpec.pinnedBaseline,
      protocols: this.versionSpec.supportedProtocols,
      supportsResume: true,
      supportedModels: Object.keys(AGY_SUPPORTED_MODELS),
      modelBuckets,
      errorCode: !probe.available
        ? 'ERR_CLI_BINARY_UNAVAILABLE'
        : !versionSupported
          ? 'ERR_CLI_VERSION_UNSUPPORTED'
          : null,
      errorMessage: !probe.available
        ? probe.errorMessage ?? 'agy CLI binary unavailable'
        : !versionSupported
          ? `agy version "${versionRaw ?? 'unknown'}" outside pinned range ${this.versionSpec.supportedVersionRange}`
          : null,
      probedAt,
    };
  }

  async healthCheck(
    options?: ProbeCapabilitiesOptions,
  ): Promise<DriverHealthCheckResult> {
    const cap = await this.probeCapabilities(options);
    const healthy = cap.available && cap.versionSupported;
    return {
      driverId: 'agy',
      healthy,
      circuitState: 'closed',
      versionSupported: cap.versionSupported,
      versionRaw: cap.versionRaw,
      activeRunCount: this.activeAbortHandlers.size,
      errorCode: cap.errorCode ?? null,
      message: healthy
        ? `agy CLI ${cap.versionRaw} ready (${cap.protocols.join(', ')})`
        : cap.errorMessage ?? 'agy CLI unhealthy',
      checkedAt: cap.probedAt,
    };
  }

  async abortTurn(
    runId: string,
    reason = 'caller_requested_abort',
  ): Promise<AbortTurnResult> {
    const handler = this.activeAbortHandlers.get(runId);
    if (!handler) {
      return {
        driverId: 'agy',
        runId,
        aborted: false,
        reason: 'run_not_active',
        abortedAt: new Date().toISOString(),
      };
    }
    await handler(reason);
    return {
      driverId: 'agy',
      runId,
      aborted: true,
      reason,
      abortedAt: new Date().toISOString(),
    };
  }

  runTurn(request: ByosTurnRequest): AsyncIterable<ByosStreamEvent> {
    return this.executeTurnInternal(request, undefined);
  }

  resumeTurn(request: ByosResumeTurnRequest): AsyncIterable<ByosStreamEvent> {
    return this.executeTurnInternal(request, request.sessionId);
  }

  private async *executeTurnInternal(
    request: ByosTurnRequest,
    resumeSessionId: string | undefined,
  ): AsyncGenerator<ByosStreamEvent> {
    assertNoNulBytes(request.prompt, 'agy prompt', 'agy');
    const resolved = resolveAgyModelSelection(request.model, request.agy?.effort);

    // R1-01 Hard Security Contract: fail-closed BEFORE any lock acquisition or subprocess spawn!
    validateChannelAuthorization({
      requiredProvider: 'agy',
      authContext: request.authContext,
      policyEpochProvider: this.policyEpochProvider,
      tokenSignatureVerifier: this.tokenSignatureVerifier,
      requestedModel: resolved.modelId,
    });

    assertSessionFenceActive('agy', request.sessionFence);

    if (resumeSessionId !== undefined && !AGY_SESSION_ID_REGEX.test(resumeSessionId)) {
      throw new ByosDriverError(
        'ERR_CHANNEL_POLICY_DENIED',
        `Invalid agy resume sessionId "${resumeSessionId}"`,
        { driverId: 'agy', httpStatus: 422 },
      );
    }

    const effectiveBucketLock = request.bucketLock ?? this.bucketLock;
    if (
      resolved.requiresSerialBucketLock &&
      this.requireBucketLockFor3p &&
      !effectiveBucketLock
    ) {
      throw new ByosDriverError(
        'ERR_AGY_BUCKET_LOCK_REQUIRED',
        `Model "${resolved.modelId}" uses bucket="${resolved.bucket}" and requires an injected BucketConcurrencyLock`,
        {
          driverId: 'agy',
          httpStatus: 409,
          details: { modelId: resolved.modelId, bucket: resolved.bucket },
        },
      );
    }

    const releaseBucketLock =
      resolved.requiresSerialBucketLock && effectiveBucketLock
        ? await effectiveBucketLock.acquire({
            bucket: resolved.bucket,
            driverId: 'agy',
            modelId: resolved.modelId,
            runId: request.runId,
            signal: request.abortSignal,
          })
        : null;

    const protocol: AgyProtocolMode =
      request.agy?.protocol ?? this.defaultProtocol;

    try {
      const iterable =
        protocol === 'acp'
          ? this.runAcpProtocol(request, resolved, resumeSessionId)
          : this.runStreamJsonProtocol(request, resolved, resumeSessionId);

      for await (const event of iterable) {
        yield event;
      }
    } finally {
      this.activeAbortHandlers.delete(request.runId);
      if (releaseBucketLock) {
        await releaseBucketLock();
      }
    }
  }

  private runStreamJsonProtocol(
    request: ByosTurnRequest,
    resolved: ResolvedAgyModelSelection,
    resumeSessionId: string | undefined,
  ): AsyncIterable<ByosStreamEvent> {
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const args = buildAgyStreamJsonArgs({
      modelId: resolved.modelId,
      effort: resolved.effort,
      timeoutMs,
      sessionId: resumeSessionId,
      sandbox: request.agy?.sandbox,
      addDirs: request.agy?.addDirs,
      logFilePath: request.agy?.logFilePath,
    });
    const cwd = request.cwd ?? process.cwd();
    const { env } = scrubDriverEnvironment(request.sourceEnv ?? process.env);
    const controller =
      request.processGroupController ?? this.processGroupController;

    let sequence = 0;
    const nextSeq = () => {
      sequence += 1;
      return sequence;
    };

    let fatalError: ByosDriverError | null = null;
    let settled = false;
    let terminalReceived = false;
    let sessionStartedEmitted = false;
    let activeSessionId: string | null = resumeSessionId ?? null;
    let reportedModelId: string | null = null;
    let accumulatedText = '';
    let finalResponseText: string | null = null;
    let latestUsage: ByosUsageSummary = {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      totalTokens: null,
    };

    let terminateFn: ((reason: string) => Promise<void>) | null = null;
    const queue = new AsyncEventQueue<ByosStreamEvent>(async () => {
      if (!settled && terminateFn) {
        await terminateFn('consumer_closed');
      }
    });

    const failOnce = (err: ByosDriverError) => {
      if (settled) return;
      settled = true;
      fatalError = err;
      queue.push({
        type: 'error',
        driverId: 'agy',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'stream-json',
        code: err.code,
        message: err.message,
        recoverable: false,
      });
      queue.fail(err);
    };

    const proc = spawnManagedSubprocess({
      driverId: 'agy',
      runId: request.runId,
      binaryPath: this.binaryPath,
      args,
      cwd,
      env,
      sessionId: resumeSessionId,
      timeoutMs,
      abortSignal: request.abortSignal,
      sessionFence: request.sessionFence,
      processGroupController: controller,
      onFatalInterrupt: (err) => {
        failOnce(err);
      },
    });
    terminateFn = proc.terminate;

    this.activeAbortHandlers.set(request.runId, async (reason: string) => {
      const err = new ByosDriverError(
        'ERR_PROCESS_ABORTED',
        `agy turn "${request.runId}" aborted (${reason})`,
        { driverId: 'agy', httpStatus: 409, details: { reason } },
      );
      failOnce(err);
      await proc.terminate(reason);
    });

    const emitSessionStartedIfNeeded = () => {
      if (sessionStartedEmitted) return;
      sessionStartedEmitted = true;
      queue.push({
        type: 'session_started',
        driverId: 'agy',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'stream-json',
        modelId: resolved.modelId,
        reportedModelId,
        bucket: resolved.bucket,
        executionMode: 'byos_internal_self_use',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      });
      if (resolved.bucket === '3p') {
        queue.push({
          type: 'notice',
          driverId: 'agy',
          runId: request.runId,
          sequence: nextSeq(),
          timestamp: new Date().toISOString(),
          sessionId: activeSessionId,
          protocol: 'stream-json',
          code: 'AGY_3P_BUCKET_SERIAL_CONSTRAINT',
          message: `Model "${resolved.modelId}" targets bucket="3p"; upper-layer serial lock constraint applies`,
          severity: 'warning',
          metadata: {
            bucket: '3p',
            requiresSerialBucketLock: true,
          },
        });
      }
    };

    const framer = new NdjsonLineFramer({
      driverId: 'agy',
      maxLineBytes: this.maxLineBytes,
    });
    let stderrText = '';

    const handleLine = (line: string) => {
      if (settled) return;
      const frame = parseAgyStreamJsonFrame(line);

      if (frame.sessionId) {
        activeSessionId = frame.sessionId;
      }
      if (frame.reportedModelId) {
        reportedModelId = frame.reportedModelId;
      }

      if (frame.kind === 'heartbeat') {
        return;
      }

      if (frame.kind === 'session_started') {
        emitSessionStartedIfNeeded();
        return;
      }

      emitSessionStartedIfNeeded();

      if (terminalReceived) {
        const err = new ByosDriverError(
          'ERR_PROTOCOL_CONTRADICTORY_TERMINAL',
          'agy emitted an unexpected frame after terminal result event',
          { driverId: 'agy', httpStatus: 502 },
        );
        failOnce(err);
        void proc.terminate('contradictory_terminal');
        return;
      }

      if (frame.kind === 'step_update') {
        if (frame.usage) {
          latestUsage = frame.usage;
          queue.push({
            type: 'usage',
            driverId: 'agy',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'stream-json',
            usage: frame.usage,
          });
        }
        if (frame.textDelta !== undefined) {
          accumulatedText += frame.textDelta;
          queue.push({
            type: 'text_delta',
            driverId: 'agy',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'stream-json',
            delta: frame.textDelta,
          });
        }
        if (frame.reasoningDelta !== undefined) {
          queue.push({
            type: 'reasoning_delta',
            driverId: 'agy',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'stream-json',
            delta: frame.reasoningDelta,
          });
        }
        if (frame.toolCall) {
          queue.push({
            type: 'tool_call',
            driverId: 'agy',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'stream-json',
            callId: frame.toolCall.callId,
            toolName: frame.toolCall.toolName,
            input: frame.toolCall.input,
            status: 'started',
          });
        }
        if (frame.toolResult) {
          queue.push({
            type: 'tool_result',
            driverId: 'agy',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'stream-json',
            callId: frame.toolResult.callId,
            toolName: frame.toolResult.toolName,
            output: frame.toolResult.output,
            isError: frame.toolResult.isError,
          });
        }
        return;
      }

      if (frame.kind === 'result') {
        terminalReceived = true;
        if (frame.usage) {
          latestUsage = frame.usage;
          queue.push({
            type: 'usage',
            driverId: 'agy',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'stream-json',
            usage: frame.usage,
          });
        }
        if (frame.resultStatus === 'ERROR') {
          const err = new ByosDriverError(
            'ERR_PROCESS_NON_ZERO_EXIT',
            frame.errorMessage ?? 'agy stream-json returned terminal ERROR status',
            { driverId: 'agy', httpStatus: 502 },
          );
          failOnce(err);
          void proc.terminate('terminal_error');
          return;
        }
        finalResponseText = frame.finalResponse ?? accumulatedText;
      }
    };

    proc.child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      try {
        assertSessionFenceActive('agy', request.sessionFence);
        for (const line of framer.push(chunk)) {
          handleLine(line);
          if (settled) break;
        }
      } catch (err) {
        const mapped =
          err instanceof ByosDriverError
            ? err
            : new ByosDriverError(
                'ERR_PROTOCOL_MALFORMED_JSON',
                err instanceof Error ? err.message : String(err),
                { driverId: 'agy', httpStatus: 502, cause: err },
              );
        failOnce(mapped);
        void proc.terminate('protocol_error');
      }
    });

    proc.child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 32 * 1024) {
        stderrText += chunk.toString('utf8');
      }
    });

    proc.child.once('error', (err) => {
      proc.cleanup();
      this.activeAbortHandlers.delete(request.runId);
      failOnce(
        new ByosDriverError(
          'ERR_PROCESS_SPAWN_FAILED',
          `agy subprocess error: ${err.message}`,
          { driverId: 'agy', httpStatus: 503, cause: err },
        ),
      );
    });

    proc.child.once('close', (code) => {
      proc.cleanup();
      this.activeAbortHandlers.delete(request.runId);
      if (settled) return;

      try {
        for (const line of framer.flush()) {
          handleLine(line);
          if (settled) return;
        }
      } catch (err) {
        const mapped =
          err instanceof ByosDriverError
            ? err
            : new ByosDriverError(
                'ERR_PROTOCOL_MALFORMED_JSON',
                err instanceof Error ? err.message : String(err),
                { driverId: 'agy', httpStatus: 502, cause: err },
              );
        failOnce(mapped);
        return;
      }

      const exitCode = code ?? -1;
      if (exitCode !== 0) {
        failOnce(
          new ByosDriverError(
            'ERR_PROCESS_NON_ZERO_EXIT',
            `agy exited with non-zero code ${exitCode}${stderrText.trim() ? `: ${stderrText.trim().slice(0, 200)}` : ''}`,
            {
              driverId: 'agy',
              httpStatus: 502,
              details: { exitCode },
            },
          ),
        );
        return;
      }

      if (!terminalReceived) {
        failOnce(
          new ByosDriverError(
            'ERR_PROTOCOL_INCOMPLETE_STREAM',
            'agy stream-json closed without emitting a terminal result frame',
            { driverId: 'agy', httpStatus: 502 },
          ),
        );
        return;
      }

      settled = true;
      queue.push({
        type: 'turn_completed',
        driverId: 'agy',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'stream-json',
        finalText: finalResponseText ?? accumulatedText,
        exitCode: 0,
        durationMs: Date.now() - proc.startedAtMs,
        modelId: resolved.modelId,
        reportedModelId,
        usage: latestUsage,
        bucket: resolved.bucket,
        executionMode: 'byos_internal_self_use',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      });
      queue.end();
    });

    if (proc.child.stdin) {
      proc.child.stdin.on('error', () => {
        // Handled cleanly via close/error lifecycle
      });
      if (!fatalError) {
        proc.child.stdin.write(formatAgyStreamJsonStdinMessage(request.prompt));
        proc.child.stdin.end();
      }
    }

    return queue;
  }

  private runAcpProtocol(
    request: ByosTurnRequest,
    resolved: ResolvedAgyModelSelection,
    resumeSessionId: string | undefined,
  ): AsyncIterable<ByosStreamEvent> {
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const args = buildAgyAcpArgs({
      addDirs: request.agy?.addDirs,
      logFilePath: request.agy?.logFilePath,
      disableTelemetry: request.agy?.disableTelemetry,
    });
    const cwd = request.cwd ?? process.cwd();
    const { env } = scrubDriverEnvironment(request.sourceEnv ?? process.env);
    const controller =
      request.processGroupController ?? this.processGroupController;

    let sequence = 0;
    const nextSeq = () => {
      sequence += 1;
      return sequence;
    };

    type AcpPhase = 'init' | 'session' | 'prompt' | 'done';
    let phase: AcpPhase = 'init';
    let settled = false;
    let activeSessionId: string | null = resumeSessionId ?? null;
    let reportedModelId: string | null = null;
    let accumulatedText = '';
    let latestUsage: ByosUsageSummary = {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      totalTokens: null,
    };

    let terminateFn: ((reason: string) => Promise<void>) | null = null;
    const queue = new AsyncEventQueue<ByosStreamEvent>(async () => {
      if (!settled && terminateFn) {
        await terminateFn('consumer_closed');
      }
    });

    const failOnce = (err: ByosDriverError) => {
      if (settled) return;
      settled = true;
      queue.push({
        type: 'error',
        driverId: 'agy',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'acp',
        code: err.code,
        message: err.message,
        recoverable: false,
      });
      queue.fail(err);
    };

    let childRef: ReturnType<typeof spawnManagedSubprocess> | null = null;

    const sendRpc = (payload: Record<string, unknown>) => {
      if (!childRef?.child.stdin || childRef.child.stdin.destroyed) return;
      childRef.child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const proc = spawnManagedSubprocess({
      driverId: 'agy',
      runId: request.runId,
      binaryPath: this.binaryPath,
      args,
      cwd,
      env,
      sessionId: resumeSessionId,
      timeoutMs,
      abortSignal: request.abortSignal,
      sessionFence: request.sessionFence,
      processGroupController: controller,
      onBeforeTerminate: () => {
        if (activeSessionId) {
          sendRpc({
            jsonrpc: '2.0',
            method: 'session/cancel',
            params: { sessionId: activeSessionId },
          });
        }
      },
      onFatalInterrupt: (err) => {
        failOnce(err);
      },
    });
    childRef = proc;
    terminateFn = proc.terminate;

    this.activeAbortHandlers.set(request.runId, async (reason: string) => {
      const err = new ByosDriverError(
        'ERR_PROCESS_ABORTED',
        `agy ACP turn "${request.runId}" aborted (${reason})`,
        { driverId: 'agy', httpStatus: 409, details: { reason } },
      );
      failOnce(err);
      await proc.terminate(reason);
    });

    const framer = new NdjsonLineFramer({
      driverId: 'agy',
      maxLineBytes: this.maxLineBytes,
    });
    let stderrText = '';

    const handleAcpLine = (line: string) => {
      if (settled) return;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        throw new ByosDriverError(
          'ERR_PROTOCOL_MALFORMED_JSON',
          `Malformed JSON-RPC line from agy ACP: ${line.slice(0, 120)}`,
          { driverId: 'agy', httpStatus: 502, cause: err },
        );
      }

      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        throw new ByosDriverError(
          'ERR_PROTOCOL_UNKNOWN_EVENT',
          'Expected JSON-RPC object from agy ACP',
          { driverId: 'agy', httpStatus: 502 },
        );
      }

      const rpc = msg as Record<string, unknown>;
      if (rpc.jsonrpc !== '2.0') {
        throw new ByosDriverError(
          'ERR_PROTOCOL_VERSION_DRIFT',
          `Unexpected JSON-RPC envelope version "${String(rpc.jsonrpc)}" from agy ACP`,
          { driverId: 'agy', httpStatus: 502 },
        );
      }

      // Notification: session/update
      if (typeof rpc.method === 'string' && rpc.id === undefined) {
        if (rpc.method === 'session/update') {
          const params =
            rpc.params && typeof rpc.params === 'object'
              ? (rpc.params as Record<string, unknown>)
              : null;
          const update =
            params?.update && typeof params.update === 'object'
              ? (params.update as Record<string, unknown>)
              : params;
          if (!update) return;
          const updateType =
            typeof update.sessionUpdate === 'string'
              ? update.sessionUpdate
              : typeof update.type === 'string'
                ? update.type
                : '';

          if (updateType === 'agent_message_chunk') {
            const content =
              update.content && typeof update.content === 'object'
                ? (update.content as Record<string, unknown>)
                : null;
            const delta =
              typeof content?.text === 'string'
                ? content.text
                : typeof update.text === 'string'
                  ? update.text
                  : '';
            if (delta) {
              accumulatedText += delta;
              queue.push({
                type: 'text_delta',
                driverId: 'agy',
                runId: request.runId,
                sequence: nextSeq(),
                timestamp: new Date().toISOString(),
                sessionId: activeSessionId,
                protocol: 'acp',
                delta,
              });
            }
            return;
          }

          if (updateType === 'agent_thought_chunk') {
            const content =
              update.content && typeof update.content === 'object'
                ? (update.content as Record<string, unknown>)
                : null;
            const delta =
              typeof content?.text === 'string'
                ? content.text
                : typeof update.text === 'string'
                  ? update.text
                  : '';
            if (delta) {
              queue.push({
                type: 'reasoning_delta',
                driverId: 'agy',
                runId: request.runId,
                sequence: nextSeq(),
                timestamp: new Date().toISOString(),
                sessionId: activeSessionId,
                protocol: 'acp',
                delta,
              });
            }
            return;
          }

          if (updateType === 'tool_call') {
            queue.push({
              type: 'tool_call',
              driverId: 'agy',
              runId: request.runId,
              sequence: nextSeq(),
              timestamp: new Date().toISOString(),
              sessionId: activeSessionId,
              protocol: 'acp',
              callId:
                typeof update.toolCallId === 'string'
                  ? update.toolCallId
                  : `acp_call_${nextSeq()}`,
              toolName:
                typeof update.title === 'string'
                  ? update.title
                  : typeof update.toolName === 'string'
                    ? update.toolName
                    : 'unknown_tool',
              input: update.rawInput ?? update.input,
              status: 'started',
            });
            return;
          }

          if (updateType === 'tool_call_update') {
            queue.push({
              type: 'tool_result',
              driverId: 'agy',
              runId: request.runId,
              sequence: nextSeq(),
              timestamp: new Date().toISOString(),
              sessionId: activeSessionId,
              protocol: 'acp',
              callId:
                typeof update.toolCallId === 'string'
                  ? update.toolCallId
                  : `acp_call_${nextSeq()}`,
              toolName:
                typeof update.title === 'string' ? update.title : undefined,
              output: update.rawOutput ?? update.content,
              isError: update.status === 'failed' || Boolean(update.isError),
            });
            return;
          }

          throw new ByosDriverError(
            'ERR_PROTOCOL_UNKNOWN_EVENT',
            `Unrecognized agy ACP session/update type "${updateType}"`,
            { driverId: 'agy', httpStatus: 502, details: { updateType } },
          );
        }
        return;
      }

      // JSON-RPC error response
      if (rpc.error && typeof rpc.error === 'object') {
        const errObj = rpc.error as Record<string, unknown>;
        throw new ByosDriverError(
          'ERR_PROCESS_NON_ZERO_EXIT',
          typeof errObj.message === 'string'
            ? `agy ACP RPC error: ${errObj.message}`
            : 'agy ACP returned JSON-RPC error',
          {
            driverId: 'agy',
            httpStatus: 502,
            details: { rpcId: rpc.id, rpcCode: errObj.code },
          },
        );
      }

      const result =
        rpc.result && typeof rpc.result === 'object'
          ? (rpc.result as Record<string, unknown>)
          : null;

      if (phase === 'init' && rpc.id === 1) {
        const pv = result?.protocolVersion;
        const expectedPv =
          this.versionSpec.acpProtocolVersion ?? SUPPORTED_ACP_PROTOCOL_VERSION;
        if (typeof pv !== 'number' || pv !== expectedPv) {
          throw new ByosDriverError(
            'ERR_PROTOCOL_VERSION_DRIFT',
            `agy ACP protocolVersion drift: expected ${expectedPv}, got ${String(pv)}`,
            {
              driverId: 'agy',
              httpStatus: 502,
              details: { expectedProtocolVersion: expectedPv, actualProtocolVersion: pv },
            },
          );
        }
        phase = 'session';
        if (resumeSessionId) {
          sendRpc({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/load',
            params: {
              sessionId: resumeSessionId,
              cwd,
              model: resolved.modelId,
              effort: resolved.effort,
            },
          });
        } else {
          sendRpc({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/new',
            params: {
              cwd,
              model: resolved.modelId,
              effort: resolved.effort,
            },
          });
        }
        return;
      }

      if (phase === 'session' && rpc.id === 2) {
        const sessionId =
          typeof result?.sessionId === 'string'
            ? result.sessionId
            : resumeSessionId ?? null;
        if (!sessionId) {
          throw new ByosDriverError(
            'ERR_PROTOCOL_UNKNOWN_EVENT',
            'agy ACP session/new response missing sessionId',
            { driverId: 'agy', httpStatus: 502 },
          );
        }
        activeSessionId = sessionId;
        if (typeof result?.model === 'string') {
          reportedModelId = result.model;
        }
        queue.push({
          type: 'session_started',
          driverId: 'agy',
          runId: request.runId,
          sequence: nextSeq(),
          timestamp: new Date().toISOString(),
          sessionId: activeSessionId,
          protocol: 'acp',
          modelId: resolved.modelId,
          reportedModelId,
          bucket: resolved.bucket,
          executionMode: 'byos_internal_self_use',
          internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        });
        if (resolved.bucket === '3p') {
          queue.push({
            type: 'notice',
            driverId: 'agy',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'acp',
            code: 'AGY_3P_BUCKET_SERIAL_CONSTRAINT',
            message: `Model "${resolved.modelId}" targets bucket="3p"; upper-layer serial lock constraint applies`,
            severity: 'warning',
            metadata: {
              bucket: '3p',
              requiresSerialBucketLock: true,
            },
          });
        }
        phase = 'prompt';
        sendRpc({
          jsonrpc: '2.0',
          id: 3,
          method: 'session/prompt',
          params: {
            sessionId: activeSessionId,
            prompt: [{ type: 'text', text: request.prompt }],
            model: resolved.modelId,
            effort: resolved.effort,
          },
        });
        return;
      }

      if (phase === 'prompt' && rpc.id === 3) {
        phase = 'done';
        const usage = readUsageObject(result?.usage);
        if (usage) {
          latestUsage = usage;
          queue.push({
            type: 'usage',
            driverId: 'agy',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'acp',
            usage,
          });
        }
        if (typeof result?.model === 'string') {
          reportedModelId = result.model;
        }
        const finalText =
          typeof result?.text === 'string' && result.text.length > 0
            ? result.text
            : accumulatedText;
        settled = true;
        proc.cleanup();
        this.activeAbortHandlers.delete(request.runId);
        queue.push({
          type: 'turn_completed',
          driverId: 'agy',
          runId: request.runId,
          sequence: nextSeq(),
          timestamp: new Date().toISOString(),
          sessionId: activeSessionId,
          protocol: 'acp',
          finalText,
          exitCode: 0,
          durationMs: Date.now() - proc.startedAtMs,
          modelId: resolved.modelId,
          reportedModelId,
          usage: latestUsage,
          bucket: resolved.bucket,
          executionMode: 'byos_internal_self_use',
          internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        });
        queue.end();
        try {
          proc.child.stdin?.end();
        } catch {
          // ignore
        }
        const postExitTimer = setTimeout(() => {
          void proc.terminate('acp_post_complete_cleanup');
        }, 120);
        postExitTimer.unref();
        return;
      }

      if (phase === 'done') {
        throw new ByosDriverError(
          'ERR_PROTOCOL_CONTRADICTORY_TERMINAL',
          'agy ACP emitted an unexpected message after turn completion',
          { driverId: 'agy', httpStatus: 502 },
        );
      }

      throw new ByosDriverError(
        'ERR_PROTOCOL_UNKNOWN_EVENT',
        `Unexpected agy ACP JSON-RPC response id=${String(rpc.id)} during phase="${phase}"`,
        { driverId: 'agy', httpStatus: 502 },
      );
    };

    proc.child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      try {
        assertSessionFenceActive('agy', request.sessionFence);
        for (const line of framer.push(chunk)) {
          handleAcpLine(line);
          if (settled) break;
        }
      } catch (err) {
        const mapped =
          err instanceof ByosDriverError
            ? err
            : new ByosDriverError(
                'ERR_PROTOCOL_MALFORMED_JSON',
                err instanceof Error ? err.message : String(err),
                { driverId: 'agy', httpStatus: 502, cause: err },
              );
        failOnce(mapped);
        void proc.terminate('acp_protocol_error');
      }
    });

    proc.child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 32 * 1024) {
        stderrText += chunk.toString('utf8');
      }
    });

    proc.child.once('error', (err) => {
      proc.cleanup();
      this.activeAbortHandlers.delete(request.runId);
      failOnce(
        new ByosDriverError(
          'ERR_PROCESS_SPAWN_FAILED',
          `agy ACP subprocess error: ${err.message}`,
          { driverId: 'agy', httpStatus: 503, cause: err },
        ),
      );
    });

    proc.child.once('close', (code) => {
      proc.cleanup();
      this.activeAbortHandlers.delete(request.runId);
      if (settled) return;

      try {
        for (const line of framer.flush()) {
          handleAcpLine(line);
          if (settled) return;
        }
      } catch (err) {
        const mapped =
          err instanceof ByosDriverError
            ? err
            : new ByosDriverError(
                'ERR_PROTOCOL_MALFORMED_JSON',
                err instanceof Error ? err.message : String(err),
                { driverId: 'agy', httpStatus: 502, cause: err },
              );
        failOnce(mapped);
        return;
      }

      const exitCode = code ?? -1;
      if (exitCode !== 0) {
        failOnce(
          new ByosDriverError(
            'ERR_PROCESS_NON_ZERO_EXIT',
            `agy ACP exited with code ${exitCode}${stderrText.trim() ? `: ${stderrText.trim().slice(0, 200)}` : ''}`,
            { driverId: 'agy', httpStatus: 502, details: { exitCode } },
          ),
        );
        return;
      }

      failOnce(
        new ByosDriverError(
          'ERR_PROTOCOL_INCOMPLETE_STREAM',
          `agy ACP process closed before completing phase "${phase}"`,
          { driverId: 'agy', httpStatus: 502, details: { phase } },
        ),
      );
    });

    if (proc.child.stdin) {
      proc.child.stdin.on('error', () => {
        // Handled cleanly via close/error lifecycle
      });
      sendRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion:
            this.versionSpec.acpProtocolVersion ?? SUPPORTED_ACP_PROTOCOL_VERSION,
          clientInfo: {
            name: 'opcorbit-plane1-byos-drivers',
            version: '0.1.0',
          },
        },
      });
    }

    return queue;
  }
}
