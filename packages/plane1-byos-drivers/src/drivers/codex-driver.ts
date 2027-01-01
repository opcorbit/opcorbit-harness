import fs from 'node:fs';
import path from 'node:path';
import { ByosDriverError, assertValidReasoningEffort } from '../errors';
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
  type ByosDriver,
  type ByosResumeTurnRequest,
  type ByosStreamEvent,
  type ByosTurnRequest,
  type ByosUsageSummary,
  type CliVersionSpec,
  type CodexSandboxMode,
  type CodexTurnOptions,
  type DriverCapabilities,
  type DriverHealthCheckResult,
  type ProbeCapabilitiesOptions,
  type ProcessGroupController,
  type ReasoningEffort,
  type WorktreeVerificationResult,
  type WorktreeVerifier,
} from '../types';

export const CODEX_DEFAULT_MODEL = 'gpt-6.3-astra' as const;

export const CODEX_SUPPORTED_MODELS = Object.freeze([
  'gpt-6.3-astra',
  'gpt-5.4',
  'gpt-5.3-codex',
  'codex-local-subscription',
] as const);

const PROTECTED_MAIN_BRANCHES = new Set(['main', 'master']);

const CODEX_SESSION_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;

function normalizePathSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Pure filesystem verifier ensuring `cwd` is inside an isolated linked Git worktree
 * (`gitdir: .../.git/worktrees/<name>`) and NEVER the primary checkout or `main`/`master`.
 * Uses zero shell invocation to eliminate command-injection surface.
 */
