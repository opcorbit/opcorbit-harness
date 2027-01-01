import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { getEventListeners, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OsSandboxProfileSchema } from '@contracts/executor-ipc';
import { canonicalizeJson, sha256Hex } from '@/ai/provider-api/raw-validator';
import { TicketEgressGuard } from '@/ai/provider-api/ticket-egress';
import {
  assertExactPartitionNotRevokedSync, createControlEpochMemory, publicEpochToInternalBucket, publishRevocationEpochAtomic,
  setControlHealthSync, writeHeartbeatSync, CONTROL_HEALTH_OK,
} from '@/control-plane/epoch-memory';
import { prepareControlledTool } from '@/worker/controlled-tool';
import { linuxControlledTool } from '@/worker/os-runners/linux-controlled-tool';
import { linuxDelegation, waitForLinuxCgroupReady } from '@/worker/os-runners/linux-seccomp-runner';
import { buildDarwinSandboxSpec, buildLinuxSandboxSpec, SandboxUnsupportedError } from '@/worker/sandbox-profiles';
import {
  runInLinuxSeccompSandbox, runInOsSandbox, type RunInOsSandboxOptions, type SandboxControlHandle,
} from '@/worker/sandbox-runner';

const scope = {
  tenantId: 'tenant_test', actorId: 'actor_test', conversationId: 'conv_test',
  targetResourceId: 'opp_alpha_001', evidenceVersion: 7,
};
const opportunity = { opportunityId: scope.targetResourceId };
const tenantPartition = scope.tenantId + ':*';
const partition = scope.tenantId + ':' + scope.targetResourceId;
const line = { unitFen: 1299, quantity: 3 };

function request(
  op = 'quote_line_total', raw = {}, rows: unknown[] = [], args = raw,
  setup: {
    n1x?: boolean;
    issueOnly?: boolean;
    memory?: ReturnType<typeof createControlEpochMemory>;
    expectedTenantEpoch?: number;
    expectedOpportunityEpoch?: number | null;
  } = {},
) {
  const { n1x, memory = createControlEpochMemory(), expectedTenantEpoch = 1, expectedOpportunityEpoch = 1 } = setup;
  setControlHealthSync(memory, CONTROL_HEALTH_OK);
  writeHeartbeatSync(memory);
  function checkPartitions() {
    assertExactPartitionNotRevokedSync(memory, tenantPartition, publicEpochToInternalBucket(expectedTenantEpoch));
    if (expectedOpportunityEpoch !== null) {
      assertExactPartitionNotRevokedSync(memory, partition, publicEpochToInternalBucket(expectedOpportunityEpoch));
    }
  }
  const tickets = new TicketEgressGuard();
  const context = {
    runId: 'run_test', executionId: 'exec_test', recoveryId: 'recovery_test',
    tenantId: scope.tenantId, policyEpoch: 2, controlEpoch: Math.max(expectedTenantEpoch, expectedOpportunityEpoch ?? 1),
    executionMode: n1x ? 'n1x_vllm' as const : 'byok' as const,
  };
  const binding = {
    ...context, ...scope, toolName: op, callId: 'call_test', operationId: 'operation_test',
    ticketId: 'ticket_test', purpose: 'opportunity_verify_03' as const,
    destination: 'internal_workspace_only' as const, approvalRef: 'approval_test',
  };
  const rawArgs = JSON.stringify(raw);
  const canonicalArgsSha256 = sha256Hex(canonicalizeJson(raw));
  tickets.issueTicket({
    ...binding, rawCapture: {
      ...(n1x
        ? { capturePoint: 'n1x_vllm_raw_response' as const, serverToolParserName: 'unit', serverReserializedBoundaryExplicit: true as const }
        : { capturePoint: 'byok_sse_raw_bytes' as const }),
      capturedBeforeSdkParse: true,
      rawPayloadSha256: sha256Hex(rawArgs), rawByteLength: Buffer.byteLength(rawArgs),
      canonicalArgsSha256, rejectedInjections: [],
    },
  });
  if (!setup.issueOnly) {
    tickets.consumeTicket({
      ...binding, args: raw,
      checkRevocationSync() {
        checkPartitions();
        return { revoked: false, currentControlEpoch: context.controlEpoch };
      },
    });
  }
  const task = {
    kind: 'controlled_tool', op, args, rawArgs, canonicalArgsSha256,
    ticketId: binding.ticketId, callId: binding.callId, operationId: binding.operationId,
    step: 0, index: 0, snapshot: { ...scope, rows, truncated: false },
  };
  const options: RunInOsSandboxOptions = {
    ...context, task: task as unknown as RunInOsSandboxOptions['task'], allowedToolNames: [op],
    authorization: {
      ...scope, memory, tickets, expectedTenantEpoch, expectedOpportunityEpoch,
      opportunityId: expectedOpportunityEpoch === null ? null : scope.targetResourceId,
    },
    timeoutMs: 10_000,
  };
  return { options, task, tickets, memory, checkPartitions };
}

const quote = () => request('quote_line_total', line);

function wideLookup() {
  const extras = Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['extra_' + i, i]));
  return request('lookup', { id: 'x', ...extras }, [{ id: 'x', value: 'found' }], { id: 'x', limit: 10 });
}

const linux = process.platform === 'linux';
const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const source = linuxControlledTool.buildLinuxControlledTool(arch);
const digest = (value: unknown) => sha256Hex(canonicalizeJson(value));
const encode = (frames: unknown[]) => Buffer.from(frames.map(frame => canonicalizeJson(frame) + '\n').join(''));
const decode = (input: Buffer) => input.toString().slice(0, -1).split('\n').map(line => JSON.parse(line));
const events = channel('child_process');
const read = (file: string) => fs.readFileSync(file, 'utf8').trim();
type Request = ReturnType<typeof request>;

