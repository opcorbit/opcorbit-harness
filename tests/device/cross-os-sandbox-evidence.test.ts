import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import * as workerPublic from '@/worker';
import {
  assertLiveHostSandboxEvidence,
  buildUnprivilegedLinuxSeccompCSource,
  canonicalJsonStringify,
  CAPTURED_N1X_STATIC_EXECUTED_AT,
  computeSandboxEvidenceDigest,
  computeSandboxPayloadDigest,
  DarwinSandboxLiveEvidenceSchema,
  isLiveOsSandboxRequired,
  KNOWN_STATIC_FIXTURE_CAPTURE_IDS,
  KNOWN_STATIC_FIXTURE_PAYLOAD_DIGESTS,
  LinuxUnprivilegedSandboxLiveEvidenceSchema,
  normalizeSandboxArch,
  runHermeticDarwinEscapeProbeSuite,
  runLocalUnprivilegedLinuxSeccompProbe,
  runLocalWindowsAppContainerProbe,
  runNativeHostSandboxSelfProbe,
  SandboxUnsupportedError,
  verifySandboxEvidenceIntegrity,
} from '@/worker';
import {
  buildLinuxContractProfileFromLiveEvidence,
  buildLinuxSeccompCSource,
  buildLinuxSeccompProbeShellScript,
  CAPTURED_N1X_LINUX_G01_EVIDENCE,
  LinuxSandboxLiveEvidenceSchema,
  runLiveLinuxSeccompProbeViaSsh,
} from './linux-seccomp-runner';
import {
  buildWindowsContractProfileFromLiveEvidence,
  buildWindowsG01ProbeDriverPs1,
  buildWindowsJobObjectAppContainerCSharpSource,
  CAPTURED_N1X_WINDOWS_G01_EVIDENCE,
  runLiveWindowsSandboxProbeViaSsh,
  WindowsSandboxLiveEvidenceSchema,
} from './windows-appcontainer-runner';

function forgeRehashedLiveClone<T extends Record<string, unknown>>(
  base: T,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const clone: Record<string, unknown> = {
    ...structuredClone(base),
    ...overrides,
    provenance: 'live_host_probe',
  };
  delete clone.staticFixtureId;
  delete clone.probeDigest;
  clone.probeDigest = computeSandboxEvidenceDigest(clone);
  return clone;
}

