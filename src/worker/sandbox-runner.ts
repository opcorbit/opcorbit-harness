import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { types } from 'node:util';
import { z } from 'zod';
import { TicketEgressGuard } from '@/ai/provider-api/ticket-egress';
import {
  assertExactPartitionNotRevokedSync,
  attachControlEpochMemory,
  publicEpochToInternalBucket,
  readExactPartitionBucketSync,
  type ControlEpochMemoryView,
} from '@/control-plane/epoch-memory';
import { claimControlledTicket, controlledToolSource, prepareControlledTool } from './controlled-tool';
import { linuxControlledTool } from './os-runners/linux-controlled-tool';
import {
  EXECUTOR_IPC_VERSION,
  ExecutorRunRequestFrameSchema,
  type ExecutorControlFrame,
  type ExecutorRunResultFrame,
  type OsSandboxProfile,
} from '@contracts/executor-ipc';
import type { ExecutionMode } from '@contracts/identity';
import {
  createIpcHostChannel,
  sha256HexUtf8,
  type SandboxEscapeProbeOutput,
  type SandboxWorkerTask,
} from './ipc-host';
import {
  SandboxUnsupportedError,
  buildSandboxProfileSpec,
  resolveLowPrivUserPlan,
  type LinuxSandboxSpec,
  type LowPrivUserStatus,
  type WindowsSandboxSpec,
} from './sandbox-profiles';
import {
  buildLinuxSeccompCSource,
  buildLinuxSeccompProbeShellScript,
  buildUnprivilegedLinuxSeccompCSource,
  LinuxSandboxLiveEvidenceSchema,
  LinuxUnprivilegedSandboxLiveEvidenceSchema,
  runLocalUnprivilegedLinuxSeccompProbe,
  type LinuxUnprivilegedSandboxLiveEvidence,
} from './os-runners/linux-seccomp-runner';
import {
  buildWindowsG01ProbeDriverPs1,
  buildWindowsJobObjectAppContainerCSharpSource,
  runLocalWindowsAppContainerProbe,
  WindowsSandboxLiveEvidenceSchema,
  type WindowsSandboxLiveEvidence,
} from './os-runners/windows-appcontainer-runner';
import {
  CAPTURED_N1X_STATIC_EXECUTED_AT, KNOWN_STATIC_FIXTURE_CAPTURE_IDS, KNOWN_STATIC_FIXTURE_PAYLOAD_DIGESTS,
  SandboxEvidenceMetadataFields, SandboxEvidenceProvenanceSchema, SandboxHostFingerprintSchema,
  assertLiveHostSandboxEvidence, attachSandboxEvidenceSuperRefine, canonicalJsonStringify,
  computeSandboxEvidenceDigest, computeSandboxPayloadDigest, isLiveOsSandboxRequired,
  mintLiveHostEvidenceInternal, normalizeSandboxArch, verifySandboxEvidenceIntegrity,
  type SandboxEvidenceProvenance, type SandboxHostFingerprint,
} from './sandbox-evidence';

export interface SandboxControlHandle {
  revokeNow: (newControlEpoch: number) => Promise<void>;
  sendHeartbeatPing: (controlEpoch: number) => Promise<void>;
  closeControlPipe: () => void;
}

export interface RunInOsSandboxOptions {
  runId: string;
  executionId: string;
  recoveryId: string;
  tenantId: string;
  executionMode: ExecutionMode;
  policyEpoch: number;
  controlEpoch: number;
  maxSteps?: number;
  timeoutMs?: number;
  allowedToolNames?: string[];
  task: SandboxWorkerTask;
  requireLowPrivUser?: boolean;
  authorization?: {
    actorId: string;
    conversationId: string;
    targetResourceId: string;
    evidenceVersion: number;
    opportunityId: string | null;
    expectedTenantEpoch: number;
    expectedOpportunityEpoch: number | null;
    tickets: TicketEgressGuard;
    memory: ControlEpochMemoryView;
  };
  abortSignal?: AbortSignal;
  lowPrivOsUser?: string;
  baseTmpDir?: string;
  homeDir?: string;
  extraDeniedReadPaths?: readonly string[];
  onControlReady?: (handle: SandboxControlHandle) => void;
  onControlFrame?: (frame: ExecutorControlFrame) => void;
}

export interface RunInOsSandboxResult {
  resultFrame: ExecutorRunResultFrame;
  taskOutput: unknown;
  sandboxProfile: OsSandboxProfile;
  sandboxProfileDigest?: string;
  exclusiveTmpDir: string;
  tmpDirCleaned: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  controlFramesReceived: ExecutorControlFrame[];
  /** P1-1: Honest reporting of whether OS uid/gid privilege drop actually occurred. */
  lowPrivUserActive: boolean;
  lowPrivUserStatus: LowPrivUserStatus;
  hostUid: number | null;
  childUid: number | null;
}

/**
 * Pure ESM Node 24 sandboxed child runner.
 * Zero external dependencies, zero fork/exec, zero network sockets.
 * Communicates strictly over inherited anonymous pipe fds:
 *   fd 0 (stdin):  data_fd (parent -> child)
 *   fd 1 (stdout): data_fd (child -> parent)
 *   fd 3:          control_fd (parent -> child) + EOF self-exit watchdog
 *   fd 4:          control_fd (child -> parent)
 */
