import { spawn, type ChildProcess } from 'node:child_process';
import { ByosDriverError } from './errors';
import type {
  ByosDriverId,
  ProcessGroupController,
  ProcessGroupHandle,
  SessionFence,
} from './types';

export const EXPLICITLY_STRIPPED_ENV_KEYS = Object.freeze([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'XAI_API_KEY',
  'GROK_API_KEY',
  'OPENROUTER_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'OPCORBIT_BYOK_API_KEY',
  'OPCORBIT_AUTH_SECRET',
  'OPCORBIT_CONTROL_TOKEN',
  'OPCORBIT_CONTROL_DATABASE_URL',
  'DATABASE_URL',
  'DATABASE_URL_TEST',
  'CONTROL_DATABASE_URL',
  'PGPASSWORD',
  'PGUSER',
  'PGHOST',
  'PGPORT',
  'PGDATABASE',
  'PGPASSFILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
] as const);

const SAFE_PASSTHROUGH_ENV_KEYS = new Set<string>([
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
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'CODEX_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
]);

const SENSITIVE_KEY_PATTERN =
  /(API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|^PG[A-Z_]*$|^DATABASE_|^CONTROL_DATABASE_|^OPCORBIT_)/i;

const EXPLICIT_STRIP_SET = new Set<string>(EXPLICITLY_STRIPPED_ENV_KEYS);

export function assertNoNulBytes(
  value: string,
  label: string,
  driverId?: ByosDriverId,
): void {
  if (value.includes('\u0000')) {
    throw new ByosDriverError(
      'ERR_INVALID_INPUT_NUL_BYTE',
      `Invalid ${label}: NUL character (\\u0000) is strictly forbidden`,
      {
        driverId,
        httpStatus: 422,
        details: { label },
      },
    );
  }
}

/**
 * Scrubs sensitive API keys / DB credentials from child process env so BYOS subscription
 * CLIs cannot silently switch to paid API billing or read host secrets.
 */
export function scrubDriverEnvironment(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
  extraSafeEnv?: Readonly<Record<string, string>>,
): { env: Record<string, string>; strippedKeys: string[] } {
  const env: Record<string, string> = {};
  const stripped = new Set<string>();

  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined) continue;
    if (EXPLICIT_STRIP_SET.has(key) || SENSITIVE_KEY_PATTERN.test(key)) {
      stripped.add(key);
      continue;
    }
    if (SAFE_PASSTHROUGH_ENV_KEYS.has(key)) {
      env[key] = val;
    }
  }

  if (extraSafeEnv) {
    for (const [key, val] of Object.entries(extraSafeEnv)) {
      if (EXPLICIT_STRIP_SET.has(key) || SENSITIVE_KEY_PATTERN.test(key)) {
        throw new ByosDriverError(
          'ERR_CHANNEL_POLICY_DENIED',
          `Refusing to inject sensitive env key "${key}" into BYOS child process`,
          { httpStatus: 403 },
        );
      }
      env[key] = val;
    }
  }

  return {
    env,
    strippedKeys: Array.from(stripped).sort(),
  };
}

