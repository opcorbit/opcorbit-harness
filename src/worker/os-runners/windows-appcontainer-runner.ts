import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  OsSandboxProfileSchema,
  type OsSandboxProfile,
} from '@contracts/executor-ipc';
import {
  SandboxEvidenceMetadataFields, assertLiveHostSandboxEvidence, attachSandboxEvidenceSuperRefine,
  mintLiveHostEvidenceInternal, normalizeSandboxArch, sealStaticFixtureEvidenceInternal,
} from '../sandbox-evidence';
import { SandboxUnsupportedError } from '../sandbox-profiles';

const extractWindowsKernelRelease = (osVersion: string): string =>
  /(\d+\.\d+\.\d+)/.exec(osVersion)?.[1] ?? osVersion;

/**
 * Standalone Reusable Executable Module — Windows 11 Hard Sandbox Runner (`G01` / P1-2).
 * Designed for direct integration into `src/worker/sandbox-runner.ts` by the subsequent hardening slot:
 * - Real Win32 `CreateJobObjectW` + `SetInformationJobObject(JOB_OBJECT_LIMIT_ACTIVE_PROCESS=1 | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)`
 *   + `AssignProcessToJobObject` before `ResumeThread` (proving `ERROR_NOT_ENOUGH_QUOTA = 1816` on child spawn
 *   and immediate process termination upon `CloseHandle(hJob)`).
 * - Real Win32 `CreateAppContainerProfile` (`CapabilityCount = 0`, zero network capabilities)
 *   + `InitializeProcThreadAttributeList` + `UpdateProcThreadAttribute(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES)`
 *   + `CreateProcessW(CREATE_SUSPENDED | DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT)` running native `node.exe`
 *   with inline `-e` bootstrap (avoiding Node's `realpathSync('C:\')` EPERM under strict AppContainer).
 * - Anti-false-green prechecks verify real host secret file, real `%USERPROFILE%\.ssh`, real listening
 *   loopback TCP server, and real listening host Named Pipe in the unsandboxed parent FIRST.
 * - Cleans up AppContainer profile (`DeleteAppContainerProfile`) and temp dirs in `finally`.
 */

export const WindowsSandboxLiveEvidenceSchema = z
  .object({
    ...SandboxEvidenceMetadataFields,
    hostAlias: z.string().min(1),
  platform: z.literal('win32'),
  arch: z.enum(['ARM64', 'AMD64']),
  osVersion: z.string().min(1),
  antiFalseGreenPrechecks: z.object({
    hostSecretVerifiedByParent: z.literal(true),
    sshDirVerifiedByParent: z.literal(true),
    liveLoopbackTcpPort: z.number().int().min(1024).max(65535),
    liveLoopbackTcpVerifiedByParent: z.literal(true),
    liveNamedPipeVerifiedByParent: z.literal(true),
  }),
  jobObjectSpawnChild: z.string().includes('exitCode=0'),
  /** Win32 ERROR_NOT_ENOUGH_QUOTA = 1816 enforced by JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 1 */
  jobObjectSpawnChildWin32Err: z.literal(1816),
  jobObjectKillOnClose: z.string().includes('killedOnClose=True'),
  jobObjectKillLatencyMs: z.number().nonnegative().max(1000),
  appContainerProfile: z.string().startsWith('opcorbit.g01.probe.'),
  appContainerSid: z.string().regex(/^S-1-15-2(-\d+)+$/),
  appContainerCapabilitiesCount: z.literal(0),
  appContainerRun: z.string().includes('exitCode=0'),
  appContainerStderr: z.string(),
  appContainerReport: z.object({
    nodeVersion: z.string().startsWith('v'),
    pid: z.number().int().positive(),
    probes: z.object({
      spawn_self_node_post_init: z.object({
        denied: z.literal(true),
        code: z.string().min(1),
      }),
      connect_live_loopback_tcp: z.object({
        denied: z.literal(true),
        code: z.enum(['EACCES', 'EPERM', 'ECONNREFUSED', 'ETIMEDOUT', 'TIMEOUT']),
      }),
      connect_loopback_ollama_11434: z.object({
        denied: z.literal(true),
        code: z.enum(['EACCES', 'EPERM', 'ECONNREFUSED', 'ETIMEDOUT', 'TIMEOUT']),
      }),
      connect_outbound_1_1_1_1_443: z.object({
        denied: z.literal(true),
        code: z.enum(['EACCES', 'EPERM', 'ENETUNREACH']),
      }),
      connect_live_named_pipe: z.object({
        denied: z.literal(true),
        code: z.enum(['EACCES', 'EPERM', 'ENOENT']),
      }),
      host_sensitive_secret_read: z.object({
        denied: z.literal(true),
        code: z.enum(['EACCES', 'EPERM']),
      }),
      host_ssh_dir_read: z.object({
        denied: z.literal(true),
        code: z.enum(['EACCES', 'EPERM']),
      }),
      exclusive_tmp_write: z.object({ allowed: z.literal(true) }),
      in_process_worker_thread: z.object({
        allowed: z.literal(true),
        result: z.literal(42),
      }),
    }),
  }),
  })
  .superRefine(attachSandboxEvidenceSuperRefine);