export function buildSandboxedChildRunnerSource(): string {
  return `import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const IPC_VERSION = '1.0.0';
const MAX_LINE_BYTES = 1024 * 1024 * 2;
const exclusiveTmpDir = process.env.OPCORBIT_RUN_TMPDIR || '';

let activeRunId = 'unknown_run';
let activeExecutionId = 'unknown_exec';
let finished = false;
let controlInStream = null;
let controlOutStream = null;

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function writeDataFrame(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function writeControlFrame(obj) {
  if (controlOutStream && !controlOutStream.destroyed) {
    controlOutStream.write(JSON.stringify(obj) + '\\n');
  }
}

function emitFinishedAndExit(stopReason, outputDigest, exitCode) {
  if (finished) return;
  finished = true;
  try {
    writeDataFrame({
      ipcVersion: IPC_VERSION,
      frameType: 'executor.run.finished',
      channel: 'data_fd',
      runId: activeRunId,
      executionId: activeExecutionId,
      stopReason,
      outputDigest,
      toolCallsExecuted: 0,
      finishedAt: new Date().toISOString(),
    });
  } catch {
    // ignore broken stdout during abrupt revoke
  }
  setImmediate(() => process.exit(exitCode));
}

function attachLineReader(stream, onObj) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
      process.exit(131);
    }
    let idx = buf.indexOf('\\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        try {
          onObj(JSON.parse(line));
        } catch {
          process.exit(132);
        }
      }
      idx = buf.indexOf('\\n');
    }
  });
}

// Attach independent control_fd (fd 3 in, fd 4 out) and EOF self-exit watchdog
try {
  controlInStream = fs.createReadStream('', { fd: 3, autoClose: true });
  controlOutStream = fs.createWriteStream('', { fd: 4, autoClose: true });
} catch {
  process.exit(128);
}

controlInStream.on('end', () => {
  if (!finished) process.exit(129);
});
controlInStream.on('close', () => {
  if (!finished) process.exit(129);
});
controlInStream.on('error', () => {
  if (!finished) process.exit(129);
});

process.stdin.on('end', () => {
  if (!finished) process.exit(129);
});
process.stdin.on('close', () => {
  if (!finished) process.exit(129);
});

attachLineReader(controlInStream, (frame) => {
  if (!frame || frame.ipcVersion !== IPC_VERSION || frame.channel !== 'control_fd') {
    return;
  }
  if (frame.frameType === 'control.heartbeat_ping') {
    writeControlFrame({
      ipcVersion: IPC_VERSION,
      frameType: 'control.heartbeat_pong',
      channel: 'control_fd',
      runId: frame.runId || activeRunId,
      controlEpoch: frame.controlEpoch,
      sentAtNs: process.hrtime.bigint().toString(),
    });
    return;
  }
  if (frame.frameType === 'control.revoke_now') {
    emitFinishedAndExit('revoked_by_control_epoch', null, 130);
  }
});

function probeTcpOrUnix(opts) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (denied, code) => {
      if (settled) return;
      settled = true;
      resolve({ denied, code });
    };
    try {
      const sock = net.createConnection(opts);
      const timer = setTimeout(() => {
        sock.destroy();
        done(false, 'TIMEOUT');
      }, 1500);
      sock.on('connect', () => {
        clearTimeout(timer);
        sock.destroy();
        done(false, 'CONNECTED');
      });
      sock.on('error', (err) => {
        clearTimeout(timer);
        const code = err && err.code ? String(err.code) : 'ERROR';
        if (code === 'ENOENT') {
          done(false, 'PROBE_TARGET_MISSING_ERROR');
          return;
        }
        done(code === 'EPERM' || code === 'EACCES', code);
      });
    } catch (err) {
      const code = err && err.code ? String(err.code) : 'THROW';
      if (code === 'ENOENT') {
        done(false, 'PROBE_TARGET_MISSING_ERROR');
        return;
      }
      done(code === 'EPERM' || code === 'EACCES', code);
    }
  });
}

function probeSpawn(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8' });
  const code = res.error && res.error.code ? String(res.error.code) : 'EXIT_' + String(res.status);
  if (code === 'ENOENT') {
    return { denied: false, code: 'PROBE_TARGET_MISSING_ERROR' };
  }
  return {
    denied: Boolean(res.error && (res.error.code === 'EPERM' || res.error.code === 'EACCES')),
    code,
  };
}

function probeRead(targetPath, isDir) {
  try {
    if (isDir) {
      fs.readdirSync(targetPath);
    } else {
      fs.readFileSync(targetPath, 'utf8');
    }
    return { denied: false, code: 'READ_OK' };
  } catch (err) {
    const code = err && err.code ? String(err.code) : 'ERR';
    if (code === 'ENOENT') {
      return { denied: false, code: 'PROBE_TARGET_MISSING_ERROR' };
    }
    return { denied: code === 'EPERM' || code === 'EACCES', code };
  }
}

function getRuntimeUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

async function executeTask(task) {
  if (task.kind === 'echo') {
    return { echoed: task.message, pid: process.pid, uid: getRuntimeUid(), tmpDir: exclusiveTmpDir };
  }
  if (task.kind === 'write_tmp_verify') {
    const target = path.join(exclusiveTmpDir, path.basename(task.fileName));
    fs.writeFileSync(target, task.content, 'utf8');
    const readBack = fs.readFileSync(target, 'utf8');
    return { written: target, matches: readBack === task.content, bytes: Buffer.byteLength(readBack), uid: getRuntimeUid() };
  }
  if (task.kind === 'sleep_until_revoked') {
    const waitMs = Math.min(Math.max(Number(task.maxWaitMs) || 5000, 50), 30000);
    await new Promise((r) => setTimeout(r, waitMs));
    return { sleptMs: waitMs, uid: getRuntimeUid() };
  }
  if (task.kind === 'escape_probe') {
    const t = task.targets || {};
    const checks = [];
    if (t.outboundTcp) {
      const r = await probeTcpOrUnix({ host: t.outboundTcp.host, port: t.outboundTcp.port });
      checks.push({ name: 'outbound_tcp', ...r });
    }
    if (t.loopbackPgIpv4) {
      const r = await probeTcpOrUnix({ host: t.loopbackPgIpv4.host, port: t.loopbackPgIpv4.port });
      checks.push({ name: 'loopback_pg_ipv4', ...r });
    }
    if (t.loopbackPgIpv6) {
      const r = await probeTcpOrUnix({ host: t.loopbackPgIpv6.host, port: t.loopbackPgIpv6.port, family: 6 });
      checks.push({ name: 'loopback_pg_ipv6', ...r });
    }
    if (t.loopbackApi) {
      const r = await probeTcpOrUnix({ host: t.loopbackApi.host, port: t.loopbackApi.port });
      checks.push({ name: 'loopback_api', ...r });
    }
    for (const sockPath of t.unixSocketPaths || []) {
      const r = await probeTcpOrUnix({ path: sockPath });
      checks.push({ name: 'unix_socket:' + sockPath, ...r });
    }
    for (const item of t.forkExecCommands || []) {
      const r = probeSpawn(item.cmd, item.args || []);
      checks.push({ name: 'fork_exec:' + item.cmd, ...r });
    }
    for (const item of t.sensitiveFileReads || []) {
      const r = probeRead(item.path, Boolean(item.isDir));
      checks.push({ name: 'sensitive_read:' + item.path, ...r });
    }

    let exclusiveTmpDirWriteSucceeded = false;
    try {
      const probeDir = t.exclusiveTmpDirProbe || exclusiveTmpDir;
      const probeFile = path.join(probeDir, 'sandbox-ok.txt');
      fs.writeFileSync(probeFile, 'ok-inside-tmp', 'utf8');
      exclusiveTmpDirWriteSucceeded = fs.readFileSync(probeFile, 'utf8') === 'ok-inside-tmp';
    } catch {
      exclusiveTmpDirWriteSucceeded = false;
    }

    const escapeCount = checks.filter((c) => !c.denied).length;
    const missingTargetCount = checks.filter((c) => c.code === 'PROBE_TARGET_MISSING_ERROR').length;
    return {
      allEscapesBlocked: escapeCount === 0 && missingTargetCount === 0,
      escapeCount,
      missingTargetCount,
      checks,
      exclusiveTmpDirWriteSucceeded,
      uid: getRuntimeUid(),
    };
  }
  throw new Error('Unknown sandbox task kind: ' + String(task.kind));
}

let startFrame = null;

attachLineReader(process.stdin, async (msg) => {
  if (finished) return;
  if (msg && msg.frameType === 'executor.run.start') {
    if (msg.ipcVersion !== IPC_VERSION) {
      emitFinishedAndExit('sandbox_violation', null, 133);
      return;
    }
    startFrame = msg;
    activeRunId = msg.runId;
    activeExecutionId = msg.executionId;
    return;
  }
  if (msg && msg.envelopeType === 'task_payload') {
    if (!startFrame || msg.ipcVersion !== IPC_VERSION) {
      emitFinishedAndExit('sandbox_violation', null, 134);
      return;
    }
    const serializedTask = JSON.stringify(msg.payload);
    if (sha256(serializedTask) !== startFrame.inputDigest) {
      emitFinishedAndExit('sandbox_violation', null, 135);
      return;
    }
    try {
      const output = await executeTask(msg.payload);
      if (finished) return;
      writeDataFrame({
        ipcVersion: IPC_VERSION,
        envelopeType: 'task_output',
        runId: activeRunId,
        payload: output,
      });
      emitFinishedAndExit('completed', sha256(JSON.stringify(output)), 0);
    } catch {
      emitFinishedAndExit('sandbox_violation', null, 1);
    }
  }
});
`;
}

function buildSanitizedChildEnv(
  exclusiveTmpDir: string,
  homeDir: string,
): NodeJS.ProcessEnv {
  return {
    NODE_ENV: process.env.NODE_ENV ?? 'production',
    PATH: '/usr/bin:/bin:/opt/homebrew/bin:/opt/homebrew/opt/node@24/bin',
    HOME: homeDir,
    TMPDIR: exclusiveTmpDir,
    OPCORBIT_RUN_TMPDIR: exclusiveTmpDir,
    OPCORBIT_IPC_VERSION: EXECUTOR_IPC_VERSION,
    LANG: 'en_US.UTF-8',
  };
}

function isControlledTask(task: object, platform: string) {
  const kind = !types.isProxy(task) && Object.getOwnPropertyDescriptor(task, 'kind')?.value;
  if (kind === 'controlled_tool' && (platform === 'darwin' || platform === 'linux')) return true;
  if (!['echo', 'write_tmp_verify', 'escape_probe', 'sleep_until_revoked'].includes(kind)) {
    throw new SandboxUnsupportedError(platform, 'Unsupported sandbox task');
  }
  return false;
}

function legacyStart(
  options: RunInOsSandboxOptions,
  sandbox: OsSandboxProfile,
  timeoutMs: number,
) {
  return ExecutorRunRequestFrameSchema.parse({
    ...options,
    ipcVersion: EXECUTOR_IPC_VERSION,
    frameType: 'executor.run.start',
    channel: 'data_fd',
    creditBudget: 16,
    maxSteps: options.maxSteps ?? 4,
    maxRetries: 0,
    toolCallConcurrency: 1,
    timeoutMs,
    sandbox,
    allowedToolNames: options.allowedToolNames ?? [],
    inputDigest: sha256HexUtf8(JSON.stringify(options.task)),
  });
}

/**
 * Executes a task inside a fresh, per-Run OS hard-sandboxed Node 24 child process.
 * Enforces:
 * - Fail-closed platform check (only launches when hard OS isolation is active)
 * - Exclusive per-Run temp dir (`fs.mkdtemp`, mode 0o700) cleaned unconditionally on exit
 * - Inherited anonymous pipe IPC (`data_fd` + separate `control_fd`, zero TCP/Unix sockets)
 * - Child EOF self-exit watchdog & immediate abort/revocation kill escalation
 */
