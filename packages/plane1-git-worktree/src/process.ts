import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ProcessExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export interface ProcessExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export interface ProcessRunner {
  run(
    command: string,
    args: readonly string[],
    options?: ProcessExecOptions,
  ): Promise<ProcessExecResult>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MiB

/**
 * Default safe process runner backed strictly by `child_process.execFile`
 * with `shell: false` (zero shell interpolation, argv array only).
 */
export class SafeExecFileRunner implements ProcessRunner {
  async run(
    command: string,
    args: readonly string[],
    options: ProcessExecOptions = {},
  ): Promise<ProcessExecResult> {
    try {
      const { stdout, stderr } = await execFileAsync(command, [...args], {
        cwd: options.cwd,
        env: {
          ...process.env,
          ...options.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_MESSAGES: 'C',
        },
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8',
      });
      return {
        exitCode: 0,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
      };
    } catch (err) {
      const execErr = err as {
        code?: number | string;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        message?: string;
      };
      const stdout =
        typeof execErr.stdout === 'string'
          ? execErr.stdout
          : Buffer.isBuffer(execErr.stdout)
            ? execErr.stdout.toString('utf8')
            : '';
      const stderr =
        typeof execErr.stderr === 'string'
          ? execErr.stderr
          : Buffer.isBuffer(execErr.stderr)
            ? execErr.stderr.toString('utf8')
            : (execErr.message ?? '');

      if (typeof execErr.code === 'number') {
        return {
          exitCode: execErr.code,
          stdout,
          stderr,
        };
      }
      return {
        exitCode: null,
        stdout,
        stderr,
        errorCode: typeof execErr.code === 'string' ? execErr.code : 'EXEC_ERROR',
      };
    }
  }
}

export const defaultProcessRunner: ProcessRunner = new SafeExecFileRunner();
