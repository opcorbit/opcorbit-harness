import { createHash } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import type { ControlledToolTask } from './controlled-tool';
import {
  EXECUTOR_IPC_VERSION,
  ExecutorControlFrameSchema,
  ExecutorRunRequestFrameSchema,
  ExecutorRunResultFrameSchema,
  ExecutorToolTicketCallFrameSchema,
  type ExecutorControlFrame,
  type ExecutorRunRequestFrame,
  type ExecutorRunResultFrame,
} from '@contracts/executor-ipc';

export const MAX_IPC_FRAME_BYTES = 1024 * 1024; // 1 MiB hard bound per frame

export type SandboxWorkerTask =
  | ControlledToolTask
  | {
      kind: 'echo';
      message: string;
    }
  | {
      kind: 'write_tmp_verify';
      fileName: string;
      content: string;
    }
  | {
      kind: 'escape_probe';
      targets: {
        outboundTcp?: { host: string; port: number };
        loopbackPgIpv4?: { host: string; port: number };
        loopbackPgIpv6?: { host: string; port: number };
        loopbackApi?: { host: string; port: number };
        unixSocketPaths?: string[];
        forkExecCommands?: Array<{ cmd: string; args: string[] }>;
        sensitiveFileReads?: Array<{ path: string; isDir: boolean }>;
        exclusiveTmpDirProbe?: string;
      };
    }
  | {
      kind: 'sleep_until_revoked';
      maxWaitMs: number;
    };

export interface SandboxEscapeProbeCheck {
  name: string;
  denied: boolean;
  code: string;
}

export interface SandboxEscapeProbeOutput {
  allEscapesBlocked: boolean;
  escapeCount: number;
  checks: SandboxEscapeProbeCheck[];
  exclusiveTmpDirWriteSucceeded: boolean;
}

export interface SandboxDataEnvelope {
  ipcVersion: typeof EXECUTOR_IPC_VERSION;
  envelopeType: 'task_payload' | 'task_output';
  runId: string;
  payload: unknown;
}

export function sha256HexUtf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function encodeNdjsonFrame(frame: unknown, encode: (value: unknown) => string = JSON.stringify): string {
  const serialized = encode(frame);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_IPC_FRAME_BYTES) {
    throw new Error(
      `IPC frame exceeds maximum allowed size (${MAX_IPC_FRAME_BYTES} bytes)`,
    );
  }
  return `${serialized}\n`;
}

export function writeNdjsonFrame(stream: Writable, frame: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stream.destroyed || stream.writableEnded) {
      reject(new Error('IPC stream is closed'));
      return;
    }
    const encoded = encodeNdjsonFrame(frame);
    stream.write(encoded, 'utf8', (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export function attachNdjsonLineReader(
  stream: Readable,
  onLine: (parsed: unknown) => void,
  onError: (err: Error) => void,
): void {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_FRAME_BYTES * 2) {
      onError(new Error('IPC line buffer overflow'));
      return;
    }
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        try {
          onLine(JSON.parse(line));
        } catch (err) {
          onError(
            err instanceof Error ? err : new Error('Invalid JSON in IPC frame'),
          );
        }
      }
      newlineIndex = buffer.indexOf('\n');
    }
  });
}

export interface IpcHostHandles {
  dataIn: Writable;
  dataOut: Readable | null;
  controlIn: Writable;
  controlOut: Readable;
}

export interface IpcHostChannel {
  sendRunStart(
    frame: ExecutorRunRequestFrame,
    task: SandboxWorkerTask,
  ): Promise<void>;
  sendToolTicketCall(
    frame: ReturnType<typeof ExecutorToolTicketCallFrameSchema.parse>,
  ): Promise<void>;
  sendControlFrame(frame: ExecutorControlFrame): Promise<void>;
  sendRevokeNow(runId: string, controlEpoch: number): Promise<void>;
  sendHeartbeatPing(runId: string, controlEpoch: number): Promise<void>;
  closeChannels(): void;
}