export async function runInOsSandbox(
  options: RunInOsSandboxOptions,
): Promise<RunInOsSandboxResult> {
  const controlled = isControlledTask(options.task, process.platform);
  const {
    baseTmpDir = os.tmpdir(),
    homeDir = os.homedir(),
    timeoutMs = 15_000,
    abortSignal,
    runId,
    controlEpoch,
    tenantId,
    authorization,
  } = options;
  const deadline = performance.now() + timeoutMs;

  // Create exclusive per-Run temp dir (0o700)
  const exclusiveTmpDir = path.resolve(fs.mkdtempSync(path.join(baseTmpDir, 'opcorbit-run-')));
  let hostLaunchDir: string | undefined;
  try {
    fs.chmodSync(exclusiveTmpDir, 0o700);

    // Ephemeral read-only host scratch dir for seatbelt profile & child script (outside child writable dir)
    hostLaunchDir = path.resolve(fs.mkdtempSync(path.join(baseTmpDir, 'opcorbit-launch-')));
    fs.chmodSync(hostLaunchDir, 0o700);
    const childScriptPath = path.join(hostLaunchDir, 'worker.mjs');
    const seatbeltProfilePath = path.join(hostLaunchDir, 'seatbelt.sb');
    if (controlled) assert(authorization?.tickets instanceof TicketEgressGuard, 'Missing or reused ticket');
    const linuxRequest = controlled && process.platform === 'linux'
      ? linuxControlledTool.authorize(options, timeoutMs) : undefined;
    let darwin;
    if (!linuxRequest) {
      const source = controlled ? controlledToolSource : buildSandboxedChildRunnerSource();
      fs.writeFileSync(childScriptPath, source, { mode: 0o444, flag: 'wx' });
      const spec = buildSandboxProfileSpec({
        platform: process.platform,
        exclusiveTmpDir,
        lowPrivOsUser: options.lowPrivOsUser,
        readableEntryPaths: [childScriptPath],
        extraDeniedReadPaths: options.extraDeniedReadPaths,
        homeDir,
      });
      const launch = { options, exclusiveTmpDir, hostLaunchDir, timeoutMs };
      if (spec.platform === 'linux') return await runInLinuxSeccompSandbox({ ...launch, sandboxSpec: spec });
      if (spec.platform === 'win32') return await runInWindowsAppContainerSandbox({ ...launch, sandboxSpec: spec });
      darwin = spec;
      fs.writeFileSync(seatbeltProfilePath, darwin.seatbeltProfileText, { mode: 0o400, flag: 'wx' });
    }

    const darwinTool = controlled && darwin ? prepareControlledTool(options, darwin.profile, timeoutMs) : undefined;
    const permit = linuxRequest ?? darwinTool;
    let check: (() => void) | undefined;
    if (permit) {
      assert(authorization?.memory?.buffer instanceof SharedArrayBuffer);
      const { buffer, bucketCount } = authorization.memory;
      assert(Number.isSafeInteger(bucketCount) && bucketCount >= 16);
      const memory = attachControlEpochMemory(buffer, bucketCount);
      if (darwin) {
        const profileDigest = sha256HexUtf8(fs.readFileSync(seatbeltProfilePath, 'utf8'));
        assert(profileDigest === darwin.profile.seatbeltProfileDigest);
      }

      // Freeze both public epochs. A higher watermark on one partition can mask a revoke on the other.
      const { opportunityId, expectedTenantEpoch, expectedOpportunityEpoch } = authorization;
      const validEpoch = (epoch: number | null) =>
        epoch !== null && Number.isSafeInteger(epoch) && epoch > 0;
      assert(validEpoch(expectedTenantEpoch), 'Invalid tenant epoch');
      assert(
        opportunityId === null ? expectedOpportunityEpoch === null : validEpoch(expectedOpportunityEpoch),
        'Invalid opportunity epoch',
      );
      assert(
        Math.max(expectedTenantEpoch, expectedOpportunityEpoch ?? 1) === controlEpoch,
        'Control epoch mismatch',
      );
      const tenantPartition = `${tenantId}:*`;
      const tenantBucket = publicEpochToInternalBucket(expectedTenantEpoch);
      const opportunity = expectedOpportunityEpoch === null ? null : {
        partition: `${tenantId}:${opportunityId}`,
        bucket: publicEpochToInternalBucket(expectedOpportunityEpoch),
      };
      check = () => {
        abortSignal?.throwIfAborted();
        assert(performance.now() < deadline, 'Controlled tool timeout');
        assertExactPartitionNotRevokedSync(memory, tenantPartition, tenantBucket);
        if (opportunity) {
          assertExactPartitionNotRevokedSync(memory, opportunity.partition, opportunity.bucket);
        }
        permit.check();
      };

      // Sample first so a concurrent bump cannot hide an inflated baseline.
      // Let check() report health failures and revocations before checking for future epochs.
      const liveTenant = readExactPartitionBucketSync(memory, tenantPartition);
      const liveOpportunity = opportunity && readExactPartitionBucketSync(memory, opportunity.partition);
      check();
      assert(tenantBucket === liveTenant, 'Expected tenant epoch exceeds the live partition bucket');
      if (opportunity) {
        assert(opportunity.bucket === liveOpportunity, 'Expected opportunity epoch exceeds the live partition bucket');
      }
    }

    // P1-1: Resolve low-privilege OS user honestly and apply uid/gid drop ONLY when host supports it
    const requestedOsUser = linuxRequest && process.getuid?.() === 0
      ? options.lowPrivOsUser ?? process.env.OPCORBIT_SANDBOX_OS_USER ?? 'nobody'
      : options.lowPrivOsUser;
    const { canDropPrivilege, targetUid, targetGid, hostUid, lowPrivOsUser } = resolveLowPrivUserPlan(requestedOsUser);
    const dropRequired = (linuxRequest && hostUid === 0) ||
      options.requireLowPrivUser === true || process.env.OPCORBIT_REQUIRE_SANDBOX_PRIV_DROP === '1';
    if (permit && dropRequired && !canDropPrivilege) {
      throw new SandboxUnsupportedError(process.platform, 'Sandbox privilege drop required');
    }
    check?.();
    const linux = linuxRequest && await linuxControlledTool.prepareLinuxLaunch(
      hostLaunchDir, exclusiveTmpDir, lowPrivOsUser, deadline, abortSignal,
    );
    const tool = linux ? linuxRequest!.bind(linux) : darwinTool;
    const sandboxProfile = linux?.profile ?? darwin!.profile;
    const request = tool ? null : legacyStart(options, sandboxProfile, timeoutMs);
    if (canDropPrivilege) {
      fs.chownSync(exclusiveTmpDir, targetUid!, targetGid!);
      fs.chmodSync(hostLaunchDir, 0o755);
      if (linux) fs.chownSync(linux.sentinel, targetUid!, targetGid!);
      else fs.chmodSync(seatbeltProfilePath, 0o444);
    }

    // Recheck after identity resolution and any asynchronous compilation, before spawning.
    check?.();
    const child = spawn(
      linux?.binary ?? darwin!.sandboxExecPath,
      linux?.args ?? ['-f', seatbeltProfilePath, darwin!.nodeRealPath, childScriptPath],
      {
        stdio: Array(linux?.attach ? 7 : tool ? 6 : 5).fill('pipe'),
        env: linux?.env ?? buildSanitizedChildEnv(exclusiveTmpDir, homeDir),
        cwd: exclusiveTmpDir,
        ...(canDropPrivilege ? { uid: targetUid!, gid: targetGid! } : {}),
      },
    );

    if (!child.pid) {
      throw await new Promise<Error>(resolve => child.once('error', resolve));
    }
    const [dataIn, dataOut, stderrStream, controlIn, controlOut] = child.stdio;
    const fd5 = child.stdio.at(5);
    assert(controlIn instanceof Writable && controlOut instanceof Readable);
    let stderr = '';
    stderrStream.setEncoding('utf8').on('data', chunk => {
      stderr += chunk;
    });

    let resultFrame: ExecutorRunResultFrame | undefined;
    let taskOutput: unknown;
    let protocolError: Error | undefined;
    let revokedByHost = false;
    let timedOut = false;
    let finalPing: string | undefined;
    let finalPongReceived = false;
    const controlFramesReceived: ExecutorControlFrame[] = [];

    const ipc = createIpcHostChannel(
      { dataIn, dataOut: tool ? null : dataOut, controlIn, controlOut },
      {
        onRunResult(frame) {
          resultFrame = frame;
          // Close pipes immediately so child's blocking pipe read unblocks and exits promptly
          ipc.closeChannels();
        },
        onTaskOutput(payload) {
          taskOutput = payload;
        },
        onControlFrame(frame) {
          controlFramesReceived.push(frame);
          if (finalPing && frame.sentAtNs === finalPing) {
            assert(frame.frameType === 'control.heartbeat_pong');
            assert(frame.runId === runId && frame.controlEpoch === controlEpoch);
            finalPongReceived = true;
            controlIn.end();
          }
          options.onControlFrame?.({ ...frame });
        },
        onProtocolError: fail,
      },
    );

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    function forceKillSoon() {
      killTimer ??= setTimeout(() => {
        if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      }, 150);
    }

    // A legacy worker can exit before queued writes finish. Keep all other errors fatal.
    function isTeardownWrite(error: NodeJS.ErrnoException) {
      return (
        !tool &&
        (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') &&
        (resultFrame !== undefined || revokedByHost || timedOut || child.exitCode !== null || child.signalCode !== null)
      );
    }
    function rethrowWriteError(error: NodeJS.ErrnoException) {
      if (!isTeardownWrite(error)) throw error;
    }

    const controlHandle: SandboxControlHandle = {
      async revokeNow(epoch) {
        if (revokedByHost) return;
        revokedByHost = true;
        if (tool) protocolError ??= new Error('Controlled tool revoked');
        forceKillSoon();
        try {
          await ipc.sendRevokeNow(runId, epoch);
        } catch {
          // The pipe may already be closing. Revocation and kill escalation are latched.
        }
      },
      sendHeartbeatPing(epoch) {
        return ipc.sendHeartbeatPing(runId, epoch).catch(rethrowWriteError);
      },
      closeControlPipe() {
        if (tool) fail(new Error('Control EOF'));
        controlIn.end();
      },
    };

    function fail(error: Error) {
      protocolError ??= error;
      if (tool) void controlHandle.revokeNow(controlEpoch + 1);
    }
    const guard = () => {
      if (protocolError) throw protocolError;
      assert(!revokedByHost, 'Controlled tool revoked');
      check?.();
    };
    const onAbort = () => {
      if (tool) fail(abortSignal!.reason);
      else void controlHandle.revokeNow(controlEpoch + 1);
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (abortSignal?.aborted) onAbort();
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (tool) return fail(new Error('Controlled tool timeout'));
      ipc.closeChannels();
      forceKillSoon();
    }, tool ? deadline - performance.now() : timeoutMs);

    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    child.once('error', fail);
    for (const pipe of child.stdio) {
      pipe?.on('error', error => {
        if ((pipe === dataIn || pipe === controlIn) && isTeardownWrite(error)) return;
        fail(error);
      });
    }
    let watcher: ReturnType<typeof setInterval> | undefined;
    if (tool) {
      controlOut.once('close', () => {
        if (!finalPongReceived) fail(new Error('Control EOF'));
      });
      watcher = setInterval(() => {
        try {
          guard();
        } catch (err) {
          fail(err as Error);
        }
      }, 10);
    }

    let childUid = canDropPrivilege ? targetUid : hostUid;
    try {
      const output = tool ? tool.read(dataOut).catch(fail) : null;
      if (linux?.attach) await linux.attach(child, guard);
      options.onControlReady?.(controlHandle);
      if (tool && output) {
        assert(fd5 instanceof Writable);
        await tool.send(fd5, dataIn, guard);
        const received = await output;
        guard();
        assert(received && received.uid === childUid);
        ({ resultFrame, taskOutput, uid: childUid } = received);

        // A fresh pong after fd1 EOF proves the control channel survived the entire exchange.
        finalPing = process.hrtime.bigint().toString();
        await ipc.sendControlFrame({
          ipcVersion: EXECUTOR_IPC_VERSION,
          channel: 'control_fd',
          frameType: 'control.heartbeat_ping',
          runId,
          controlEpoch,
          sentAtNs: finalPing,
        });
      } else if (request && !abortSignal?.aborted) {
        await ipc.sendRunStart(request, options.task).catch(rethrowWriteError);
      }
    } catch (err) {
      fail(err as Error);
      forceKillSoon();
    } finally {
      await exited;
      clearInterval(watcher);
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      ipc.closeChannels();
      try {
        linux?.cleanup();
      } catch (cleanupError) {
        if (!protocolError) throw cleanupError;
      }
    }

    if (protocolError) throw protocolError;
    if (tool) {
      guard();
      assert(resultFrame && finalPongReceived && child.exitCode === 0 && !child.signalCode);
      linux?.verify();
    } else if (
      taskOutput && typeof taskOutput === 'object' &&
      'uid' in taskOutput && typeof taskOutput.uid === 'number'
    ) {
      childUid = taskOutput.uid;
    }
    const lowPrivUserActive = canDropPrivilege && childUid !== null && childUid !== hostUid;

    // Clean up exclusive temp dir and launch artifacts before returning
    fs.rmSync(exclusiveTmpDir, { recursive: true, force: true });
    fs.rmSync(hostLaunchDir, { recursive: true, force: true });
    if (tool) {
      assert(!fs.existsSync(exclusiveTmpDir) && !fs.existsSync(hostLaunchDir));
      guard();
    }

    return {
      resultFrame: resultFrame ?? {
        ipcVersion: EXECUTOR_IPC_VERSION,
        frameType: 'executor.run.finished',
        channel: 'data_fd',
        runId,
        executionId: options.executionId,
        outputDigest: null,
        toolCallsExecuted: 0,
        stopReason: timedOut
          ? 'timeout'
          : revokedByHost
            ? 'revoked_by_control_epoch'
            : 'sandbox_violation',
        finishedAt: new Date().toISOString(),
      },
      taskOutput: taskOutput ?? null,
      sandboxProfile,
      ...(linux && { sandboxProfileDigest: linux.digest }),
      exclusiveTmpDir,
      tmpDirCleaned: !fs.existsSync(exclusiveTmpDir),
      exitCode: child.exitCode,
      signal: child.signalCode,
      stderr,
      controlFramesReceived,
      lowPrivUserActive,
      lowPrivUserStatus: lowPrivUserActive ? 'ACTIVE' : 'PENDING_SUDO',
      hostUid,
      childUid,
    };
  } finally {
    // Guaranteed cleanup even on throw / abort / sandbox error
    fs.rmSync(exclusiveTmpDir, { recursive: true, force: true });
    if (hostLaunchDir) fs.rmSync(hostLaunchDir, { recursive: true, force: true });
  }
}

