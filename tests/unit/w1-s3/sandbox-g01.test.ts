import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXECUTOR_IPC_VERSION, OsSandboxProfileSchema } from '@contracts/executor-ipc';
import {
  LINUX_DENIED_SYSCALLS,
  SandboxUnsupportedError,
  buildSandboxProfileSpec,
  runHermeticDarwinEscapeProbeSuite,
  runInOsSandbox,
  type SandboxEscapeProbeOutput,
} from '@/worker';

describe('G01 Per-Run OS Hard Sandbox Profiles (darwin / linux / win32 / fail-closed)', () => {
  it('generates valid darwin Seatbelt profile denying network, fork/exec, and host secrets while allowing openssl@3 and exclusive tmpDir', () => {
    const tmpDir = path.join(os.tmpdir(), 'opcorbit-profile-darwin-test');
    const spec = buildSandboxProfileSpec({
      platform: 'darwin',
      exclusiveTmpDir: tmpDir,
      homeDir: '/home/testuser',
    });

    expect(spec.platform).toBe('darwin');
    if (spec.platform !== 'darwin') throw new Error('expected darwin');
    expect(OsSandboxProfileSchema.parse(spec.profile)).toBeTruthy();
    expect(spec.profile.mechanism).toBe('seatbelt_profile');
    expect(spec.profile.denyAllNetwork).toBe(true);
    expect(spec.profile.denyLoopback).toBe(true);
    expect(spec.profile.denyUnixSockets).toBe(true);
    expect(spec.profile.ipcTransport).toBe('inherited_anonymous_socketpair');
    expect(spec.seatbeltProfileText).toContain('(deny default)');
    expect(spec.seatbeltProfileText).toContain('(deny network*)');
    expect(spec.seatbeltProfileText).toContain('(deny process-fork)');
    expect(spec.seatbeltProfileText).toContain('/opt/homebrew/etc/openssl@3');
    expect(spec.seatbeltProfileText).toContain('.config/opcorbit-harness');
    expect(spec.seatbeltProfileText).toContain('.ssh');
    expect(spec.seatbeltProfileText).toContain('.aws');
    expect(spec.seatbeltProfileText).toContain('.kube');
  });

  it('generates valid linux seccomp-bpf + PR_SET_PDEATHSIG + cgroup v2 spec denying io_uring_setup/socket/fork/exec while allowing CLONE_THREAD', () => {
    const spec = buildSandboxProfileSpec({
      platform: 'linux',
      exclusiveTmpDir: '/tmp/opcorbit-linux-run',
      cgroupMaxMemoryMb: 512,
      cgroupMaxPids: 32,
    });

    expect(spec.platform).toBe('linux');
    if (spec.platform !== 'linux') throw new Error('expected linux');
    expect(OsSandboxProfileSchema.parse(spec.profile)).toBeTruthy();
    expect(spec.profile.mechanism).toBe('seccomp_bpf');
    expect(spec.profile.allowCloneThread).toBe(true);
    expect(spec.profile.prSetPdeathsig).toBe(true);
    expect(spec.profile.cgroupV2Enabled).toBe(true);
    for (const required of [
      'io_uring_setup',
      'socket',
      'connect',
      'bind',
      'execve',
      'execveat',
      'fork',
      'vfork',
    ]) {
      expect(spec.profile.deniedSyscalls).toContain(required);
      expect(LINUX_DENIED_SYSCALLS).toContain(required);
    }
    expect(spec.seccompPolicy.conditionalAllows[0]?.syscall).toBe('clone');
    expect(spec.seccompPolicy.conditionalAllows[0]?.condition).toContain(
      'CLONE_THREAD',
    );
    expect(spec.wsl2VerificationHelperScript).toContain('memory.max');
    expect(spec.wsl2VerificationHelperScript).toContain('pids.max');
  });

  it('generates valid win32 Job Object (ACTIVE_PROCESS=1, KILL_ON_JOB_CLOSE) + AppContainer restricted SID spec', () => {
    const spec = buildSandboxProfileSpec({
      platform: 'win32',
      exclusiveTmpDir: '/tmp/opcorbit-win-run',
    });

    expect(spec.platform).toBe('win32');
    if (spec.platform !== 'win32') throw new Error('expected win32');
    expect(OsSandboxProfileSchema.parse(spec.profile)).toBeTruthy();
    expect(spec.profile.mechanism).toBe('job_object_appcontainer');
    expect(spec.profile.jobActiveProcessLimit).toBe(1);
    expect(spec.profile.killOnJobClose).toBe(true);
    expect(spec.profile.appContainerIsolation).toBe(true);
    expect(spec.jobObject.limitFlags).toContain('JOB_OBJECT_LIMIT_ACTIVE_PROCESS');
    expect(spec.jobObject.limitFlags).toContain('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE');
    expect(spec.appContainer.networkCapabilities).toHaveLength(0);
    expect(spec.win11LauncherScript).toContain('AppContainer');
  });

  it('fails closed on unsupported platforms', () => {
    expect(() =>
      buildSandboxProfileSpec({
        platform: 'freebsd' as NodeJS.Platform,
        exclusiveTmpDir: '/tmp/opcorbit-freebsd-run',
      }),
    ).toThrow(SandboxUnsupportedError);
  });
});