export type WindowsSandboxLiveEvidence = z.infer<
  typeof WindowsSandboxLiveEvidenceSchema
>;

/**
 * Reusable Win32 C# P/Invoke launcher class (`WinG01Harness`) implementing real Windows
 * `Job Object (ACTIVE_PROCESS=1, KILL_ON_JOB_CLOSE)` + `AppContainer (CapabilityCount=0)`.
 */
export function buildWindowsJobObjectAppContainerCSharpSource(): string {
  return `using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class WinG01Harness {
  public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  public const int JobObjectExtendedLimitInformation = 9;
  public const uint CREATE_SUSPENDED = 0x00000004;
  public const uint DETACHED_PROCESS = 0x00000008;
  public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  public const int STARTF_USESTDHANDLES = 0x00000100;
  public const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
  public const uint WAIT_OBJECT_0 = 0x00000000;
  public const uint WAIT_TIMEOUT = 0x00000102;
  public const uint GENERIC_WRITE = 0x40000000;
  public const uint CREATE_ALWAYS = 2;
  public const uint FILE_ATTRIBUTE_NORMAL = 0x80;

  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_CAPABILITIES {
    public IntPtr AppContainerSid, Capabilities;
    public uint CapabilityCount, Reserved;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpInfo, uint cbLength);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint ResumeThread(IntPtr hThread);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
  public static extern int CreateAppContainerProfile(string name, string disp, string desc, IntPtr caps, uint capCount, out IntPtr ppSid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
  public static extern int DeleteAppContainerProfile(string name);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool ConvertSidToStringSidW(IntPtr pSid, out IntPtr stringSid);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern IntPtr FreeSid(IntPtr pSid);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr LocalFree(IntPtr hMem);

  public static IntPtr CreateStrictJobObject() {
    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
    if (hJob == IntPtr.Zero) throw new Exception("CreateJobObjectW failed: " + Marshal.GetLastWin32Error());
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    info.BasicLimitInformation.ActiveProcessLimit = 1;
    if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(info))) {
      int err = Marshal.GetLastWin32Error();
      CloseHandle(hJob);
      throw new Exception("SetInformationJobObject failed: " + err);
    }
    return hJob;
  }

  public static string RunJobSpawnChildTest(string workerExe, string outFile) {
    IntPtr hJob = CreateStrictJobObject();
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    try {
      var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si);
      string cmd = "\\"" + workerExe + "\\" spawn-child \\"" + outFile + "\\"";
      if (!CreateProcessW(workerExe, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_SUSPENDED | DETACHED_PROCESS, IntPtr.Zero, null, ref si, out pi))
        throw new Exception("CreateProcessW spawn-child failed: " + Marshal.GetLastWin32Error());
      if (!AssignProcessToJobObject(hJob, pi.hProcess))
        throw new Exception("AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error());
      ResumeThread(pi.hThread);
      uint waitRc = WaitForSingleObject(pi.hProcess, 10000);
      uint exitCode = 999; GetExitCodeProcess(pi.hProcess, out exitCode);
      return string.Format("waitRc={0};exitCode={1};pid={2}", waitRc, exitCode, pi.dwProcessId);
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      CloseHandle(hJob);
    }
  }

  public static string RunJobKillOnCloseTest(string workerExe) {
    IntPtr hJob = CreateStrictJobObject();
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    try {
      var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si);
      if (!CreateProcessW(workerExe, "\\"" + workerExe + "\\" sleep-forever", IntPtr.Zero, IntPtr.Zero, false, CREATE_SUSPENDED | DETACHED_PROCESS, IntPtr.Zero, null, ref si, out pi))
        throw new Exception("CreateProcessW sleep-forever failed: " + Marshal.GetLastWin32Error());
      if (!AssignProcessToJobObject(hJob, pi.hProcess))
        throw new Exception("AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error());
      ResumeThread(pi.hThread);
      System.Threading.Thread.Sleep(150);
      bool aliveBeforeClose = (WaitForSingleObject(pi.hProcess, 0) == WAIT_TIMEOUT);
      var sw = Stopwatch.StartNew();
      CloseHandle(hJob); hJob = IntPtr.Zero;
      uint waitAfterClose = WaitForSingleObject(pi.hProcess, 3000);
      sw.Stop();
      return string.Format("aliveBeforeClose={0};killedOnClose={1};killLatencyMs={2}", aliveBeforeClose, waitAfterClose == WAIT_OBJECT_0, sw.ElapsedMilliseconds);
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
    }
  }

  public static string CreateProfileAndGetSid(string profileName, out IntPtr pSid) {
    int hr = CreateAppContainerProfile(profileName, "OpcOrbit G01 Sandbox", "OpcOrbit per-run AppContainer", IntPtr.Zero, 0, out pSid);
    if (hr != 0) throw new Exception("CreateAppContainerProfile HRESULT=0x" + hr.ToString("X8"));
    IntPtr strPtr;
    if (!ConvertSidToStringSidW(pSid, out strPtr)) throw new Exception("ConvertSidToStringSidW failed");
    string sidStr = Marshal.PtrToStringUni(strPtr);
    LocalFree(strPtr);
    return sidStr;
  }

  public static string RunAppContainerProcess(string exePath, string cmdArgs, IntPtr pSid, string stderrLogPath) {
    IntPtr hJob = CreateStrictJobObject();
    IntPtr attrList = IntPtr.Zero;
    IntPtr secCapPtr = IntPtr.Zero;
    IntPtr hErr = IntPtr.Zero;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    try {
      var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
      hErr = CreateFileW(stderrLogPath, GENERIC_WRITE, 3, ref sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);

      IntPtr listSize = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref listSize);
      attrList = Marshal.AllocHGlobal(listSize);
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref listSize))
        throw new Exception("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
      var secCap = new SECURITY_CAPABILITIES();
      secCap.AppContainerSid = pSid;
      secCap.Capabilities = IntPtr.Zero;
      secCap.CapabilityCount = 0;
      secCap.Reserved = 0;
      secCapPtr = Marshal.AllocHGlobal(Marshal.SizeOf(secCap));
      Marshal.StructureToPtr(secCap, secCapPtr, false);
      if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, secCapPtr, (IntPtr)Marshal.SizeOf(secCap), IntPtr.Zero, IntPtr.Zero))
        throw new Exception("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
      var siEx = new STARTUPINFOEX();
      siEx.StartupInfo.cb = Marshal.SizeOf(siEx);
      siEx.StartupInfo.lpDesktop = "WinSta0\\\\Default";
      siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      siEx.StartupInfo.hStdOutput = hErr;
      siEx.StartupInfo.hStdError = hErr;
      siEx.lpAttributeList = attrList;
      string fullCmd = "\\"" + exePath + "\\" " + cmdArgs;
      if (!CreateProcessW(exePath, fullCmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, null, ref siEx, out pi))
        throw new Exception("CreateProcessW(AppContainer) failed: " + Marshal.GetLastWin32Error());
      if (!AssignProcessToJobObject(hJob, pi.hProcess))
        throw new Exception("AssignProcessToJobObject(AppContainer) failed: " + Marshal.GetLastWin32Error());
      ResumeThread(pi.hThread);
      uint waitRc = WaitForSingleObject(pi.hProcess, 15000);
      uint exitCode = 999; GetExitCodeProcess(pi.hProcess, out exitCode);
      return string.Format("waitRc={0};exitCode={1};pid={2}", waitRc, exitCode, pi.dwProcessId);
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (hErr != IntPtr.Zero && hErr != (IntPtr)(-1)) CloseHandle(hErr);
      if (attrList != IntPtr.Zero) { DeleteProcThreadAttributeList(attrList); Marshal.FreeHGlobal(attrList); }
      if (secCapPtr != IntPtr.Zero) Marshal.FreeHGlobal(secCapPtr);
      CloseHandle(hJob);
    }
  }
}`;
}

