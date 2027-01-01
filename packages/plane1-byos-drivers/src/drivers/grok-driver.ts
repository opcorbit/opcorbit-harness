import { ByosDriverError, assertValidReasoningEffort, redactDriverDiagnostic } from '../errors';
import { NdjsonLineFramer } from '../ndjson-framer';
import {
  ActiveAbortHandlers,
  AsyncEventQueue,
  DefaultProcessGroupController,
  assertNoNulBytes,
  assertSessionFenceActive,
  probeBinaryVersion,
  scrubDriverEnvironment,
  spawnManagedSubprocess,
  validatedAbortSignal,
} from '../process-runner';
import {
  DEFAULT_CLI_VERSION_SPECS,
  parseCliVersionOutput,
  satisfiesVersionRange,
} from '../semver-pin';
import {
  INTERNAL_SELF_USE_NOTICE,
  type AbortTurnResult,
  type ByosDriver,
  type ByosResumeTurnRequest,
  type ByosStreamEvent,
  type ByosTurnRequest,
  type ByosUsageSummary,
  type CliVersionSpec,
  type DriverCapabilities,
  type DriverHealthCheckResult,
  type GrokModelRejectionRecord,
  type ProbeCapabilitiesOptions,
  type ProcessGroupController,
  type ReasoningEffort,
} from '../types';

export const GROK_DEFAULT_MODEL = 'grok-4.7' as const;

/**
 * Default hard whitelist: ONLY `grok-4.7` is permitted out-of-the-box.
 */
export const GROK_DEFAULT_ALLOWED_MODELS = Object.freeze(['grok-4.7'] as const);

/**
 * Code-level ceiling of xAI native models that an operator may ever opt into.
 * Third-party vendor models (`claude-*`, `gpt-*`, `gemini-*`, `composer-*`, `default`, etc.)
 * can NEVER be placed into this constant table or accepted at runtime.
 */
export const GROK_XAI_NATIVE_MODEL_CATALOG = Object.freeze([
  'grok-4.7',
  'grok-4.6',
  'grok-4.5',
] as const);

const XAI_NATIVE_CATALOG_SET = new Set<string>(GROK_XAI_NATIVE_MODEL_CATALOG);

const THIRD_PARTY_VENDOR_PATTERN =
  /^(?:claude|gpt|gemini|o1|o3|o4|composer|muse|anthropic|openai|google|bedrock|azure|deepseek|qwen|llama)/i;

const GROK_SESSION_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,127}$/;

const FORBIDDEN_EXTRA_FLAGS = [
  '--model',
  '-m',
  '--bedrock',
  '--agent',
  '--agents',
  '--output-format',
  '--resume',
  '-r',
  '--cwd',
  '--sandbox',
  '--permission-mode',
  '--always-approve',
  '--auto-approve',
  '--yes',
  '-y',
  '--allow',
  '--allowed-tools',
  '--allowedtools',
  '--dangerously-skip-permissions',
] as const;

function isForbiddenExtraArg(rawArg: string): boolean {
  const arg = rawArg.trim();
  if (!arg) return false;
  const lower = arg.split(/[=\s]/, 1)[0]!.toLowerCase().replaceAll('_', '-');
  // Route, authentication and configuration overrides must not undo env scrubbing.
  if (lower.startsWith('--')) {
    const override = /-(?:key|api-?key|(?:auth|access|refresh)?token|password|passwd|secret|credentials?|auth|provider|backend|base-?url|api-?base|endpoint|url|host|proxy|config|env|headers?)(?:-|$)/;
    return FORBIDDEN_EXTRA_FLAGS.some(flag => flag === lower) || override.test(lower);
  }

  // Include attached and clustered short forms such as -mMODEL, -py and -Hvalue.
  return /^-[A-Za-z0-9]*[mryhkc]/i.test(arg);
}

export function validateGrokAllowlistConfiguration(
  allowedModels: readonly string[],
): readonly string[] {
  if (!Array.isArray(allowedModels) || allowedModels.length === 0) {
    throw new ByosDriverError(
      'ERR_GROK_ALLOWLIST_VIOLATION',
      'Grok driver allowedModels must be a non-empty subset of xAI native models',
      { driverId: 'grok', httpStatus: 403 },
    );
  }

  const normalized: string[] = [];
  for (const raw of allowedModels) {
    const model = raw.trim();
    if (!XAI_NATIVE_CATALOG_SET.has(model)) {
      throw new ByosDriverError(
        'ERR_GROK_ALLOWLIST_VIOLATION',
        `Refusing to register non-xAI or unauthorized model "${model}" in Grok hard whitelist (xAI ceiling: ${GROK_XAI_NATIVE_MODEL_CATALOG.join(', ')})`,
        {
          driverId: 'grok',
          httpStatus: 403,
          details: {
            rejectedModel: redactDriverDiagnostic(model),
            xaiNativeCatalog: [...GROK_XAI_NATIVE_MODEL_CATALOG],
          },
        },
      );
    }
    if (!normalized.includes(model)) {
      normalized.push(model);
    }
  }

  return Object.freeze(normalized);
}