export function verifyIsolatedGitWorktree(cwd: string): WorktreeVerificationResult {
  if (!cwd || cwd.includes('\u0000')) {
    return {
      valid: false,
      resolvedCwd: '',
      isLinkedWorktree: false,
      isMainBranch: false,
      branchName: null,
      gitDir: null,
      reasonCode: 'ERR_CODEX_INVALID_CWD',
      reason: 'workspace-write requires a valid non-empty cwd without NUL bytes',
    };
  }

  let resolvedCwd: string;
  try {
    resolvedCwd = fs.realpathSync(cwd);
    if (!fs.statSync(resolvedCwd).isDirectory()) {
      return {
        valid: false,
        resolvedCwd,
        isLinkedWorktree: false,
        isMainBranch: false,
        branchName: null,
        gitDir: null,
        reasonCode: 'ERR_CODEX_INVALID_CWD',
        reason: 'Target cwd is not an existing directory',
      };
    }
  } catch {
    return {
      valid: false,
      resolvedCwd: '',
      isLinkedWorktree: false,
      isMainBranch: false,
      branchName: null,
      gitDir: null,
      reasonCode: 'ERR_CODEX_INVALID_CWD',
      reason: 'Target cwd does not exist or is not readable',
    };
  }

  // Walk upward to locate the enclosing `.git` entry.
  let cursor = resolvedCwd;
  let dotGitPath: string | null = null;
  let worktreeRoot: string | null = null;
  while (true) {
    const candidate = path.join(cursor, '.git');
    if (fs.existsSync(candidate)) {
      dotGitPath = candidate;
      worktreeRoot = cursor;
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  if (!dotGitPath || !worktreeRoot) {
    return {
      valid: false,
      resolvedCwd,
      isLinkedWorktree: false,
      isMainBranch: false,
      branchName: null,
      gitDir: null,
      reasonCode: 'ERR_CODEX_WORKTREE_REQUIRED',
      reason:
        'workspace-write requires an isolated Git worktree directory (no .git worktree marker found)',
    };
  }

  const dotGitStat = fs.lstatSync(dotGitPath);
  if (dotGitStat.isDirectory()) {
    // Primary repository checkout (contains real .git/ directory instead of a linked worktree file).
    let branchName: string | null = null;
    try {
      const headRaw = fs
        .readFileSync(path.join(dotGitPath, 'HEAD'), 'utf8')
        .trim();
      const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headRaw);
      branchName = refMatch?.[1] ?? null;
    } catch {
      branchName = null;
    }
    return {
      valid: false,
      resolvedCwd,
      isLinkedWorktree: false,
      isMainBranch: branchName !== null && PROTECTED_MAIN_BRANCHES.has(branchName),
      branchName,
      gitDir: dotGitPath,
      reasonCode: 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN',
      reason:
        'workspace-write is strictly forbidden inside a primary repository checkout; use an isolated linked git worktree',
    };
  }

  if (!dotGitStat.isFile()) {
    return {
      valid: false,
      resolvedCwd,
      isLinkedWorktree: false,
      isMainBranch: false,
      branchName: null,
      gitDir: null,
      reasonCode: 'ERR_CODEX_WORKTREE_REQUIRED',
      reason: 'Invalid .git marker: expected linked worktree file',
    };
  }

  let gitDirLine: string;
  try {
    gitDirLine = fs.readFileSync(dotGitPath, 'utf8').trim();
  } catch {
    return {
      valid: false,
      resolvedCwd,
      isLinkedWorktree: false,
      isMainBranch: false,
      branchName: null,
      gitDir: null,
      reasonCode: 'ERR_CODEX_WORKTREE_REQUIRED',
      reason: 'Unable to read linked worktree .git pointer file',
    };
  }

  const gitDirMatch = /^gitdir:\s*(.+)$/.exec(gitDirLine);
  if (!gitDirMatch || !gitDirMatch[1]) {
    return {
      valid: false,
      resolvedCwd,
      isLinkedWorktree: false,
      isMainBranch: false,
      branchName: null,
      gitDir: null,
      reasonCode: 'ERR_CODEX_WORKTREE_REQUIRED',
      reason: 'Malformed .git file: missing gitdir pointer',
    };
  }

  const resolvedGitDir = path.resolve(worktreeRoot, gitDirMatch[1].trim());
  const normalizedGitDir = normalizePathSlashes(resolvedGitDir);
  const isWorktreesPointer =
    /\/\.git\/worktrees\/[^/]+$/.test(normalizedGitDir) &&
    fs.existsSync(path.join(resolvedGitDir, 'commondir'));

  if (!isWorktreesPointer) {
    return {
      valid: false,
      resolvedCwd,
      isLinkedWorktree: false,
      isMainBranch: false,
      branchName: null,
      gitDir: resolvedGitDir,
      reasonCode: 'ERR_CODEX_WORKTREE_REQUIRED',
      reason:
        'Target .git pointer does not reference a valid linked git worktree (.git/worktrees/<name>)',
    };
  }

  let headContent: string;
  try {
    headContent = fs
      .readFileSync(path.join(resolvedGitDir, 'HEAD'), 'utf8')
      .trim();
  } catch {
    return {
      valid: false,
      resolvedCwd,
      isLinkedWorktree: true,
      isMainBranch: false,
      branchName: null,
      gitDir: resolvedGitDir,
      reasonCode: 'ERR_CODEX_WORKTREE_REQUIRED',
      reason: 'Unable to read linked worktree HEAD reference',
    };
  }

  const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headContent);
  const branchName = refMatch?.[1] ?? null;
  if (branchName && PROTECTED_MAIN_BRANCHES.has(branchName)) {
    return {
      valid: false,
      resolvedCwd,
      isLinkedWorktree: true,
      isMainBranch: true,
      branchName,
      gitDir: resolvedGitDir,
      reasonCode: 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN',
      reason: `workspace-write is strictly forbidden on protected branch "${branchName}"`,
    };
  }

  return {
    valid: true,
    resolvedCwd,
    isLinkedWorktree: true,
    isMainBranch: false,
    branchName,
    gitDir: resolvedGitDir,
  };
}