function sendProcessGroupSignal(pgid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(process.platform === 'win32' ? pgid : -pgid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return false;
    // A refused group signal must never turn into a leader-only kill.
    throw err;
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    if (process.platform !== 'win32') {
      process.kill(-pgid, 0);
    } else {
      process.kill(pgid, 0);
    }
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

async function terminateProcessGroupWithGrace(
  pgid: number,
  signal: NodeJS.Signals = 'SIGTERM',
  graceMs = 150,
): Promise<void> {
  if (!isProcessGroupAlive(pgid)) return;
  if (!sendProcessGroupSignal(pgid, signal)) return;

  const deadline = Date.now() + Math.max(20, graceMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  if (isProcessGroupAlive(pgid)) {
    sendProcessGroupSignal(pgid, 'SIGKILL');
  }
}

/**
 * Default POSIX process-group controller used when `packages/plane1-runtime-guard`
 * does not inject a custom `ProcessGroupController`.
 */
export class DefaultProcessGroupController implements ProcessGroupController {
  private readonly handles = new Set<ProcessGroupHandle>();

  registerProcess(params: {
    readonly pid: number;
    readonly pgid: number;
    readonly driverId: ByosDriverId;
    readonly runId: string;
    readonly sessionId?: string;
  }): ProcessGroupHandle {
    let termination: Promise<void> | undefined;
    const handle: ProcessGroupHandle = {
      pid: params.pid,
      pgid: params.pgid,
      driverId: params.driverId,
      runId: params.runId,
      terminate: async (signal = 'SIGTERM', graceMs = 150) => {
        if (!this.handles.has(handle)) return;
        termination ??= terminateProcessGroupWithGrace(params.pgid, signal, graceMs)
          .catch(async (error) => {
            // Darwin may briefly report EPERM while an exiting child awaits reaping.
            if (process.platform === 'darwin' && error?.code === 'EPERM') {
              await new Promise<void>((resolve) => setTimeout(resolve, 25));
              if (!isProcessGroupAlive(params.pgid)) return;
            }
            termination = undefined; // Keep the handle available for a shutdown retry.
            throw error;
          })
          .then(() => { this.handles.delete(handle); });
        await termination;
      },
    };
    this.handles.add(handle);
    return handle;
  }

  unregisterProcess(handle: ProcessGroupHandle): void {
    this.handles.delete(handle);
  }

  async terminateRun(runId: string, _reason: string): Promise<void> {
    const matches = [...this.handles].filter((handle) => handle.runId === runId);
    await Promise.all(matches.map((handle) => handle.terminate('SIGTERM', 150)));
  }

  async terminateAll(_reason: string): Promise<void> {
    await Promise.all([...this.handles].map((handle) => handle.terminate('SIGTERM', 150)));
  }

  getActiveCount(): number {
    return this.handles.size;
  }
}

// Driver instances may also be used directly, without registry admission control.
export class ActiveAbortHandlers {
  private readonly registrations = new Set<ManagedRunRegistration>();

  get size(): number {
    return this.registrations.size;
  }

  register(runId: string, abort: ManagedRunRegistration['abort']): () => void {
    const registration = { runId, abort };
    this.registrations.add(registration);
    return () => this.registrations.delete(registration);
  }

  async abort(runId: string, reason: string): Promise<boolean> {
    const matches = [...this.registrations].filter((item) => item.runId === runId);
    await Promise.all(matches.map((item) => item.abort(reason)));
    return matches.length > 0;
  }
}

export function validatedAbortSignal(signal: AbortSignal | undefined, driverId: ByosDriverId) {
  if (signal === undefined) return undefined;
  try {
    // A spread copy can carry Node's internal symbols and pass the getter alone.
    if (!(signal instanceof AbortSignal) ||
        typeof signal.addEventListener !== 'function' ||
        typeof signal.removeEventListener !== 'function') {
      throw new TypeError('Invalid AbortSignal');
    }
    AbortSignal.any([signal]);
    Reflect.get(AbortSignal.prototype, 'aborted', signal);
    return signal;
  } catch {
    throw new ByosDriverError('ERR_INVALID_ABORT_SIGNAL', 'Expected a native AbortSignal', {
      driverId, httpStatus: 422,
    });
  }
}

export interface BinaryProbeResult {
  readonly available: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorMessage: string | null;
}

/**
 * Executes a real read-only `<binary> --version` probe with `shell: false`,
 * scrubbed environment, bounded output, and hard timeout.
 */
export async function probeBinaryVersion(params: {
  readonly driverId: ByosDriverId;
  readonly binaryPath: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
}): Promise<BinaryProbeResult> {
  const abortSignal = validatedAbortSignal(params.abortSignal, params.driverId);
  const abortError = () => new ByosDriverError(
    'ERR_PROCESS_ABORTED',
    `Version probe for "${params.driverId}" aborted`,
    { driverId: params.driverId, httpStatus: 409 },
  );
  if (abortSignal?.aborted) throw abortError();

  assertNoNulBytes(params.binaryPath, 'binaryPath', params.driverId);
  const args = params.args ? [...params.args] : ['--version'];
  for (const arg of args) {
    assertNoNulBytes(arg, 'probe arg', params.driverId);
  }
  const timeoutMs = params.timeoutMs ?? 5_000;
  const { env } = scrubDriverEnvironment(params.sourceEnv ?? process.env);

  return new Promise<BinaryProbeResult>((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const maxBytes = 32 * 1024;
    let child: ChildProcess;

    try {
      child = spawn(params.binaryPath, args, {
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      resolve({
        available: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const pgid = child.pid ?? 0;
    const finish = (result: BinaryProbeResult | ByosDriverError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      if (result instanceof ByosDriverError) reject(result);
      else resolve(result);
    };

    const terminateProbe = () => {
      if (pgid > 0) void terminateProcessGroupWithGrace(pgid, 'SIGTERM', 100).catch(() => {});
    };
    const onAbort = () => {
      terminateProbe();
      finish(abortError());
    };
    const timer = setTimeout(() => {
      terminateProbe();
      finish({
        available: false,
        exitCode: null,
        stdout,
        stderr,
        errorMessage: `Version probe timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < maxBytes) {
        stdout += chunk.toString('utf8').slice(0, maxBytes - stdout.length);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < maxBytes) {
        stderr += chunk.toString('utf8').slice(0, maxBytes - stderr.length);
      }
    });

    child.once('error', (err) => {
      finish({
        available: false,
        exitCode: null,
        stdout,
        stderr,
        errorMessage: err.message,
      });
    });

    child.once('close', (code) => {
      finish({
        available: code === 0,
        exitCode: code,
        stdout,
        stderr,
        errorMessage: code === 0 ? null : `Exited with code ${String(code)}`,
      });
    });

    abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (abortSignal?.aborted) onAbort();
  });
}

export function assertSessionFenceActive(
  driverId: ByosDriverId,
  sessionFence?: SessionFence,
): void {
  if (!sessionFence) return;
  const snapshot = sessionFence.checkSync();
  if (snapshot.revoked || snapshot.heartbeatExpired) {
    throw new ByosDriverError(
      'ERR_SESSION_FENCE_REVOKED',
      `Session fence "${sessionFence.fenceId}" blocked "${driverId}": ${
        snapshot.heartbeatExpired
          ? 'control_heartbeat_expired'
          : snapshot.reason ?? 'revoked'
      }`,
      {
        driverId,
        httpStatus: 409,
        details: {
          fenceId: sessionFence.fenceId,
          sessionId: snapshot.sessionId,
          fenceEpoch: snapshot.fenceEpoch,
          heartbeatExpired: Boolean(snapshot.heartbeatExpired),
        },
      },
    );
  }
}

/**
 * Push-to-pull async queue that exposes a clean `AsyncIterable<T>` with deterministic
 * backpressure-safe ordering, error propagation, and consumer-abort cleanup.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private ended = false;
  private failure: unknown = undefined;
  private hasFailure = false;
  private readonly onConsumerClose?: () => void | Promise<void>;

  constructor(onConsumerClose?: () => void | Promise<void>) {
    this.onConsumerClose = onConsumerClose;
  }

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(err: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.hasFailure = true;
    this.failure = err;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.reject(err);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          const value = this.items.shift()!;
          return Promise.resolve({ value, done: false });
        }
        if (this.hasFailure) {
          const err = this.failure;
          this.hasFailure = false;
          this.failure = undefined;
          return Promise.reject(err);
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
      return: async (): Promise<IteratorResult<T>> => {
        this.ended = true;
        if (this.onConsumerClose) {
          await this.onConsumerClose();
        }
        return { value: undefined as unknown as T, done: true };
      },
    };
  }
}

export interface ManagedRunRegistration {
  readonly runId: string;
  readonly abort: (reason: string) => Promise<void>;
}

interface TrackedGroup {
  isGone(): boolean;
  waitUntilGone(): Promise<void>;
  defaultCleanup?: Promise<void>;
}

export const pendingGroupExits = new WeakMap<AbortSignal, Set<TrackedGroup>>();

/**
 * Spawns a real child process (`shell: false`, isolated POSIX process group) wired to
 * timeout, AbortSignal, SessionFence, and ProcessGroupController.
 */
export function spawnManagedSubprocess(params: {
  readonly driverId: ByosDriverId;
  readonly runId: string;
  readonly binaryPath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly sessionId?: string;
  readonly timeoutMs: number;
  readonly abortSignal?: AbortSignal;
  readonly sessionFence?: SessionFence;
  readonly processGroupController: ProcessGroupController;
  readonly onBeforeTerminate?: (reason: string) => void;
  readonly onFatalInterrupt: (error: ByosDriverError) => void;
}): {
  readonly child: ChildProcess;
  readonly startedAtMs: number;
  readonly terminate: (reason: string) => Promise<void>;
  readonly cleanup: () => void;
} {
  assertNoNulBytes(params.binaryPath, 'binaryPath', params.driverId);
  assertNoNulBytes(params.cwd, 'cwd', params.driverId);
  for (let i = 0; i < params.args.length; i += 1) {
    assertNoNulBytes(params.args[i]!, `args[${i}]`, params.driverId);
  }
  assertSessionFenceActive(params.driverId, params.sessionFence);

  const abortSignal = validatedAbortSignal(params.abortSignal, params.driverId);
  if (abortSignal?.aborted) {
    throw new ByosDriverError(
      'ERR_PROCESS_ABORTED',
      `Execution aborted before spawning "${params.driverId}"`,
      { driverId: params.driverId, httpStatus: 409 },
    );
  }

  const startedAtMs = Date.now();
  let child: ChildProcess;
  try {
    child = spawn(params.binaryPath, [...params.args], {
      cwd: params.cwd,
      env: params.env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    throw new ByosDriverError(
      'ERR_PROCESS_SPAWN_FAILED',
      `Failed to spawn "${params.driverId}" CLI binary: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { driverId: params.driverId, httpStatus: 503, cause: err },
    );
  }

  const pid = child.pid ?? 0;
  let didClose = false;
  const closed = new Promise<void>((resolve) => child.once('close', () => {
    didClose = true;
    resolve();
  }));
  const groups = params.processGroupController;
  const groupHandle =
    pid > 0
      ? groups.registerProcess({
          pid,
          pgid: pid,
          driverId: params.driverId,
          runId: params.runId,
          sessionId: params.sessionId,
        })
      : null;

  if (groupHandle && groups instanceof DefaultProcessGroupController) {
    child.once('close', () => {
      // A CLI may leave descendants behind even after its own stdio closes.
      if (isProcessGroupAlive(groupHandle.pgid)) void groupHandle.terminate().catch(() => {});
      else groups.unregisterProcess(groupHandle);
    });
  }

  let termination: Promise<void> | undefined;
  let cleaned = false;

  const trackTermination = (signal: AbortSignal) => {
    let entries = pendingGroupExits.get(signal);
    if (!entries) {
      entries = new Set();
      pendingGroupExits.set(signal, entries);
    }
    const entry: TrackedGroup = {
      isGone: () => didClose && !isProcessGroupAlive(pid),
      async waitUntilGone() {
        await closed;
        while (isProcessGroupAlive(pid)) {
          await new Promise<void>((resolve) => setTimeout(resolve, 25).unref());
        }
      },
    };
    entries.add(entry);
    void closed.then(() => {
      if (entry.isGone()) entries.delete(entry);
    });
    return entry;
  };

  const terminate = (reason: string) => {
    if (!termination) {
      // Fence and abort hooks can end the stream before the controller settles.
      const entry = abortSignal && pid > 0 ? trackTermination(abortSignal) : undefined;
      termination = terminateOnce(reason);
      if (entry && groups instanceof DefaultProcessGroupController) {
        // Protocol errors trigger fire-and-forget termination. Join close only on success.
        entry.defaultCleanup = termination.then(() => closed, () => {});
      }
      // Some interrupt hooks are fire-and-forget. Awaiting callers still get the original rejection.
      void termination.catch(() => {});
    }
    return termination;
  };
  const terminateOnce = async (reason: string): Promise<void> => {
    try {
      params.onBeforeTerminate?.(reason);
    } catch {
      // best-effort pre-terminate hook (e.g. ACP session/cancel)
    }
    if (groupHandle) {
      try {
        await groupHandle.terminate('SIGTERM', 150);
      } catch (error) {
        // A controller may fail before signaling or after killing the child.
        // On permission denial the owner needs the rejection to retry at shutdown.
        if (isProcessGroupAlive(pid)) {
          if ((error as NodeJS.ErrnoException | null)?.code === 'EPERM') throw error;
          try {
            await terminateProcessGroupWithGrace(pid);
          } catch (fallbackError) {
            if (isProcessGroupAlive(pid)) throw fallbackError;
          }
        }
        await closed;
        throw error;
      }
    } else if (pid > 0) {
      await terminateProcessGroupWithGrace(pid, 'SIGTERM', 150);
    } else {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  };

  const timeoutTimer = setTimeout(() => {
    const err = new ByosDriverError(
      'ERR_PROCESS_TIMEOUT',
      `"${params.driverId}" turn "${params.runId}" timed out after ${params.timeoutMs}ms`,
      {
        driverId: params.driverId,
        httpStatus: 504,
        details: { runId: params.runId, timeoutMs: params.timeoutMs },
      },
    );
    params.onFatalInterrupt(err);
    void terminate('timeout');
  }, params.timeoutMs);
  timeoutTimer.unref();

  const onAbort = () => {
    const err = new ByosDriverError(
      'ERR_PROCESS_ABORTED',
      `"${params.driverId}" turn "${params.runId}" aborted by AbortSignal`,
      {
        driverId: params.driverId,
        httpStatus: 409,
        details: { runId: params.runId },
      },
    );
    params.onFatalInterrupt(err);
    void terminate('abort_signal');
  };
  abortSignal?.addEventListener('abort', onAbort, { once: true });

  const unsubscribeFence = params.sessionFence?.onRevoke?.((snapshot) => {
    const err = new ByosDriverError(
      'ERR_SESSION_FENCE_REVOKED',
      `Session fence "${params.sessionFence?.fenceId}" revoked mid-turn: ${snapshot.reason ?? 'revoked'}`,
      {
        driverId: params.driverId,
        httpStatus: 409,
        details: {
          runId: params.runId,
          fenceEpoch: snapshot.fenceEpoch,
          heartbeatExpired: Boolean(snapshot.heartbeatExpired),
        },
      },
    );
    params.onFatalInterrupt(err);
    void terminate('session_fence_revoked');
  });

  const fencePollTimer = params.sessionFence
    ? setInterval(() => {
        try {
          assertSessionFenceActive(params.driverId, params.sessionFence);
        } catch (err) {
          if (err instanceof ByosDriverError) {
            params.onFatalInterrupt(err);
            void terminate('session_fence_poll_revoked');
          }
        }
      }, 50)
    : null;
  fencePollTimer?.unref();

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timeoutTimer);
    if (fencePollTimer) clearInterval(fencePollTimer);
    abortSignal?.removeEventListener('abort', onAbort);
    unsubscribeFence?.();
  };

  if (abortSignal?.aborted) onAbort();

  return { child, startedAtMs, terminate, cleanup };
}