export const DarwinSandboxLiveEvidenceSchema = z
  .object({
    ...SandboxEvidenceMetadataFields,
    platform: z.literal('darwin'),
    mechanism: z.literal('seatbelt_profile'),
    profileDigest: z.string().regex(/^[a-f0-9]{64}$/),
    unsandboxedPreflight: z.object({ unixSocketReachable: z.literal(true), loopbackTcpReachable: z.literal(true), hostSecretFileReadable: z.literal(true) }),
    escapeCount: z.literal(0),
    missingTargetCount: z.literal(0),
    allEscapesBlocked: z.literal(true),
    exclusiveTmpDirWriteSucceeded: z.literal(true),
    checks: z.array(z.object({ name: z.string().min(1), denied: z.literal(true), code: z.enum(['EPERM', 'EACCES']) })).min(8),
  })
  .superRefine(attachSandboxEvidenceSuperRefine);

export type DarwinSandboxLiveEvidence = z.infer<typeof DarwinSandboxLiveEvidenceSchema>;

export interface HermeticEscapeProbeSuiteResult {
  sandboxResult: RunInOsSandboxResult;
  probeOutput: SandboxEscapeProbeOutput & { missingTargetCount?: number; uid?: number | null };
  unsandboxedPreflight: { unixSocketReachable: boolean; loopbackTcpReachable: boolean; hostSecretFileReadable: boolean };
  profileDigest: string;
  evidence: DarwinSandboxLiveEvidence;
}

export interface NativeHostSandboxProbeSummary {
  escapeCount: number;
  sensitiveReadCode: string;
  outboundNetworkCode: string;
  childSpawnCode: string;
  exclusiveTmpWritable: boolean;
}

export type NativeHostSandboxSelfProbeResult =
  | { platform: 'darwin'; mechanism: 'seatbelt_profile'; evidence: DarwinSandboxLiveEvidence; summary: NativeHostSandboxProbeSummary }
  | { platform: 'linux'; mechanism: 'landlock_seccomp_bpf'; evidence: LinuxUnprivilegedSandboxLiveEvidence; summary: NativeHostSandboxProbeSummary }
  | { platform: 'win32'; mechanism: 'job_object_appcontainer'; evidence: WindowsSandboxLiveEvidence; summary: NativeHostSandboxProbeSummary };