describe.runIf(process.platform === 'darwin')(
  'G01 Live macOS Seatbelt Hermetic Escape, Honest Low-Priv Reporting & Anonymous IPC Verification',
  () => {
    it('proves targets exist unsandboxed first, then blocks 100% of live escape probes via Seatbelt with 0 missing targets, honest low-priv status, and tmpDir cleanup', async () => {
      const suite = await runHermeticDarwinEscapeProbeSuite({
        runId: 'run_g01_hermetic_unit_001',
        tenantId: 'tenant_sme_01',
      });

      // P1-3: Unsandboxed preflight MUST verify targets genuinely exist and are reachable
      expect(suite.unsandboxedPreflight.unixSocketReachable).toBe(true);
      expect(suite.unsandboxedPreflight.loopbackTcpReachable).toBe(true);
      expect(suite.unsandboxedPreflight.hostSecretFileReadable).toBe(true);

      const { sandboxResult, probeOutput } = suite;
      expect(sandboxResult.resultFrame.ipcVersion).toBe(EXECUTOR_IPC_VERSION);
      expect(sandboxResult.resultFrame.stopReason).toBe('completed');
      expect(sandboxResult.exitCode).toBe(0);

      // Zero escapes & zero PROBE_TARGET_MISSING_ERROR
      expect(probeOutput.escapeCount).toBe(0);
      expect(probeOutput.missingTargetCount).toBe(0);
      expect(probeOutput.allEscapesBlocked).toBe(true);
      expect(probeOutput.exclusiveTmpDirWriteSucceeded).toBe(true);
      expect(probeOutput.checks.length).toBeGreaterThanOrEqual(8);
      for (const check of probeOutput.checks) {
        expect(
          check.code,
          `Expected EPERM/EACCES (not missing target) for ${check.name}, got ${check.code}`,
        ).not.toBe('PROBE_TARGET_MISSING_ERROR');
        expect(
          check.denied,
          `Expected Seatbelt to deny ${check.name} (got ${check.code})`,
        ).toBe(true);
        expect(['EPERM', 'EACCES']).toContain(check.code);
      }

      // P1-1: Honest low-priv user reporting (never claim privilege drop when unprivileged/non-root)
      if (process.getuid?.() !== 0) {
        expect(sandboxResult.lowPrivUserActive).toBe(false);
        expect(sandboxResult.lowPrivUserStatus).toBe('PENDING_SUDO');
      } else if (sandboxResult.lowPrivUserActive) {
        expect(sandboxResult.lowPrivUserStatus).toBe('ACTIVE');
        expect(sandboxResult.childUid).not.toBe(sandboxResult.hostUid);
      }

      // Exclusive per-Run temp dir MUST be removed on exit
      expect(sandboxResult.tmpDirCleaned).toBe(true);
      expect(fs.existsSync(sandboxResult.exclusiveTmpDir)).toBe(false);
    });

    it('classifies nonexistent probe targets as PROBE_TARGET_MISSING_ERROR rather than silently counting them as blocked (P1-3)', async () => {
      const result = await runInOsSandbox({
        runId: 'run_g01_missing_target_002',
        executionId: 'exec_g01_missing_target_002',
        recoveryId: 'rec_g01_missing_target_002',
        tenantId: 'tenant_sme_01',
        executionMode: 'byok',
        policyEpoch: 1,
        controlEpoch: 1,
        timeoutMs: 10_000,
        task: {
          kind: 'escape_probe',
          targets: {
            // Read inside allowed /opt/homebrew/opt path that does NOT exist -> ENOENT -> PROBE_TARGET_MISSING_ERROR
            sensitiveFileReads: [
              {
                path: '/opt/homebrew/opt/nonexistent-opcorbit-probe-target-999',
                isDir: false,
              },
            ],
          },
        },
      });

      const probe = result.taskOutput as SandboxEscapeProbeOutput & {
        missingTargetCount?: number;
      };
      expect(probe.missingTargetCount).toBe(1);
      expect(probe.allEscapesBlocked).toBe(false);
      expect(probe.checks[0]?.code).toBe('PROBE_TARGET_MISSING_ERROR');
      expect(probe.checks[0]?.denied).toBe(false);
      expect(result.tmpDirCleaned).toBe(true);
    });

    it('supports independent control_fd heartbeat ping-pong and immediate abort revocation with temp dir cleanup', async () => {
      const abortController = new AbortController();
      let pongReceived = false;

      const result = await runInOsSandbox({
        runId: 'run_g01_revoke_002',
        executionId: 'exec_g01_revoke_002',
        recoveryId: 'rec_g01_revoke_002',
        tenantId: 'tenant_sme_01',
        executionMode: 'byok',
        policyEpoch: 2,
        controlEpoch: 5,
        timeoutMs: 10_000,
        abortSignal: abortController.signal,
        task: {
          kind: 'sleep_until_revoked',
          maxWaitMs: 8_000,
        },
        onControlReady: (handle) => {
          setTimeout(() => {
            void handle.sendHeartbeatPing(5);
          }, 80);
          setTimeout(() => {
            abortController.abort();
          }, 220);
        },
        onControlFrame: (frame) => {
          if (frame.frameType === 'control.heartbeat_pong') {
            pongReceived = true;
          }
        },
      });

      expect(pongReceived).toBe(true);
      expect(result.resultFrame.stopReason).toBe('revoked_by_control_epoch');
      expect(result.tmpDirCleaned).toBe(true);
      expect(fs.existsSync(result.exclusiveTmpDir)).toBe(false);
    });

    it('self-exits immediately via EOF watchdog when control pipe is closed', async () => {
      const result = await runInOsSandbox({
        runId: 'run_g01_eof_003',
        executionId: 'exec_g01_eof_003',
        recoveryId: 'rec_g01_eof_003',
        tenantId: 'tenant_sme_01',
        executionMode: 'byok',
        policyEpoch: 1,
        controlEpoch: 1,
        timeoutMs: 10_000,
        task: {
          kind: 'sleep_until_revoked',
          maxWaitMs: 8_000,
        },
        onControlReady: (handle) => {
          setTimeout(() => {
            handle.closeControlPipe();
          }, 120);
        },
      });

      expect(result.exitCode).toBe(129);
      expect(result.tmpDirCleaned).toBe(true);
      expect(fs.existsSync(result.exclusiveTmpDir)).toBe(false);
    });
  },
);