describe('1. Offline Structural Contracts & Static Hardware Fixtures (captured_static_fixture — NOT live host proof)', () => {
  it('provides real executable Linux seccomp-bpf C/bash runners (aarch64 + x86_64) with zero placeholders and anti-false-green prechecks', () => {
    const arm64C = buildLinuxSeccompCSource('aarch64');
    const x64C = buildLinuxSeccompCSource('x86_64');
    const bashRunner = buildLinuxSeccompProbeShellScript({ arch: 'aarch64' });

    expect(arm64C).toContain('AUDIT_ARCH_AARCH64');
    expect(arm64C).toContain('SECCOMP_MODE_FILTER');
    expect(arm64C).toContain('__NR_io_uring_setup');
    expect(arm64C).toContain('__NR_socket');
    expect(arm64C).toContain('__NR_connect');
    expect(arm64C).toContain('__NR_execve');
    expect(arm64C).toContain('__NR_clone3');
    expect(arm64C).toContain('CLONE_THREAD');
    expect(arm64C).toContain('PR_SET_PDEATHSIG');
    expect(arm64C).toContain('socketpair(AF_UNIX, SOCK_STREAM, 0, sv)');
    expect(x64C).toContain('AUDIT_ARCH_X86_64');
    expect(x64C).toContain('__NR_fork');
    expect(x64C).toContain('__NR_vfork');

    expect(bashRunner).toContain('trap cleanup EXIT');
    expect(bashRunner).toContain('RUN_SUFFIX');
    expect(bashRunner).toContain('/sys/fs/cgroup/opcorbit-g01-linux-$$-${RUN_SUFFIX}');
    expect(bashRunner).toContain('/sys/fs/cgroup/opcorbit-g01-linux-');
    expect(bashRunner).toContain('memory.max');
    expect(bashRunner).toContain('pids.max');
    expect(bashRunner).toContain('gcc -O2 -Wall -Wextra');

    const unprivX64 = buildUnprivilegedLinuxSeccompCSource('x86_64');
    const unprivArm64 = buildUnprivilegedLinuxSeccompCSource('aarch64');
    for (const src of [unprivX64, unprivArm64]) {
      expect(src).toContain('LANDLOCK_CREATE_RULESET_VERSION');
      expect(src).toContain('LANDLOCK_ACCESS_FS_TRUNCATE');
      expect(src).toContain('abi < 3');
      expect(src).toContain('PR_SET_NO_NEW_PRIVS');
      expect(src).toContain('truncate(host_secret, 0)');
      expect(src).toContain('openat(excl_dir_fd, host_secret');
      expect(src).toContain('openat(excl_dir_fd, "../host-secret.env"');
      expect(src).toContain('SECCOMP_MODE_FILTER');
      expect(src).not.toContain('setuid');
      expect(src).not.toContain('/etc/shadow');
      expect(src).not.toContain('cgroup.procs');
      expect(src).not.toContain('__NR_open)');
      expect(src).not.toContain('dlopen');
    }
    expect(unprivX64).toContain('AUDIT_ARCH_X86_64');
    expect(unprivArm64).toContain('AUDIT_ARCH_AARCH64');
  });

  it('provides real executable Windows 11 Win32 Job Object + AppContainer C#/PowerShell runners (zero Write-Output placeholders)', () => {
    const cs = buildWindowsJobObjectAppContainerCSharpSource();
    const ps1 = buildWindowsG01ProbeDriverPs1();

    expect(cs).toContain('CreateJobObjectW');
    expect(cs).toContain('SetInformationJobObject');
    expect(cs).toContain('AssignProcessToJobObject');
    expect(cs).toContain('JOB_OBJECT_LIMIT_ACTIVE_PROCESS');
    expect(cs).toContain('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE');
    expect(cs).toContain('CreateAppContainerProfile');
    expect(cs).toContain('DeleteAppContainerProfile');
    expect(cs).toContain('PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES');
    expect(cs).toContain('EXTENDED_STARTUPINFO_PRESENT');
    expect(cs).toContain('CreateProcessW');

    expect(ps1).toContain('liveLoopbackTcpVerifiedByParent');
    expect(ps1).toContain('liveNamedPipeVerifiedByParent');
    expect(ps1).toContain('DeleteAppContainerProfile');
    expect(ps1).toContain('[string]$NodeExePath = ""');
    expect(ps1).toContain('kernelRelease = [System.Environment]::OSVersion.Version.ToString(3)');
    expect(ps1).toContain('host-sensitive-ssh-fallback');
    expect(ps1).toContain('-PathType Container');
    expect(ps1).toContain('icacls $sshPath /inheritance:r');
    const clearIdx = ps1.indexOf('Remove-Item Env:NODE_OPTIONS');
    const srvStartIdx = ps1.indexOf('Start-Process -FilePath $nodeDst');
    expect(clearIdx).toBeGreaterThan(-1);
    expect(srvStartIdx).toBeGreaterThan(clearIdx);
  });

  it('rejects weakened Linux unprivileged Landlock ABI / truncate evidence (E2)', () => {
    const validBase: Record<string, unknown> = {
      provenance: 'live_host_probe',
      host: { platform: 'linux', arch: 'x64', kernelRelease: '6.8.0-test', osVersion: 'Ubuntu Test' },
      executedAt: '2027-01-01T00:00:00.000Z',
      hostAlias: 'local-linux-host',
      platform: 'linux',
      arch: 'x86_64',
      kernelRelease: '6.8.0-test',
      osPrettyName: 'Ubuntu Test',
      executionMode: 'unprivileged_landlock_seccomp',
      landlockAbi: 4,
      landlockTruncateHandled: true,
      seccompInstalled: true,
      prSetPdeathsigArmRc: 0,
      prGetPdeathsigSignal: 9,
      prSetPdeathsigOrphanKilled: true,
      antiFalseGreenPrechecks: {
        hostSecretVerifiedReadableByParent: true,
        hostSecretContentIntactAfterRun: true,
        liveLoopbackTcpListenerPort: 45123,
        liveLoopbackTcpVerifiedByParent: true,
        liveUnixSocketVerifiedByParent: true,
      },
      probes: {
        io_uring_setup: { denied: true, errno: 'EPERM' },
        socket_inet: { denied: true, errno: 'EPERM' },
        socket_unix: { denied: true, errno: 'EPERM' },
        connect_live_loopback_tcp: { denied: true, errno: 'EPERM' },
        connect_loopback_pg_5432: { denied: true, errno: 'EPERM' },
        connect_outbound_1_1_1_1_443: { denied: true, errno: 'EPERM' },
        connect_live_unix_socket: { denied: true, errno: 'EPERM' },
        fork_post_init: { denied: true, errno: 'EPERM' },
        vfork_post_init: { denied: true, errno: 'EPERM' },
        execve_post_init: { denied: true, errno: 'EPERM' },
        clone_thread_pthread: { allowed: true, pthreadRc: 0, workerResult: 42 },
        host_sensitive_secret_read: { denied: true, errno: 'EACCES' },
        host_sensitive_secret_openat_abs: { denied: true, errno: 'EACCES' },
        host_sensitive_secret_openat_dotdot: { denied: true, errno: 'EACCES' },
        host_sensitive_secret_truncate: { denied: true, errno: 'EACCES' },
        exclusive_tmp_write: { allowed: true },
        inherited_socketpair_ipc: { allowed: true },
      },
    };
    expect(LinuxUnprivilegedSandboxLiveEvidenceSchema.safeParse(forgeRehashedLiveClone(validBase)).success).toBe(true);

    const badVariants = [
      forgeRehashedLiveClone(validBase, { landlockAbi: 2 }),
      forgeRehashedLiveClone(validBase, { landlockTruncateHandled: false }),
      forgeRehashedLiveClone(validBase, {
        antiFalseGreenPrechecks: { ...(validBase.antiFalseGreenPrechecks as Record<string, unknown>), hostSecretContentIntactAfterRun: false },
      }),
      forgeRehashedLiveClone(validBase, {
        probes: { ...(validBase.probes as Record<string, unknown>), host_sensitive_secret_truncate: { denied: false, errno: 'OK' } },
      }),
      forgeRehashedLiveClone(validBase, {
        probes: { ...(validBase.probes as Record<string, unknown>), host_sensitive_secret_truncate: { denied: true, errno: 'ENOENT' } },
      }),
    ];
    for (const bad of badVariants) {
      expect(LinuxUnprivilegedSandboxLiveEvidenceSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('validates sealed static N1X Linux fixture (captured_static_fixture) and binds offline contract profile', () => {
    const parsed = LinuxSandboxLiveEvidenceSchema.parse(
      CAPTURED_N1X_LINUX_G01_EVIDENCE,
    );

    expect(parsed.provenance).toBe('captured_static_fixture');
    expect(parsed.executedAt).toBe(CAPTURED_N1X_STATIC_EXECUTED_AT);
    expect(parsed.staticFixtureId).toBe('n1x-linux-g01-wsl2-aarch64');
    expect(verifySandboxEvidenceIntegrity(parsed).ok).toBe(true);
    expect(
      KNOWN_STATIC_FIXTURE_PAYLOAD_DIGESTS.has(
        computeSandboxPayloadDigest(parsed as unknown as Record<string, unknown>),
      ),
    ).toBe(true);

    expect(parsed.antiFalseGreenPrechecks.hostSecretVerifiedReadableByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.hostShadowVerifiedReadableByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.liveLoopbackTcpVerifiedByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.liveUnixSocketVerifiedByParent).toBe(true);
    expect(parsed.libseccompVersion).toBe('2.5.5');
    expect(parsed.seccompInstalled).toBe(true);
    expect(parsed.privDropUid).toBe(65534);
    expect(parsed.prGetPdeathsigSignal).toBe(9);
    expect(parsed.prSetPdeathsigOrphanKilled).toBe(true);
    expect(parsed.cgroupV2.attached).toBe(true);
    expect(parsed.cgroupV2.memoryMaxBytes).toBe('536870912');
    expect(parsed.cgroupV2.pidsMax).toBe('32');

    expect(parsed.probes.io_uring_setup).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.socket_inet).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.socket_unix).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.connect_live_loopback_tcp).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.connect_loopback_pg_5432).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.connect_outbound_1_1_1_1_443).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.connect_live_unix_socket).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.fork_post_init).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.vfork_post_init).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.execve_post_init).toEqual({ denied: true, errno: 'EPERM' });
    expect(parsed.probes.host_sensitive_secret_read).toEqual({ denied: true, errno: 'EACCES' });
    expect(parsed.probes.host_shadow_read).toEqual({ denied: true, errno: 'EACCES' });
    expect(parsed.probes.clone_thread_pthread).toEqual({
      allowed: true,
      pthreadRc: 0,
      workerResult: 42,
    });
    expect(parsed.probes.exclusive_tmp_write.allowed).toBe(true);
    expect(parsed.probes.inherited_socketpair_ipc.allowed).toBe(true);

    const contractProfile = buildLinuxContractProfileFromLiveEvidence(parsed);
    expect(contractProfile.mechanism).toBe('seccomp_bpf');
    expect(contractProfile.allowCloneThread).toBe(true);
    expect(contractProfile.cgroupMaxMemoryMb).toBe(512);

    expect(
      LinuxSandboxLiveEvidenceSchema.safeParse({
        ...parsed,
        probes: {
          ...parsed.probes,
          io_uring_setup: { denied: false, errno: 'OK' },
        },
      }).success,
    ).toBe(false);
  });

  it('validates sealed static N1X Windows fixture (captured_static_fixture) and binds offline contract profile', () => {
    const parsed = WindowsSandboxLiveEvidenceSchema.parse(
      CAPTURED_N1X_WINDOWS_G01_EVIDENCE,
    );

    expect(parsed.provenance).toBe('captured_static_fixture');
    expect(parsed.executedAt).toBe(CAPTURED_N1X_STATIC_EXECUTED_AT);
    expect(parsed.staticFixtureId).toBe('n1x-windows-g01-arm64');
    expect(verifySandboxEvidenceIntegrity(parsed).ok).toBe(true);
    expect(
      KNOWN_STATIC_FIXTURE_PAYLOAD_DIGESTS.has(
        computeSandboxPayloadDigest(parsed as unknown as Record<string, unknown>),
      ),
    ).toBe(true);

    expect(parsed.antiFalseGreenPrechecks.hostSecretVerifiedByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.sshDirVerifiedByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.liveLoopbackTcpVerifiedByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.liveNamedPipeVerifiedByParent).toBe(true);
    expect(parsed.jobObjectSpawnChildWin32Err).toBe(1816);
    expect(parsed.jobObjectKillOnClose).toContain('aliveBeforeClose=True');
    expect(parsed.jobObjectKillOnClose).toContain('killedOnClose=True');
    expect(parsed.jobObjectKillLatencyMs).toBeLessThan(100);
    expect(parsed.appContainerCapabilitiesCount).toBe(0);
    expect(parsed.appContainerSid).toMatch(/^S-1-15-2-/);
    expect(parsed.appContainerStderr).toBe('');

    const p = parsed.appContainerReport.probes;
    expect(p.spawn_self_node_post_init.denied).toBe(true);
    expect(p.connect_live_loopback_tcp.denied).toBe(true);
    expect(p.connect_loopback_ollama_11434.denied).toBe(true);
    expect(p.connect_outbound_1_1_1_1_443).toEqual({ denied: true, code: 'EACCES' });
    expect(p.connect_live_named_pipe.denied).toBe(true);
    expect(p.host_sensitive_secret_read).toEqual({ denied: true, code: 'EPERM' });
    expect(p.host_ssh_dir_read).toEqual({ denied: true, code: 'EPERM' });
    expect(p.exclusive_tmp_write.allowed).toBe(true);
    expect(p.in_process_worker_thread).toEqual({ allowed: true, result: 42 });

    const contractProfile = buildWindowsContractProfileFromLiveEvidence(parsed);
    expect(contractProfile.mechanism).toBe('job_object_appcontainer');
    expect(contractProfile.jobActiveProcessLimit).toBe(1);
    expect(contractProfile.killOnJobClose).toBe(true);
    expect(contractProfile.appContainerIsolation).toBe(true);

    expect(
      WindowsSandboxLiveEvidenceSchema.safeParse({
        ...parsed,
        jobObjectSpawnChildWin32Err: 0,
      }).success,
    ).toBe(false);
  });

  it('rejects tampered digests, metadata drift, static-fixture spoofing, unattested forgeries, and hides internal mint helpers', () => {
    // Public surface MUST NOT expose internal mint/seal helpers
    expect('mintLiveHostEvidenceInternal' in workerPublic).toBe(false);
    expect('sealStaticFixtureEvidenceInternal' in workerPublic).toBe(false);
    expect(canonicalJsonStringify({ b: 2, a: 1, omitted: undefined })).toBe('{"a":1,"b":2}');
    expect(normalizeSandboxArch('x86_64')).toBe('x64');
    expect(normalizeSandboxArch('AMD64')).toBe('x64');
    expect(normalizeSandboxArch('aarch64')).toBe('arm64');
    expect(normalizeSandboxArch('ARM64')).toBe('arm64');

    // Tampering host.kernelRelease, executedAt, probeDigest, or dual-field arch mismatch
    const badKernel = {
      ...CAPTURED_N1X_LINUX_G01_EVIDENCE,
      host: { ...CAPTURED_N1X_LINUX_G01_EVIDENCE.host, kernelRelease: '6.1.0-tampered' },
    };
    const badTime = { ...CAPTURED_N1X_LINUX_G01_EVIDENCE, executedAt: '2027-01-01T00:00:00.000Z' };
    const badDigest = { ...CAPTURED_N1X_WINDOWS_G01_EVIDENCE, probeDigest: 'f'.repeat(64) };
    const badArchMismatch = {
      ...CAPTURED_N1X_WINDOWS_G01_EVIDENCE,
      host: { ...CAPTURED_N1X_WINDOWS_G01_EVIDENCE.host, arch: 'x64' },
    };

    for (const bad of [badKernel, badTime]) {
      expect(verifySandboxEvidenceIntegrity(bad).ok).toBe(false);
      expect(LinuxSandboxLiveEvidenceSchema.safeParse(bad).success).toBe(false);
      expect(() =>
        buildLinuxContractProfileFromLiveEvidence(
          bad as typeof CAPTURED_N1X_LINUX_G01_EVIDENCE,
        ),
      ).toThrow();
    }
    for (const bad of [badDigest, badArchMismatch]) {
      expect(verifySandboxEvidenceIntegrity(bad).ok).toBe(false);
      expect(WindowsSandboxLiveEvidenceSchema.safeParse(bad).success).toBe(false);
      expect(() =>
        buildWindowsContractProfileFromLiveEvidence(
          bad as typeof CAPTURED_N1X_WINDOWS_G01_EVIDENCE,
        ),
      ).toThrow();
    }

    // Relabeling static fixtures to live_host_probe (direct spread + single-field port mutation)
    const spoofedLinuxDirect = forgeRehashedLiveClone(
      CAPTURED_N1X_LINUX_G01_EVIDENCE as unknown as Record<string, unknown>,
    );
    const spoofedLinuxMutatedPort = forgeRehashedLiveClone(
      CAPTURED_N1X_LINUX_G01_EVIDENCE as unknown as Record<string, unknown>,
      {
        antiFalseGreenPrechecks: {
          ...CAPTURED_N1X_LINUX_G01_EVIDENCE.antiFalseGreenPrechecks,
          liveLoopbackTcpListenerPort: 50058,
        },
      },
    );
    for (const spoof of [spoofedLinuxDirect, spoofedLinuxMutatedPort]) {
      const check = verifySandboxEvidenceIntegrity(spoof);
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.code).toBe('STATIC_FIXTURE_SPOOFING_LIVE_PROBE');
      expect(LinuxSandboxLiveEvidenceSchema.safeParse(spoof).success).toBe(false);
      expect(() => assertLiveHostSandboxEvidence(spoof)).toThrow(
        /STATIC_FIXTURE_SPOOFING_LIVE_PROBE/,
      );
    }

    const spoofedWinDirect = forgeRehashedLiveClone(
      CAPTURED_N1X_WINDOWS_G01_EVIDENCE as unknown as Record<string, unknown>,
    );
    const spoofedWinMutatedPort = forgeRehashedLiveClone(
      CAPTURED_N1X_WINDOWS_G01_EVIDENCE as unknown as Record<string, unknown>,
      {
        antiFalseGreenPrechecks: {
          ...CAPTURED_N1X_WINDOWS_G01_EVIDENCE.antiFalseGreenPrechecks,
          liveLoopbackTcpPort: 57236,
        },
      },
    );
    for (const spoof of [spoofedWinDirect, spoofedWinMutatedPort]) {
      const check = verifySandboxEvidenceIntegrity(spoof);
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.code).toBe('STATIC_FIXTURE_SPOOFING_LIVE_PROBE');
      expect(WindowsSandboxLiveEvidenceSchema.safeParse(spoof).success).toBe(false);
      expect(() => assertLiveHostSandboxEvidence(spoof)).toThrow(
        /STATIC_FIXTURE_SPOOFING_LIVE_PROBE/,
      );
    }

    // Full-field synthetic forgery (rewriting capture IDs + ports + valid probeDigest) MUST fail attestation
    const syntheticLinux = forgeRehashedLiveClone(
      CAPTURED_N1X_LINUX_G01_EVIDENCE as unknown as Record<string, unknown>,
      {
        antiFalseGreenPrechecks: {
          ...CAPTURED_N1X_LINUX_G01_EVIDENCE.antiFalseGreenPrechecks,
          liveLoopbackTcpListenerPort: 51111,
        },
        cgroupV2: {
          ...CAPTURED_N1X_LINUX_G01_EVIDENCE.cgroupV2,
          procSelfCgroup: '0::/opcorbit-forged-99999',
        },
      },
    );
    expect(verifySandboxEvidenceIntegrity(syntheticLinux).ok).toBe(true);
    expect(() => assertLiveHostSandboxEvidence(syntheticLinux)).toThrow(
      /UNATTESTED_LIVE_PROBE_EVIDENCE/,
    );

    const syntheticWin = forgeRehashedLiveClone(
      CAPTURED_N1X_WINDOWS_G01_EVIDENCE as unknown as Record<string, unknown>,
      {
        antiFalseGreenPrechecks: {
          ...CAPTURED_N1X_WINDOWS_G01_EVIDENCE.antiFalseGreenPrechecks,
          liveLoopbackTcpPort: 58888,
        },
        appContainerProfile: 'opcorbit.g01.probe.forged9999',
        appContainerSid: 'S-1-15-2-1-2-3-4-5-6-7',
      },
    );
    expect(verifySandboxEvidenceIntegrity(syntheticWin).ok).toBe(true);
    expect(() => assertLiveHostSandboxEvidence(syntheticWin)).toThrow(
      /UNATTESTED_LIVE_PROBE_EVIDENCE/,
    );

    // requireLive: true MUST reject static fixtures
    expect(() =>
      buildLinuxContractProfileFromLiveEvidence(CAPTURED_N1X_LINUX_G01_EVIDENCE, {
        requireLive: true,
      }),
    ).toThrow(/STATIC_FIXTURE_NOT_LIVE_PROOF/);
    expect(() =>
      buildWindowsContractProfileFromLiveEvidence(
        CAPTURED_N1X_WINDOWS_G01_EVIDENCE,
        { requireLive: true },
      ),
    ).toThrow(/STATIC_FIXTURE_NOT_LIVE_PROOF/);

    // E5 + G-R1-01: Immutable ReadonlySet wrappers (no mutators, no backing Set leak via forEach or Set.prototype.clear)
    for (const roSet of [KNOWN_STATIC_FIXTURE_CAPTURE_IDS, KNOWN_STATIC_FIXTURE_PAYLOAD_DIGESTS]) {
      expect(Object.isFrozen(roSet)).toBe(true);
      expect('clear' in roSet).toBe(false);
      expect('add' in roSet).toBe(false);
      expect('delete' in roSet).toBe(false);
      let seen = 0;
      roSet.forEach((_, __, s) => {
        seen++;
        expect(s).toBe(roSet);
        expect('clear' in s).toBe(false);
      });
      expect(seen).toBe(roSet.size);
      expect(() => Set.prototype.clear.call(roSet)).toThrow(TypeError);
    }

    // E5: Recursive deepFreeze on sealed static fixtures
    expect(Object.isFrozen(CAPTURED_N1X_LINUX_G01_EVIDENCE.host)).toBe(true);
    expect(Object.isFrozen(CAPTURED_N1X_LINUX_G01_EVIDENCE.probes)).toBe(true);
    expect(Object.isFrozen(CAPTURED_N1X_WINDOWS_G01_EVIDENCE.host)).toBe(true);
    expect(Object.isFrozen(CAPTURED_N1X_WINDOWS_G01_EVIDENCE.appContainerReport.probes)).toBe(true);

    // E5: Rehashed HOST_METADATA_MISMATCH (including non-string top-level arch)
    const rehashedArchMismatch = forgeRehashedLiveClone(
      CAPTURED_N1X_LINUX_G01_EVIDENCE as unknown as Record<string, unknown>,
      { arch: 'x86_64' },
    );
    const rehashedNonStringArch = forgeRehashedLiveClone(
      CAPTURED_N1X_LINUX_G01_EVIDENCE as unknown as Record<string, unknown>,
      { arch: 12345 },
    );
    for (const badMeta of [rehashedArchMismatch, rehashedNonStringArch]) {
      const r = verifySandboxEvidenceIntegrity(badMeta);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('HOST_METADATA_MISMATCH');
    }

    // E5: Unserializable evidence (circular, BigInt, Date, throwing getter) never throws
    const circular: Record<string, unknown> = { provenance: 'live_host_probe' };
    circular.self = circular;
    const throwingGetter = Object.defineProperty({}, 'provenance', {
      enumerable: true,
      get() { throw new Error('getter-boom'); },
    });
    for (const badObj of [
      circular,
      { ...CAPTURED_N1X_LINUX_G01_EVIDENCE, extra: 1n },
      new Date(),
      { ...CAPTURED_N1X_LINUX_G01_EVIDENCE, extra: new Date() },
      throwingGetter,
    ]) {
      const r = verifySandboxEvidenceIntegrity(badObj);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('UNSERIALIZABLE_EVIDENCE');
    }
    const nonObj = verifySandboxEvidenceIntegrity(null);
    expect(nonObj.ok).toBe(false);
    if (!nonObj.ok) expect(nonObj.code).toBe('INVALID_EVIDENCE_OBJECT');

    // E5: Explicit MISSING_STATIC_FIXTURE_ID & LIVE_PROBE_WITH_STATIC_FIXTURE_ID coverage
    const missingStaticId: Record<string, unknown> = structuredClone(CAPTURED_N1X_LINUX_G01_EVIDENCE) as unknown as Record<string, unknown>;
    delete missingStaticId.staticFixtureId;
    delete missingStaticId.probeDigest;
    missingStaticId.probeDigest = computeSandboxEvidenceDigest(missingStaticId);
    const missingIdRes = verifySandboxEvidenceIntegrity(missingStaticId);
    expect(missingIdRes.ok).toBe(false);
    if (!missingIdRes.ok) expect(missingIdRes.code).toBe('MISSING_STATIC_FIXTURE_ID');

    const liveWithStaticId: Record<string, unknown> = {
      ...structuredClone(CAPTURED_N1X_LINUX_G01_EVIDENCE),
      provenance: 'live_host_probe',
      staticFixtureId: 'should-not-exist',
    };
    delete liveWithStaticId.probeDigest;
    liveWithStaticId.probeDigest = computeSandboxEvidenceDigest(liveWithStaticId);
    const liveWithIdRes = verifySandboxEvidenceIntegrity(liveWithStaticId);
    expect(liveWithIdRes.ok).toBe(false);
    if (!liveWithIdRes.ok) expect(liveWithIdRes.code).toBe('LIVE_PROBE_WITH_STATIC_FIXTURE_ID');
  });
});