export function assertCodexWorkspaceAllowed(params: {
  readonly sandboxMode: CodexSandboxMode;
  readonly cwd?: string;
  readonly codexOptions?: CodexTurnOptions;
  readonly worktreeVerifier?: WorktreeVerifier;
}): string {
  const { sandboxMode, codexOptions } = params;

  if (sandboxMode === 'read-only') {
    const resolved = params.cwd ?? process.cwd();
    assertNoNulBytes(resolved, 'codex cwd', 'codex');
    return resolved;
  }

  // Hard pre-spawn gate for `workspace-write`:
  // Reject explicit main-branch / main-worktree flags first (even with custom verifier).
  if (
    codexOptions?.isMainBranch === true ||
    codexOptions?.isMainWorktree === true ||
    (codexOptions?.branchName !== undefined &&
      PROTECTED_MAIN_BRANCHES.has(codexOptions.branchName.trim()))
  ) {
    throw new ByosDriverError(
      'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN',
      'Codex workspace-write is strictly forbidden on main/master branch or primary worktree',
      {
        driverId: 'codex',
        httpStatus: 403,
        details: {
          isMainBranch: Boolean(codexOptions?.isMainBranch),
          isMainWorktree: Boolean(codexOptions?.isMainWorktree),
          branchName: codexOptions?.branchName ?? null,
        },
      },
    );
  }

  if (!params.cwd || !params.cwd.trim()) {
    throw new ByosDriverError(
      'ERR_CODEX_WORKTREE_REQUIRED',
      'Codex workspace-write requires an explicit isolated Git worktree cwd',
      { driverId: 'codex', httpStatus: 403 },
    );
  }

  assertNoNulBytes(params.cwd, 'codex cwd', 'codex');
  const verifier = params.worktreeVerifier ?? verifyIsolatedGitWorktree;
  const result = verifier(params.cwd);

  if (!result.valid) {
    const code =
      result.reasonCode ??
      (result.isMainBranch
        ? 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN'
        : 'ERR_CODEX_WORKTREE_REQUIRED');
    throw new ByosDriverError(
      code,
      result.reason ??
        'Codex workspace-write rejected: cwd is not a valid non-main isolated Git worktree',
      {
        driverId: 'codex',
        httpStatus: code === 'ERR_CODEX_INVALID_CWD' ? 422 : 403,
        details: {
          isLinkedWorktree: result.isLinkedWorktree,
          isMainBranch: result.isMainBranch,
          branchName: result.branchName,
        },
      },
    );
  }

  return result.resolvedCwd;
}

export function assertValidCodexSessionId(sessionId: string): string {
  assertNoNulBytes(sessionId, 'codex sessionId', 'codex');
  const trimmed = sessionId.trim();
  if (!CODEX_SESSION_ID_REGEX.test(trimmed)) {
    throw new ByosDriverError(
      'ERR_CODEX_SESSION_ID_INVALID',
      `Invalid Codex resume sessionId "${trimmed}"`,
      { driverId: 'codex', httpStatus: 422 },
    );
  }
  return trimmed;
}

export function buildCodexExecArgs(params: {
  readonly sandboxMode: CodexSandboxMode;
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  readonly persistSession?: boolean;
}): string[] {
  assertNoNulBytes(params.cwd, 'codex cwd', 'codex');
  const args: string[] = ['exec'];

  if (params.sandboxMode === 'read-only' && !params.persistSession) {
    args.push('--ephemeral');
  }
  if (params.sandboxMode === 'read-only') {
    args.push('--skip-git-repo-check');
  }

  args.push(
    '--sandbox',
    params.sandboxMode,
    '--json',
    '--color',
    'never',
    '--cd',
    params.cwd,
  );

  if (params.model && params.model !== 'codex-local-subscription') {
    assertNoNulBytes(params.model, 'codex model', 'codex');
    args.push('--model', params.model);
  }
  if (params.effort !== undefined) {
    const validEffort = assertValidReasoningEffort(params.effort, 'codex');
    args.push('--effort', validEffort);
  }
  args.push('-');
  return args;
}

export function buildCodexResumeArgs(params: {
  readonly sessionId: string;
  readonly sandboxMode: CodexSandboxMode;
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
}): string[] {
  const validSessionId = assertValidCodexSessionId(params.sessionId);
  assertNoNulBytes(params.cwd, 'codex resume cwd', 'codex');
  const trimmedCwd = params.cwd.trim();
  if (!trimmedCwd) {
    throw new ByosDriverError(
      'ERR_CODEX_INVALID_CWD',
      'Codex resume requires an explicit verified working directory (--cd)',
      { driverId: 'codex', httpStatus: 422 },
    );
  }
  const args: string[] = [
    'exec',
    '--sandbox',
    params.sandboxMode,
    '--cd',
    trimmedCwd,
    'resume',
    '--json',
    '--ignore-user-config',
  ];
  if (params.sandboxMode === 'read-only') {
    args.push('--skip-git-repo-check');
  }
  if (params.model && params.model !== 'codex-local-subscription') {
    assertNoNulBytes(params.model, 'codex model', 'codex');
    args.push('--model', params.model);
  }
  if (params.effort !== undefined) {
    const validEffort = assertValidReasoningEffort(params.effort, 'codex');
    args.push('--effort', validEffort);
  }
  args.push(validSessionId, '-');
  return args;
}