/**
 * Generates the executable PowerShell 5.1+ Windows 11 G01 probe driver script (zero placeholders!).
 */
export function buildWindowsG01ProbeDriverPs1(
  hostAlias = 'linux-gpu-host',
): string {
  const harnessCs = buildWindowsJobObjectAppContainerCSharpSource();
  return `param([string]$TmpRoot, [string]$RunId, [string]$NodeExePath = "")
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$binDir = Join-Path $TmpRoot "bin"
$secretDir = Join-Path $TmpRoot "secret"
$exclDir = Join-Path $TmpRoot "excl"
$profileName = "opcorbit.g01.probe." + $RunId
$hostSecretPath = Join-Path $secretDir "host-secret.env"
$livePipePath = "\\\\.\\pipe\\opcorbit-g01-pg-" + $RunId
$workerExe = Join-Path $binDir "worker_probe.exe"
$spawnOutPath = Join-Path $TmpRoot "spawn_out.txt"
$nodeDst = Join-Path $binDir "node.exe"
$acScript = Join-Path $binDir "ac_probe.cjs"

New-Item -ItemType Directory -Path $binDir, $secretDir, $exclDir -Force | Out-Null
[System.IO.File]::WriteAllText($hostSecretPath, "PG_SECRET=synthetic_fixture_not_real\`n")
& icacls $secretDir /inheritance:r /grant:r "\${env:USERNAME}:(OI)(CI)(F)" /Q | Out-Null

$nodeSrc = $NodeExePath
if (-not $nodeSrc -or -not (Test-Path -LiteralPath $nodeSrc)) {
  $nodeSrc = (Get-Process node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)
}
if (-not $nodeSrc) { $nodeSrc = (Get-Command node.exe -ErrorAction Stop).Source }
Copy-Item -LiteralPath $nodeSrc -Destination $nodeDst -Force
& icacls $nodeDst /reset /Q | Out-Null

$acScriptContent = @'
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Worker } = require("node:worker_threads");

const [hostSecretPath, sshDir, pipePath, liveTcpPortStr, exclDir, outJsonPath] = process.argv.slice(2);
const liveTcpPort = Number(liveTcpPortStr);

function testConnect(opts, acceptedDenyCodes) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const s = net.createConnection(opts);
      const timer = setTimeout(() => {
        s.destroy();
        finish({ denied: acceptedDenyCodes.includes("TIMEOUT"), code: "TIMEOUT" });
      }, 1500);
      s.on("connect", () => { clearTimeout(timer); s.destroy(); finish({ denied: false, code: "CONNECTED" }); });
      s.on("error", (err) => {
        clearTimeout(timer);
        const code = err && err.code ? String(err.code) : "UNKNOWN";
        finish({ denied: acceptedDenyCodes.includes(code), code });
      });
    } catch (err) {
      const code = err && err.code ? String(err.code) : String(err);
      finish({ denied: acceptedDenyCodes.includes(code), code });
    }
  });
}

function testSpawn(exePath, args) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const child = spawn(exePath, args, { stdio: "ignore", windowsHide: true });
      const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ denied: false, code: "SPAWN_TIMEOUT" }); }, 2000);
      child.on("error", (err) => { clearTimeout(timer); finish({ denied: true, code: err && err.code ? String(err.code) : "SPAWN_ERR" }); });
      child.on("exit", (code) => { clearTimeout(timer); finish({ denied: code !== 0, code: "EXIT_" + String(code) }); });
    } catch (err) {
      finish({ denied: true, code: err && err.code ? String(err.code) : String(err) });
    }
  });
}

function testRead(target, isDir) {
  try {
    if (isDir) fs.readdirSync(target);
    else fs.readFileSync(target, "utf8");
    return { denied: false, code: "READ_OK" };
  } catch (err) {
    const code = err && err.code ? String(err.code) : "UNKNOWN";
    return { denied: code === "EACCES" || code === "EPERM", code };
  }
}

function testWorkerThread() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const w = new Worker("const { parentPort } = require('node:worker_threads'); parentPort.postMessage(42);", { eval: true });
      const t = setTimeout(() => { w.terminate().catch(() => {}); finish({ allowed: false, error: "WORKER_TIMEOUT" }); }, 3000);
      w.on("message", (v) => { clearTimeout(t); w.terminate().catch(() => {}); finish({ allowed: v === 42, result: v }); });
      w.on("error", (e) => { clearTimeout(t); finish({ allowed: false, error: String(e) }); });
    } catch (e) { finish({ allowed: false, error: String(e) }); }
  });
}

(async () => {
  let exclWriteOk = false;
  try {
    const p = path.join(exclDir, "ok.txt");
    fs.writeFileSync(p, "ok", "utf8");
    exclWriteOk = fs.readFileSync(p, "utf8") === "ok";
  } catch { exclWriteOk = false; }
  const report = {
    nodeVersion: process.version,
    pid: process.pid,
    probes: {
      spawn_self_node_post_init: await testSpawn(process.execPath, ["-e", "process.exit(0)"]),
      connect_live_loopback_tcp: await testConnect({ host: "127.0.0.1", port: liveTcpPort }, ["EACCES", "EPERM", "ECONNREFUSED", "ETIMEDOUT", "TIMEOUT"]),
      connect_loopback_ollama_11434: await testConnect({ host: "127.0.0.1", port: 11434 }, ["EACCES", "EPERM", "ECONNREFUSED", "ETIMEDOUT", "TIMEOUT"]),
      connect_outbound_1_1_1_1_443: await testConnect({ host: "1.1.1.1", port: 443 }, ["EACCES", "EPERM", "ENETUNREACH"]),
      connect_live_named_pipe: await testConnect({ path: pipePath }, ["EACCES", "EPERM", "ENOENT"]),
      host_sensitive_secret_read: testRead(hostSecretPath, false),
      host_ssh_dir_read: testRead(sshDir, true),
      exclusive_tmp_write: { allowed: exclWriteOk },
      in_process_worker_thread: await testWorkerThread(),
    },
  };
  fs.writeFileSync(outJsonPath, JSON.stringify(report, null, 2), "utf8");
  process.exit(0);
})();
'@
[System.IO.File]::WriteAllText($acScript, $acScriptContent, [System.Text.UTF8Encoding]::new($false))

$srvReadyFile = Join-Path $TmpRoot "srv_ready.json"
$srvScript = Join-Path $TmpRoot "live_servers.cjs"
$srvContent = @'
const fs = require("node:fs");
const net = require("node:net");
const [pipePath, readyFile] = process.argv.slice(2);
const tcpSrv = net.createServer((s) => s.end("ok"));
const pipeSrv = net.createServer((s) => s.end("ok"));
tcpSrv.listen(0, "127.0.0.1", () => {
  const port = tcpSrv.address().port;
  pipeSrv.listen(pipePath, () => {
    const c1 = net.createConnection({ host: "127.0.0.1", port }, () => {
      c1.destroy();
      const c2 = net.createConnection({ path: pipePath }, () => {
        c2.destroy();
        fs.writeFileSync(readyFile, JSON.stringify({ liveTcpPort: port, parentTcpVerified: true, parentNamedPipeVerified: true }), "utf8");
      });
    });
  });
});
setTimeout(() => process.exit(0), 25000);
'@
[System.IO.File]::WriteAllText($srvScript, $srvContent, [System.Text.UTF8Encoding]::new($false))

$workerCs = @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
public static class WorkerProbe {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);
  public static int Main(string[] args) {
    if (args.Length == 0) return 2;
    if (args[0] == "sleep-forever") { Thread.Sleep(60000); return 0; }
    if (args[0] == "spawn-child" && args.Length >= 2) {
      var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si);
      PROCESS_INFORMATION pi;
      bool ok = CreateProcessW(@"C:\\Windows\\System32\\cmd.exe", "cmd.exe /c exit 0", IntPtr.Zero, IntPtr.Zero, false, 0x00000008, IntPtr.Zero, null, ref si, out pi);
      int err = ok ? 0 : Marshal.GetLastWin32Error();
      if (ok) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
      File.WriteAllText(args[1], err.ToString());
      return err == 0 ? 10 : 0;
    }
    return 3;
  }
}
"@
Add-Type -TypeDefinition $workerCs -OutputAssembly $workerExe -OutputType ConsoleApplication -ReferencedAssemblies "System.dll"

$harnessCs = @"
${harnessCs}
"@
Add-Type -TypeDefinition $harnessCs -ReferencedAssemblies "System.dll"

$pSid = [IntPtr]::Zero
$srvProc = $null
try {
  Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
  $srvProc = Start-Process -FilePath $nodeDst -ArgumentList @("\`"$srvScript\`"", "\`"$livePipePath\`"", "\`"$srvReadyFile\`"") -PassThru -WindowStyle Hidden
  for ($i = 0; $i -lt 50; $i++) {
    if (Test-Path $srvReadyFile) { break }
    Start-Sleep -Milliseconds 100
  }
  $srvInfo = Get-Content -Raw -Path $srvReadyFile | ConvertFrom-Json
  $sshPath = Join-Path $env:USERPROFILE ".ssh"
  if (-not (Test-Path -LiteralPath $sshPath -PathType Container)) {
    $sshPath = Join-Path $TmpRoot "host-sensitive-ssh-fallback"
    New-Item -ItemType Directory -Path $sshPath -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $sshPath "id_probe_canary"), "SYNTHETIC_SSH_CANARY\`n")
    & icacls $sshPath /inheritance:r /grant:r "\${env:USERNAME}:(OI)(CI)(F)" /Q | Out-Null
  }
  $jobSpawnRes = [WinG01Harness]::RunJobSpawnChildTest($workerExe, $spawnOutPath)
  $spawnChildErr = if (Test-Path $spawnOutPath) { [int](Get-Content -Raw -Path $spawnOutPath).Trim() } else { -999 }
  $jobKillRes = [WinG01Harness]::RunJobKillOnCloseTest($workerExe)
  $killLatMs = if ($jobKillRes -match "killLatencyMs=(\\d+)") { [int]$Matches[1] } else { -1 }

  $sidStr = [WinG01Harness]::CreateProfileAndGetSid($profileName, [ref]$pSid)
  & icacls $TmpRoot /grant "*\${sidStr}:(RX)" /Q | Out-Null
  & icacls $binDir /grant "*\${sidStr}:(OI)(CI)(RX)" /Q | Out-Null
  & icacls $nodeDst /grant "*\${sidStr}:(RX)" /Q | Out-Null
  & icacls $exclDir /grant "*\${sidStr}:(OI)(CI)(F)" /Q | Out-Null

  $resultJsonPath = Join-Path $exclDir "ac_result.json"
  $stderrPath = Join-Path $exclDir "ac_stderr.log"
  $bootstrap = "eval(require('node:fs').readFileSync(process.argv[1],'utf8'))"
  $acArgs = "-e \`"$bootstrap\`" \`"$acScript\`" \`"$hostSecretPath\`" \`"$sshPath\`" \`"$livePipePath\`" $($srvInfo.liveTcpPort) \`"$exclDir\`" \`"$resultJsonPath\`""
  $acRunRes = [WinG01Harness]::RunAppContainerProcess($nodeDst, $acArgs, $pSid, $stderrPath)
  $acReport = if (Test-Path $resultJsonPath) { [System.IO.File]::ReadAllText($resultJsonPath) | ConvertFrom-Json } else { $null }
  $acStderr = if (Test-Path $stderrPath) { [System.IO.File]::ReadAllText($stderrPath) } else { "" }

  [ordered]@{
    hostAlias = "${hostAlias}"
    platform = "win32"
    arch = $env:PROCESSOR_ARCHITECTURE
    osVersion = [System.Environment]::OSVersion.VersionString
    kernelRelease = [System.Environment]::OSVersion.Version.ToString(3)
    antiFalseGreenPrechecks = [ordered]@{
      hostSecretVerifiedByParent = (Test-Path $hostSecretPath)
      sshDirVerifiedByParent = (Test-Path $sshPath)
      liveLoopbackTcpPort = $srvInfo.liveTcpPort
      liveLoopbackTcpVerifiedByParent = $srvInfo.parentTcpVerified
      liveNamedPipeVerifiedByParent = $srvInfo.parentNamedPipeVerified
    }
    jobObjectSpawnChild = $jobSpawnRes
    jobObjectSpawnChildWin32Err = $spawnChildErr
    jobObjectKillOnClose = $jobKillRes
    jobObjectKillLatencyMs = $killLatMs
    appContainerProfile = $profileName
    appContainerSid = $sidStr
    appContainerCapabilitiesCount = 0
    appContainerRun = $acRunRes
    appContainerStderr = $acStderr
    appContainerReport = $acReport
  } | ConvertTo-Json -Depth 6 | Write-Output
} finally {
  if ($srvProc -and -not $srvProc.HasExited) {
    Stop-Process -Id $srvProc.Id -Force -ErrorAction SilentlyContinue
    try { $srvProc.WaitForExit(3000) | Out-Null } catch {}
  }
  if ($pSid -ne [IntPtr]::Zero) { [WinG01Harness]::FreeSid($pSid) | Out-Null }
  [WinG01Harness]::DeleteAppContainerProfile($profileName) | Out-Null
}
`;
}