export function assertGrokModelAndArgsAllowed(params: {
  readonly requestedModel?: string;
  readonly allowedModels: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly runId: string;
  readonly sessionId?: string;
  readonly onRejected?: (record: GrokModelRejectionRecord) => void;
}): { readonly model: string; readonly validatedExtraArgs: readonly string[] } {
  const effectiveModel =
    params.requestedModel === undefined
      ? GROK_DEFAULT_MODEL
      : params.requestedModel.trim();

  assertNoNulBytes(effectiveModel, 'grok model', 'grok');

  const activeSet = new Set(params.allowedModels);
  if (!effectiveModel || !activeSet.has(effectiveModel)) {
    const isThirdParty = THIRD_PARTY_VENDOR_PATTERN.test(effectiveModel);
    const requestedModel = redactDriverDiagnostic(effectiveModel || '<empty>');
    const record: GrokModelRejectionRecord = {
      event: 'grok_model_rejected',
      code: 'ERR_GROK_MODEL_FORBIDDEN',
      rejectionKind: isThirdParty
        ? 'third_party_model_blocked'
        : 'model_not_in_whitelist',
      requestedModel,
      allowedModels: [...params.allowedModels],
      runId: params.runId,
      sessionId: params.sessionId,
      timestamp: new Date().toISOString(),
      reason: redactDriverDiagnostic(isThirdParty
        ? `Third-party paid model "${requestedModel}" is hard-blocked on grok CLI to prevent external billing`
        : `Model "${requestedModel}" is not in Grok xAI whitelist [${params.allowedModels.join(', ')}]`),
    };
    params.onRejected?.(record);
    throw new ByosDriverError('ERR_GROK_MODEL_FORBIDDEN', record.reason, {
      driverId: 'grok',
      httpStatus: 403,
      details: { rejectionRecord: record },
    });
  }

  const validatedExtraArgs: string[] = [];
  if (params.extraArgs) {
    for (const rawArg of params.extraArgs) {
      assertNoNulBytes(rawArg, 'grok extraArg', 'grok');
      if (isForbiddenExtraArg(rawArg)) {
        // Never echo attached header values, URLs, config blobs or short-option payloads.
        const flag = rawArg.trim().match(/^--[\w-]+|^-[a-z]/i)?.[0] ?? '';
        const rejectedArg = redactDriverDiagnostic(/^--model=/i.test(rawArg)
          ? rawArg
          : flag === rawArg ? flag : `${flag}=[REDACTED]`);
        const record: GrokModelRejectionRecord = {
          event: 'grok_model_rejected',
          code: 'ERR_GROK_MODEL_FORBIDDEN',
          rejectionKind: 'extra_args_model_injection',
          requestedModel: redactDriverDiagnostic(effectiveModel),
          rejectedArg,
          allowedModels: [...params.allowedModels],
          runId: params.runId,
          sessionId: params.sessionId,
          timestamp: new Date().toISOString(),
          reason: redactDriverDiagnostic(`Forbidden extraArgs flag "${rejectedArg}" blocked before spawn (prevents --model/-m or channel override bypass)`),
        };
        params.onRejected?.(record);
        throw new ByosDriverError('ERR_GROK_MODEL_FORBIDDEN', record.reason, {
          driverId: 'grok',
          httpStatus: 403,
          details: { rejectionRecord: record },
        });
      }
      validatedExtraArgs.push(rawArg);
    }
  }

  return { model: effectiveModel, validatedExtraArgs };
}