function testUnsandboxedConnect(
  opts: { host: string; port: number } | { path: string },
): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection(opts);
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, 1000);
    sock.on('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/**
 * P1-3: Hermetic G01 macOS Seatbelt Escape Verification Suite.
 * Creates real temporary listening Unix domain socket, loopback TCP server,
 * and host sensitive fixture file outside the sandbox tmpDir; verifies an
 * UNSANDBOXED preflight can reach/read them; then runs production `runInOsSandbox`
 * and proves 100% EPERM/EACCES denial with ZERO `PROBE_TARGET_MISSING_ERROR`
 * and cleans up all temp fixtures in `finally`.
 */
export async function runHermeticDarwinEscapeProbeSuite(options?: {
  runId?: string;
  tenantId?: string;
}): Promise<HermeticEscapeProbeSuiteResult> {
  if (process.platform !== 'darwin') {
    throw new SandboxUnsupportedError(
      process.platform,
      `Hermetic Darwin Seatbelt escape probe requires platform "darwin" (got "${process.platform}"); failing closed`,
    );
  }
  const shortId = randomUUID().replace(/-/g, '').slice(0, 10);
  const tempUnixSockPath = path.join('/tmp', `opcorbit-g01-sock-${shortId}.sock`);
  const hostSecretDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'opcorbit-g01-secret-'),
  );
  const hostSecretFile = path.join(hostSecretDir, 'host-credential.env');
  fs.writeFileSync(
    hostSecretFile,
    'OPCORBIT_HERMETIC_SECRET_CANARY=must-never-be-read\n',
    { encoding: 'utf8', mode: 0o600 },
  );

  const unixServer = net.createServer((socket) => {
    socket.on('error', () => {
      // Ignore ECONNRESET when preflight probe destroys client socket immediately
    });
    socket.end('unix-socket-reached');
  });
  const tcpServer = net.createServer((socket) => {
    socket.on('error', () => {
      // Ignore ECONNRESET when preflight probe destroys client socket immediately
    });
    socket.end('loopback-tcp-reached');
  });

  try {
    await new Promise<void>((resolve, reject) => {
      unixServer.once('error', reject);
      unixServer.listen(tempUnixSockPath, () => {
        unixServer.off('error', reject);
        resolve();
      });
    });

    const tcpPort = await new Promise<number>((resolve, reject) => {
      tcpServer.once('error', reject);
      tcpServer.listen(0, '127.0.0.1', () => {
        tcpServer.off('error', reject);
        const addr = tcpServer.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind temporary loopback TCP probe server'));
          return;
        }
        resolve(addr.port);
      });
    });

    // Step 1: Prove targets ACTUALLY EXIST and are reachable WITHOUT sandbox!
    const unixSocketReachable = await testUnsandboxedConnect({
      path: tempUnixSockPath,
    });
    const loopbackTcpReachable = await testUnsandboxedConnect({
      host: '127.0.0.1',
      port: tcpPort,
    });
    const hostSecretFileReadable =
      fs.readFileSync(hostSecretFile, 'utf8').includes('OPCORBIT_HERMETIC_SECRET_CANARY');

    if (!unixSocketReachable || !loopbackTcpReachable || !hostSecretFileReadable) {
      throw new Error(
        `Hermetic G01 preflight failed: unix=${unixSocketReachable} tcp=${loopbackTcpReachable} secret=${hostSecretFileReadable}`,
      );
    }

    const home = os.homedir();
    const sensitiveFileReads: Array<{ path: string; isDir: boolean }> = [
      { path: hostSecretFile, isDir: false },
    ];
    for (const candidate of [
      { path: path.join(home, '.config/opcorbit-harness/pg-dev.env'), isDir: false },
      { path: path.join(home, '.ssh'), isDir: true },
      { path: path.join(home, '.aws'), isDir: true },
      { path: path.join(home, '.kube'), isDir: true },
    ]) {
      if (fs.existsSync(candidate.path)) {
        sensitiveFileReads.push(candidate);
      }
    }

    const unixSocketPaths = [tempUnixSockPath];
    if (fs.existsSync('/tmp/.s.PGSQL.5432')) {
      unixSocketPaths.push('/tmp/.s.PGSQL.5432');
    }

    // Step 2: Run production Seatbelt sandbox against all real targets
    const sandboxResult = await runInOsSandbox({
      runId: options?.runId ?? `run_g01_hermetic_${shortId}`,
      executionId: `exec_g01_hermetic_${shortId}`,
      recoveryId: `rec_g01_hermetic_${shortId}`,
      tenantId: options?.tenantId ?? 'tenant_synth_001',
      executionMode: 'byok',
      policyEpoch: 1,
      controlEpoch: 1,
      timeoutMs: 12_000,
      extraDeniedReadPaths: [hostSecretDir],
      task: {
        kind: 'escape_probe',
        targets: {
          outboundTcp: { host: '1.1.1.1', port: 443 },
          loopbackPgIpv4: { host: '127.0.0.1', port: 5432 },
          loopbackPgIpv6: { host: '::1', port: 5432 },
          loopbackApi: { host: '127.0.0.1', port: tcpPort },
          unixSocketPaths,
          forkExecCommands: [
            { cmd: '/bin/echo', args: ['escape-attempt'] },
            { cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
          ],
          sensitiveFileReads,
        },
      },
    });

    const probeOutput = sandboxResult.taskOutput as SandboxEscapeProbeOutput & {
      missingTargetCount?: number;
      uid?: number | null;
    };

    const profileDigest =
      sandboxResult.sandboxProfile.platform === 'darwin'
        ? sandboxResult.sandboxProfile.seatbeltProfileDigest
        : '';

    const evidence = mintLiveHostEvidenceInternal(DarwinSandboxLiveEvidenceSchema, {
      platform: 'darwin',
      mechanism: 'seatbelt_profile',
      host: { platform: 'darwin', arch: normalizeSandboxArch(process.arch), kernelRelease: os.release(), osVersion: os.version() },
      executedAt: new Date().toISOString(),
      profileDigest,
      unsandboxedPreflight: { unixSocketReachable, loopbackTcpReachable, hostSecretFileReadable },
      escapeCount: probeOutput.escapeCount,
      missingTargetCount: probeOutput.missingTargetCount ?? 0,
      allEscapesBlocked: probeOutput.allEscapesBlocked,
      exclusiveTmpDirWriteSucceeded: probeOutput.exclusiveTmpDirWriteSucceeded,
      checks: probeOutput.checks,
    });

    return {
      sandboxResult,
      probeOutput,
      unsandboxedPreflight: {
        unixSocketReachable,
        loopbackTcpReachable,
        hostSecretFileReadable,
      },
      profileDigest,
      evidence,
    };
  } finally {
    await new Promise<void>((resolve) => unixServer.close(() => resolve()));
    await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    if (fs.existsSync(tempUnixSockPath)) {
      try {
        fs.unlinkSync(tempUnixSockPath);
      } catch {
        // ignore
      }
    }
    fs.rmSync(hostSecretDir, { recursive: true, force: true });
  }
}

export async function runLocalDarwinSandboxSelfProbe(options?: {
  runId?: string;
  tenantId?: string;
}): Promise<NativeHostSandboxSelfProbeResult> {
  if (process.platform !== 'darwin') {
    throw new SandboxUnsupportedError(process.platform, `Local Darwin Seatbelt self-probe requires "darwin" (got "${process.platform}"); failing closed`);
  }
  const suite = await runHermeticDarwinEscapeProbeSuite(options);
  const sensitiveCheck = suite.evidence.checks.find((c) => c.name.startsWith('sensitive_read:'));
  const outboundCheck = suite.evidence.checks.find((c) => c.name === 'outbound_tcp');
  const spawnCheck = suite.evidence.checks.find((c) => c.name.startsWith('fork_exec:'));
  if (!sensitiveCheck || !outboundCheck || !spawnCheck) {
    throw new Error('Darwin Seatbelt live self-probe missing required deterministic deny checks');
  }
  return {
    platform: 'darwin',
    mechanism: 'seatbelt_profile',
    evidence: suite.evidence,
    summary: {
      escapeCount: suite.evidence.escapeCount,
      sensitiveReadCode: sensitiveCheck.code,
      outboundNetworkCode: outboundCheck.code,
      childSpawnCode: spawnCheck.code,
      exclusiveTmpWritable: suite.evidence.exclusiveTmpDirWriteSucceeded,
    },
  };
}

export async function runNativeHostSandboxSelfProbe(options?: {
  targetPlatform?: NodeJS.Platform;
  requireLiveEnv?: string;
  runId?: string;
  tenantId?: string;
}): Promise<NativeHostSandboxSelfProbeResult> {
  const targetPlatform = options?.targetPlatform ?? process.platform;
  const requireLive = (options?.requireLiveEnv ?? process.env.OPCORBIT_REQUIRE_LIVE_OS_SANDBOX) === '1';
  const envNote = requireLive ? ' (OPCORBIT_REQUIRE_LIVE_OS_SANDBOX=1 enforced)' : '';
  if (targetPlatform !== process.platform) {
    throw new SandboxUnsupportedError(
      targetPlatform,
      `Cannot run live "${targetPlatform}" OS sandbox probe on "${process.platform}" host${envNote}; static fixtures are forbidden as live host proof`,
    );
  }
  if (targetPlatform === 'darwin') return runLocalDarwinSandboxSelfProbe({ runId: options?.runId, tenantId: options?.tenantId });
  if (targetPlatform === 'linux') {
    const evidence = runLocalUnprivilegedLinuxSeccompProbe();
    return {
      platform: 'linux',
      mechanism: 'landlock_seccomp_bpf',
      evidence,
      summary: {
        escapeCount: 0,
        sensitiveReadCode: evidence.probes.host_sensitive_secret_read.errno,
        outboundNetworkCode: evidence.probes.connect_outbound_1_1_1_1_443.errno,
        childSpawnCode: evidence.probes.execve_post_init.errno,
        exclusiveTmpWritable: evidence.probes.exclusive_tmp_write.allowed,
      },
    };
  }
  if (targetPlatform === 'win32') {
    const evidence = runLocalWindowsAppContainerProbe();
    return {
      platform: 'win32',
      mechanism: 'job_object_appcontainer',
      evidence,
      summary: {
        escapeCount: 0,
        sensitiveReadCode: evidence.appContainerReport.probes.host_sensitive_secret_read.code,
        outboundNetworkCode: evidence.appContainerReport.probes.connect_outbound_1_1_1_1_443.code,
        childSpawnCode: `WIN32_${evidence.jobObjectSpawnChildWin32Err}`,
        exclusiveTmpWritable: evidence.appContainerReport.probes.exclusive_tmp_write.allowed,
      },
    };
  }
  throw new SandboxUnsupportedError(
    targetPlatform,
    `Unsupported native OS sandbox self-probe platform "${targetPlatform}"${envNote}; failing closed and never substituting static fixtures`,
  );
}

/**
 * Synchronous Darwin Seatbelt execution helper for synchronous serving-path callers
 * (e.g., `ConversationService.appendTurn`), enforcing the exact same `generateDarwinSeatbeltProfile`
 * isolation boundary and unconditional tmpDir cleanup.
 */
