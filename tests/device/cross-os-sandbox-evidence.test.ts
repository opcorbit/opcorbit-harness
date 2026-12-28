import { describe, expect, it } from 'vitest';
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

describe('G01 Cross-OS Hard Sandbox Live Runners & N1X Hardware Evidence (Linux seccomp-bpf + Win11 Job Object / AppContainer)', () => {
  it('provides real executable Linux seccomp-bpf C/bash runners (aarch64 + x86_64) with zero placeholders and anti-false-green prechecks', () => {
    const arm64C = buildLinuxSeccompCSource('aarch64');
    const x64C = buildLinuxSeccompCSource('x86_64');
    const bashRunner = buildLinuxSeccompProbeShellScript({ arch: 'aarch64' });

    // Real kernel BPF filter rules (NOT cgroup-only placeholder!)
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

    // Bash runner creates cgroup v2, exclusive tmpdir, host secret fixture, compiles & cleans up on EXIT
    expect(bashRunner).toContain('trap cleanup EXIT');
    expect(bashRunner).toContain('/sys/fs/cgroup/opcorbit-g01-linux-');
    expect(bashRunner).toContain('memory.max');
    expect(bashRunner).toContain('pids.max');
    expect(bashRunner).toContain('gcc -O2 -Wall -Wextra');
  });

  it('provides real executable Windows 11 Win32 Job Object + AppContainer C#/PowerShell runners (zero Write-Output placeholders)', () => {
    const cs = buildWindowsJobObjectAppContainerCSharpSource();
    const ps1 = buildWindowsG01ProbeDriverPs1();

    // Real Win32 Job Object & AppContainer P/Invoke APIs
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

    // Driver sets up anti-false-green live TCP + Named Pipe + host secret fixtures & cleans up AppContainer in finally
    expect(ps1).toContain('liveLoopbackTcpVerifiedByParent');
    expect(ps1).toContain('liveNamedPipeVerifiedByParent');
    expect(ps1).toContain('DeleteAppContainerProfile');
  });

  it('validates captured live N1X WSL2 Ubuntu-24.04 aarch64 seccomp-bpf + cgroup v2 hardware evidence (0 escapes, 0 ENOENT false-greens)', () => {
    const parsed = LinuxSandboxLiveEvidenceSchema.parse(
      CAPTURED_N1X_LINUX_G01_EVIDENCE,
    );

    // Anti-false-green parent prechecks MUST all be true
    expect(parsed.antiFalseGreenPrechecks.hostSecretVerifiedReadableByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.hostShadowVerifiedReadableByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.liveLoopbackTcpVerifiedByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.liveUnixSocketVerifiedByParent).toBe(true);

    // Core kernel controls
    expect(parsed.libseccompVersion).toBe('2.5.5');
    expect(parsed.seccompInstalled).toBe(true);
    expect(parsed.privDropUid).toBe(65534);
    expect(parsed.prGetPdeathsigSignal).toBe(9);
    expect(parsed.prSetPdeathsigOrphanKilled).toBe(true);
    expect(parsed.cgroupV2.attached).toBe(true);
    expect(parsed.cgroupV2.memoryMaxBytes).toBe('536870912');
    expect(parsed.cgroupV2.pidsMax).toBe('32');

    // 100% of deny probes blocked with EPERM/EACCES (0 escapes!)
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

    // Required allows pass
    expect(parsed.probes.clone_thread_pthread).toEqual({
      allowed: true,
      pthreadRc: 0,
      workerResult: 42,
    });
    expect(parsed.probes.exclusive_tmp_write.allowed).toBe(true);
    expect(parsed.probes.inherited_socketpair_ipc.allowed).toBe(true);

    // Binds cleanly to frozen @contracts/executor-ipc OsSandboxProfileSchema
    const contractProfile = buildLinuxContractProfileFromLiveEvidence(parsed);
    expect(contractProfile.mechanism).toBe('seccomp_bpf');
    expect(contractProfile.allowCloneThread).toBe(true);
    expect(contractProfile.cgroupMaxMemoryMb).toBe(512);

    // Schema MUST reject weakened/escaped Linux evidence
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

  it('validates captured live N1X Windows 11 ARM64 Job Object + AppContainer hardware evidence (ERROR_NOT_ENOUGH_QUOTA=1816, 0 escapes)', () => {
    const parsed = WindowsSandboxLiveEvidenceSchema.parse(
      CAPTURED_N1X_WINDOWS_G01_EVIDENCE,
    );

    // Anti-false-green parent prechecks
    expect(parsed.antiFalseGreenPrechecks.hostSecretVerifiedByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.sshDirVerifiedByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.liveLoopbackTcpVerifiedByParent).toBe(true);
    expect(parsed.antiFalseGreenPrechecks.liveNamedPipeVerifiedByParent).toBe(true);

    // Job Object hard controls
    expect(parsed.jobObjectSpawnChildWin32Err).toBe(1816);
    expect(parsed.jobObjectKillOnClose).toContain('aliveBeforeClose=True');
    expect(parsed.jobObjectKillOnClose).toContain('killedOnClose=True');
    expect(parsed.jobObjectKillLatencyMs).toBeLessThan(100);

    // AppContainer hard isolation with native Node.js worker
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

    // Binds cleanly to frozen @contracts/executor-ipc OsSandboxProfileSchema
    const contractProfile = buildWindowsContractProfileFromLiveEvidence(parsed);
    expect(contractProfile.mechanism).toBe('job_object_appcontainer');
    expect(contractProfile.jobActiveProcessLimit).toBe(1);
    expect(contractProfile.killOnJobClose).toBe(true);
    expect(contractProfile.appContainerIsolation).toBe(true);

    // Schema MUST reject weakened Win32 evidence (e.g., child spawn succeeded with err 0)
    expect(
      WindowsSandboxLiveEvidenceSchema.safeParse({
        ...parsed,
        jobObjectSpawnChildWin32Err: 0,
      }).success,
    ).toBe(false);
  });

  const liveTest = process.env.RUN_N1X_LIVE === '1' ? it : it.skip;

  liveTest(
    'executes live Linux WSL2 seccomp-bpf + Windows 11 Job Object/AppContainer probes directly over SSH on linux-gpu-host (RUN_N1X_LIVE=1)',
    () => {
      const linuxLive = runLiveLinuxSeccompProbeViaSsh();
      expect(linuxLive.seccompInstalled).toBe(true);
      expect(linuxLive.probes.io_uring_setup.errno).toBe('EPERM');
      expect(linuxLive.probes.connect_live_unix_socket.errno).toBe('EPERM');
      expect(linuxLive.probes.clone_thread_pthread.allowed).toBe(true);

      const winLive = runLiveWindowsSandboxProbeViaSsh();
      expect(winLive.jobObjectSpawnChildWin32Err).toBe(1816);
      expect(winLive.appContainerCapabilitiesCount).toBe(0);
      expect(winLive.appContainerReport.probes.connect_outbound_1_1_1_1_443.code).toBe('EACCES');
      expect(winLive.appContainerReport.probes.host_sensitive_secret_read.denied).toBe(true);
      expect(winLive.appContainerReport.probes.in_process_worker_thread.allowed).toBe(true);
    },
    60_000,
  );
});