async function execute(r: Request, ready?: (child: ChildProcess, handle: SandboxControlHandle) => void) {
  let child: ChildProcess | undefined;
  const observe = (event: unknown) => { child = (event as { process: ChildProcess }).process; };
  const heartbeat = setInterval(() => writeHeartbeatSync(r.memory), 50);
  r.options.onControlReady = handle => {
    expect(child?.pid).toBeGreaterThan(0);
    if (linux) {
      expect(path.basename(child!.spawnfile)).toBe('controlled-tool');
      expect(child!.stdio).toHaveLength(child!.spawnargs[3] ? 7 : 6);
    }
    ready?.(child!, handle);
  };
  events.subscribe(observe);
  try {
    return await runInOsSandbox(r.options);
  } finally {
    clearInterval(heartbeat);
    events.unsubscribe(observe);
    if (child?.pid) {
      expect(() => process.kill(child!.pid!, 0)).toThrow(/ESRCH/);
      if (linux && path.basename(child.spawnfile) === 'controlled-tool') {
        expect(fs.existsSync(path.dirname(child.spawnfile))).toBe(false);
      }
    }
  }
}

function intercept(target: Writable, rewrite: (chunk: Buffer) => Buffer) {
  const write = target.write.bind(target);
  target.write = (chunk: Uint8Array | string, ...args: unknown[]) =>
    Reflect.apply(write, target, [rewrite(Buffer.from(chunk)), ...args]);
}

function receipts(count: number, digests: number) {
  return Array.from({ length: count }, (_, i) => ({
    receiptId: '回执_' + i, evidenceVersion: 1,
    outputDigests: Array.from({ length: digests }, (_, j) => sha256Hex(i + '/' + j)),
  }));
}

// This independent read-only check does not select the production mode.
function capabilities() {
  const uid = process.getuid!();
  const membership = read('/proc/self/cgroup').split('\n').find(s => s.startsWith('0::'))?.slice(3);
  const mounts = read('/proc/self/mountinfo').split('\n').filter(s => s.includes(' - cgroup2 '));
  let delegated = false;
  let base: string | undefined;
  for (const entry of mounts) {
    const [, , , root, mount] = entry.split(' ');
    if (!membership || !root || !mount) continue;
    const rel = path.relative(root, membership);
    if (rel.startsWith('..')) continue;
    let dir = path.join(mount, rel);
    for (;;) {
      try {
        fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
        delegated = true;
        const enabled = read(path.join(dir, 'cgroup.subtree_control')).split(/\s+/);
        if (enabled.includes('pids') && enabled.includes('memory')) {
          base = dir;
          break;
        }
      } catch (error) {
        expect(['EACCES', 'EROFS']).toContain((error as NodeJS.ErrnoException).code);
      }
      if (dir === mount) break;
      dir = path.dirname(dir);
    }
    if (base) break;
  }
  return { uid, membership, base, delegated, grouped: uid === 0 || delegated };
}