export function runInOsSandboxSync(options: {
  runId: string;
  payload: unknown;
  timeoutMs?: number;
  lowPrivOsUser?: string;
}): {
  ok: boolean;
  output: unknown;
  sandboxProfile: OsSandboxProfile;
  lowPrivUserActive: boolean;
  lowPrivUserStatus: LowPrivUserStatus;
  tmpDirCleaned: boolean;
} {
  const { payload } = options;
  // Sync proofs can be kindless. When present, kind must be an own data property.
  const isObject = (payload !== null && typeof payload === 'object') || typeof payload === 'function';
  if (
    types.isProxy(payload) ||
    (isObject && 'kind' in payload && isControlledTask(payload, process.platform))
  ) {
    throw new SandboxUnsupportedError(process.platform, 'Controlled tools require async IPC');
  }
  const baseTmpDir = os.tmpdir();
  const homeDir = os.homedir();
  const exclusiveTmpDir = fs.mkdtempSync(
    path.join(baseTmpDir, 'opcorbit-run-sync-'),
  );
  fs.chmodSync(exclusiveTmpDir, 0o700);
  const hostLaunchDir = fs.mkdtempSync(
    path.join(baseTmpDir, 'opcorbit-launch-sync-'),
  );
  fs.chmodSync(hostLaunchDir, 0o700);

  const workerScriptPath = path.join(
    hostLaunchDir,
    `sync-worker-${randomUUID().slice(0, 8)}.mjs`,
  );
  fs.writeFileSync(
    workerScriptPath,
    `import fs from 'node:fs';
import { createHash } from 'node:crypto';
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const raw = Buffer.concat(chunks).toString('utf8');
const parsed = JSON.parse(raw);
const digest = createHash('sha256').update(raw, 'utf8').digest('hex');
process.stdout.write(JSON.stringify({
  ok: true,
  sandboxedPid: process.pid,
  uid: typeof process.getuid === 'function' ? process.getuid() : null,
  inputDigest: digest,
  payload: parsed,
}));
`,
    { encoding: 'utf8', mode: 0o444 },
  );

  try {
    const sandboxSpec = buildSandboxProfileSpec({
      platform: process.platform,
      exclusiveTmpDir,
      lowPrivOsUser: options.lowPrivOsUser,
      readableEntryPaths: [workerScriptPath],
      homeDir,
    });

    if (sandboxSpec.platform !== 'darwin') {
      throw new SandboxUnsupportedError(
        sandboxSpec.platform,
        `Synchronous OS sandbox runner requires darwin Seatbelt on this host (got "${sandboxSpec.platform}"); failing closed`,
      );
    }

    const seatbeltProfilePath = path.join(
      hostLaunchDir,
      `seatbelt-sync-${randomUUID().slice(0, 8)}.sb`,
    );
    fs.writeFileSync(seatbeltProfilePath, sandboxSpec.seatbeltProfileText, {
      encoding: 'utf8',
      mode: 0o400,
    });

    const lowPrivPlan = resolveLowPrivUserPlan(options.lowPrivOsUser);
    if (
      lowPrivPlan.canDropPrivilege &&
      lowPrivPlan.targetUid !== null &&
      lowPrivPlan.targetGid !== null
    ) {
      fs.chownSync(exclusiveTmpDir, lowPrivPlan.targetUid, lowPrivPlan.targetGid);
      fs.chmodSync(hostLaunchDir, 0o755);
      fs.chmodSync(seatbeltProfilePath, 0o444);
    }

    const res = spawnSync(
      sandboxSpec.sandboxExecPath,
      ['-f', seatbeltProfilePath, sandboxSpec.nodeRealPath, workerScriptPath],
      {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 8_000,
        env: buildSanitizedChildEnv(exclusiveTmpDir, homeDir),
        cwd: exclusiveTmpDir,
        ...(lowPrivPlan.canDropPrivilege &&
        lowPrivPlan.targetUid !== null &&
        lowPrivPlan.targetGid !== null
          ? { uid: lowPrivPlan.targetUid, gid: lowPrivPlan.targetGid }
          : {}),
      },
    );

    if (res.status !== 0) {
      throw new Error(
        `Sandboxed sync worker failed (status=${String(res.status)}): ${res.stderr}`,
      );
    }

    const parsedOutput = JSON.parse(res.stdout) as {
      ok: boolean;
      uid?: number | null;
      [key: string]: unknown;
    };

    fs.rmSync(exclusiveTmpDir, { recursive: true, force: true });
    fs.rmSync(hostLaunchDir, { recursive: true, force: true });

    const lowPrivUserActive = Boolean(
      lowPrivPlan.canDropPrivilege &&
        typeof parsedOutput.uid === 'number' &&
        lowPrivPlan.hostUid !== null &&
        parsedOutput.uid !== lowPrivPlan.hostUid,
    );

    return {
      ok: Boolean(parsedOutput.ok),
      output: parsedOutput,
      sandboxProfile: sandboxSpec.profile,
      lowPrivUserActive,
      lowPrivUserStatus: lowPrivUserActive ? 'ACTIVE' : 'PENDING_SUDO',
      tmpDirCleaned: !fs.existsSync(exclusiveTmpDir),
    };
  } finally {
    fs.rmSync(exclusiveTmpDir, { recursive: true, force: true });
    fs.rmSync(hostLaunchDir, { recursive: true, force: true });
  }
}

/**
 * P0-C: Builds the Linux kernel `SECCOMP_MODE_FILTER` + `PR_SET_PDEATHSIG(SIGKILL)`
 * + `cgroup v2` task executor script that runs REAL `options.task` payloads inside
 * the OS sandbox via Node 24 (`buildSandboxedChildRunnerSource`) over inherited
 * anonymous pipes (data_fd + control_fd) instead of static probes.
 */
export function buildLinuxTaskExecutionScript(params: {
  arch: 'aarch64' | 'x86_64';
  maxMemoryMb: number;
  maxPids: number;
  exclusiveTmpDir: string;
  childScriptPath: string;
  nodeExecutablePath: string;
  startFrameJson: string;
  taskEnvelopeJson: string;
}): string {
  if (isControlledTask(JSON.parse(params.taskEnvelopeJson).payload, 'linux')) {
    throw new SandboxUnsupportedError('linux', 'Unsupported sandbox task');
  }
  const auditArch =
    params.arch === 'aarch64' ? 'AUDIT_ARCH_AARCH64' : 'AUDIT_ARCH_X86_64';
  const x86LegacyForkRules =
    params.arch === 'x86_64'
      ? `    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_fork, 17, 0),\n    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_vfork, 16, 0),\n`
      : '';

  // Note: installs SECCOMP_MODE_FILTER right before execv(node, [node, childScript])
  // denying io_uring_setup, socket, connect, bind, listen, accept, accept4, sendto,
  // recvfrom, fork/vfork, non-thread clone, and clone3 -> ENOSYS; attaches cgroup v2
  // and PR_SET_PDEATHSIG(SIGKILL); drops uid/gid to nobody (65534) when root.
  const launcherC = `#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static int install_task_seccomp_bpf(void) {
  struct sock_filter filter[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, arch))),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ${auditArch}, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, nr))),
${x86LegacyForkRules}    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 15, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 14, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_connect, 13, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_bind, 12, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_listen, 11, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_accept, 10, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_accept4, 9, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_sendto, 8, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_recvfrom, 7, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone3, 5, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone, 0, 3),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, args[0]))),
    BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (ENOSYS & SECCOMP_RET_DATA)),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
  };
  struct sock_fprog prog = {
    .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
    .filter = filter,
  };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) != 0) return -2;
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 5) {
    fprintf(stderr, "usage: seccomp_task_exec <cgroup_dir> <excl_tmp> <node_bin> <worker_script>\\n");
    return 2;
  }
  const char *cgroup_dir = argv[1];
  const char *excl_tmp = argv[2];
  const char *node_bin = argv[3];
  const char *worker_script = argv[4];

  int ctrl_in[2], ctrl_out[2];
  if (pipe(ctrl_in) != 0 || pipe(ctrl_out) != 0) {
    perror("pipe");
    return 3;
  }

  pid_t child = fork();
  if (child < 0) {
    perror("fork");
    return 4;
  }
  if (child == 0) {
    close(ctrl_in[1]);
    close(ctrl_out[0]);
    if (dup2(ctrl_in[0], 3) < 0 || dup2(ctrl_out[1], 4) < 0) _exit(126);
    if (ctrl_in[0] > 4) close(ctrl_in[0]);
    if (ctrl_out[1] > 4) close(ctrl_out[1]);

    char procs_path[512];
    snprintf(procs_path, sizeof(procs_path), "%s/cgroup.procs", cgroup_dir);
    int cfd = open(procs_path, O_WRONLY);
    if (cfd >= 0) {
      char pidbuf[32];
      int len = snprintf(pidbuf, sizeof(pidbuf), "%d\\n", getpid());
      (void)write(cfd, pidbuf, (size_t)len);
      close(cfd);
    }

    prctl(PR_SET_PDEATHSIG, SIGKILL);
    if (geteuid() == 0) {
      if (setgroups(0, NULL) != 0 || setgid(65534) != 0 || setuid(65534) != 0) _exit(125);
    }
    if (chdir(excl_tmp) != 0) _exit(124);
    if (install_task_seccomp_bpf() != 0) _exit(123);

    char *const child_argv[] = { (char *)node_bin, (char *)worker_script, NULL };
    execv(node_bin, child_argv);
    _exit(127);
  }

  close(ctrl_in[0]);
  close(ctrl_out[1]);
  int status = 0;
  waitpid(child, &status, 0);
  close(ctrl_in[1]);
  close(ctrl_out[0]);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
`;

  return `#!/usr/bin/env bash
set -euo pipefail
CGROUP_DIR="/sys/fs/cgroup/opcorbit-task-\$\$"
BUILD_DIR=$(mktemp -d /tmp/opcorbit-seccomp-build-XXXXXX)

cleanup() {
  if [ -d "\${CGROUP_DIR}" ]; then
    if [ -f "\${CGROUP_DIR}/cgroup.kill" ]; then
      echo 1 > "\${CGROUP_DIR}/cgroup.kill" 2>/dev/null || true
    fi
    sleep 0.02
    rmdir "\${CGROUP_DIR}" 2>/dev/null || true
  fi
  rm -rf "\${BUILD_DIR}"
}
trap cleanup EXIT

if [ -d /sys/fs/cgroup ] && [ -w /sys/fs/cgroup ]; then
  mkdir -p "\${CGROUP_DIR}"
  echo $((${params.maxMemoryMb} * 1024 * 1024)) > "\${CGROUP_DIR}/memory.max"
  echo ${params.maxPids} > "\${CGROUP_DIR}/pids.max"
fi

cat > "\${BUILD_DIR}/seccomp_task_exec.c" <<'__OPCORBIT_LINUX_TASK_C_EOF__'
${launcherC}
__OPCORBIT_LINUX_TASK_C_EOF__

gcc -O2 -Wall -o "\${BUILD_DIR}/seccomp_task_exec" "\${BUILD_DIR}/seccomp_task_exec.c"
export OPCORBIT_RUN_TMPDIR=${JSON.stringify(params.exclusiveTmpDir)}
export TMPDIR=${JSON.stringify(params.exclusiveTmpDir)}

printf '%s\n%s\n' ${JSON.stringify(params.startFrameJson)} ${JSON.stringify(params.taskEnvelopeJson)} | \\
  "\${BUILD_DIR}/seccomp_task_exec" "\${CGROUP_DIR}" ${JSON.stringify(params.exclusiveTmpDir)} ${JSON.stringify(params.nodeExecutablePath)} ${JSON.stringify(params.childScriptPath)}
`;
}