export interface CodexDriverOptions {
  readonly binaryPath?: string;
  readonly defaultSandboxMode?: CodexSandboxMode;
  readonly defaultTimeoutMs?: number;
  readonly maxLineBytes?: number;
  readonly versionSpec?: CliVersionSpec;
  readonly processGroupController?: ProcessGroupController;
  readonly worktreeVerifier?: WorktreeVerifier;
}

interface ParsedCodexFrame {
  readonly type:
    | 'thread_started'
    | 'turn_started'
    | 'text_delta'
    | 'reasoning_delta'
    | 'tool_call'
    | 'tool_result'
    | 'command_output'
    | 'agent_message'
    | 'turn_completed'
    | 'error';
  readonly sessionId?: string;
  readonly delta?: string;
  readonly finalMessage?: string;
  readonly callId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly isError?: boolean;
  readonly command?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
  readonly commandStatus?: 'running' | 'completed' | 'failed';
  readonly reportedModelId?: string;
  readonly usage?: ByosUsageSummary;
  readonly errorMessage?: string;
}

function readCodexUsage(raw: unknown): ByosUsageSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const inputTokens =
    typeof obj.input_tokens === 'number' ? obj.input_tokens : null;
  const outputTokens =
    typeof obj.output_tokens === 'number' ? obj.output_tokens : null;
  const cachedInputTokens =
    typeof obj.cached_input_tokens === 'number'
      ? obj.cached_input_tokens
      : null;
  if (inputTokens === null && outputTokens === null) return undefined;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens:
      inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
        : null,
  };
}