it.runIf(linux)('OM-01/O01 measures the native host and the running controlled task', async () => {
  const { uid, membership, delegated, grouped, base } = capabilities();
  const gcc = spawnSync('/usr/bin/gcc', ['-x', 'c', '-E', '-'], {
    input: '#include <linux/landlock.h>\n#include <linux/seccomp.h>\n',
  });
  expect(gcc.status).toBe(0);
  const r = quote();
  let observed = false;
  let abi = 0;
  let leaf = '';
  let processLimits = '';
  let actualPolicy = '';
  const result = await execute(r, (child, handle) => {
    const [, parent, expectedAbi, group, sentinel, policy] = child.spawnargs;
    expect(parent).toBe(String(process.pid));
    abi = Number(expectedAbi);
    expect(abi).toBeGreaterThanOrEqual(3);
    actualPolicy = policy!;
    expect(Boolean(group)).toBe(grouped);
    if (grouped) {
      expect(base).toBeTruthy();
      leaf = path.join(base!, path.basename(group!));
      expect(read(path.join(leaf, 'memory.max'))).toBe(String(128 * 1024 * 1024));
      expect(read(path.join(leaf, 'pids.max'))).toBe('32');
      expect(read(path.join(leaf, 'cgroup.procs'))).toBe(String(child.pid));
      expect(read(`/proc/${child.pid}/cgroup`).split('\n')).toContain('0::' + group);
    }
    // Delay the task write until the first post-install ping. Inspect the live PID,
    // while it is waiting for fd0, independently of the final response.
    const stream = child.stdin!;
    const write = stream._write.bind(stream);
    let release: () => void;
    stream._write = (chunk, encoding, callback) => {
      release = () => write(chunk, encoding, callback);
      void handle.sendHeartbeatPing(r.options.controlEpoch).catch(callback);
    };
    r.options.onControlFrame = frame => {
      if (observed) return;
      observed = true;
      expect(frame.frameType).toBe('control.heartbeat_pong');
      const status = read(`/proc/${child.pid}/status`);
      expect(status).toMatch(/^NoNewPrivs:\s+1$/m);
      expect(status).toMatch(/^Seccomp:\s+2$/m);
      processLimits = read(`/proc/${child.pid}/limits`);
      expect(read(sentinel!)).toMatch(/^opcorbit-/);
      release();
    };
  });
  expect(observed).toBe(true);
  expect(result.taskOutput).toEqual({ totalFen: 3897 });
  expect(result.sandboxProfileDigest).toBe(actualPolicy);
  expect(actualPolicy).toMatch(/^[a-f0-9]{64}$/);
  const profile = result.sandboxProfile;
  expect(profile.mechanism).toBe(grouped ? 'seccomp_bpf' : 'landlock_seccomp_bpf');
  expect(profile).toMatchObject({ deniedSyscalls: expect.arrayContaining(denied) });
  if (profile.mechanism === 'landlock_seccomp_bpf') {
    expect(profile.landlockAbi).toBe(abi);
    expect(profile.cgroupV2Enabled).toBe(false);
    expect(profile).not.toHaveProperty('cgroupMaxMemoryMb');
    for (const [label, limit] of [['Max address space', profile.rlimitAsBytes], ['Max processes', profile.rlimitNproc]] as const) {
      const values = processLimits.split('\n').find(line => line.startsWith(label))!.slice(label.length).trim().split(/\s+/);
      expect(values.slice(0, 2)).toEqual([String(limit), String(limit)]);
    }
    expect(profile.rlimitAsBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(profile.rlimitNproc).toBeLessThanOrEqual(32);
  } else {
    expect(profile).toMatchObject({ mechanism: 'seccomp_bpf', cgroupV2Enabled: true, cgroupMaxMemoryMb: 128 });
    expect(fs.existsSync(leaf)).toBe(false);
  }
  console.info('OM-01', {
    uid, arch, kernel: os.release(), gccUapi: gcc.status, delegated, abi,
    cgroupPathDigest: membership ? sha256Hex(membership) : null, mechanism: profile.mechanism,
    limits: profile.mechanism === 'landlock_seccomp_bpf' ? [profile.rlimitAsBytes, profile.rlimitNproc] : [128 * 1024 * 1024, 32],
    sandboxProfileDigest: actualPolicy,
  });
});

// Exercise the portable production codec on both hosts. Only this small test driver
// replaces main. No portable-driver result counts as Linux isolation evidence.
const codec = source.slice(source.lastIndexOf('#include <stdint.h>'), source.indexOf('#include <poll.h>'));
const driver = String.raw`
int main(int argc, char **argv) {
  static char data[MAX_INPUT+1];
  size_t n = fread(data,1,sizeof(data),stdin);
  REQUIRE(n <= MAX_INPUT && argc >= 2);
  if (!strcmp(argv[1],"hash")) {
    Sha s = initial;
    char hash[65];
    size_t block = (size_t)atoi(argv[2]);
    for (size_t i = 0; i < n; i += block) update(&s,data+i,n-i < block ? n-i : block);
    finish(s,hash);
    puts(hash);
    return 0;
  }
  cursor = data;
  end = data+n;
  freeNode = nodes;
  freeUnit = units;
  Node *start = parse(0);
  if (!strcmp(argv[1],"parse")) {
    REQUIRE(cursor == end);
    return 0;
  }
  REQUIRE(take() == '\n');
  Node *invoke = parse(0);
  REQUIRE(take() == '\n');
  Node *task = parse(0);
  REQUIRE(take() == '\n' && cursor == end);
  Node *p = validate(start,invoke,task,argv[1]);
  Result r = compute(p,field(p,"snapshot"),integer(field(p,"evidenceVersion"),1,MAX_SAFE));
  reply(start,p,r);
  REQUIRE(fwrite(output,1,used,stdout) == used);
  return 0;
}
`;

function compile(file: string, code: string) {
  const result = spawnSync(linux ? '/usr/bin/gcc' : '/usr/bin/cc', ['-O2', '-Wall', '-Wextra', '-o', file, '-x', 'c', '-'], {
    input: code, encoding: 'utf8', timeout: 20_000,
  });
  expect(result.status, result.stderr).toBe(0);
}

describe.runIf(linux || process.platform === 'darwin')('I06 cross-implementation codec', () => {
  let dir: string;
  let binary: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-codec-'));
    binary = path.join(dir, 'codec');
    compile(binary, codec + driver);
  }, 30_000);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each([
    Buffer.alloc(0), Buffer.from('abc'), Buffer.from('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    ...[55, 56, 63, 64, 65].map(n => Buffer.alloc(n, 97)), randomBytes(8191),
  ])('matches Node SHA-256 across block boundaries %#', input => {
    for (const size of [1, randomInt(2, 130), 512]) {
      const result = spawnSync(binary, ['hash', String(size)], { input });
      expect(result.status).toBe(0);
      expect(result.stdout.toString().trim()).toBe(sha256Hex(input));
    }
  });

  it.each([
    ['{}', true], ['{"a":"𠮷野"}', true], [JSON.stringify('\n\t\b\f\r\u0001"\\'), true],
    ['{"𠮷":1,"\ue000":2}', true], ['{"\ue000":2,"𠮷":1}', false],
    ['['.repeat(16) + '0' + ']'.repeat(16), true], ['['.repeat(17) + '0' + ']'.repeat(17), false],
    ['{"x":0,"x":1}', false], ['{"x":0,"\\u0078":1}', false], ['{"__proto__":0}', false],
    ['{"prototype":null}', false], ['{"constructor":false}', false], ['{"id":"\\u0000"}', false],
    ['"\\ud800"', false], ['"\\udfff"', false], ['"\\q"', false], ['"\0"', false],
    [Buffer.from([34, 0xf0, 0x80, 0x80, 0x80, 34]), false], [Buffer.from([34, 0xed, 0xa0, 0x80, 34]), false],
    ['9007199254740991', true], ['9007199254740992', false], ['-9007199254740992', false],
    ['01', false], ['-0', false], ['1e3', false], ['1.2', false], ['{} ', false], ['{}x', false],
  ] as const)('enforces canonical JSON and UTF-8 %#', (input, valid) => {
    const result = spawnSync(binary, ['parse'], { input });
    expect(result.status).toBe(valid ? 0 : 1);
  });

  it.each([4096, 4097])('bounds generic JSON arrays at 4096 members (%i)', count => {
    const input = JSON.stringify(Array(count).fill(0));
    expect(spawnSync(binary, ['parse'], { input }).status).toBe(count === 4096 ? 0 : 1);
  });

  it('authorizes lookup with 65 extra raw properties on the Linux host', () => {
    const r = wideLookup();
    expect(Object.keys(JSON.parse(r.task.rawArgs))).toHaveLength(66);
    linuxControlledTool.authorize(r.options, 10_000).check();
  });

  it('keeps the 64-digest evidence limit independent of generic JSON containers', async () => {
    const r = request('opportunity_evidence_read', opportunity, receipts(1, 64));
    let wire = Buffer.alloc(0);
    await execute(r, child => intercept(child.stdin!, bytes => {
      wire = Buffer.from(bytes);
      return bytes;
    }));
    const [start, invoke, task] = decode(wire);
    const policy = task.payload.sandboxProfileDigest;
    expect(spawnSync(binary, [policy], { input: wire }).status).toBe(0);
    task.payload.snapshot.rows = receipts(1, 65);
    task.payload.snapshotDigest = digest(task.payload.snapshot);
    start.inputDigest = digest(task.payload);
    const input = encode([start, invoke, task]);
    expect(spawnSync(binary, [policy], { input }).status).toBe(1);
  });

  const sku = { sku: 'A' };
  const values = Array.from({ length: 32 }, (_, i) => ({ id: 'x', value: '值'.repeat(125) + i }));
  it.each([
    [() => quote(), { totalFen: 3897 }],
    [() => request('quote_line_total', { unitFen: 1300, quantity: 3 }), { totalFen: 3900 }],
    [() => request('verify_opportunity', opportunity), { evidenceVersion: 7, matched: true }],
    [() => request('opportunity_evidence_read', opportunity, [...receipts(2, 64), ...receipts(1, 64)]), { count: 2, truncated: false }],
    [() => request('fetch_quote', sku, [{ ...sku, unitFen: 1299 }]), { unitFen: 1299 }],
    [() => request('fetch_quote', sku), { missing: true }],
    [() => request('verify_stock', { ...sku, qty: 3 }, [{ ...sku, available: 2 }]), { inStock: false }],
    [() => request('verify_stock', { ...sku, qty: 3 }, [{ ...sku, available: 4 }]), { inStock: true }],
    [() => request('lookup', { id: '𠮷', extra: 'ignored' }, [{ id: '𠮷', value: '甲"\\\n𠮷' }],
      { id: '𠮷', limit: 10 }, { n1x: true }), { values: ['甲"\\\n𠮷'], truncated: false }],
    [() => request('lookup', { id: 'x', limit: 32 }, values), { truncated: true, values: expect.any(Array) }],
    [wideLookup, { values: ['found'], truncated: false }],
    [() => request('lookup', { id: 'x', extra: Array(4080).fill(0) }, [], { id: 'x', limit: 10 }), { missing: true }],
  ] as const)('O01 returns exactly the same canonical receipt bytes %#', async (make, expected) => {
    const r = make();
    let wire = Buffer.alloc(0);
    const chunks: Buffer[] = [];
    const live = await execute(r, child => {
      intercept(child.stdin!, bytes => {
        wire = Buffer.from(bytes);
        return bytes;
      });
      child.stdout!.on('data', chunk => chunks.push(chunk));
    });
    expect(live.taskOutput).toEqual(expected);
    expect(live).toMatchObject({ signal: null, exitCode: 0, tmpDirCleaned: true });
    expect(fs.existsSync(live.exclusiveTmpDir)).toBe(false);
    const [start, invoke, task] = decode(wire);
    expect(wire).toEqual(encode([start, invoke, task]));
    expect(start.inputDigest).toBe(digest(task.payload));
    expect(task.payload.snapshotDigest).toBe(digest(task.payload.snapshot));
    expect(task.payload.canonicalArgsSha256).toBe(digest(task.payload.rawArgs));
    if (linux) expect(task.payload.sandboxProfileDigest).toBe(live.sandboxProfileDigest);
    const cross = spawnSync(binary, [task.payload.sandboxProfileDigest], { input: wire });
    expect(cross.status).toBe(0);
    const [out, finished] = decode(cross.stdout);
    expect(cross.stdout).toEqual(encode([out, finished]));
    expect(out.payload.result).toEqual(expected);
    expect(out.payload.inputDigest).toBe(start.inputDigest);
    expect(finished.outputDigest).toBe(digest(out.payload));
    // Normalize only the clock and the UID if the OS performed a credential drop.
    expect(out.payload.uid).toBe(process.getuid!());
    out.payload.uid = live.childUid;
    finished.outputDigest = digest(out.payload);
    finished.finishedAt = live.resultFrame.finishedAt;
    expect(Buffer.concat(chunks)).toEqual(encode([out, finished]));
    await expect(runInOsSandbox(r.options)).rejects.toThrow(/reused ticket/);
  });
});

