import { vi } from 'vitest';
import { EXECUTOR_IPC_VERSION } from '@contracts/executor-ipc';
import { buildLinuxSandboxSpec } from '@/worker/sandbox-profiles';
import * as runner from '@/worker/sandbox-runner';

/** Exercises code after a sandbox completion in route tests. Native enforcement has separate tests. */
export function fixtureSandboxCompletion() {
  const location = '/synthetic-sandbox-fixture';
  const sandboxProfile = buildLinuxSandboxSpec({ exclusiveTmpDir: location }).profile;
  return vi.spyOn(runner, 'runInOsSandbox').mockImplementation(async (input) => {
    if (input.task.kind !== 'echo') throw new Error('Expected an echo sandbox task');
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      resultFrame: {
        ipcVersion: EXECUTOR_IPC_VERSION, frameType: 'executor.run.finished', channel: 'data_fd',
        runId: input.runId, executionId: input.executionId, stopReason: 'completed',
        outputDigest: null, toolCallsExecuted: 0, finishedAt: new Date().toISOString(),
      },
      taskOutput: null, sandboxProfile, exclusiveTmpDir: location,
      tmpDirCleaned: true, exitCode: 0, signal: null, stderr: '', controlFramesReceived: [],
      lowPrivUserActive: false, lowPrivUserStatus: 'PENDING_SUDO', hostUid: null, childUid: null,
    };
  });
}