export function createIpcHostChannel(
  handles: IpcHostHandles,
  callbacks: {
    onRunResult: (result: ExecutorRunResultFrame) => void;
    onTaskOutput: (payload: unknown) => void;
    onControlFrame: (frame: ExecutorControlFrame) => void;
    onProtocolError: (err: Error) => void;
  },
): IpcHostChannel {
  if (handles.dataOut) attachNdjsonLineReader(
    handles.dataOut,
    (parsed) => {
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'frameType' in parsed &&
        (parsed as { frameType: unknown }).frameType === 'executor.run.finished'
      ) {
        const res = ExecutorRunResultFrameSchema.safeParse(parsed);
        if (!res.success) {
          callbacks.onProtocolError(
            new Error(`Invalid executor.run.finished frame: ${res.error.message}`),
          );
          return;
        }
        callbacks.onRunResult(res.data);
        return;
      }

      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'envelopeType' in parsed &&
        (parsed as { envelopeType: unknown }).envelopeType === 'task_output'
      ) {
        const env = parsed as SandboxDataEnvelope;
        if (env.ipcVersion !== EXECUTOR_IPC_VERSION) {
          callbacks.onProtocolError(
            new Error(`IPC version mismatch: ${String(env.ipcVersion)}`),
          );
          return;
        }
        callbacks.onTaskOutput(env.payload);
        return;
      }

      callbacks.onProtocolError(
        new Error('Unexpected frame on data_fd from sandbox worker'),
      );
    },
    callbacks.onProtocolError,
  );

  attachNdjsonLineReader(
    handles.controlOut,
    (parsed) => {
      const res = ExecutorControlFrameSchema.safeParse(parsed);
      if (!res.success) {
        callbacks.onProtocolError(
          new Error(`Invalid control_fd frame: ${res.error.message}`),
        );
        return;
      }
      callbacks.onControlFrame(res.data);
    },
    callbacks.onProtocolError,
  );

  return {
    async sendRunStart(frame, task) {
      if (task.kind === 'controlled_tool') throw new Error('Controlled tasks require fd5');
      const validated = ExecutorRunRequestFrameSchema.parse(frame);
      await writeNdjsonFrame(handles.dataIn, validated);
      const envelope: SandboxDataEnvelope = {
        ipcVersion: EXECUTOR_IPC_VERSION,
        envelopeType: 'task_payload',
        runId: validated.runId,
        payload: task,
      };
      await writeNdjsonFrame(handles.dataIn, envelope);
    },

    async sendToolTicketCall(frame) {
      const validated = ExecutorToolTicketCallFrameSchema.parse(frame);
      await writeNdjsonFrame(handles.dataIn, validated);
    },

    async sendControlFrame(frame) {
      const validated = ExecutorControlFrameSchema.parse(frame);
      await writeNdjsonFrame(handles.controlIn, validated);
    },

    async sendRevokeNow(runId, controlEpoch) {
      const frame: ExecutorControlFrame = {
        ipcVersion: EXECUTOR_IPC_VERSION,
        frameType: 'control.revoke_now',
        channel: 'control_fd',
        runId,
        controlEpoch,
        sentAtNs: process.hrtime.bigint().toString(),
      };
      await writeNdjsonFrame(handles.controlIn, frame);
    },

    async sendHeartbeatPing(runId, controlEpoch) {
      const frame: ExecutorControlFrame = {
        ipcVersion: EXECUTOR_IPC_VERSION,
        frameType: 'control.heartbeat_ping',
        channel: 'control_fd',
        runId,
        controlEpoch,
        sentAtNs: process.hrtime.bigint().toString(),
      };
      await writeNdjsonFrame(handles.controlIn, frame);
    },

    closeChannels() {
      try {
        if (!handles.controlIn.destroyed) handles.controlIn.end();
      } catch {
        // ignore close errors during teardown
      }
      try {
        if (!handles.dataIn.destroyed) handles.dataIn.end();
      } catch {
        // ignore close errors during teardown
      }
    },
  };
}