export function parseCodexJsonlFrame(line: string): ParsedCodexFrame {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new ByosDriverError(
      'ERR_PROTOCOL_MALFORMED_JSON',
      'Malformed JSONL line from codex',
      { driverId: 'codex', httpStatus: 502 },
    );
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_UNKNOWN_EVENT',
      'Expected JSON object frame from codex JSONL stream',
      { driverId: 'codex', httpStatus: 502 },
    );
  }

  const obj = raw as Record<string, unknown>;
  const protocolVersion = obj.protocol_version ?? obj.schema_version;
  if (typeof protocolVersion === 'number' && protocolVersion > 1) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_VERSION_DRIFT',
      `Unsupported codex protocol_version=${protocolVersion} (expected <= 1)`,
      {
        driverId: 'codex',
        httpStatus: 502,
        details: { protocolVersion },
      },
    );
  }

  const type = typeof obj.type === 'string' ? obj.type : '';
  if (!type) {
    throw new ByosDriverError(
      'ERR_PROTOCOL_UNKNOWN_EVENT',
      'Missing "type" field in codex JSONL frame',
      { driverId: 'codex', httpStatus: 502 },
    );
  }

  if (type === 'thread.started') {
    const threadId =
      typeof obj.thread_id === 'string'
        ? obj.thread_id
        : typeof obj.session_id === 'string'
          ? obj.session_id
          : undefined;
    return {
      type: 'thread_started',
      sessionId: threadId,
      reportedModelId: typeof obj.model === 'string' ? obj.model : undefined,
    };
  }

  if (type === 'turn.started') {
    return {
      type: 'turn_started',
      sessionId:
        typeof obj.thread_id === 'string' ? obj.thread_id : undefined,
    };
  }

  if (
    type === 'response.output_text.delta' ||
    type === 'agent_message.delta'
  ) {
    return {
      type: 'text_delta',
      delta: typeof obj.delta === 'string' ? obj.delta : '',
    };
  }

  if (type === 'reasoning.delta' || type === 'response.reasoning_text.delta') {
    return {
      type: 'reasoning_delta',
      delta: typeof obj.delta === 'string' ? obj.delta : '',
    };
  }

  if (
    type === 'item.started' ||
    type === 'item.updated' ||
    type === 'item.completed'
  ) {
    if (!obj.item || typeof obj.item !== 'object') {
      throw new ByosDriverError(
        'ERR_PROTOCOL_UNKNOWN_EVENT',
        `Codex "${type}" frame missing item object`,
        { driverId: 'codex', httpStatus: 502 },
      );
    }
    const item = obj.item as Record<string, unknown>;
    const itemType = typeof item.type === 'string' ? item.type : '';
    const callId =
      typeof item.id === 'string'
        ? item.id
        : typeof item.call_id === 'string'
          ? item.call_id
          : `codex_item_${Date.now()}`;

    if (itemType === 'agent_message' || itemType === 'message') {
      return {
        type: 'agent_message',
        finalMessage: typeof item.text === 'string' ? item.text : '',
      };
    }

    if (itemType === 'reasoning') {
      return {
        type: 'reasoning_delta',
        delta: typeof item.text === 'string' ? item.text : '',
      };
    }

    if (itemType === 'command_execution') {
      const command = typeof item.command === 'string' ? item.command : '';
      if (type === 'item.started') {
        return {
          type: 'tool_call',
          callId,
          toolName: 'command_execution',
          input: { command },
        };
      }
      const exitCode =
        typeof item.exit_code === 'number' ? item.exit_code : null;
      const rawStatus = typeof item.status === 'string' ? item.status : '';
      const commandStatus: 'running' | 'completed' | 'failed' =
        rawStatus === 'failed' || (exitCode !== null && exitCode !== 0)
          ? 'failed'
          : type === 'item.completed' || rawStatus === 'completed'
            ? 'completed'
            : 'running';
      return {
        type: 'command_output',
        callId,
        command,
        stdout:
          typeof item.aggregated_output === 'string'
            ? item.aggregated_output
            : typeof item.stdout === 'string'
              ? item.stdout
              : '',
        stderr: typeof item.stderr === 'string' ? item.stderr : undefined,
        exitCode,
        commandStatus,
      };
    }

    if (
      itemType === 'mcp_tool_call' ||
      itemType === 'function_call' ||
      itemType === 'tool_call' ||
      itemType === 'file_change'
    ) {
      const toolName =
        typeof item.tool === 'string'
          ? item.tool
          : typeof item.name === 'string'
            ? item.name
            : itemType;
      if (type === 'item.started' || type === 'item.updated') {
        return {
          type: 'tool_call',
          callId,
          toolName,
          input: item.arguments ?? item.input ?? item.changes,
        };
      }
      return {
        type: 'tool_result',
        callId,
        toolName,
        output: item.result ?? item.output ?? item.changes,
        isError: item.status === 'failed' || Boolean(item.error),
      };
    }

    throw new ByosDriverError(
      'ERR_PROTOCOL_UNKNOWN_EVENT',
      `Unsupported codex item.type "${itemType}"`,
      { driverId: 'codex', httpStatus: 502, details: { itemType } },
    );
  }

  if (type === 'turn.completed') {
    return {
      type: 'turn_completed',
      reportedModelId: typeof obj.model === 'string' ? obj.model : undefined,
      usage: readCodexUsage(obj.usage),
    };
  }

  if (type === 'turn.failed' || type === 'error') {
    const errField = obj.error;
    const message =
      typeof obj.message === 'string'
        ? obj.message
        : errField &&
            typeof errField === 'object' &&
            typeof (errField as Record<string, unknown>).message === 'string'
          ? String((errField as Record<string, unknown>).message)
          : `Codex emitted terminal "${type}" event`;
    return {
      type: 'error',
      errorMessage: message,
    };
  }

  throw new ByosDriverError(
    'ERR_PROTOCOL_UNKNOWN_EVENT',
    `Unsupported codex JSONL event type "${type}"`,
    { driverId: 'codex', httpStatus: 502, details: { type } },
  );
}

/**
 * R1-02: Dual-Mode Codex BYOS Driver (`read-only` audit & isolated worktree `workspace-write`)
 * with full JSONL event streaming and `codex exec resume <sessionId>` multi-turn continuity.
 */
export class CodexByosDriver implements ByosDriver {
  readonly driverId = 'codex' as const;
  readonly versionSpec: CliVersionSpec;

  private readonly binaryPath: string;
  private readonly defaultSandboxMode: CodexSandboxMode;
  private readonly defaultTimeoutMs: number;
  private readonly maxLineBytes?: number;
  private readonly processGroupController: ProcessGroupController;
  private readonly worktreeVerifier: WorktreeVerifier;
  private readonly activeAbortHandlers = new Map<
    string,
    (reason: string) => Promise<void>
  >();
  private resumeSandboxSupportCache: boolean | null = null;