export function buildGrokExecArgs(params: {
  readonly model: string;
  readonly sessionId?: string;
  readonly effort?: ReasoningEffort;
  readonly cwd?: string;
  readonly includePartialMessages?: boolean;
  readonly disableSubagents?: boolean;
  readonly sandboxProfile?: string;
  readonly extraArgs?: readonly string[];
}): string[] {
  const args: string[] = ['-p', '--output-format', 'stream-json'];

  if (params.sessionId !== undefined) {
    assertNoNulBytes(params.sessionId, 'grok sessionId', 'grok');
    const trimmedSession = params.sessionId.trim();
    if (!GROK_SESSION_ID_REGEX.test(trimmedSession)) {
      throw new ByosDriverError(
        'ERR_GROK_SESSION_ID_INVALID',
        `Invalid grok resume sessionId "${trimmedSession}"`,
        { driverId: 'grok', httpStatus: 422 },
      );
    }
    args.push('-r', trimmedSession);
  }

  args.push('--model', params.model);

  if (params.effort !== undefined) {
    const validEffort = assertValidReasoningEffort(params.effort, 'grok');
    args.push('--reasoning-effort', validEffort);
  }
  if (params.cwd) {
    assertNoNulBytes(params.cwd, 'grok cwd', 'grok');
    args.push('--cwd', params.cwd);
  }
  if (params.includePartialMessages !== false) {
    args.push('--include-partial-messages');
  }
  if (params.disableSubagents !== false) {
    args.push('--no-subagents');
  }
  if (params.sandboxProfile) {
    assertNoNulBytes(params.sandboxProfile, 'grok sandboxProfile', 'grok');
    const normalizedSandbox = params.sandboxProfile.trim().toLowerCase();
    if (
      !normalizedSandbox ||
      normalizedSandbox === 'disabled' ||
      normalizedSandbox === 'none' ||
      normalizedSandbox === 'off' ||
      normalizedSandbox === 'false'
    ) {
      throw new ByosDriverError(
        'ERR_CHANNEL_POLICY_DENIED',
        `Disabling grok sandbox ("${params.sandboxProfile}") is strictly forbidden`,
        { driverId: 'grok', httpStatus: 403 },
      );
    }
    args.push('--sandbox', params.sandboxProfile.trim());
  } else {
    args.push('--sandbox', 'enabled');
  }

  // Always explicitly pin non-auto-approve permission mode so user global always-approve is never inherited
  args.push('--permission-mode', 'default');

  if (params.extraArgs && params.extraArgs.length > 0) {
    args.push(...params.extraArgs);
  }

  return args;
}

export interface GrokDriverOptions {
  readonly binaryPath?: string;
  readonly allowedModels?: readonly string[];
  readonly defaultTimeoutMs?: number;
  readonly maxLineBytes?: number;
  readonly versionSpec?: CliVersionSpec;
  readonly processGroupController?: ProcessGroupController;
  readonly onModelRejected?: (record: GrokModelRejectionRecord) => void;
  readonly maxRejectionLogs?: number;
}

interface ParsedGrokFrame {
  readonly kind:
    | 'system_init'
    | 'user_echo'
    | 'thinking_completed'
    | 'retry'
    | 'text_delta'
    | 'reasoning_delta'
    | 'assistant_message'
    | 'tool_call'
    | 'tool_result'
    | 'result'
    | 'error';
  readonly sessionId?: string;
  readonly reportedModelId?: string;
  readonly reportedModelCandidates?: readonly string[];
  readonly isPartialAssistant?: boolean;
  readonly delta?: string;
  readonly finalText?: string;
  readonly callId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly isError?: boolean;
  readonly usage?: ByosUsageSummary;
  readonly errorMessage?: string;
}

function readNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readFirstDefinedNonNegInt(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return readNonNegInt(obj[key]);
  }
  return null;
}

function collectModelCandidates(root: Record<string, unknown>): readonly string[] {
  const envelopes = [root];
  const candidates = new Set<string>();
  // Only follow protocol envelopes. Tool arguments and output are application data.
  for (const envelope of envelopes) {
    for (const field of ['model', 'modelId', 'model_id', 'reportedModel']) {
      const model = envelope[field];
      if (typeof model === 'string' && model.trim()) candidates.add(model.trim());
    }
    for (const key of ['message', 'tool_call', 'event', 'delta', 'payload', 'data', 'error', 'content', 'content_block']) {
      const child = envelope[key];
      if ((key === 'content' || key === 'content_block') && Array.isArray(child)) {
        for (const block of child) {
          if (block && typeof block === 'object' && !Array.isArray(block)) envelopes.push(block);
        }
      } else if (child && typeof child === 'object' && !Array.isArray(child)) {
        envelopes.push(child as Record<string, unknown>);
      }
    }
  }
  return [...candidates];
}

function readGrokUsage(raw: unknown): ByosUsageSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const inputTokens = readFirstDefinedNonNegInt(obj, ['inputTokens', 'input_tokens', 'prompt_tokens']);
  const outputTokens = readFirstDefinedNonNegInt(obj, ['outputTokens', 'output_tokens', 'completion_tokens']);
  const cachedInputTokens = readFirstDefinedNonNegInt(obj, [
    'cacheReadTokens', 'cachedInputTokens', 'cache_read_input_tokens', 'cached_input_tokens', 'cache_read_tokens',
  ]);
  if (inputTokens === null && outputTokens === null) return undefined;
  const totalTokens =
    inputTokens !== null && outputTokens !== null
      ? inputTokens + outputTokens
      : readFirstDefinedNonNegInt(obj, ['totalTokens', 'total_tokens']);
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens };
}