const existing = buildLinuxSandboxSpec({ exclusiveTmpDir: '/tmp/run' }).profile;
const { cgroupMaxMemoryMb, ...base } = existing;
const ordinary = {
  ...base, mechanism: 'landlock_seccomp_bpf', cgroupV2Enabled: false,
  landlockAbi: 3, noNewPrivs: true, landlockTruncateHandled: true, seccompInstalled: true,
  rlimitAsBytes: 128 * 1024 * 1024, rlimitNproc: 32,
};

describe('O02/O04 profile and capability boundaries', () => {
  it.each(['absent authority', 'missing', 'issued', 'reused'])('rejects Linux authorization for %s', async state => {
    const r = request('quote_line_total', line, [], line, { issueOnly: state === 'issued' });
    if (state === 'absent authority') delete r.options.authorization;
    if (state === 'missing') r.task.ticketId = 'absent';
    if (state === 'reused') linuxControlledTool.authorize(r.options, 5000);
    const attempt = preflight('linux', r.options);
    await expect(attempt).rejects.not.toBeInstanceOf(SandboxUnsupportedError);
    await expect(attempt).rejects.toThrow(/Missing or reused ticket/);
    await expect(attempt).rejects.toMatchObject({ code: 'ERR_ASSERTION' });
  });

  it('spends the Darwin permit on a rejected legacy Linux dispatch', async () => {
    const { options } = quote();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controlled-dispatch-'));
    try {
      const sandboxSpec = buildLinuxSandboxSpec({ exclusiveTmpDir: root });
      await expect(runInLinuxSeccompSandbox({
        options, sandboxSpec, exclusiveTmpDir: root, hostLaunchDir: root, timeoutMs: 5000,
      })).rejects.toMatchObject({ code: 'SANDBOX_UNSUPPORTED', platform: 'linux' });
      expect(fs.readdirSync(root)).toEqual([]);
      if (process.platform === 'darwin') {
        await expect(runInOsSandbox(options)).rejects.toThrow(/Missing or reused ticket/);
      } else {
        const { profile } = buildDarwinSandboxSpec({ exclusiveTmpDir: root });
        expect(() => prepareControlledTool(options, profile, 5000)).toThrow(/Missing or reused ticket/);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an object in the operation slot without invoking caller code', () => {
    const r = quote();
    let calls = 0;
    Object.assign(r.task, {
      op: {
        toString() {
          calls++;
          return 'quote_line_total';
        },
      },
    });
    expect(() => linuxControlledTool.authorize(r.options, 5000)).toThrow();
    expect(calls).toBe(0);
    expect(() => linuxControlledTool.authorize(r.options, 5000)).toThrow(/reused ticket/);
  });

  it('keeps the original cgroup contract separate and strict', () => {
    expect(OsSandboxProfileSchema.parse(existing)).toEqual(existing);
    expect(OsSandboxProfileSchema.parse(ordinary)).toEqual(ordinary);
    expect(OsSandboxProfileSchema.safeParse({ ...existing, cgroupV2Enabled: false }).success).toBe(false);
  });

  it.each([
    { cgroupV2Enabled: true }, { cgroupMaxMemoryMb }, { cgroupMaxMemoryMb: undefined }, { landlockAbi: 2 },
    { landlockAbi: 3.5 }, { seccompInstalled: false }, { allowCloneThread: false }, { noNewPrivs: false },
    { prSetPdeathsig: false }, { landlockTruncateHandled: false }, { arbitrary: true }, { rlimitAsBytes: 0 },
    { rlimitNproc: 0 }, { rlimitNproc: Infinity }, { denyLoopback: false }, { platform: 'win32' },
    ...['io_uring_setup', 'fork', 'vfork', 'execve'].map(name => ({
      deniedSyscalls: base.deniedSyscalls.filter(s => s !== name),
    })),
  ])('rejects a weakened or contradictory unprivileged profile %#', change => {
    expect(OsSandboxProfileSchema.safeParse({ ...ordinary, ...change }).success).toBe(false);
  });

  const mounts = '17 1 0:16 / /sys/fs/cgroup rw - cgroup2 cgroup rw';
  const membership = '0::/example/worker';
  it('selects a non-root delegated ancestor and respects the mount root', () => {
    for (const uid of [0, 1000]) {
      expect(linuxDelegation(uid, membership, mounts, dir => dir.endsWith('/example'), () => 'cpu pids memory'))
        .toEqual({ group: '/example', directory: '/sys/fs/cgroup/example' });
    }
    const subtree = mounts.replace(' / /sys', ' /example /sys');
    expect(linuxDelegation(1000, membership, subtree, () => true, () => 'memory pids'))
      .toEqual({ group: '/example/worker', directory: '/sys/fs/cgroup/worker' });
  });

  it('requires a working hierarchy for root or a writable subtree, never downgrading', () => {
    expect(linuxDelegation(1000, membership, mounts, () => false)).toBeNull();
    expect(() => linuxDelegation(0, membership, mounts, () => false)).toThrow(/cgroup v2/);
    expect(() => linuxDelegation(1000, membership, mounts, () => true, () => 'memory')).toThrow(/cgroup v2/);
    expect(() => linuxDelegation(1000, '0::/../example', mounts, () => true)).toThrow(/membership/);
  });

  // Only exercise routing and pre-launch rejection here. Native device tests run on the actual OS.
  async function preflight(platform: 'linux' | 'win32', options: RunInOsSandboxOptions) {
    if (platform === process.platform) return runInOsSandbox(options);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: platform });
      return await runInOsSandbox(options);
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
    }
  }

  it('rejects Windows before creating any files', async () => {
    const r = quote();
    r.options.baseTmpDir = path.join(os.tmpdir(), 'not-a-sandbox-base-' + randomBytes(8).toString('hex'));
    await expect(preflight('win32', r.options)).rejects.toMatchObject({ code: 'SANDBOX_UNSUPPORTED', platform: 'win32' });
    expect(fs.existsSync(r.options.baseTmpDir)).toBe(false);
  });
});