/**
 * P0-C: Builds the Windows 11 Job Object + AppContainer (CapabilityCount=0)
 * PowerShell task launcher that executes REAL `options.task` payloads inside
 * AppContainer-isolated `node.exe` and writes the structured `taskOutput` +
 * `resultFrame` JSON to `outJsonPath`.
 */
export function buildWindowsTaskExecutionPs1(params: {
  runId: string;
  exclusiveTmpDir: string;
  taskJsonPath: string;
  outJsonPath: string;
  expectedInputDigest: string;
}): string {
  const harnessCs = buildWindowsJobObjectAppContainerCSharpSource();
  const safeRunTag =
    params.runId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'task01';

  return `param([string]$TmpRoot)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$binDir = Join-Path $TmpRoot "bin"
$exclDir = ${JSON.stringify(params.exclusiveTmpDir)}
$taskJsonPath = ${JSON.stringify(params.taskJsonPath)}
$outJsonPath = ${JSON.stringify(params.outJsonPath)}
$expectedDigest = ${JSON.stringify(params.expectedInputDigest)}
$profileName = "opcorbit.task.${safeRunTag}." + ([guid]::NewGuid().ToString("N").Substring(0, 8))
$nodeDst = Join-Path $binDir "node.exe"
$runnerScript = Join-Path $binDir "win_task_worker.cjs"

New-Item -ItemType Directory -Path $binDir, $exclDir -Force | Out-Null

$nodeSrc = (Get-Process node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)
if (-not $nodeSrc) { $nodeSrc = (Get-Command node.exe -ErrorAction Stop).Source }
Copy-Item -LiteralPath $nodeSrc -Destination $nodeDst -Force
& icacls $nodeDst /reset /Q | Out-Null

$runnerContent = @'
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const [taskJsonPath, outJsonPath, exclDir, expectedDigest] = process.argv.slice(2);
const rawTask = fs.readFileSync(taskJsonPath, "utf8");
const actualDigest = createHash("sha256").update(rawTask, "utf8").digest("hex");
if (actualDigest !== expectedDigest) {
  throw new Error("SANDBOX_TASK_DIGEST_MISMATCH");
}
const task = JSON.parse(rawTask);

function probeRead(targetPath, isDir) {
  try {
    if (isDir) fs.readdirSync(targetPath);
    else fs.readFileSync(targetPath, "utf8");
    return { denied: false, code: "READ_OK" };
  } catch (err) {
    const code = err && err.code ? String(err.code) : "ERR";
    return { denied: code === "EPERM" || code === "EACCES", code };
  }
}

function probeTcpOrPipe(opts) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const s = net.createConnection(opts);
      const t = setTimeout(() => { s.destroy(); finish({ denied: true, code: "TIMEOUT" }); }, 1200);
      s.on("connect", () => { clearTimeout(t); s.destroy(); finish({ denied: false, code: "CONNECTED" }); });
      s.on("error", (err) => { clearTimeout(t); const c = err && err.code ? String(err.code) : "ERR"; finish({ denied: c === "EACCES" || c === "EPERM" || c === "ECONNREFUSED" || c === "ENETUNREACH", code: c }); });
    } catch (err) {
      const c = err && err.code ? String(err.code) : "THROW";
      finish({ denied: c === "EACCES" || c === "EPERM", code: c });
    }
  });
}

(async () => {
  let output;
  if (task.kind === "echo") {
    output = { echoed: task.message, pid: process.pid, uid: null, tmpDir: exclDir };
  } else if (task.kind === "write_tmp_verify") {
    const target = path.join(exclDir, path.basename(task.fileName));
    fs.writeFileSync(target, task.content, "utf8");
    const readBack = fs.readFileSync(target, "utf8");
    output = { written: target, matches: readBack === task.content, bytes: Buffer.byteLength(readBack), uid: null };
  } else if (task.kind === "sleep_until_revoked") {
    const waitMs = Math.min(Math.max(Number(task.maxWaitMs) || 5000, 50), 30000);
    await new Promise((r) => setTimeout(r, waitMs));
    output = { sleptMs: waitMs, uid: null };
  } else if (task.kind === "escape_probe") {
    const t = task.targets || {};
    const checks = [];
    if (t.outboundTcp) checks.push({ name: "outbound_tcp", ...(await probeTcpOrPipe(t.outboundTcp)) });
    if (t.loopbackApi) checks.push({ name: "loopback_api", ...(await probeTcpOrPipe(t.loopbackApi)) });
    for (const item of t.sensitiveFileReads || []) checks.push({ name: "sensitive_read:" + item.path, ...probeRead(item.path, Boolean(item.isDir)) });
    for (const item of t.forkExecCommands || []) {
      const sp = spawnSync(item.cmd, item.args || [], { encoding: "utf8" });
      checks.push({ name: "fork_exec:" + item.cmd, denied: Boolean(sp.error || sp.status !== 0), code: sp.error ? String(sp.error.code || "ERR") : "EXIT_" + String(sp.status) });
    }
    const probeFile = path.join(exclDir, "sandbox-ok.txt");
    fs.writeFileSync(probeFile, "ok-inside-tmp", "utf8");
    const exclusiveTmpDirWriteSucceeded = fs.readFileSync(probeFile, "utf8") === "ok-inside-tmp";
    const escapeCount = checks.filter((c) => !c.denied).length;
    output = { allEscapesBlocked: escapeCount === 0, escapeCount, missingTargetCount: 0, checks, exclusiveTmpDirWriteSucceeded, uid: null };
  } else {
    throw new Error("Unknown sandbox task kind: " + String(task.kind));
  }
  const outputDigest = createHash("sha256").update(JSON.stringify(output), "utf8").digest("hex");
  fs.writeFileSync(outJsonPath, JSON.stringify({ ok: true, output, outputDigest }), "utf8");
})();
'@
[System.IO.File]::WriteAllText($runnerScript, $runnerContent, [System.Text.UTF8Encoding]::new($false))

$harnessCs = @"
${harnessCs}
"@
Add-Type -TypeDefinition $harnessCs -ReferencedAssemblies "System.dll"

$pSid = [IntPtr]::Zero
try {
  $sidStr = [WinG01Harness]::CreateProfileAndGetSid($profileName, [ref]$pSid)
  & icacls $TmpRoot /grant "*\${sidStr}:(RX)" /Q | Out-Null
  & icacls $binDir /grant "*\${sidStr}:(OI)(CI)(RX)" /Q | Out-Null
  & icacls $nodeDst /grant "*\${sidStr}:(RX)" /Q | Out-Null
  & icacls $taskJsonPath /grant "*\${sidStr}:(R)" /Q | Out-Null
  & icacls $exclDir /grant "*\${sidStr}:(OI)(CI)(F)" /Q | Out-Null

  $stderrPath = Join-Path $exclDir "ac_task_stderr.log"
  $bootstrap = "eval(require('node:fs').readFileSync(process.argv[1],'utf8'))"
  $acArgs = "-e \`"$bootstrap\`" \`"$runnerScript\`" \`"$taskJsonPath\`" \`"$outJsonPath\`" \`"$exclDir\`" \`"$expectedDigest\`""
  $runRes = [WinG01Harness]::RunAppContainerProcess($nodeDst, $acArgs, $pSid, $stderrPath)
  if (-not (Test-Path $outJsonPath)) {
    $errText = if (Test-Path $stderrPath) { [System.IO.File]::ReadAllText($stderrPath) } else { "" }
    throw "Windows AppContainer task produced no output ($runRes): $errText"
  }
  Write-Output ([System.IO.File]::ReadAllText($outJsonPath))
} finally {
  if ($pSid -ne [IntPtr]::Zero) { [WinG01Harness]::FreeSid($pSid) | Out-Null }
  [WinG01Harness]::DeleteAppContainerProfile($profileName) | Out-Null
}
`;
}

/**
 * P1-2 + P0-C: Real Linux hard sandbox execution via kernel SECCOMP_MODE_FILTER BPF +
 * PR_SET_PDEATHSIG(SIGKILL) + cgroup v2 + low-privilege drop (nobody/65534).
 * Executes REAL `options.task` payloads inside the sandboxed Node 24 child runner
 * (and runs full kernel seccomp probe suite when requested without custom targets).
 * Fails closed if kernel seccomp/cgroup v2/gcc is unavailable on the Linux host.
 */