export function parseGrokStreamJsonFrame(line: string): ParsedGrokFrame {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new ByosDriverError(
      'ERR_PROTOCOL_MALFORMED_JSON',
      'Malformed NDJSON line from grok stream-json',
      { driverId: 'grok', httpStatus: 502 },
    );
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_UNKNOWN_EVENT',
      'Expected JSON object frame from grok stream-json',
      { driverId: 'grok', httpStatus: 502 },
    );
  }

  const obj = raw as Record<string, unknown>;
  const protocolVersion = obj.protocol_version ?? obj.schema_version;
  if (typeof protocolVersion === 'number' && protocolVersion > 1) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_VERSION_DRIFT',
      `Unsupported grok stream-json protocol_version=${protocolVersion} (expected <= 1)`,
      {
        driverId: 'grok',
        httpStatus: 502,
        details: { protocolVersion },
      },
    );
  }

  const type = typeof obj.type === 'string' ? obj.type : '';
  if (!type) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_UNKNOWN_EVENT',
      'Missing "type" field in grok stream-json frame',
      { driverId: 'grok', httpStatus: 502 },
    );
  }

  const sessionId =
    typeof obj.session_id === 'string'
      ? obj.session_id
      : typeof obj.sessionId === 'string'
        ? obj.sessionId
        : undefined;

  const modelCandidates = collectModelCandidates(obj);
  const frameMetadata = {
    sessionId,
    reportedModelId: modelCandidates[0],
    reportedModelCandidates: modelCandidates.length ? modelCandidates : undefined,
  };

  if (type === 'system') {
    return {
      kind: 'system_init',
      ...frameMetadata,
    };
  }

  if (type === 'user') {
    if (obj.message !== undefined) {
      if (!obj.message || typeof obj.message !== 'object' || Array.isArray(obj.message)) {
        throw new ByosDriverError('ERR_PROTOCOL_UNKNOWN_EVENT', 'Invalid "message" payload in grok stream-json user frame', { driverId: 'grok', httpStatus: 502 });
      }
      const message = obj.message as Record<string, unknown>;
      if (message.role !== undefined && message.role !== 'user') {
        throw new ByosDriverError('ERR_PROTOCOL_UNKNOWN_EVENT', `Unexpected message.role "${String(message.role)}" in grok stream-json user frame`, { driverId: 'grok', httpStatus: 502 });
      }
    }
    return { kind: 'user_echo', ...frameMetadata };
  }

  if (type === 'thinking') {
    const subtype = typeof obj.subtype === 'string' ? obj.subtype : '';
    if (subtype === 'delta') {
      const delta = typeof obj.text === 'string' ? obj.text : typeof obj.delta === 'string' ? obj.delta : '';
      return { kind: 'reasoning_delta', ...frameMetadata, delta };
    }
    if (subtype === 'completed') {
      return { kind: 'thinking_completed', ...frameMetadata };
    }
    throw new ByosDriverError('ERR_PROTOCOL_UNKNOWN_EVENT', `Unsupported grok stream-json thinking subtype "${subtype}"`, { driverId: 'grok', httpStatus: 502, details: { type, subtype } });
  }

  if (type === 'retry') {
    return { kind: 'retry', ...frameMetadata };
  }

  if (type === 'text_delta') {
    return {
      kind: 'text_delta',
      ...frameMetadata,
      delta: typeof obj.delta === 'string' ? obj.delta : '',
    };
  }

  if (type === 'thinking_delta' || type === 'reasoning_delta') {
    return {
      kind: 'reasoning_delta',
      ...frameMetadata,
      delta: typeof obj.delta === 'string' ? obj.delta : '',
    };
  }

  if (type === 'stream_event') {
    const inner =
      obj.event && typeof obj.event === 'object'
        ? (obj.event as Record<string, unknown>)
        : null;
    const deltaObj =
      inner?.delta && typeof inner.delta === 'object'
        ? (inner.delta as Record<string, unknown>)
        : null;
    const deltaType = typeof deltaObj?.type === 'string' ? deltaObj.type : '';
    if (deltaType === 'text_delta' && typeof deltaObj?.text === 'string') {
      return {
        kind: 'text_delta',
        ...frameMetadata,
        delta: deltaObj.text,
      };
    }
    if (
      (deltaType === 'thinking_delta' || deltaType === 'reasoning_delta') &&
      typeof deltaObj?.thinking === 'string'
    ) {
      return {
        kind: 'reasoning_delta',
        ...frameMetadata,
        delta: deltaObj.thinking,
      };
    }
    return {
      kind: 'text_delta',
      ...frameMetadata,
      delta: '',
    };
  }

  if (type === 'assistant') {
    const message =
      obj.message &&
      typeof obj.message === 'object' &&
      !Array.isArray(obj.message)
        ? (obj.message as Record<string, unknown>)
        : null;
    let text = '';
    if (Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (
          block &&
          typeof block === 'object' &&
          (block as Record<string, unknown>).type === 'text' &&
          typeof (block as Record<string, unknown>).text === 'string'
        ) {
          text += String((block as Record<string, unknown>).text);
        }
      }
    } else if (typeof obj.text === 'string') {
      text = obj.text;
    }
    const isPartialAssistant =
      typeof obj.timestamp_ms === 'number' && obj.model_call_id === undefined;
    return {
      kind: 'assistant_message',
      ...frameMetadata,
      finalText: text,
      isPartialAssistant,
    };
  }

  if (type === 'tool_call') {
    const subtype = typeof obj.subtype === 'string' ? obj.subtype : 'started';
    const callId =
      typeof obj.call_id === 'string'
        ? obj.call_id
        : typeof obj.id === 'string'
          ? obj.id
          : `grok_call_${Date.now()}`;
    const toolObj =
      obj.tool_call && typeof obj.tool_call === 'object'
        ? (obj.tool_call as Record<string, unknown>)
        : obj;
    const toolName =
      typeof toolObj.name === 'string'
        ? toolObj.name
        : typeof obj.tool_name === 'string'
          ? obj.tool_name
          : 'grok_tool';
    if (subtype === 'completed') {
      return {
        kind: 'tool_result',
        ...frameMetadata,
        callId,
        toolName,
        output: toolObj.result ?? toolObj.output,
        isError: Boolean(toolObj.is_error ?? obj.is_error),
      };
    }
    return {
      kind: 'tool_call',
      ...frameMetadata,
      callId,
      toolName,
      input: toolObj.arguments ?? toolObj.input,
    };
  }

  if (type === 'tool_result') {
    return {
      kind: 'tool_result',
      ...frameMetadata,
      callId:
        typeof obj.call_id === 'string'
          ? obj.call_id
          : `grok_call_${Date.now()}`,
      toolName:
        typeof obj.tool_name === 'string' ? obj.tool_name : undefined,
      output: obj.output ?? obj.result,
      isError: Boolean(obj.is_error),
    };
  }

  if (type === 'result') {
    const isError =
      obj.is_error === true ||
      (typeof obj.subtype === 'string' &&
        obj.subtype.toLowerCase() === 'error');
    if (isError) {
      return {
        kind: 'error',
        ...frameMetadata,
        errorMessage:
          typeof obj.error === 'string'
            ? obj.error
            : typeof obj.result === 'string'
              ? obj.result
              : 'grok stream-json returned terminal error result',
      };
    }
    return {
      kind: 'result',
      ...frameMetadata,
      finalText: typeof obj.result === 'string' ? obj.result : undefined,
      usage: readGrokUsage(obj.usage),
    };
  }

  if (type === 'error') {
    const errObj =
      obj.error && typeof obj.error === 'object'
        ? (obj.error as Record<string, unknown>)
        : null;
    return {
      kind: 'error',
      ...frameMetadata,
      errorMessage:
        typeof errObj?.message === 'string'
          ? errObj.message
          : typeof obj.message === 'string'
            ? obj.message
            : 'grok stream-json emitted error event',
    };
  }

  throw new ByosDriverError(
    'ERR_PROTOCOL_UNKNOWN_EVENT',
    `Unsupported grok stream-json event type "${type}"`,
    { driverId: 'grok', httpStatus: 502, details: { type } },
  );
}