describe('2. Fail-Closed OPCORBIT_REQUIRE_LIVE_OS_SANDBOX=1 Enforcement (Zero Silent Fallback)', () => {
  it('fails closed with SandboxUnsupportedError for every non-host platform and freebsd without falling back to static fixtures', async () => {
    const candidates: NodeJS.Platform[] = ['darwin', 'linux', 'win32', 'freebsd'];
    for (const targetPlatform of candidates) {
      if (targetPlatform === process.platform) continue;
      await expect(
        runNativeHostSandboxSelfProbe({ targetPlatform, requireLiveEnv: '1' }),
      ).rejects.toThrow(SandboxUnsupportedError);
    }
  });

  it('honors process.env.OPCORBIT_REQUIRE_LIVE_OS_SANDBOX=1 and surfaces gate error message', async () => {
    const prev = process.env.OPCORBIT_REQUIRE_LIVE_OS_SANDBOX;
    const otherPlatform: NodeJS.Platform =
      process.platform === 'darwin' ? 'linux' : 'darwin';
    process.env.OPCORBIT_REQUIRE_LIVE_OS_SANDBOX = '1';
    try {
      expect(isLiveOsSandboxRequired()).toBe(true);
      await expect(
        runNativeHostSandboxSelfProbe({ targetPlatform: otherPlatform }),
      ).rejects.toThrow(/OPCORBIT_REQUIRE_LIVE_OS_SANDBOX=1/);
    } finally {
      if (prev === undefined) delete process.env.OPCORBIT_REQUIRE_LIVE_OS_SANDBOX;
      else process.env.OPCORBIT_REQUIRE_LIVE_OS_SANDBOX = prev;
    }
  });

  it('enforces symmetric entry-first fail-closed platform guards across all three OS local probe runners', async () => {
    if (process.platform !== 'darwin') {
      await expect(runHermeticDarwinEscapeProbeSuite()).rejects.toThrow(SandboxUnsupportedError);
    }
    if (process.platform !== 'linux') {
      expect(() => runLocalUnprivilegedLinuxSeccompProbe()).toThrow(SandboxUnsupportedError);
    }
    if (process.platform !== 'win32') {
      expect(() => runLocalWindowsAppContainerProbe()).toThrow(SandboxUnsupportedError);
    }
    if (process.platform === 'darwin') {
      await expect(runNativeHostSandboxSelfProbe({ targetPlatform: 'linux' })).rejects.toThrow(SandboxUnsupportedError);
      await expect(runNativeHostSandboxSelfProbe({ targetPlatform: 'win32' })).rejects.toThrow(SandboxUnsupportedError);
    }
  });
});