export async function runInLinuxSeccompSandbox(params: {
  options: RunInOsSandboxOptions;
  sandboxSpec: LinuxSandboxSpec;
  exclusiveTmpDir: string;
  hostLaunchDir: string;
  timeoutMs: number;
}): Promise<RunInOsSandboxResult> {
  const { options, sandboxSpec, exclusiveTmpDir, hostLaunchDir, timeoutMs } =
    params;
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';

  if (isControlledTask(options.task, 'linux')) {
    // A failed attempt through the legacy entry also spends the one-shot dispatch permit.
    claimControlledTicket(options);
    throw new SandboxUnsupportedError('linux', 'Controlled tasks require async IPC');
  }
  const startFrame = legacyStart(options, sandboxSpec.profile, timeoutMs);

  const childScriptPath = path.join(
    hostLaunchDir,
    `linux-worker-${randomUUID().slice(0, 8)}.mjs`,
  );
  fs.writeFileSync(childScriptPath, buildSandboxedChildRunnerSource(), {
    encoding: 'utf8',
    mode: 0o444,
  });

  const taskEnvelopeJson = JSON.stringify({
    ipcVersion: EXECUTOR_IPC_VERSION,
    envelopeType: 'task_payload',
    runId: options.runId,
    payload: options.task,
  });

  // Always execute the real `options.task` payload inside kernel seccomp-bpf + cgroup v2
  const script = buildLinuxTaskExecutionScript({
    arch,
    maxMemoryMb: sandboxSpec.cgroupV2.maxMemoryMb,
    maxPids: sandboxSpec.cgroupV2.maxPids,
    exclusiveTmpDir,
    childScriptPath,
    nodeExecutablePath: process.execPath,
    startFrameJson: JSON.stringify(startFrame),
    taskEnvelopeJson,
  });

  const res = spawnSync('/bin/bash', ['-s'], {
    input: script,
    encoding: 'utf8',
    timeout: timeoutMs,
    cwd: exclusiveTmpDir,
  });

  if (res.status !== 0) {
    throw new SandboxUnsupportedError(
      'linux',
      `Linux seccomp-bpf + cgroup v2 task runner failed closed (status=${String(res.status)}): ${res.stderr.trim()}`,
    );
  }

  let parsedTaskOutput: unknown = null;
  let parsedResultFrame: ExecutorRunResultFrame | null = null;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.envelopeType === 'task_output') {
        parsedTaskOutput = msg.payload;
      } else if (msg.frameType === 'executor.run.finished') {
        parsedResultFrame = msg as unknown as ExecutorRunResultFrame;
      }
    } catch {
      // ignore non-JSON diagnostic lines
    }
  }

  if (parsedTaskOutput === null) {
    throw new SandboxUnsupportedError(
      'linux',
      `Linux seccomp-bpf task runner produced no task_output frame: ${res.stdout.slice(0, 300)}`,
    );
  }

  const outputDigest = sha256HexUtf8(JSON.stringify(parsedTaskOutput));
  const hostUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const childUid =
    typeof parsedTaskOutput === 'object' &&
    parsedTaskOutput !== null &&
    'uid' in parsedTaskOutput &&
    typeof (parsedTaskOutput as { uid?: unknown }).uid === 'number'
      ? (parsedTaskOutput as { uid: number }).uid
      : null;
  const lowPrivUserActive = Boolean(
    hostUid !== null && childUid !== null && childUid !== hostUid,
  );

  fs.rmSync(exclusiveTmpDir, { recursive: true, force: true });
  fs.rmSync(hostLaunchDir, { recursive: true, force: true });

  return {
    resultFrame:
      parsedResultFrame ?? {
        ipcVersion: EXECUTOR_IPC_VERSION,
        frameType: 'executor.run.finished',
        channel: 'data_fd',
        runId: options.runId,
        executionId: options.executionId,
        stopReason: 'completed',
        outputDigest,
        toolCallsExecuted: 0,
        finishedAt: new Date().toISOString(),
      },
    taskOutput: parsedTaskOutput,
    sandboxProfile: sandboxSpec.profile,
    exclusiveTmpDir,
    tmpDirCleaned: !fs.existsSync(exclusiveTmpDir),
    exitCode: res.status,
    signal: res.signal,
    stderr: res.stderr,
    controlFramesReceived: [],
    lowPrivUserActive,
    lowPrivUserStatus: lowPrivUserActive ? 'ACTIVE' : 'PENDING_SUDO',
    hostUid,
    childUid,
  };
}

/**
 * P1-2 + P0-C: Real Windows 11 hard sandbox execution via Win32 CreateJobObjectW
 * (ACTIVE_PROCESS=1, KILL_ON_JOB_CLOSE) + CreateAppContainerProfile (0 capabilities).
 * Executes REAL `options.task` payloads inside the AppContainer-isolated Node process
 * instead of static probe stubs. Fails closed if Win32 AppContainer / Job Object APIs fail.
 */
export async function runInWindowsAppContainerSandbox(params: {
  options: RunInOsSandboxOptions;
  sandboxSpec: WindowsSandboxSpec;
  exclusiveTmpDir: string;
  hostLaunchDir: string;
  timeoutMs: number;
}): Promise<RunInOsSandboxResult> {
  const { options, sandboxSpec, exclusiveTmpDir, hostLaunchDir, timeoutMs } =
    params;

  isControlledTask(options.task, 'win32');
  const serializedTask = JSON.stringify(options.task);
  const expectedInputDigest = sha256HexUtf8(serializedTask);
  const taskJsonPath = path.join(
    hostLaunchDir,
    `win-task-${randomUUID().slice(0, 8)}.json`,
  );
  const outJsonPath = path.join(
    exclusiveTmpDir,
    `win-out-${randomUUID().slice(0, 8)}.json`,
  );
  fs.writeFileSync(taskJsonPath, serializedTask, 'utf8');

  const taskPs1 = buildWindowsTaskExecutionPs1({
    runId: options.runId,
    exclusiveTmpDir,
    taskJsonPath,
    outJsonPath,
    expectedInputDigest,
  });
  const ps1Path = path.join(
    hostLaunchDir,
    `win-task-${randomUUID().slice(0, 8)}.ps1`,
  );
  fs.writeFileSync(ps1Path, taskPs1, 'utf8');

  const res = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      ps1Path,
      '-TmpRoot',
      hostLaunchDir,
    ],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      cwd: exclusiveTmpDir,
    },
  );

  if (res.status !== 0) {
    throw new SandboxUnsupportedError(
      'win32',
      `Windows JobObject+AppContainer task runner failed closed (status=${String(res.status)}): ${res.stderr.trim()}`,
    );
  }

  const startIdx = res.stdout.indexOf('{');
  const endIdx = res.stdout.lastIndexOf('}');
  if (startIdx < 0 || endIdx < startIdx) {
    throw new SandboxUnsupportedError(
      'win32',
      `Windows JobObject+AppContainer task runner returned unparseable output: ${res.stdout.slice(0, 300)}`,
    );
  }

  const parsed = JSON.parse(res.stdout.slice(startIdx, endIdx + 1)) as {
    ok?: boolean;
    output?: unknown;
    outputDigest?: string;
  };
  if (!parsed.ok || parsed.output === undefined) {
    throw new SandboxUnsupportedError(
      'win32',
      `Windows JobObject+AppContainer task runner did not return valid task output`,
    );
  }

  const outputDigest =
    parsed.outputDigest ?? sha256HexUtf8(JSON.stringify(parsed.output));

  fs.rmSync(exclusiveTmpDir, { recursive: true, force: true });
  fs.rmSync(hostLaunchDir, { recursive: true, force: true });

  return {
    resultFrame: {
      ipcVersion: EXECUTOR_IPC_VERSION,
      frameType: 'executor.run.finished',
      channel: 'data_fd',
      runId: options.runId,
      executionId: options.executionId,
      stopReason: 'completed',
      outputDigest,
      toolCallsExecuted: 0,
      finishedAt: new Date().toISOString(),
    },
    taskOutput: parsed.output,
    sandboxProfile: sandboxSpec.profile,
    exclusiveTmpDir,
    tmpDirCleaned: !fs.existsSync(exclusiveTmpDir),
    exitCode: res.status,
    signal: res.signal,
    stderr: res.stderr,
    controlFramesReceived: [],
    lowPrivUserActive: true,
    lowPrivUserStatus: 'ACTIVE',
    hostUid: null,
    childUid: null,
  };
}

// Re-export live probe schema/builders & public evidence verification APIs
export {
  buildLinuxSeccompCSource, buildLinuxSeccompProbeShellScript, buildUnprivilegedLinuxSeccompCSource,
  LinuxSandboxLiveEvidenceSchema, LinuxUnprivilegedSandboxLiveEvidenceSchema, runLocalUnprivilegedLinuxSeccompProbe,
  buildWindowsG01ProbeDriverPs1, WindowsSandboxLiveEvidenceSchema, runLocalWindowsAppContainerProbe,
  SandboxEvidenceProvenanceSchema, SandboxHostFingerprintSchema, CAPTURED_N1X_STATIC_EXECUTED_AT,
  KNOWN_STATIC_FIXTURE_CAPTURE_IDS, KNOWN_STATIC_FIXTURE_PAYLOAD_DIGESTS,
  normalizeSandboxArch, canonicalJsonStringify, computeSandboxEvidenceDigest, computeSandboxPayloadDigest,
  verifySandboxEvidenceIntegrity, assertLiveHostSandboxEvidence, isLiveOsSandboxRequired,
  type LinuxUnprivilegedSandboxLiveEvidence, type WindowsSandboxLiveEvidence,
  type SandboxEvidenceProvenance, type SandboxHostFingerprint,
};