/**
 * R1-03: Grok Strict Whitelist BYOS Driver.
 *
 * Code-level anti-cash-billing lock:
 * - Default allowlist permits ONLY `grok-4.7`.
 * - Any third-party model (`claude-*`, `gpt-*`, `gemini-*`, unknown ID) or
 *   `extraArgs` `--model`/`-m` override attempt is blocked BEFORE spawn with
 *   `ERR_GROK_MODEL_FORBIDDEN` and recorded in structured rejection logs.
 */
export class GrokByosDriver implements ByosDriver {
  readonly driverId = 'grok' as const;
  readonly versionSpec: CliVersionSpec;
  readonly allowedModels: readonly string[];

  private readonly binaryPath: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxLineBytes?: number;
  private readonly processGroupController: ProcessGroupController;
  private readonly onModelRejected?: (record: GrokModelRejectionRecord) => void;
  private readonly maxRejectionLogs: number;
  private readonly rejectionLogs: GrokModelRejectionRecord[] = [];
  private readonly activeAbortHandlers = new ActiveAbortHandlers();

  constructor(options?: GrokDriverOptions) {
    this.binaryPath = options?.binaryPath ?? 'grok';
    this.allowedModels = validateGrokAllowlistConfiguration(
      options?.allowedModels ?? GROK_DEFAULT_ALLOWED_MODELS,
    );
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 120_000;
    this.maxLineBytes = options?.maxLineBytes;
    this.versionSpec = options?.versionSpec ?? DEFAULT_CLI_VERSION_SPECS.grok;
    this.processGroupController =
      options?.processGroupController ?? new DefaultProcessGroupController();
    this.onModelRejected = options?.onModelRejected;
    this.maxRejectionLogs = options?.maxRejectionLogs ?? 200;
  }

  getRejectionLogs(): readonly GrokModelRejectionRecord[] {
    return [...this.rejectionLogs];
  }

