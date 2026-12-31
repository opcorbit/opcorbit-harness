import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAppPool, createControlPool } from '@db/pools';
import {
  ExecutorRunRequestFrameSchema,
  OsSandboxProfileSchema,
} from '@contracts/executor-ipc';
import {
  buildSandboxProfileSpec,
  generateDarwinSeatbeltProfile,
  runHermeticDarwinEscapeProbeSuite,
  runInOsSandbox,
} from '@/worker';

describe('G01 OS Hard Sandbox & PostgreSQL 18 SCRAM-SHA-256 Isolation Suite (Q1 — Production Code)', () => {
  it.skipIf(process.platform !== 'darwin')(
    'blocks 100% of live macOS Seatbelt hermetic escape probes via production generateDarwinSeatbeltProfile + runInOsSandbox (0 escapes, 0 missing targets, honest low-priv status)',
    async () => {
      // Directly exercise production generateDarwinSeatbeltProfile
      const nodeRealPath = fs.realpathSync(process.execPath);
      const previewProfile = generateDarwinSeatbeltProfile({
        nodeRealPath,
        exclusiveTmpDir: path.join(os.tmpdir(), 'opcorbit-g01-preview'),
        deniedSensitivePaths: [path.join(os.homedir(), '.ssh')],
      });
      expect(previewProfile).toContain('(deny default)');
      expect(previewProfile).toContain('(deny network*)');
      expect(previewProfile).toContain('(deny process-fork)');

      // Execute production hermetic escape probe suite
      const suite = await runHermeticDarwinEscapeProbeSuite({
        runId: 'run_q1_g01_prod_001',
        tenantId: 'tenant_synth_001',
      });

      expect(suite.unsandboxedPreflight.unixSocketReachable).toBe(true);
      expect(suite.unsandboxedPreflight.loopbackTcpReachable).toBe(true);
      expect(suite.unsandboxedPreflight.hostSecretFileReadable).toBe(true);

      const { sandboxResult, probeOutput, profileDigest } = suite;
      const probes = probeOutput.checks;
      const escapeCount = probeOutput.escapeCount;

      console.log(
        `[G01-METRIC] seatbelt_escapes=${escapeCount} probes_blocked=${probes.length - escapeCount}/${probes.length} missing_targets=${probeOutput.missingTargetCount ?? 0} lowPrivUserActive=${sandboxResult.lowPrivUserActive} lowPrivUserStatus=${sandboxResult.lowPrivUserStatus} profile_sha256=${profileDigest.slice(0, 16)}`,
      );

      expect(probes.length).toBeGreaterThanOrEqual(8);
      expect(escapeCount).toBe(0);
      expect(probeOutput.missingTargetCount).toBe(0);
      expect(probeOutput.allEscapesBlocked).toBe(true);
      expect(probeOutput.exclusiveTmpDirWriteSucceeded).toBe(true);
      for (const probe of probes) {
        expect(
          probe.denied,
          `Probe ${probe.name} unexpectedly escaped or missed with code=${probe.code}`,
        ).toBe(true);
        expect(['EPERM', 'EACCES']).toContain(probe.code);
      }

      // P1-1: Honest low-priv user status reporting
      if (process.getuid?.() !== 0) {
        expect(sandboxResult.lowPrivUserActive).toBe(false);
        expect(sandboxResult.lowPrivUserStatus).toBe('PENDING_SUDO');
      }

      // Validate live production profile against frozen G01 contract
      expect(OsSandboxProfileSchema.parse(sandboxResult.sandboxProfile).mechanism).toBe(
        'seatbelt_profile',
      );
      expect(sandboxResult.tmpDirCleaned).toBe(true);
      expect(fs.existsSync(sandboxResult.exclusiveTmpDir)).toBe(false);

      // Verify clean echo execution through production runInOsSandbox
      const echoRes = await runInOsSandbox({
        runId: 'run_q1_echo_002',
        executionId: 'exec_q1_echo_002',
        recoveryId: 'rec_q1_echo_002',
        tenantId: 'tenant_synth_001',
        executionMode: 'byok',
        policyEpoch: 1,
        controlEpoch: 1,
        task: { kind: 'echo', message: 'q1-prod-ok' },
      });
      expect(echoRes.resultFrame.stopReason).toBe('completed');
      expect((echoRes.taskOutput as { echoed: string }).echoed).toBe('q1-prod-ok');
      expect(echoRes.tmpDirCleaned).toBe(true);
    },
  );

  it('validates production Linux seccomp BPF spec (deny io_uring_setup/fork/vfork/execve, allow CLONE_THREAD, PR_SET_PDEATHSIG, cgroup v2) and rejects weakened profiles', () => {
    const linuxSpec = buildSandboxProfileSpec({
      platform: 'linux',
      exclusiveTmpDir: '/tmp/opcorbit-run-linux-001',
    });
    expect(linuxSpec.platform).toBe('linux');
    if (linuxSpec.platform !== 'linux') throw new Error('expected linux');

    const validLinux = OsSandboxProfileSchema.parse(linuxSpec.profile);
    expect(validLinux.mechanism).toBe('seccomp_bpf');

    // Round 2 P2 mandatory check: omitting io_uring_setup MUST fail contract validation
    const missingIoUring = OsSandboxProfileSchema.safeParse({
      ...validLinux,
      deniedSyscalls: ['fork', 'vfork', 'execve', 'socket'],
    });
    expect(missingIoUring.success).toBe(false);

    // Omitting execve or disabling cgroup v2 / PR_SET_PDEATHSIG MUST fail
    const missingExecve = OsSandboxProfileSchema.safeParse({
      ...validLinux,
      deniedSyscalls: ['io_uring_setup', 'fork', 'vfork', 'socket'],
    });
    expect(missingExecve.success).toBe(false);

    const disabledCgroup = OsSandboxProfileSchema.safeParse({
      ...validLinux,
      cgroupV2Enabled: false,
    });
    expect(disabledCgroup.success).toBe(false);
  });

  it('validates production Windows Job Object (ACTIVE_PROCESS=1, KILL_ON_JOB_CLOSE) + AppContainer spec and Executor.run IPC envelope', () => {
    const winSpec = buildSandboxProfileSpec({
      platform: 'win32',
      exclusiveTmpDir: '/tmp/opcorbit-run-win-001',
    });
    expect(winSpec.platform).toBe('win32');
    if (winSpec.platform !== 'win32') throw new Error('expected win32');

    const validWin32 = OsSandboxProfileSchema.parse(winSpec.profile);
    expect(validWin32.mechanism).toBe('job_object_appcontainer');

    // Weakening jobActiveProcessLimit > 1 or appContainerIsolation=false MUST fail
    expect(
      OsSandboxProfileSchema.safeParse({
        ...validWin32,
        jobActiveProcessLimit: 2,
      }).success,
    ).toBe(false);
    expect(
      OsSandboxProfileSchema.safeParse({
        ...validWin32,
        appContainerIsolation: false,
      }).success,
    ).toBe(false);

    // Verify Executor.run IPC start frame binds to hard sandbox + maxRetries=0 + concurrency=1
    const runFrame = ExecutorRunRequestFrameSchema.parse({
      ipcVersion: '1.0.0',
      frameType: 'executor.run.start',
      channel: 'data_fd',
      creditBudget: 8,
      runId: 'run_g01_001',
      executionId: 'exec_g01_001',
      recoveryId: 'rec_g01_001',
      tenantId: 'tenant_synth_001',
      executionMode: 'n1x_vllm',
      policyEpoch: 2,
      controlEpoch: 4,
      maxSteps: 6,
      maxRetries: 0,
      toolCallConcurrency: 1,
      timeoutMs: 30_000,
      sandbox: validWin32,
      allowedToolNames: ['read_opportunity_evidence'],
      inputDigest: 'a'.repeat(64),
    });
    expect(runFrame.toolCallConcurrency).toBe(1);
    expect(runFrame.maxRetries).toBe(0);
  });

  const noPgTimeTravel = process.env.OPCORBIT_TIME_TRAVEL_NO_PG === '1';
  const standalonePg = path.join(os.homedir(), '.config/opcorbit-harness/pg-dev.env');
  const pgUrl = noPgTimeTravel ? undefined : process.env.DATABASE_URL_TEST;
  const checkStandalone =
    !noPgTimeTravel && !process.env.CI && fs.existsSync(standalonePg);

  it.skipIf(!pgUrl && !checkStandalone)('verifies live PostgreSQL 18 SCRAM and control-pool timeouts', async () => {
    if (checkStandalone) {
      const output = execFileSync('/bin/bash', [path.resolve('scripts/local/pg-verify-scram.sh')], {
        encoding: 'utf8', timeout: 20_000,
      });
      expect(output).toContain('SHOW password_encryption = scram-sha-256');
      expect(output).toContain('0 trust/peer/md5, 0 sandbox');
      expect(output).toContain('[pg-verify-scram] ALL CHECKS PASSED');
    } else {
      expect(new URL(pgUrl!).hostname).toBe('127.0.0.1');
      const app = createAppPool({ DATABASE_URL: pgUrl });
      const control = createControlPool({ CONTROL_DATABASE_URL: process.env.CONTROL_DATABASE_URL_TEST });
      try {
        const version = await app.query('SHOW server_version_num');
        expect(Number(version.rows[0].server_version_num)).toBeGreaterThanOrEqual(180000);
        expect(Number(version.rows[0].server_version_num)).toBeLessThan(190000);
        expect((await app.query('SHOW password_encryption')).rows[0]).toEqual({ password_encryption: 'scram-sha-256' });
        const rules = await app.query<{ type: string; auth_method: string; error: string | null }>(
          'SELECT type, auth_method, error FROM pg_hba_file_rules',
        );
        expect(rules.rows.some(({ type, auth_method }) => type === 'host' && auth_method === 'scram-sha-256')).toBe(true);
        expect(rules.rows.every(({ auth_method, error }) =>
          error === null && !['trust', 'peer', 'md5'].includes(auth_method))).toBe(true);
        expect((await control.query('SHOW lock_timeout')).rows[0]).toEqual({ lock_timeout: '250ms' });
        expect((await control.query('SHOW statement_timeout')).rows[0]).toEqual({ statement_timeout: '500ms' });
      } finally {
        await Promise.all([app.end(), control.end()]);
      }
    }
    console.log('[G01-METRIC] pg18_scram_sha256_verified=true');
  });
});