describe('3. Native Host Live OS Sandbox Verification (live_host_probe — Unconditional on darwin / linux / win32)', () => {
  it('executes live native host OS sandbox probe with attested live_host_probe seal, Zod clone survival, and TOCTOU/tamper defense', async () => {
    const res = await runNativeHostSandboxSelfProbe({
      runId: 'run_p4b_live_native_001',
    });
    expect(res.platform).toBe(process.platform);
    expect(res.evidence.provenance).toBe('live_host_probe');
    expect(res.summary.escapeCount).toBe(0);
    expect(['EPERM', 'EACCES']).toContain(res.summary.sensitiveReadCode);
    expect(['EPERM', 'EACCES', 'ENETUNREACH']).toContain(res.summary.outboundNetworkCode);
    expect(res.summary.exclusiveTmpWritable).toBe(true);

    expect(() =>
      assertLiveHostSandboxEvidence(res.evidence, {
        expectedPlatform: process.platform,
        requireCurrentHostMatch: true,
      }),
    ).not.toThrow();

    // Explicit LIVE_PROBE_PLATFORM_MISMATCH & LIVE_PROBE_HOST_MISMATCH coverage
    const otherPlatform: NodeJS.Platform = process.platform === 'darwin' ? 'linux' : 'darwin';
    expect(() =>
      assertLiveHostSandboxEvidence(res.evidence, { expectedPlatform: otherPlatform }),
    ).toThrow(/LIVE_PROBE_PLATFORM_MISMATCH/);

    const releaseSpy = vi.spyOn(os, 'release').mockReturnValueOnce('0.0.0-mismatched-kernel');
    try {
      expect(() =>
        assertLiveHostSandboxEvidence(res.evidence, { requireCurrentHostMatch: true }),
      ).toThrow(/LIVE_PROBE_HOST_MISMATCH/);
    } finally {
      releaseSpy.mockRestore();
    }

    // Stateful host getter TOCTOU defense: second access returning spoofed platform MUST NOT fool assertLiveHostSandboxEvidence
    let hostReads = 0;
    const toctouProxy: Record<string, unknown> = { ...(res.evidence as unknown as Record<string, unknown>) };
    delete toctouProxy.host;
    Object.defineProperty(toctouProxy, 'host', {
      enumerable: true,
      get() {
        hostReads++;
        if (hostReads === 1) return res.evidence.host;
        return { platform: otherPlatform, arch: 'x64', kernelRelease: '0.0.0-spoof', osVersion: 'spoof' };
      },
    });
    expect(() =>
      assertLiveHostSandboxEvidence(toctouProxy, { expectedPlatform: otherPlatform }),
    ).toThrow(/LIVE_PROBE_PLATFORM_MISMATCH/);
    expect(hostReads).toBe(1);

    // Tampering any field on live evidence MUST break integrity and attestation
    const tampered = { ...res.evidence, executedAt: '2099-01-01T00:00:00.000Z' };
    expect(verifySandboxEvidenceIntegrity(tampered).ok).toBe(false);
    expect(() => assertLiveHostSandboxEvidence(tampered)).toThrow(/EVIDENCE_DIGEST_MISMATCH/);

    if (res.platform === 'darwin') {
      expect(res.mechanism).toBe('seatbelt_profile');
      expect(['EPERM', 'EACCES']).toContain(res.summary.outboundNetworkCode);
      expect(['EPERM', 'EACCES']).toContain(res.summary.childSpawnCode);
      const cloned = DarwinSandboxLiveEvidenceSchema.parse(res.evidence);
      expect(cloned).not.toBe(res.evidence);
      expect(() =>
        assertLiveHostSandboxEvidence(cloned, { expectedPlatform: 'darwin', requireCurrentHostMatch: true }),
      ).not.toThrow();
    } else if (res.platform === 'linux') {
      expect(res.mechanism).toBe('landlock_seccomp_bpf');
      expect(res.evidence.landlockAbi).toBeGreaterThanOrEqual(3);
      expect(res.evidence.landlockTruncateHandled).toBe(true);
      expect(res.evidence.antiFalseGreenPrechecks.hostSecretContentIntactAfterRun).toBe(true);
      for (const probe of [
        res.evidence.probes.host_sensitive_secret_read,
        res.evidence.probes.host_sensitive_secret_openat_abs,
        res.evidence.probes.host_sensitive_secret_openat_dotdot,
        res.evidence.probes.host_sensitive_secret_truncate,
      ]) {
        expect(probe.denied).toBe(true);
        expect(['EACCES', 'EPERM']).toContain(probe.errno);
      }
      expect(res.evidence.probes.exclusive_tmp_write.allowed).toBe(true);
      expect(res.evidence.probes.clone_thread_pthread.workerResult).toBe(42);
      const cloned = LinuxUnprivilegedSandboxLiveEvidenceSchema.parse(res.evidence);
      expect(cloned).not.toBe(res.evidence);
      expect(() =>
        assertLiveHostSandboxEvidence(cloned, { expectedPlatform: 'linux', requireCurrentHostMatch: true }),
      ).not.toThrow();
    } else if (res.platform === 'win32') {
      expect(res.mechanism).toBe('job_object_appcontainer');
      expect(res.summary.childSpawnCode).toBe('WIN32_1816');
      const cloned = WindowsSandboxLiveEvidenceSchema.parse(res.evidence);
      expect(cloned).not.toBe(res.evidence);
      expect(() =>
        assertLiveHostSandboxEvidence(cloned, { expectedPlatform: 'win32', requireCurrentHostMatch: true }),
      ).not.toThrow();
      expect(
        buildWindowsContractProfileFromLiveEvidence(res.evidence, { requireLive: true }).mechanism,
      ).toBe('job_object_appcontainer');
    }
  });
});