  private recordRejection(record: GrokModelRejectionRecord): void {
    this.rejectionLogs.push(record);
    if (this.rejectionLogs.length > this.maxRejectionLogs) {
      this.rejectionLogs.shift();
    }
    this.onModelRejected?.(record);
  }

  async probeCapabilities(
    options?: ProbeCapabilitiesOptions,
  ): Promise<DriverCapabilities> {
    const probedAt = new Date().toISOString();
    const probe = await probeBinaryVersion({
      driverId: 'grok',
      binaryPath: this.binaryPath,
      args: ['--version'],
      timeoutMs: options?.timeoutMs ?? 5_000,
      sourceEnv: options?.sourceEnv,
      abortSignal: validatedAbortSignal(options?.abortSignal, 'grok'),
    });

    const versionRaw = probe.available
      ? (probe.stdout.trim() || probe.stderr.trim() || null)
      : null;
    const parsedVersion = versionRaw
      ? parseCliVersionOutput('grok', versionRaw)
      : null;
    const versionSupported = parsedVersion
      ? satisfiesVersionRange(parsedVersion, this.versionSpec.supportedVersionRange)
      : false;

    return {
      driverId: 'grok',
      binaryPath: this.binaryPath,
      available: probe.available,
      versionRaw,
      parsedVersion,
      versionSupported,
      supportedVersionRange: this.versionSpec.supportedVersionRange,
      pinnedBaseline: this.versionSpec.pinnedBaseline,
      protocols: this.versionSpec.supportedProtocols,
      supportsResume: true,
      supportedModels: [...this.allowedModels],
      errorCode: !probe.available
        ? 'ERR_CLI_BINARY_UNAVAILABLE'
        : !versionSupported
          ? 'ERR_CLI_VERSION_UNSUPPORTED'
          : null,
      errorMessage: !probe.available
        ? probe.errorMessage ?? 'grok CLI binary unavailable'
        : !versionSupported
          ? `grok version "${versionRaw ?? 'unknown'}" outside pinned range ${this.versionSpec.supportedVersionRange}`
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
      driverId: 'grok',
      healthy,
      circuitState: 'closed',
      versionSupported: cap.versionSupported,
      versionRaw: cap.versionRaw,
      activeRunCount: this.activeAbortHandlers.size,
      errorCode: cap.errorCode ?? null,
      message: healthy
        ? `grok CLI ${cap.versionRaw} ready (whitelist: ${this.allowedModels.join(', ')})`
        : cap.errorMessage ?? 'grok CLI unhealthy',
      checkedAt: cap.probedAt,
    };
  }