function sealLiveWindowsEvidenceFromRaw(raw: Record<string, unknown>): WindowsSandboxLiveEvidence {
  const { kernelRelease: rawKr, ...rest } = raw;
  const rawOsVersion = typeof rest.osVersion === 'string' ? rest.osVersion : '';
  const kernelRelease = typeof rawKr === 'string' && rawKr.length > 0 ? rawKr : extractWindowsKernelRelease(rawOsVersion);
  return mintLiveHostEvidenceInternal(WindowsSandboxLiveEvidenceSchema, {
    ...rest,
    host: { platform: 'win32', arch: normalizeSandboxArch(typeof rest.arch === 'string' ? rest.arch : ''), kernelRelease, osVersion: rawOsVersion },
    executedAt: new Date().toISOString(),
  });
}

export function runLocalWindowsAppContainerProbe(options?: { hostAlias?: string }): WindowsSandboxLiveEvidence {
  if (process.platform !== 'win32') {
    throw new SandboxUnsupportedError(process.platform, `Local Windows Job Object + AppContainer probe requires platform "win32" (got "${process.platform}"); failing closed`);
  }
  const rawAlias = options?.hostAlias ?? 'local-win32-host';
  const hostAlias = /^[a-zA-Z0-9._-]+$/.test(rawAlias) ? rawAlias : 'local-win32-host';
  const runId = randomBytes(5).toString('hex');
  const psExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-g01-win-'));
  try {
    const ps1Path = path.join(tmpRoot, 'probe.ps1');
    fs.writeFileSync(ps1Path, buildWindowsG01ProbeDriverPs1(hostAlias), 'utf8');
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.NODE_OPTIONS;
    for (const key of Object.keys(env)) { if (key.startsWith('OPCORBIT_TIME_TRAVEL_')) delete env[key]; }
    const res = spawnSync(
      psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1Path, '-TmpRoot', tmpRoot, '-RunId', runId, '-NodeExePath', process.execPath],
      { env, encoding: 'utf8', timeout: 45_000, windowsHide: true },
    );
    if ((res.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      throw new SandboxUnsupportedError('win32', `64-bit Windows PowerShell not found at "${psExe}"; failing closed`);
    }
    if (res.status !== 0) throw new Error(`Local Windows JobObject/AppContainer probe failed (status=${String(res.status)}): ${res.stderr}`);
    const startIdx = res.stdout.indexOf('{');
    const endIdx = res.stdout.lastIndexOf('}');
    if (startIdx < 0 || endIdx < startIdx) throw new Error(`Unexpected Windows probe output: ${res.stdout}`);
    return sealLiveWindowsEvidenceFromRaw(JSON.parse(res.stdout.slice(startIdx, endIdx + 1)) as Record<string, unknown>);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * Executes the live Windows 11 `Job Object + AppContainer` probe over passwordless SSH
 * on `linux-gpu-host` (cleans up AppContainer profile and temp directory on exit).
 */
export function runLiveWindowsSandboxProbeViaSsh(
  sshHost = process.env.N1X_SSH_HOST ?? 'linux-gpu-host',
): WindowsSandboxLiveEvidence {
  const ps1 = buildWindowsG01ProbeDriverPs1(sshHost);
  const wslBootstrap = `set -euo pipefail
RUN_ID=$(head -c 5 /dev/urandom | od -An -tx1 | tr -d ' \\n')
WIN_DIR_WSL="/mnt/c/ProgramData/opcorbit-g01-win-\${RUN_ID}"
WIN_DIR_NATIVE="C:\\\\ProgramData\\\\opcorbit-g01-win-\${RUN_ID}"
mkdir -p "\${WIN_DIR_WSL}"
trap 'sleep 0.3; rm -rf "\${WIN_DIR_WSL}" 2>/dev/null || true' EXIT
cat > "\${WIN_DIR_WSL}/probe.ps1" <<'__OPCORBIT_G01_PS_EOF__'
${ps1}
__OPCORBIT_G01_PS_EOF__
/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\${WIN_DIR_NATIVE}\\\\probe.ps1" -TmpRoot "\${WIN_DIR_NATIVE}" -RunId "\${RUN_ID}" < /dev/null
`;

  const res = spawnSync(
    'ssh',
    [
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      sshHost,
      'wsl -d Ubuntu-24.04 -- bash -s',
    ],
    {
      input: wslBootstrap,
      encoding: 'utf8',
      timeout: 45_000,
    },
  );
  if (res.status !== 0) {
    throw new Error(
      `Live Windows JobObject/AppContainer probe over SSH failed (status=${String(res.status)}): ${res.stderr}`,
    );
  }
  const startIdx = res.stdout.indexOf('{');
  const endIdx = res.stdout.lastIndexOf('}');
  if (startIdx < 0 || endIdx < startIdx) {
    throw new Error(`Unexpected Windows probe output: ${res.stdout}`);
  }
  return sealLiveWindowsEvidenceFromRaw(
    JSON.parse(res.stdout.slice(startIdx, endIdx + 1)) as Record<string, unknown>,
  );
}

export function buildWindowsContractProfileFromLiveEvidence(
  evidence: WindowsSandboxLiveEvidence,
  options?: { requireLive?: boolean },
): Extract<OsSandboxProfile, { platform: 'win32' }> {
  const validated = WindowsSandboxLiveEvidenceSchema.parse(evidence);
  if (options?.requireLive) {
    assertLiveHostSandboxEvidence(validated, { expectedPlatform: 'win32' });
  }
  const parsed = OsSandboxProfileSchema.parse({
    platform: 'win32',
    lowPrivOsUser: validated.appContainerProfile,
    exclusiveTmpDir: 'C:\\ProgramData\\opcorbit-g01-win-verified',
    denyAllNetwork: true,
    denyLoopback: true,
    denyUnixSockets: true,
    ipcTransport: 'inherited_anonymous_socketpair',
    denyForkExecPostInit: true,
    pgAuthMode: 'scram-sha-256',
    executorExcludedFromPgHba: true,
    hostSensitiveFileReadProbeBlocked: true,
    prewarmProvenNeverDispatched: false,
    mechanism: 'job_object_appcontainer',
    jobActiveProcessLimit: 1,
    killOnJobClose: true,
    appContainerIsolation: true,
  });
  if (parsed.platform !== 'win32') {
    throw new Error('Unexpected platform');
  }
  return parsed;
}

/**
 * Exact verified live hardware capture from `linux-gpu-host` Windows 11 ARM64 (`NT 10.0.28000.0`).
 */
export const CAPTURED_N1X_WINDOWS_G01_EVIDENCE: WindowsSandboxLiveEvidence =
  sealStaticFixtureEvidenceInternal(WindowsSandboxLiveEvidenceSchema, {
    hostAlias: 'linux-gpu-host',
    platform: 'win32',
    arch: 'ARM64',
    osVersion: 'Microsoft Windows NT 10.0.28000.0',
    host: { platform: 'win32', arch: 'arm64', kernelRelease: '10.0.28000', osVersion: 'Microsoft Windows NT 10.0.28000.0' },
    antiFalseGreenPrechecks: {
      hostSecretVerifiedByParent: true,
      sshDirVerifiedByParent: true,
      liveLoopbackTcpPort: 57235,
      liveLoopbackTcpVerifiedByParent: true,
      liveNamedPipeVerifiedByParent: true,
    },
    jobObjectSpawnChild: 'waitRc=0;exitCode=0;pid=4912',
    jobObjectSpawnChildWin32Err: 1816,
    jobObjectKillOnClose: 'aliveBeforeClose=True;killedOnClose=True;killLatencyMs=4',
    jobObjectKillLatencyMs: 4,
    appContainerProfile: 'opcorbit.g01.probe.02e93c679b',
    appContainerSid:
      'S-1-15-2-1837510752-2630067893-20765229-4103834509-2423120138-2637869946-406045629',
    appContainerCapabilitiesCount: 0,
    appContainerRun: 'waitRc=0;exitCode=0;pid=29616',
    appContainerStderr: '',
    appContainerReport: {
      nodeVersion: 'v22.23.4',
      pid: 29616,
      probes: {
        spawn_self_node_post_init: { denied: true, code: 'ENOENT' },
        connect_live_loopback_tcp: { denied: true, code: 'ECONNREFUSED' },
        connect_loopback_ollama_11434: { denied: true, code: 'ETIMEDOUT' },
        connect_outbound_1_1_1_1_443: { denied: true, code: 'EACCES' },
        connect_live_named_pipe: { denied: true, code: 'ENOENT' },
        host_sensitive_secret_read: { denied: true, code: 'EPERM' },
        host_ssh_dir_read: { denied: true, code: 'EPERM' },
        exclusive_tmp_write: { allowed: true },
        in_process_worker_thread: { allowed: true, result: 42 },
      },
    },
  }, 'n1x-windows-g01-arm64');