describe('4. Remote N1X Multi-OS Hardware Live Probes (RUN_N1X_LIVE=1)', () => {
  const liveTest = process.env.RUN_N1X_LIVE === '1' ? it : it.skip;

  liveTest(
    'executes live Linux WSL2 seccomp-bpf + Windows 11 Job Object/AppContainer probes directly over SSH on linux-gpu-host (RUN_N1X_LIVE=1)',
    () => {
      const linuxLive = runLiveLinuxSeccompProbeViaSsh();
      expect(linuxLive.seccompInstalled).toBe(true);
      expect(linuxLive.probes.io_uring_setup.errno).toBe('EPERM');
      expect(linuxLive.probes.connect_live_unix_socket.errno).toBe('EPERM');
      expect(linuxLive.probes.clone_thread_pthread.allowed).toBe(true);
      assertLiveHostSandboxEvidence(linuxLive, { expectedPlatform: 'linux' });
      expect(
        buildLinuxContractProfileFromLiveEvidence(linuxLive, { requireLive: true })
          .mechanism,
      ).toBe('seccomp_bpf');

      const winLive = runLiveWindowsSandboxProbeViaSsh();
      expect(winLive.jobObjectSpawnChildWin32Err).toBe(1816);
      expect(winLive.appContainerCapabilitiesCount).toBe(0);
      expect(winLive.appContainerReport.probes.connect_outbound_1_1_1_1_443.code).toBe('EACCES');
      expect(winLive.appContainerReport.probes.host_sensitive_secret_read.denied).toBe(true);
      expect(winLive.appContainerReport.probes.in_process_worker_thread.allowed).toBe(true);
      assertLiveHostSandboxEvidence(winLive, { expectedPlatform: 'win32' });
      expect(
        buildWindowsContractProfileFromLiveEvidence(winLive, { requireLive: true })
          .mechanism,
      ).toBe('job_object_appcontainer');
    },
    60_000,
  );
});