  async abortTurn(
    runId: string,
    reason = 'caller_requested_abort',
  ): Promise<AbortTurnResult> {
    if (!await this.activeAbortHandlers.abort(runId, reason)) {
      return {
        driverId: 'grok',
        runId,
        aborted: false,
        reason: 'run_not_active',
        abortedAt: new Date().toISOString(),
      };
    }
    return {
      driverId: 'grok',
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

  validateTurnOptions(request: ByosTurnRequest, resumeSessionId?: string) {
    // R1-03 Code-Level Hard Whitelist Check BEFORE spawn!
    return assertGrokModelAndArgsAllowed({
      requestedModel: request.model,
      allowedModels: this.allowedModels,
      extraArgs: request.grok?.extraArgs,
      runId: request.runId,
      sessionId: resumeSessionId,
      onRejected: (rec) => this.recordRejection(rec),
    });
  }

  private async *executeTurnInternal(
    request: ByosTurnRequest,
    resumeSessionId: string | undefined,
  ): AsyncGenerator<ByosStreamEvent> {
    assertNoNulBytes(request.prompt, 'grok prompt', 'grok');
    assertSessionFenceActive('grok', request.sessionFence);

    const { model, validatedExtraArgs } = this.validateTurnOptions(request, resumeSessionId);

    const cwd = request.cwd ?? process.cwd();
    const args = buildGrokExecArgs({
      model,
      sessionId: resumeSessionId,
      effort: request.grok?.effort,
      cwd,
      includePartialMessages: request.grok?.includePartialMessages,
      disableSubagents: request.grok?.disableSubagents,
      sandboxProfile: request.grok?.sandboxProfile,
      extraArgs: validatedExtraArgs,
    });

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const { env } = scrubDriverEnvironment(request.sourceEnv ?? process.env);
    const controller =
      request.processGroupController ?? this.processGroupController;

    let sequence = 0;
    const nextSeq = () => {
      sequence += 1;
      return sequence;
    };

    let settled = false;
    let terminalReceived = false;
    let sessionStartedEmitted = false;
    let activeSessionId: string | null = resumeSessionId ?? null;
    let reportedModelId: string | null = null;
    let streamedText = '';
    let segmentStreamedText = '';
    let pendingDuplicateWholeEcho: string | null = null;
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
      queue.push({
        type: 'error',
        driverId: 'grok',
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
      driverId: 'grok',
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

    const unregister = this.activeAbortHandlers.register(request.runId, async (reason: string) => {
      const err = new ByosDriverError(
        'ERR_PROCESS_ABORTED',
        `grok turn "${request.runId}" aborted (${reason})`,
        { driverId: 'grok', httpStatus: 409, details: { reason } },
      );
      failOnce(err);
      await proc.terminate(reason);
    });

    const verifyUpstreamReportedModel = (candidate: string | undefined) => {
      if (!candidate) return;
      const trimmed = candidate.trim();
      if (!this.allowedModels.includes(trimmed)) {
        const record: GrokModelRejectionRecord = {
          event: 'grok_model_rejected',
          code: 'ERR_GROK_MODEL_FORBIDDEN',
          rejectionKind: 'upstream_reported_forbidden_model',
          requestedModel: redactDriverDiagnostic(trimmed),
          allowedModels: [...this.allowedModels],
          runId: request.runId,
          sessionId: activeSessionId ?? undefined,
          timestamp: new Date().toISOString(),
          reason: redactDriverDiagnostic(`Upstream grok CLI reported unauthorized model "${trimmed}" outside whitelist [${this.allowedModels.join(', ')}]`),
        };
        this.recordRejection(record);
        const err = new ByosDriverError('ERR_GROK_MODEL_FORBIDDEN', record.reason, {
          driverId: 'grok',
          httpStatus: 403,
          details: { rejectionRecord: record },
        });
        failOnce(err);
        void proc.terminate('upstream_forbidden_model');
      }
    };

    const emitSessionStartedIfNeeded = () => {
      if (sessionStartedEmitted) return;
      sessionStartedEmitted = true;
      queue.push({
        type: 'session_started',
        driverId: 'grok',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'stream-json',
        modelId: model,
        reportedModelId,
        executionMode: 'byos_internal_self_use',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      });
    };

    const emitTextDelta = (delta: string) => {
      streamedText += delta;
      segmentStreamedText += delta;
      queue.push({
        type: 'text_delta',
        driverId: 'grok',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'stream-json',
        delta,
      });
    };

    const flushPendingEchoAsChunk = () => {
      if (pendingDuplicateWholeEcho !== null) {
        const chunk = pendingDuplicateWholeEcho;
        pendingDuplicateWholeEcho = null;
        emitTextDelta(chunk);
      }
    };

    const resetSegment = (clearFinalText: boolean) => {
      pendingDuplicateWholeEcho = null;
      segmentStreamedText = '';
      if (clearFinalText) finalResponseText = null;
    };

    const framer = new NdjsonLineFramer({
      driverId: 'grok',
      maxLineBytes: this.maxLineBytes,
    });
    let stderrText = '';

    const handleLine = (line: string) => {
      if (settled) return;
      const frame = parseGrokStreamJsonFrame(line);

      if (frame.sessionId) {
        activeSessionId = frame.sessionId;
      }
      const modelCandidates =
        frame.reportedModelCandidates ??
        (frame.reportedModelId ? [frame.reportedModelId] : []);
      for (const candidate of modelCandidates) {
        verifyUpstreamReportedModel(candidate);
        if (settled) return;
      }
      if (frame.reportedModelId) {
        reportedModelId = frame.reportedModelId;
      }

      if (terminalReceived) {
        const err = new ByosDriverError(
          'ERR_PROTOCOL_CONTRADICTORY_TERMINAL',
          'grok stream-json emitted an unexpected frame after terminal result',
          { driverId: 'grok', httpStatus: 502 },
        );
        failOnce(err);
        void proc.terminate('contradictory_terminal');
        return;
      }

      if (frame.kind === 'system_init') {
        emitSessionStartedIfNeeded();
        return;
      }

      if (frame.kind === 'user_echo' || frame.kind === 'thinking_completed') {
        return;
      }

      if (frame.kind === 'retry') {
        resetSegment(true);
        return;
      }

      emitSessionStartedIfNeeded();

      switch (frame.kind) {
        case 'text_delta': {
          if (frame.delta) {
            flushPendingEchoAsChunk();
            emitTextDelta(frame.delta);
            finalResponseText = null;
          }
          break;
        }
        case 'reasoning_delta': {
          if (frame.delta) {
            queue.push({
              type: 'reasoning_delta',
              driverId: 'grok',
              runId: request.runId,
              sequence: nextSeq(),
              timestamp: new Date().toISOString(),
              sessionId: activeSessionId,
              protocol: 'stream-json',
              delta: frame.delta,
            });
          }
          break;
        }
        case 'assistant_message': {
          const text = frame.finalText ?? '';
          if (frame.isPartialAssistant) {
            if (!text) break;
            if (pendingDuplicateWholeEcho !== null) {
              if (text === segmentStreamedText + pendingDuplicateWholeEcho) {
                flushPendingEchoAsChunk();
                pendingDuplicateWholeEcho = text;
                finalResponseText = text;
              } else {
                flushPendingEchoAsChunk();
                if (segmentStreamedText.length > 0 && text === segmentStreamedText) {
                  pendingDuplicateWholeEcho = text;
                  finalResponseText = text;
                } else {
                  emitTextDelta(text);
                  finalResponseText = null;
                }
              }
            } else if (segmentStreamedText.length > 0 && text === segmentStreamedText) {
              pendingDuplicateWholeEcho = text;
              finalResponseText = text;
            } else {
              emitTextDelta(text);
              finalResponseText = null;
            }
          } else {
            if (text) {
              if (pendingDuplicateWholeEcho !== null) {
                const combined = segmentStreamedText + pendingDuplicateWholeEcho;
                if (text === combined || text.startsWith(combined)) {
                  flushPendingEchoAsChunk();
                } else {
                  pendingDuplicateWholeEcho = null;
                }
              }
              finalResponseText = text;
              if (segmentStreamedText.length === 0) {
                emitTextDelta(text);
              } else if (
                text.startsWith(segmentStreamedText) &&
                text.length > segmentStreamedText.length
              ) {
                emitTextDelta(text.slice(segmentStreamedText.length));
              }
            }
            resetSegment(false);
          }
          break;
        }
        case 'tool_call': {
          resetSegment(true);
          queue.push({
            type: 'tool_call',
            driverId: 'grok',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'stream-json',
            callId: frame.callId ?? `grok_call_${nextSeq()}`,
            toolName: frame.toolName ?? 'grok_tool',
            input: frame.input,
            status: 'started',
          });
          break;
        }
        case 'tool_result': {
          queue.push({
            type: 'tool_result',
            driverId: 'grok',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'stream-json',
            callId: frame.callId ?? `grok_call_${nextSeq()}`,
            toolName: frame.toolName,
            output: frame.output,
            isError: Boolean(frame.isError),
          });
          break;
        }
        case 'result': {
          terminalReceived = true;
          resetSegment(false);
          if (frame.usage) {
            latestUsage = frame.usage;
            queue.push({
              type: 'usage',
              driverId: 'grok',
              runId: request.runId,
              sequence: nextSeq(),
              timestamp: new Date().toISOString(),
              sessionId: activeSessionId,
              protocol: 'stream-json',
              usage: frame.usage,
            });
          }
          if (frame.finalText !== undefined) {
            finalResponseText = frame.finalText;
          }
          break;
        }
        case 'error': {
          terminalReceived = true;
          const err = new ByosDriverError(
            'ERR_PROCESS_NON_ZERO_EXIT',
            frame.errorMessage ?? 'grok emitted terminal error frame',
            { driverId: 'grok', httpStatus: 502 },
          );
          failOnce(err);
          void proc.terminate('terminal_error');
          break;
        }
      }
    };

    proc.child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      try {
        assertSessionFenceActive('grok', request.sessionFence);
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
                { driverId: 'grok', httpStatus: 502, cause: err },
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
      unregister();
      failOnce(
        new ByosDriverError(
          'ERR_PROCESS_SPAWN_FAILED',
          `grok subprocess error: ${err.message}`,
          { driverId: 'grok', httpStatus: 503, cause: err },
        ),
      );
    });

    proc.child.once('close', (code) => {
      proc.cleanup();
      unregister();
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
                { driverId: 'grok', httpStatus: 502, cause: err },
              );
        failOnce(mapped);
        return;
      }

      const exitCode = code ?? -1;
      if (exitCode !== 0) {
        failOnce(
          new ByosDriverError(
            'ERR_PROCESS_NON_ZERO_EXIT',
            `grok exited with non-zero code ${exitCode}${stderrText.trim() ? `: ${stderrText.trim().slice(0, 200)}` : ''}`,
            { driverId: 'grok', httpStatus: 502, details: { exitCode } },
          ),
        );
        return;
      }

      if (!terminalReceived) {
        failOnce(
          new ByosDriverError(
            'ERR_PROTOCOL_INCOMPLETE_STREAM',
            'grok stream-json closed without emitting a terminal result frame',
            { driverId: 'grok', httpStatus: 502 },
          ),
        );
        return;
      }

      settled = true;
      queue.push({
        type: 'turn_completed',
        driverId: 'grok',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'stream-json',
        finalText: finalResponseText ?? streamedText,
        exitCode: 0,
        durationMs: Date.now() - proc.startedAtMs,
        modelId: model,
        reportedModelId,
        usage: latestUsage,
        executionMode: 'byos_internal_self_use',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      });
      queue.end();
    });

    if (proc.child.stdin) {
      proc.child.stdin.on('error', () => {
        // Handled cleanly via close/error lifecycle
      });
      proc.child.stdin.write(request.prompt);
      proc.child.stdin.end();
    }

    try {
      for await (const event of queue) {
        yield event;
      }
    } finally {
      unregister();
    }
  }
}