const denied = [
  'execve', 'execveat', 'io_uring_setup', 'io_uring_enter', 'io_uring_register', 'socket', 'socketpair', 'connect',
  'bind', 'listen', 'accept', 'accept4', 'sendto', 'recvfrom', 'sendmsg', 'recvmsg', 'sendmmsg', 'recvmmsg',
  'ptrace', 'process_vm_readv', 'process_vm_writev',
  'rt_sigqueueinfo', 'rt_tgsigqueueinfo',
];

it.each(['x86_64', 'aarch64'] as const)('O04 checks every %s filter branch, including the inherited IPC path', cpu => {
  const c = linuxControlledTool.buildLinuxControlledTool(cpu);
  expect(c).not.toMatch(/json-c|openssl|libcrypto|libssl|dlopen|system\(/);
  expect(c).toContain('LANDLOCK_ACCESS_FS_TRUNCATE');
  expect(c).toContain(cpu === 'x86_64' ? 'AUDIT_ARCH_X86_64' : 'AUDIT_ARCH_AARCH64');
  const filter = c.split('static struct sock_filter filter[] = {')[1]!.split('};')[0]!
    .split('\n').map(line => line.trim()).filter(Boolean);
  // Walk the emitted classic BPF jumps. An unrecognized instruction or an
  // out-of-bounds jump fails this check even on a non-Linux development host.
  function verdict(syscall: string, thread = false, matchesArch = true) {
    for (let pc = 0; pc < filter.length; pc++) {
      const op = filter[pc]!;
      if (op === 'DENY,') return 'EPERM';
      if (op.includes('BPF_RET')) return op.match(/KILL_PROCESS|ALLOW|ENOSYS/)![0];
      if (op.includes('BPF_LD')) continue;
      const [, test, yes, no] = op.match(/BPF_JUMP\(.*?, ([^,]+), (\d+), (\d+)\)/)!;
      const pass = test!.startsWith('AUDIT_ARCH_') ? matchesArch : test === 'CLONE_THREAD' ? thread
        : test === '0x40000000' ? syscall === 'x32' : test === '__NR_' + syscall;
      pc += Number(pass ? yes : no);
    }
    throw new Error('Filter fell through');
  }
  expect(verdict('read', false, false)).toBe('KILL_PROCESS');
  for (const name of [...denied, 'x32', 'clone', ...(cpu === 'x86_64' ? ['fork', 'vfork'] : [])]) {
    expect(verdict(name), name).toBe('EPERM');
  }
  expect(verdict('clone3')).toBe('ENOSYS');
  expect(verdict('clone', true)).toBe('ALLOW');
  for (const name of ['read', 'write', 'poll', 'close']) expect(verdict(name)).toBe('ALLOW');
  const main = c.slice(c.indexOf('int main('));
  const order = ['PR_SET_PDEATHSIG', 'PR_GET_PDEATHSIG', 'getppid()', 'join_leaf(argv', 'long abi = landlock_abi()',
    'PR_SET_NO_NEW_PRIVS', 'install_landlock_unprivileged(', 'PR_SET_SECCOMP', '__NR_close_range', 'exchange(manifest'];
  const offsets = order.map(token => main.indexOf(token));
  expect(offsets.every((n, i) => n > (offsets[i - 1] ?? -1))).toBe(true);
  expect(c.indexOf('receive(5,')).toBeLessThan(c.indexOf('receive(0,'));
});

it.runIf(linux)('O04 observes real errno for each blocked syscall with the production BPF program', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'controlled-filter-'));
  try {
    const file = path.join(dir, 'filter');
    const calls = [...denied, 'clone', ...(arch === 'x86_64' ? ['fork', 'vfork'] : [])];
    compile(file, `#define main controlled_main\n${source}\n#undef main\n` + String.raw`
int main(void) {
  struct sock_fprog program = {.len = COUNT(filter), .filter = filter};
  REQUIRE(!prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0));
  REQUIRE(!prctl(PR_SET_SECCOMP,SECCOMP_MODE_FILTER,&program));
  int calls[] = {${calls.map(name => '__NR_' + name).join(',')}};
  for (size_t i=0; i<COUNT(calls); ++i) {
    errno = 0;
    REQUIRE(syscall(calls[i],0,0,0,0,0,0) == -1 && errno == EPERM);
  }
  REQUIRE(syscall(__NR_clone3,0,0) == -1 && errno == ENOSYS);
  return 0;
}
`);
    expect(spawnSync(file, [], { timeout: 3000 }).status).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe.runIf(linux)('O03 native Linux lifecycle', () => {
  it('preserves launch diagnostics and gives an elapsed deadline priority', async () => {
    const absent = path.join(os.tmpdir(), 'absent-launch-' + randomBytes(8).toString('hex'));
    const prepare = (ms: number) =>
      linuxControlledTool.prepareLinuxLaunch(absent, absent, 'nobody', performance.now() + ms);
    const failed = prepare(5000);
    await expect(failed).rejects.toMatchObject({
      code: 'SANDBOX_UNSUPPORTED', cause: { code: 'ENOENT' }, message: expect.stringContaining('ENOENT'),
    });
    await expect(failed).rejects.not.toThrow(absent);
    const expired = prepare(-1);
    await expect(expired).rejects.toThrow(/Controlled tool timeout/);
    await expect(expired).rejects.not.toBeInstanceOf(SandboxUnsupportedError);
  });

  it.each([1, 512, 'utf8'] as const)('I05 places the digest before the large input in %s chunks', async size => {
    const r = request('opportunity_evidence_read', opportunity, receipts(16, 64));
    let length = 0;
    let auth = '';
    const result = await execute(r, child => {
      const fd5 = child.stdio.at(5) as Writable;
      intercept(fd5, bytes => {
        auth = bytes.toString();
        return bytes;
      });
      const stream = child.stdin!;
      const write = stream.write.bind(stream);
      intercept(stream, bytes => {
        expect(fd5.writableFinished).toBe(true);
        expect(auth).toBe(sha256Hex(bytes) + '\n');
        length = bytes.length;
        const block = size === 'utf8' ? bytes.indexOf('回') + 1 : size;
        expect(block).toBeGreaterThan(0);
        let i = 0;
        for (; i + block < bytes.length; i += block) write(bytes.subarray(i, i + block));
        return bytes.subarray(i);
      });
    });
    expect(length).toBeGreaterThan(65536);
    expect(length).toBeLessThanOrEqual(131072);
    expect(result.taskOutput).toEqual({ count: 16, truncated: false });
    expect(result.resultFrame).toMatchObject({ stopReason: 'completed', toolCallsExecuted: 1 });
  });

  it.each([0, 5])('I05 rejects an extra byte on fd%i before computation', async fd => {
    let written = false;
    let size = 0;
    await expect(execute(quote(), child => {
      child.stdout!.on('data', chunk => { size += chunk.length; });
      intercept(child.stdio.at(fd) as Writable, bytes => {
        written = true;
        return Buffer.concat([bytes, Buffer.from('!')]);
      });
    })).rejects.toThrow();
    expect(written).toBe(true);
    expect(size).toBe(0);
  });

  it.each([tenantPartition, partition])('rejects an inflated %s epoch at admission', async key => {
    const memory = createControlEpochMemory();
    publishRevocationEpochAtomic(memory, key === tenantPartition ? partition : tenantPartition);
    const r = request('quote_line_total', line, [], line, {
      memory, expectedTenantEpoch: 2, expectedOpportunityEpoch: 2,
    });
    let launched = false;
    await expect(execute(r, () => { launched = true; })).rejects.toThrow(/exceeds the live partition bucket/);
    expect(launched).toBe(false);
    await expect(runInOsSandbox(r.options)).rejects.toThrow(/reused ticket/);
  });

  it.each([tenantPartition, partition, 'abort', 'deadline'])('kills and reaps a stopped child for %s', async reason => {
    const memory = createControlEpochMemory();
    const tenant = reason === tenantPartition;
    publishRevocationEpochAtomic(memory, tenant ? partition : tenantPartition);
    const r = request('quote_line_total', line, [], line, {
      memory, expectedTenantEpoch: tenant ? 1 : 2, expectedOpportunityEpoch: tenant ? 2 : 1,
    });
    const cancel = new AbortController();
    r.options.abortSignal = cancel.signal;
    if (reason === 'deadline') r.options.timeoutMs = 1000;
    let revoked = 0;
    let exited = 0;
    let worker!: ChildProcess;
    let installed = false;
    await expect(execute(r, (child, handle) => {
      worker = child;
      child.once('exit', () => { exited = performance.now(); });
      intercept(child.stdio[3] as Writable, bytes => {
        if (JSON.parse(bytes.toString()).frameType === 'control.revoke_now') revoked = performance.now();
        return bytes;
      });
      const input = child.stdin!;
      const write = input._write.bind(input);
      input._write = (chunk, encoding, callback) => {
        r.options.onControlFrame = frame => {
          expect(frame.frameType).toBe('control.heartbeat_pong');
          installed = true;
          expect(child.kill('SIGSTOP')).toBe(true);
          write(chunk, encoding, callback);
          if (reason === 'abort') cancel.abort();
          else if (reason !== 'deadline') publishRevocationEpochAtomic(memory, reason);
        };
        void handle.sendHeartbeatPing(r.options.controlEpoch).catch(callback);
      };
    })).rejects.toThrow(reason === 'abort' ? /abort/i : reason === 'deadline' ? /timeout/i : /revoked/i);
    expect(installed).toBe(true);
    expect(worker.signalCode).toBe('SIGKILL');
    expect(revoked).toBeGreaterThan(0);
    expect(exited - revoked).toBeGreaterThanOrEqual(140);
    expect(exited - revoked).toBeLessThan(1000);
    console.info('O03 SIGKILL elapsed ms', reason, Math.round(exited - revoked));
  });

  it.each(['control EOF', 'stale heartbeat', 'revoke after output', 'revoke after fd5', 'trailing output'])(
    'drops the result after %s', async reason => {
      const r = quote();
      let fault = false;
      await expect(execute(r, (child, handle) => {
        const revoke = () => {
          fault = true;
          publishRevocationEpochAtomic(r.memory, partition);
        };
        if (reason === 'control EOF') {
          handle.closeControlPipe();
          fault = true;
        } else if (reason === 'stale heartbeat') {
          writeHeartbeatSync(r.memory, Date.now() - 1000);
          fault = true;
        } else if (reason === 'revoke after fd5') {
          child.stdio.at(5)!.once('finish', revoke);
        } else if (reason === 'revoke after output') {
          child.stdout!.once('end', revoke);
        } else {
          const push = child.stdout!.push.bind(child.stdout);
          child.stdout!.push = chunk => {
            if (chunk === null) {
              fault = true;
              push(Buffer.from('x'));
            }
            return push(chunk);
          };
        }
      })).rejects.toThrow();
      expect(fault).toBe(true);
    },
  );
});

type Edit = (input: Buffer) => Buffer;
const invalid: Record<string, Edit> = {
  'escaped duplicate': input => Buffer.from(input.toString().replace('"creditBudget":1', '"creditBudget":1,"\\u0063reditBudget":1')),
  'invalid UTF-8': input => Buffer.concat([Buffer.from([0xc0, 0xaf]), input]),
  'embedded NUL': input => Buffer.from(input.toString().replace('run_test', 'run\\u0000test')),
  'isolated surrogate': input => Buffer.from(input.toString().replace('run_test', 'run\\udfff')),
  'illegal escape': input => Buffer.from(input.toString().replace('run_test', 'run\\qtest')),
  'unsafe integer': input => Buffer.from(input.toString().replace('"policyEpoch":2', '"policyEpoch":9007199254740992')),
  'trailing byte': input => Buffer.concat([input, Buffer.from('!')]),
  'forbidden key': input => Buffer.from(input.toString().replace('{"allowedToolNames"', '{"__proto__":{},"allowedToolNames"')),
  'reordered frames': input => encode(decode(input).reverse()),
  'wrong ticket': input => {
    const [start, invoke, task] = decode(input);
    return encode([start, { ...invoke, ticketId: 'another_ticket' }, task]);
  },
  'wrong policy': input => Buffer.from(input.toString().replace('"denyLoopback":true', '"denyLoopback":false')),
  'missing mandatory syscall': input => Buffer.from(input.toString().replace('"sendmsg"', '"other"')),
  'wrong limits': input => {
    const frames = decode(input);
    const profile = frames[0].sandbox;
    if (profile.cgroupV2Enabled) profile.cgroupMaxMemoryMb++;
    else profile.rlimitNproc++;
    return encode(frames);
  },
  'wrong raw projection': input => {
    const [start, invoke, task] = decode(input);
    task.payload.args.quantity++;
    start.inputDigest = digest(task.payload);
    return encode([start, invoke, task]);
  },
};

// Negative-only transport. Authorize the edited bytes so a digest mismatch on fd5
// cannot hide a parser or binding error. Use the unchanged production executable.
async function rejectNative(edit: Edit | 'ABI 2' | 'ABI mismatch' | 'wrong gate' | 'wrong parent') {
  const r = quote();
  const request = linuxControlledTool.authorize(r.options, 10_000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-wire-'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-data-'));
  let launch: Awaited<ReturnType<typeof linuxControlledTool.prepareLinuxLaunch>> | undefined;
  let child: ChildProcess | undefined;
  try {
    launch = await linuxControlledTool.prepareLinuxLaunch(dir, tmp, 'nobody', performance.now() + 10_000);
    const fd5 = new PassThrough();
    const fd0 = new PassThrough();
    await request.bind(launch).send(fd5, fd0, request.check);
    const original = fd0.read() as Buffer;
    expect(fd5.read().toString()).toBe(sha256Hex(original) + '\n');
    const input = typeof edit === 'function' ? edit(original) : original;
    if (typeof edit === 'function') expect(input.equals(original)).toBe(false);
    const args = [...launch.args];
    if (edit === 'ABI 2') args[1] = '2';
    if (edit === 'ABI mismatch') args[1] = String(launch.abi + 1);
    if (edit === 'wrong parent') args[0] = String(process.pid + 1);
    if (edit === 'wrong gate') {
      args[2] = '/absent';
      args[5] = 'grouped';
    }
    const root = process.getuid!() === 0;
    if (root) {
      fs.chmodSync(dir, 0o755);
      fs.chownSync(tmp, 65534, 65534);
      fs.chownSync(launch.sentinel, 65534, 65534);
    }
    child = spawn(launch.binary, args, {
      cwd: tmp, env: launch.env, timeout: 3000, killSignal: 'SIGKILL',
      stdio: Array(args[2] ? 7 : 6).fill('pipe'),
      ...(root ? { uid: 65534, gid: 65534 } : {}),
    });
    const exited = once(child, 'close');
    const received: Buffer[] = [];
    child.stdout!.on('data', chunk => received.push(chunk));
    if (edit === 'wrong gate') {
      const gate = child.stdio.at(6)! as PassThrough;
      expect((await once(gate, 'data'))[0].toString()).toBe('R');
      gate.end('X');
    } else if (edit !== 'wrong parent') await launch.attach?.(child, request.check);
    if (typeof edit === 'function') {
      const auth = child.stdio.at(5) as Writable;
      await new Promise<void>(resolve => auth.end(sha256Hex(input) + '\n', resolve));
      child.stdin!.end(input);
    }
    expect(await exited).toEqual([1, null]);
    expect(received).toHaveLength(0);
    expect(fs.existsSync(path.join(tmp, 'private'))).toBe(typeof edit === 'function');
  } finally {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      await closed;
    }
    launch?.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe.runIf(linux)('O04 native fail-closed checks', () => {
  it.each(Object.entries(invalid))('I06 rejects %s even with a matching fd5', async (_, edit) => rejectNative(edit));
  it.each(['ABI 2', 'ABI mismatch', 'wrong gate', 'wrong parent'] as const)('rejects %s during launch', rejectNative);
  it.each([16, 17])('checks full frame depth %i', async depth => {
    let extra: unknown = 'leaf';
    for (let i = 3; i < depth; i++) extra = [extra];
    const r = request('lookup', { id: 'a', extra }, [], { id: 'a', limit: 10 });
    if (depth === 16) expect((await execute(r)).taskOutput).toEqual({ missing: true });
    else await expect(execute(r)).rejects.toThrow();
  });
});

describe('O04 fd6 admission', () => {
  // Drive stream and process events independently, including events before listener registration.
  function admission() {
    const gate = new PassThrough({ autoDestroy: false });
    const child = Object.assign(new ChildProcess(), { stdio: [...Array(6), gate] });
    const controller = new AbortController();
    const wait = (ms = 10_000) => waitForLinuxCgroupReady(child, performance.now() + ms, controller.signal);
    function checkCleanup() {
      for (const event of ['data', 'end', 'close', 'error']) expect(gate.listenerCount(event)).toBe(0);
      expect(child.listenerCount('exit')).toBe(0);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      gate.destroy();
    }
    return { child, gate, controller, wait, checkCleanup };
  }

  it.each(['destroyed', 'ended', 'exited', 'signalled'])('rejects a previously %s peer immediately', async state => {
    const { child, gate, wait, checkCleanup } = admission();
    if (state === 'destroyed') {
      const closed = once(gate, 'close');
      gate.destroy();
      await closed;
    } else if (state === 'ended') {
      const ended = once(gate, 'end');
      gate.resume();
      gate.end();
      await ended;
      expect(gate.destroyed).toBe(false);
    } else if (state === 'exited') Object.assign(child, { exitCode: 0 });
    else Object.assign(child, { signalCode: 'SIGKILL' });
    await expect(wait()).rejects.toThrow(/Missing cgroup ready byte/);
    checkCleanup();
  }, 1000);

  const failures: [string, (a: ReturnType<typeof admission>) => void, RegExp][] = [
    ['exit', ({ child }) => child.emit('exit', 1, null), /Missing cgroup ready byte/],
    ['EOF', ({ gate }) => gate.end(), /Missing cgroup ready byte/],
    ['close', ({ gate }) => gate.destroy(), /Missing cgroup ready byte/],
    ['error', ({ gate }) => gate.destroy(new Error('gate error')), /gate error/],
    ['abort', ({ controller }) => controller.abort(new Error('admission aborted')), /admission aborted/],
    ['bad byte', ({ gate }) => gate.write('X'), /Invalid cgroup ready byte/],
  ];
  it.each(failures)('rejects and detaches every temporary listener on %s', async (_, trigger, reason) => {
    const a = admission();
    const ready = a.wait();
    trigger(a);
    await expect(ready).rejects.toThrow(reason);
    a.checkCleanup();
  }, 1000);

  it.each([0, 20])('bounds a silent gate by the remaining deadline (%i ms)', async ms => {
    const { wait, checkCleanup } = admission();
    await expect(wait(ms)).rejects.toThrow(/timeout/);
    checkCleanup();
  }, 1000);

  it('detaches temporary listeners before handing the ready gate back for admission', async () => {
    const { gate, wait, checkCleanup } = admission();
    const ready = wait();
    gate.write('R');
    await expect(ready).resolves.toBe(gate);
    checkCleanup();
  });
});

it.each([
  ['cgroup', '0::/other', /path/], ['cgroup.procs', '123\n456', /member/],
  ['memory.max', 'max', /memory.max/], ['pids.max', '31', /pids.max/],
] as const)('O04 rejects mismatched %s readback before go', (field, invalidValue, reason) => {
  const readings: Record<string, string> = {
    cgroup: '0::/test', 'cgroup.procs': '123', 'memory.max': String(128 * 1024 * 1024), 'pids.max': '32',
  };
  readings[field] = invalidValue;
  expect(() => linuxControlledTool.verifyLeaf({ dir: '/group/test', group: '/test' }, 123,
    file => readings[path.basename(file)]!,
  )).toThrow(reason);
});

it.runIf(linux)('O04 reaps the real worker killed on parent death while blocked at fd6', () => {
  // Use a subreaper so this test can verify the terminating signal and reap the
  // orphan. The deliberately incomplete gate prevents any task from being read.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-parent-'));
  try {
    const file = path.join(dir, 'parent');
    const sentinel = path.join(dir, 'sentinel');
    fs.writeFileSync(sentinel, 'marker', { mode: 0o600 });
    if (process.getuid!() === 0) {
      fs.chmodSync(dir, 0o755);
      fs.chownSync(sentinel, 65534, 65534);
    }
    compile(file, `#define main controlled_main\n${source}\n#undef main\n` + String.raw`
int main(int argc, char **argv) {
  REQUIRE(argc == 2 && !prctl(PR_SET_CHILD_SUBREAPER,1));
  int pair[2], status;
  REQUIRE(!socketpair(AF_UNIX,SOCK_STREAM,0,pair));
  pid_t parent = fork();
  REQUIRE(parent >= 0);
  if (!parent) {
    char expected[32], ready;
    snprintf(expected,sizeof(expected),"%d",getpid());
    pid_t worker = fork();
    REQUIRE(worker >= 0);
    if (!worker) {
      close(pair[0]);
      REQUIRE(dup2(pair[1],6) == 6);
      if (getuid() == 0) REQUIRE(!setgid(65534) && !setuid(65534));
      char *args[] = {argv[0],expected,"3","/not-admitted",argv[1],"","grouped",NULL};
      return controlled_main(7,args);
    }
    close(pair[1]);
    REQUIRE(read(pair[0],&ready,1) == 1 && ready == 'R');
    _exit(0);
  }
  close(pair[1]);
  REQUIRE(waitpid(parent,&status,0) == parent && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  REQUIRE(waitpid(-1,&status,0) > 0 && WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);
  return 0;
}
`);
    expect(spawnSync(file, [sentinel], { cwd: dir, timeout: 3000 }).status).toBe(0);
    expect(read(sentinel)).toBe('marker');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