  constructor(options?: CodexDriverOptions) {
    this.binaryPath = options?.binaryPath ?? 'codex';
    this.defaultSandboxMode = options?.defaultSandboxMode ?? 'read-only';
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 120_000;
    this.maxLineBytes = options?.maxLineBytes;
    this.versionSpec = options?.versionSpec ?? DEFAULT_CLI_VERSION_SPECS.codex;
    this.processGroupController =
      options?.processGroupController ?? new DefaultProcessGroupController();
    this.worktreeVerifier =
      options?.worktreeVerifier ?? verifyIsolatedGitWorktree;
  }

  async probeCapabilities(
    options?: ProbeCapabilitiesOptions,
  ): Promise<DriverCapabilities> {
    const probedAt = new Date().toISOString();
    const probe = await probeBinaryVersion({
      driverId: 'codex',
      binaryPath: this.binaryPath,
      args: ['--version'],
      timeoutMs: options?.timeoutMs ?? 5_000,
      sourceEnv: options?.sourceEnv,
      abortSignal: options?.abortSignal,
    });

    const versionRaw = probe.available
      ? (probe.stdout.trim() || probe.stderr.trim() || null)
      : null;
    const parsedVersion = versionRaw
      ? parseCliVersionOutput('codex', versionRaw)
      : null;
    const versionSupported = parsedVersion
      ? satisfiesVersionRange(parsedVersion, this.versionSpec.supportedVersionRange)
      : false;

    return {
      driverId: 'codex',
      binaryPath: this.binaryPath,
      available: probe.available,
      versionRaw,
      parsedVersion,
      versionSupported,
      supportedVersionRange: this.versionSpec.supportedVersionRange,
      pinnedBaseline: this.versionSpec.pinnedBaseline,
      protocols: this.versionSpec.supportedProtocols,
      supportsResume: true,
      supportedModels: [...CODEX_SUPPORTED_MODELS],
      sandboxModes: ['read-only', 'workspace-write'],
      errorCode: !probe.available
        ? 'ERR_CLI_BINARY_UNAVAILABLE'
        : !versionSupported
          ? 'ERR_CLI_VERSION_UNSUPPORTED'
          : null,
      errorMessage: !probe.available
        ? probe.errorMessage ?? 'codex CLI binary unavailable'
        : !versionSupported
          ? `codex version "${versionRaw ?? 'unknown'}" outside pinned range ${this.versionSpec.supportedVersionRange}`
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
      driverId: 'codex',
      healthy,
      circuitState: 'closed',
      versionSupported: cap.versionSupported,
      versionRaw: cap.versionRaw,
      activeRunCount: this.activeAbortHandlers.size,
      errorCode: cap.errorCode ?? null,
      message: healthy
        ? `codex CLI ${cap.versionRaw} ready (read-only, workspace-write)`
        : cap.errorMessage ?? 'codex CLI unhealthy',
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
        driverId: 'codex',
        runId,
        aborted: false,
        reason: 'run_not_active',
        abortedAt: new Date().toISOString(),
      };
    }
    await handler(reason);
    return {
      driverId: 'codex',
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
    assertNoNulBytes(request.prompt, 'codex prompt', 'codex');
    assertSessionFenceActive('codex', request.sessionFence);

    const sandboxMode: CodexSandboxMode =
      request.codex?.sandboxMode ?? this.defaultSandboxMode;

    // R1-02 Hard Worktree Isolation Gate: runs BEFORE any subprocess spawn!
    const verifiedCwd = assertCodexWorkspaceAllowed({
      sandboxMode,
      cwd: request.cwd,
      codexOptions: request.codex,
      worktreeVerifier: this.worktreeVerifier,
    });

    const modelId = request.model ?? CODEX_DEFAULT_MODEL;
    const args =
      resumeSessionId !== undefined
        ? buildCodexResumeArgs({
            sessionId: resumeSessionId,
            sandboxMode,
            cwd: verifiedCwd,
            model: request.model,
            effort: request.codex?.effort,
          })
        : buildCodexExecArgs({
            sandboxMode,
            cwd: verifiedCwd,
            model: request.model,
            effort: request.codex?.effort,
            persistSession: request.codex?.persistSession,
          });

    if (resumeSessionId !== undefined) {
      await this.assertResumeSandboxPinningSupported(
        sandboxMode,
        verifiedCwd,
        request.sourceEnv,
        request.abortSignal,
      );
    }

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
    let streamedDeltaText = '';
    let finalMessageText: string | null = null;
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
        driverId: 'codex',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'jsonl',
        code: err.code,
        message: err.message,
        recoverable: false,
      });
      queue.fail(err);
    };

    const proc = spawnManagedSubprocess({
      driverId: 'codex',
      runId: request.runId,
      binaryPath: this.binaryPath,
      args,
      cwd: verifiedCwd,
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
        `codex turn "${request.runId}" aborted (${reason})`,
        { driverId: 'codex', httpStatus: 409, details: { reason } },
      );
      failOnce(err);
      await proc.terminate(reason);
    });

    const emitSessionStartedIfNeeded = () => {
      if (sessionStartedEmitted) return;
      sessionStartedEmitted = true;
      queue.push({
        type: 'session_started',
        driverId: 'codex',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'jsonl',
        modelId,
        reportedModelId,
        sandboxMode,
        executionMode: 'byos_internal_self_use',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      });
    };

    const framer = new NdjsonLineFramer({
      driverId: 'codex',
      maxLineBytes: this.maxLineBytes,
    });
    let stderrText = '';

    const handleLine = (line: string) => {
      if (settled) return;
      const frame = parseCodexJsonlFrame(line);

      if (frame.sessionId) {
        activeSessionId = frame.sessionId;
      }
      if (frame.reportedModelId) {
        reportedModelId = frame.reportedModelId;
      }

      if (frame.type === 'thread_started' || frame.type === 'turn_started') {
        emitSessionStartedIfNeeded();
        return;
      }

      emitSessionStartedIfNeeded();

      if (terminalReceived) {
        const err = new ByosDriverError(
          'ERR_PROTOCOL_CONTRADICTORY_TERMINAL',
          'codex emitted an unexpected event after terminal turn.completed',
          { driverId: 'codex', httpStatus: 502 },
        );
        failOnce(err);
        void proc.terminate('contradictory_terminal');
        return;
      }

      switch (frame.type) {
        case 'text_delta': {
          if (frame.delta) {
            streamedDeltaText += frame.delta;
            queue.push({
              type: 'text_delta',
              driverId: 'codex',
              runId: request.runId,
              sequence: nextSeq(),
              timestamp: new Date().toISOString(),
              sessionId: activeSessionId,
              protocol: 'jsonl',
              delta: frame.delta,
            });
          }
          break;
        }
        case 'reasoning_delta': {
          if (frame.delta) {
            queue.push({
              type: 'reasoning_delta',
              driverId: 'codex',
              runId: request.runId,
              sequence: nextSeq(),
              timestamp: new Date().toISOString(),
              sessionId: activeSessionId,
              protocol: 'jsonl',
              delta: frame.delta,
            });
          }
          break;
        }
        case 'agent_message': {
          const msg = frame.finalMessage ?? '';
          finalMessageText = msg;
          if (msg && streamedDeltaText.length === 0) {
            queue.push({
              type: 'text_delta',
              driverId: 'codex',
              runId: request.runId,
              sequence: nextSeq(),
              timestamp: new Date().toISOString(),
              sessionId: activeSessionId,
              protocol: 'jsonl',
              delta: msg,
            });
          }
          break;
        }
        case 'tool_call': {
          queue.push({
            type: 'tool_call',
            driverId: 'codex',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'jsonl',
            callId: frame.callId ?? `codex_call_${nextSeq()}`,
            toolName: frame.toolName ?? 'unknown_tool',
            input: frame.input,
            status: 'started',
          });
          break;
        }
        case 'tool_result': {
          queue.push({
            type: 'tool_result',
            driverId: 'codex',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'jsonl',
            callId: frame.callId ?? `codex_call_${nextSeq()}`,
            toolName: frame.toolName,
            output: frame.output,
            isError: Boolean(frame.isError),
          });
          break;
        }
        case 'command_output': {
          queue.push({
            type: 'command_output',
            driverId: 'codex',
            runId: request.runId,
            sequence: nextSeq(),
            timestamp: new Date().toISOString(),
            sessionId: activeSessionId,
            protocol: 'jsonl',
            callId: frame.callId,
            command: frame.command ?? '',
            stdout: frame.stdout ?? '',
            stderr: frame.stderr,
            exitCode: frame.exitCode ?? null,
            status: frame.commandStatus ?? 'completed',
          });
          break;
        }
        case 'turn_completed': {
          terminalReceived = true;
          if (frame.usage) {
            latestUsage = frame.usage;
            queue.push({
              type: 'usage',
              driverId: 'codex',
              runId: request.runId,
              sequence: nextSeq(),
              timestamp: new Date().toISOString(),
              sessionId: activeSessionId,
              protocol: 'jsonl',
              usage: frame.usage,
            });
          }
          break;
        }
        case 'error': {
          terminalReceived = true;
          const err = new ByosDriverError(
            'ERR_PROCESS_NON_ZERO_EXIT',
            frame.errorMessage ?? 'codex emitted terminal error frame',
            { driverId: 'codex', httpStatus: 502 },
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
        assertSessionFenceActive('codex', request.sessionFence);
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
                { driverId: 'codex', httpStatus: 502, cause: err },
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
          `codex subprocess error: ${err.message}`,
          { driverId: 'codex', httpStatus: 503, cause: err },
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
                { driverId: 'codex', httpStatus: 502, cause: err },
              );
        failOnce(mapped);
        return;
      }

      const exitCode = code ?? -1;
      if (exitCode !== 0) {
        failOnce(
          new ByosDriverError(
            'ERR_PROCESS_NON_ZERO_EXIT',
            `codex exited with non-zero code ${exitCode}${stderrText.trim() ? `: ${stderrText.trim().slice(0, 200)}` : ''}`,
            { driverId: 'codex', httpStatus: 502, details: { exitCode } },
          ),
        );
        return;
      }

      if (!terminalReceived) {
        failOnce(
          new ByosDriverError(
            'ERR_PROTOCOL_INCOMPLETE_STREAM',
            'codex JSONL stream closed without emitting turn.completed',
            { driverId: 'codex', httpStatus: 502 },
          ),
        );
        return;
      }

      settled = true;
      queue.push({
        type: 'turn_completed',
        driverId: 'codex',
        runId: request.runId,
        sequence: nextSeq(),
        timestamp: new Date().toISOString(),
        sessionId: activeSessionId,
        protocol: 'jsonl',
        finalText: finalMessageText ?? streamedDeltaText,
        exitCode: 0,
        durationMs: Date.now() - proc.startedAtMs,
        modelId,
        reportedModelId,
        usage: latestUsage,
        sandboxMode,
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
      this.activeAbortHandlers.delete(request.runId);
    }
  }

  /**
   * Fail-closed probe confirming the target `codex` binary accepts explicit
   * `exec --sandbox <mode> --cd <dir> resume --help` so resume never silently
   * falls back to user global config or unpinned workspace directories.
   */
  private async assertResumeSandboxPinningSupported(
    sandboxMode: CodexSandboxMode,
    verifiedCwd: string,
    sourceEnv?: Readonly<Record<string, string | undefined>>,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    if (this.resumeSandboxSupportCache === true) {
      return;
    }
    const probe = await probeBinaryVersion({
      driverId: 'codex',
      binaryPath: this.binaryPath,
      args: [
        'exec',
        '--sandbox',
        sandboxMode,
        '--cd',
        verifiedCwd,
        'resume',
        '--help',
      ],
      timeoutMs: 5_000,
      sourceEnv,
      abortSignal,
    });
    if (!probe.available || probe.exitCode !== 0) {
      this.resumeSandboxSupportCache = false;
      throw new ByosDriverError(
        'ERR_CODEX_RESUME_SANDBOX_UNSUPPORTED',
        `Codex CLI binary "${this.binaryPath}" does not support explicit --sandbox and --cd pinning on exec resume; refusing resume fail-closed`,
        {
          driverId: 'codex',
          httpStatus: 503,
          details: {
            binaryPath: this.binaryPath,
            sandboxMode,
            exitCode: probe.exitCode,
          },
        },
      );
    }
    this.resumeSandboxSupportCache = true;
  }
}
