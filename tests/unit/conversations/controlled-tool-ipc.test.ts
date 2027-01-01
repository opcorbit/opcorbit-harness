import { createHash, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { PassThrough, Readable, type Writable } from 'node:stream';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { canonicalizeJson, sha256Hex } from '@/ai/provider-api/raw-validator';
import { TicketEgressGuard } from '@/ai/provider-api/ticket-egress';
import {
  assertExactPartitionNotRevokedSync, createControlEpochMemory, publicEpochToInternalBucket, publishRevocationEpochAtomic,
  setControlHealthSync, writeHeartbeatSync, CONTROL_HEALTH_OK, CONTROL_HEALTH_FAULTED,
} from '@/control-plane/epoch-memory';
import {
  runInOsSandbox, runInLinuxSeccompSandbox, runInWindowsAppContainerSandbox,
  runInOsSandboxSync, buildLinuxTaskExecutionScript, type RunInOsSandboxOptions, type SandboxControlHandle,
} from '@/worker/sandbox-runner';
import { controlledToolSource, prepareControlledTool } from '@/worker/controlled-tool';
import { buildDarwinSandboxSpec, resolveLowPrivUserPlan } from '@/worker/sandbox-profiles';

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
  tickets.consumeTicket({
    ...binding, args: raw,
    checkRevocationSync() {
      checkPartitions();
      return { revoked: false, currentControlEpoch: context.controlEpoch };
    },
  });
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
    timeoutMs: 5000,
  };
  return { options, task, tickets, memory, checkPartitions };
}

const quote = () => request('quote_line_total', line);
const execute = (r: ReturnType<typeof request>) => runInOsSandbox(r.options);


// Observe Node's actual child instance before the first write. No runner or validator is replaced.
type Request = ReturnType<typeof request>;
const live = process.platform === 'darwin';
const events = channel('child_process');
async function inspect(r: Request, connected: (child: ChildProcess, handle: SandboxControlHandle) => void) {
  let child: ChildProcess | undefined;
  const observe = (event: unknown) => { child = (event as { process: ChildProcess }).process; };
  const ready = r.options.onControlReady;
  r.options.onControlReady = handle => {
    expect(child?.spawnfile).toBe('/usr/bin/sandbox-exec');
    connected(child!, handle);
    ready?.(handle);
  };
  events.subscribe(observe);
  try {
    return await execute(r);
  } finally {
    events.unsubscribe(observe);
    if (child?.pid) {
      expect(() => process.kill(child!.pid!, 0)).toThrow(/ESRCH/);
      expect(fs.existsSync(path.dirname(child.spawnargs[2]!))).toBe(false);
    }
  }
}

function interceptWrite(target: Writable, rewrite: (chunk: Buffer) => Buffer) {
  const write = target.write.bind(target);
  target.write = (chunk: Uint8Array | string, ...args: unknown[]) =>
    Reflect.apply(write, target, [rewrite(Buffer.from(chunk)), ...args]);
}

function interceptOutput(child: ChildProcess, rewrite: (output: Buffer) => Buffer) {
  const stdout = child.stdout!;
  const chunks: Buffer[] = [];
  const push = stdout.push.bind(stdout);
  stdout.push = (chunk: Buffer | null) => {
    if (chunk) {
      chunks.push(chunk);
      return true;
    }
    push(rewrite(Buffer.concat(chunks)));
    return push(null);
  };
}

function receipts(n: number, digests = 1) {
  return Array.from({ length: n }, (_, i) => ({
    receiptId: '回执_' + i, evidenceVersion: 1,
    outputDigests: Array.from({ length: digests }, (_, j) => sha256Hex(i + '/' + j)),
  }));
}

const encode = (frames: unknown[]) => Buffer.from(frames.map(v => canonicalizeJson(v) + '\n').join(''));
const decode = (data: Buffer) => data.toString().slice(0, -1).split('\n').map(line => JSON.parse(line));
const digest = (v: unknown) => sha256Hex(canonicalizeJson(v));

describe.runIf(process.platform === 'darwin')('Darwin controlled tool', () => {
  it.each([[1299, 3897], [1300, 3900], [1_000_000_000, 3_000_000_000]])(
    'I01 multiplies %i fen in Seatbelt', async (unitFen, totalFen) => {
      const r = request('quote_line_total', { unitFen, quantity: 3 });
      const result = await execute(r);
      expect(result.taskOutput).toEqual({ totalFen });
      expect(result.resultFrame).toMatchObject({
        stopReason: 'completed', toolCallsExecuted: 1, outputDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(result).toMatchObject({ exitCode: 0, signal: null, tmpDirCleaned: true });
      expect(fs.existsSync(result.exclusiveTmpDir)).toBe(false);
      await expect(execute(r)).rejects.toThrow();
    },
  );

  it('I01 rejects another opportunity', async () => {
    await expect(execute(request('verify_opportunity', { opportunityId: 'opp_other' }))).rejects.toThrow();
  });

  it.each([[4, true], [2, false]] as const)('I01 compares SKU stock %i', async (available, inStock) => {
    const result = await execute(request('verify_stock', { sku: 'SKU-A', qty: 3 }, [{ sku: 'SKU-A', available }]));
    expect(result.taskOutput).toEqual({ inStock });
  });
});

it.each(['linux', 'win32'])('I04 refuses the legacy %s entry and rejects a subsequent dispatch', async platform => {
  const { options } = quote();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'controlled-refusal-'));
  options.baseTmpDir = root;
  const direct = platform === 'linux' ? runInLinuxSeccompSandbox : runInWindowsAppContainerSandbox;
  const unsupported = { code: 'SANDBOX_UNSUPPORTED', platform };
  try {
    await expect(direct({ options, hostLaunchDir: root, exclusiveTmpDir: root } as never)).rejects.toMatchObject(unsupported);
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: platform });
      const attempt = runInOsSandbox(options);
      if (platform === 'win32') await expect(attempt).rejects.toMatchObject(unsupported);
      else await expect(attempt).rejects.toThrow(/Missing or reused ticket/);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
    expect(fs.readdirSync(root)).toEqual([]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe.runIf(live)('I01 scoped reads', () => {
  it('accepts an N1X ticket fixture and arithmetic at both bounds without an opportunity', async () => {
    for (const unitFen of [0, 1_000_000_000]) {
      const args = { unitFen, quantity: 100_000 };
      const r = request('quote_line_total', args, [], args, { n1x: true, expectedOpportunityEpoch: null });
      expect((await execute(r)).taskOutput).toEqual({ totalFen: unitFen * args.quantity });
    }
  });

  it('reports truncation when whole UTF-8 values exhaust the reply budget', async () => {
    const rows = Array.from({ length: 32 }, (_, i) => ({ id: 'x', value: '值'.repeat(125) + i }));
    const r = request('lookup', { id: 'x', limit: 32 }, rows);
    let bytes = 0;
    const output = await inspect(r, child => {
      child.stdout!.on('data', chunk => { bytes += chunk.length; });
    });
    const { values, truncated } = output.taskOutput as { values: string[]; truncated: boolean };
    expect(bytes).toBeLessThanOrEqual(8192);
    expect(values.length).toBeGreaterThan(0);
    expect(values.length).toBeLessThan(32);
    expect(values).toEqual(rows.slice(0, values.length).map(row => row.value));
    expect(truncated).toBe(true);
  });

  it('verifies the bound opportunity and evidence version', async () => {
    const result = await execute(request('verify_opportunity', opportunity));
    expect(result.taskOutput).toEqual({ matched: true, evidenceVersion: 7 });
  });

  it('binds read-only SKU values and reports missing keys explicitly', async () => {
    const rows = [{ sku: 'A', unitFen: 1299 }];
    const hit = await execute(request('fetch_quote', { sku: 'A' }, rows));
    expect(hit.taskOutput).toEqual({ unitFen: 1299 });
    for (const op of ['fetch_quote', 'verify_stock', 'lookup']) {
      const input = op === 'lookup' ? { id: 'absent', limit: 1 }
        : op === 'verify_stock' ? { sku: 'absent', qty: 1 } : { sku: 'absent' };
      expect((await execute(request(op, input))).taskOutput).toEqual({ missing: true });
    }
  });

  it('keeps signed lookup arguments distinct from the fixed projection', async () => {
    const raw = { id: 'abc', extra: 'strip-me' };
    const rows = [{ id: 'abc', value: '甲' }, { id: 'b', value: '乙' }];
    const r = request('lookup', raw, rows, { id: 'abc', limit: 10 });
    const result = await inspect(r, () => {
      rows[0]!.value = 'after dispatch';
      r.task.args = { id: 'b', limit: 10 };
    });
    expect(result.taskOutput).toEqual({ values: ['甲'], truncated: false });
    const limited = await execute(request('lookup', { id: 'abc', limit: 1 }, [rows[0], rows[0]]));
    expect(limited.taskOutput).toEqual({ values: ['after dispatch'], truncated: true });
  });

  it.each([
    [[], 0, false],
    [[...receipts(2), ...receipts(1)], 2, false],
    [receipts(33), 32, true],
    [receipts(32, 64), 22, true],
  ] as const)('counts only distinct complete receipts %#', async (rows, count, truncated) => {
    const r = request('opportunity_evidence_read', opportunity, [...rows]);
    expect((await execute(r)).taskOutput).toEqual({ count, truncated });
  });

  it.each([
    { unitFen: -1, quantity: 3 }, { unitFen: 1_000_000_001, quantity: 3 },
    { unitFen: 1, quantity: 0 }, { unitFen: 1, quantity: 100_001 },
    { unitFen: 1, quantity: '3' }, { unitFen: 0.1, quantity: 3 },
    { ...line, extra: 'forbidden' }, { unitFen: Number.MAX_SAFE_INTEGER + 1, quantity: 2 },
  ])('rejects invalid arithmetic %#', async input => {
    await expect(execute(request('quote_line_total', input))).rejects.toThrow();
  });
});

describe.runIf(live)('I02 independent fd5 authorization', () => {
  it.each([
    'toolName', 'rawArgs', 'args', 'ticketId', 'runId', 'callId', 'operationId', 'nonce',
    'controlEpoch', 'policyEpoch', 'evidenceVersion', 'version', 'snapshot', 'approvalDigest',
    'sandboxProfileDigest', 'rawCaptureSha256', 'canonicalArgsSha256', 'executionId', 'recoveryId',
  ])('burns the permit on %s substitution even after rehashing fd0', async field => {
    const r = request('verify_stock', { sku: 'A', qty: 3 }, [{ sku: 'A', available: 4 }]);
    let child!: ChildProcess;
    let original = '';
    let forged = '';
    let output = 0;
    await expect(inspect(r, proc => {
      child = proc;
      proc.stdout!.on('data', chunk => { output += chunk.length; });
      interceptWrite(proc.stdin!, bytes => {
        original = sha256Hex(bytes);
        const [start, ticket, task] = decode(bytes);
        const p = task.payload;
        if (field === 'snapshot') p.snapshot.rows[0].available = 2;
        else if (field === 'args' || field === 'rawArgs') p[field].qty++;
        else if (typeof p[field] === 'number') p[field]++;
        else p[field] = (p[field][0] === 'f' ? 'a' : 'f') + p[field].slice(1);
        for (const frame of [start, ticket, task]) {
          if (Object.hasOwn(frame, field)) frame[field] = p[field];
        }
        if (field === 'toolName') start.allowedToolNames = [p.toolName];
        if (field === 'sandboxProfileDigest') start.sandbox.seatbeltProfileDigest = p[field];
        if (field === 'rawArgs') p.canonicalArgsSha256 = digest(p.rawArgs);
        p.snapshotDigest = digest(p.snapshot);
        start.inputDigest = digest(p);
        const replacement = encode([start, ticket, task]);
        forged = sha256Hex(replacement);
        return replacement;
      });
    })).rejects.toThrow();
    expect(forged).not.toBe(original);
    expect(child.exitCode).toBe(131); // digest mismatch before parse or computation
    expect(output).toBe(0);
    await expect(execute(r)).rejects.toThrow(/reused ticket/);
  });
});

describe.runIf(live)('I03 strict fd1', () => {
  const faults: Record<string, (bytes: Buffer) => Buffer> = {
    'empty output': () => Buffer.alloc(0),
    'truncated output': b => b.subarray(0, 24),
    'truncated finished': b => b.subarray(0, -2),
    'missing finished': b => encode(decode(b).slice(0, 1)),
    'missing final LF': b => b.subarray(0, -1),
    'duplicate key': b => Buffer.from('{"runId":"run_test",' + b.toString().slice(1)),
    'duplicate output': b => encode([decode(b)[0], ...decode(b)]),
    'duplicate finished': b => encode([...decode(b), decode(b)[1]]),
    'finished first': b => encode(decode(b).reverse()),
    'empty line': b => Buffer.concat([Buffer.from('\n'), b]),
    'trailing bytes': b => Buffer.concat([b, Buffer.from('x')]),
    'overlong without LF': () => Buffer.alloc(8193, 97),
    'invalid UTF8': b => Buffer.concat([Buffer.from([0xff]), b]),
    'late output after finished': b => encode([...decode(b), decode(b)[0]]),
    'noncanonical framing': b => Buffer.from(' ' + b),
  };
  it.each(Object.entries(faults))('rejects %s', async (_, corrupt) => {
    let seen = false;
    await expect(inspect(quote(), child => {
      interceptOutput(child, bytes => {
        seen = decode(bytes)[1].stopReason === 'completed';
        return corrupt(bytes);
      });
    })).rejects.toThrow();
    expect(seen).toBe(true);
  });

  it.each([
    ['envelopeType', 'task_payload'], ['runId', 'run_fake'], ['ipcVersion', '2.0.0'], ['extra', true],
    ['payload.nonce', 'wrong'], ['payload.callId', 'wrong'], ['payload.ticketId', 'wrong'],
    ['payload.inputDigest', '0'.repeat(64)], ['payload.snapshotDigest', '0'.repeat(64)],
    ['payload.sandboxProfileDigest', '0'.repeat(64)], ['payload.extra', 'ignored'],
    ['payload.result', { totalFen: 3897, executable: true }], ['payload.result', { totalFen: -1 }],
    ['finished.runId', 'run_fake'], ['finished.executionId', 'exec_fake'], ['finished.channel', 'control_fd'],
    ['finished.frameType', 'executor.run.start'], ['finished.outputDigest', null],
    ['finished.outputDigest', 'a'.repeat(64)], ['finished.stopReason', 'timeout'],
    ['finished.toolCallsExecuted', 0], ['finished.toolCallsExecuted', 2], ['finished.extra', false],
  ] as const)('rejects substitution %s (%#)', async (field, replacement) => {
    let seen = false;
    await expect(inspect(quote(), child => {
      interceptOutput(child, bytes => {
        const [out, finished] = decode(bytes);
        seen = true;
        const key = field.split('.').at(-1)!;
        if (field.startsWith('payload.')) {
          out.payload[key] = replacement;
          finished.outputDigest = digest(out.payload);
        } else if (field.startsWith('finished.')) finished[key] = replacement;
        else out[key] = replacement;
        return encode([out, finished]);
      });
    })).rejects.toThrow();
    expect(seen).toBe(true);
  });

  it.each(['nonzero exit', 'signal'] as const)('discards completed before %s', async reason => {
    let completed = false;
    let child!: ChildProcess;
    await expect(inspect(quote(), proc => {
      child = proc;
      interceptOutput(proc, bytes => {
        completed = decode(bytes)[1]?.stopReason === 'completed';
        if (reason === 'signal') proc.kill('SIGKILL');
        else (proc.stdio[3] as Writable).end();
        return bytes;
      });
    })).rejects.toThrow();
    expect(completed).toBe(true);
    if (reason === 'signal') expect(child.signalCode).toBe('SIGKILL');
    else expect(child.exitCode).toBe(129);
  });

  it('rejects control EOF separately from normal data EOF', async () => {
    const r = quote();
    r.options.onControlReady = h => h.closeControlPipe();
    await expect(inspect(r, () => {})).rejects.toThrow(/Control EOF/);
  });

  it('keeps fd3 open for the final ping when a heartbeat races stdout EOF', async () => {
    let heartbeat: Promise<void> | undefined;
    const result = await inspect(quote(), (child, handle) => {
      child.stdout!.once('data', () => { heartbeat = handle.sendHeartbeatPing(1); });
    });
    expect(heartbeat).toBeDefined();
    await heartbeat;
    expect(result).toMatchObject({ taskOutput: { totalFen: 3897 }, exitCode: 0, signal: null, tmpDirCleaned: true });
    expect(result.controlFramesReceived.map(frame => frame.frameType)).toEqual([
      'control.heartbeat_pong', 'control.heartbeat_pong',
    ]);
    expect(new Set(result.controlFramesReceived.map(frame => frame.sentAtNs)).size).toBe(2);
  });

  it('preserves the host revocation error when the child is already closing', async () => {
    await expect(inspect(quote(), (child, handle) => {
      child.stdout!.once('data', () => { void handle.revokeNow(2); });
    })).rejects.toThrow('Controlled tool revoked');
  });

  it('requires a fresh fd4 pong after the completed data stream', async () => {
    let completed = false;
    await expect(inspect(quote(), child => {
      interceptOutput(child, bytes => {
        completed = decode(bytes)[1].stopReason === 'completed';
        child.stdio[4]!.destroy();
        return bytes;
      });
    })).rejects.toThrow();
    expect(completed).toBe(true);
  });

  it('rechecks C01 after the final valid control frame', async () => {
    const r = quote();
    let pong = false;
    r.options.onControlFrame = frame => {
      pong = frame.frameType === 'control.heartbeat_pong';
      publishRevocationEpochAtomic(r.memory, partition);
    };
    await expect(execute(r)).rejects.toThrow(/revoked/i);
    expect(pong).toBe(true);
  });

  it('locks revocation after output even when the wire digest is valid', async () => {
    const r = quote();
    let completed = false;
    await expect(inspect(r, child => {
      interceptOutput(child, bytes => {
        completed = decode(bytes)[1].stopReason === 'completed';
        publishRevocationEpochAtomic(r.memory, partition);
        return bytes;
      });
    })).rejects.toThrow(/revoked/i);
    expect(completed).toBe(true);
  });
});

describe.runIf(live)('I04 closed capabilities', () => {
  it.each(['arbitrary', '/bin/echo', 'exec', 'toString', '__proto__'])('rejects op %s', async op => {
    await expect(execute(request(op, line))).rejects.toThrow();
  });

  it('rejects undeclared host closures and accessors without invoking them', async () => {
    const called = vi.fn(() => line);
    for (const field of ['op', 'args', 'kind', 'snapshot']) {
      const r = quote();
      Object.defineProperty(r.task, field, { get: called });
      await expect(execute(r)).rejects.toThrow();
    }
    const r = quote();
    Object.assign(r.task, { execute: called });
    await expect(execute(r)).rejects.toThrow();
    expect(called).not.toHaveBeenCalled();
  });

  it('rejects mutable or inherited row data and cycles', async () => {
    const read = vi.fn(() => 3);
    const row = { sku: 'A', get available() { return read(); } };
    const cyclic = { sku: 'A', available: 4 };
    Object.assign(cyclic, { self: cyclic });
    for (const input of [row, Object.create(row), cyclic, new Proxy(row, {})]) {
      await expect(execute(request('verify_stock', { sku: 'A', qty: 3 }, [input]))).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['tenantId', 'actorId', 'conversationId', 'targetResourceId', 'evidenceVersion'])(
    'rejects a snapshot bound to a different %s', async key => {
      const r = request('verify_opportunity', opportunity);
      Object.assign(r.task.snapshot, { [key]: key === 'evidenceVersion' ? 8 : 'other_id' });
      await expect(execute(r)).rejects.toThrow();
    },
  );

  it.each(['allowedToolNames', 'unknown kind', 'extra tool', 'exclusion', 'projection', 'raw hash', 'operationId', 'mode'])(
    'refuses %s without a child launch', async reason => {
      const r = quote();
      if (reason === 'allowedToolNames') r.options.allowedToolNames = [];
      if (reason === 'unknown kind') r.task.kind = 'custom';
      if (reason === 'extra tool') r.options.allowedToolNames!.push('lookup');
      if (reason === 'exclusion') r.tickets.markOperationExcluded(r.task.operationId, 'unknown');
      if (reason === 'projection') r.task.args = { ...line, quantity: 4 };
      if (reason === 'raw hash') r.task.canonicalArgsSha256 = '0'.repeat(64);
      if (reason === 'operationId') r.task.operationId += '_other';
      if (reason === 'mode') r.options.executionMode = 'byos_internal_self_use';
      const ready = vi.fn();
      r.options.onControlReady = ready;
      await expect(execute(r)).rejects.toThrow();
      expect(ready).not.toHaveBeenCalled();
    },
  );

  it('rejects through the sync and direct script entry points', () => {
    const { task, options } = quote();
    expect(() => runInOsSandboxSync({ runId: options.runId, payload: task })).toThrow(/async IPC/);
    expect(() => buildLinuxTaskExecutionScript({
      taskEnvelopeJson: JSON.stringify({ payload: task }),
    } as never)).toThrow(/Unsupported/);
  });

  it('rejects proxies and inherited or accessor kinds without invoking caller code', async () => {
    const r = quote();
    const getKind = vi.fn(() => 'controlled_tool');
    const descriptor = vi.fn(() => undefined);
    const proxy = new Proxy(r.options.task, { getOwnPropertyDescriptor: descriptor });
    for (const payload of [proxy, Object.create(r.task), Object.defineProperty({}, 'kind', { get: getKind })]) {
      expect(() => runInOsSandboxSync({ runId: r.options.runId, payload })).toThrow(/async IPC|Unsupported/);
      await expect(runInOsSandbox({ ...r.options, task: payload })).rejects.toThrow(/Unsupported/);
    }
    const profile = buildDarwinSandboxSpec({ exclusiveTmpDir: os.tmpdir() }).profile;
    r.options.task = proxy;
    expect(() => prepareControlledTool(r.options, profile, 5000)).toThrow(/proxy/i);
    expect(getKind).not.toHaveBeenCalled();
    expect(descriptor).not.toHaveBeenCalled();
  });

  it.each(['ERR_STREAM_DESTROYED', 'EPIPE'])('returns a legacy revocation result during heartbeat %s', async code => {
    const r = quote();
    delete r.options.authorization;
    r.options.task = { kind: 'sleep_until_revoked', maxWaitMs: 2000 };
    let writes: Promise<PromiseSettledResult<void>[]> | undefined;
    const result = await inspect(r, (child, handle) => {
      const control = child.stdio[3] as Writable;
      const revoke = handle.revokeNow(2);
      // Destroy fd3 with a buffered heartbeat. Also exercise an explicit EPIPE error event.
      control.cork();
      writes = Promise.allSettled([revoke, handle.sendHeartbeatPing(1)]);
      expect(control.writableLength).toBeGreaterThan(0);
      control.destroy(code === 'EPIPE' ? Object.assign(new Error('broken pipe'), { code }) : undefined);
    });
    expect(await writes).toEqual([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
    expect(result).toMatchObject({
      resultFrame: { stopReason: 'revoked_by_control_epoch', toolCallsExecuted: 0 },
      taskOutput: null, tmpDirCleaned: true,
    });
  });

  it.each(['echo', 'write_tmp_verify', 'escape_probe', 'sleep_until_revoked'] as const)(
    'retains legacy %s behavior', async kind => {
      const { options } = quote();
      delete options.authorization;
      if (kind === 'echo') options.task = { kind, message: 'probe' };
      if (kind === 'write_tmp_verify') options.task = { kind, fileName: 'probe', content: 'data' };
      if (kind === 'escape_probe') options.task = { kind, targets: {} };
      if (kind === 'sleep_until_revoked') {
        options.task = { kind, maxWaitMs: 2000 };
        options.onControlReady = h => { void h.revokeNow(2); };
      }
      const result = await runInOsSandbox(options);
      expect(result.tmpDirCleaned).toBe(true);
      expect(result.resultFrame.toolCallsExecuted).toBe(0);
      if (kind === 'echo') expect(result.taskOutput).toMatchObject({ echoed: 'probe' });
      if (kind === 'write_tmp_verify') expect(result.taskOutput).toMatchObject({ matches: true, bytes: 4 });
      if (kind === 'escape_probe') expect(result.taskOutput).toMatchObject({ exclusiveTmpDirWriteSucceeded: true });
      if (kind === 'sleep_until_revoked') expect(result.resultFrame.stopReason).toBe('revoked_by_control_epoch');
    },
  );
});

describe.runIf(live)('I05 backpressure', () => {
  it.each([1, 512, 'utf8', 'native'] as const)('finishes fd5 before fd0 with chunk size %s', async chunkSize => {
    const r = request('opportunity_evidence_read', opportunity, receipts(16, 64));
    let authorization = '';
    let data = Buffer.alloc(0);
    let finished = false;
    const started = performance.now();
    const result = await inspect(r, child => {
      const fd5 = child.stdio.at(5) as Writable;
      interceptWrite(fd5, bytes => {
        authorization = bytes.toString();
        return bytes;
      });
      const input = child.stdin!;
      const write = input.write.bind(input);
      interceptWrite(input, bytes => {
        finished = fd5.writableFinished;
        data = Buffer.from(bytes);
        if (chunkSize === 'native') return bytes;
        if (chunkSize === 'utf8') {
          const split = bytes.indexOf('回') + 1;
          write(bytes.subarray(0, split));
          return bytes.subarray(split);
        }
        let offset = 0;
        for (; offset + chunkSize < bytes.length; offset += chunkSize) {
          write(bytes.subarray(offset, offset + chunkSize));
        }
        return bytes.subarray(offset);
      });
    });
    expect(data.length).toBeGreaterThan(65536);
    expect(data.length).toBeLessThanOrEqual(131072);
    expect(data.indexOf('回')).toBeGreaterThan(0);
    expect(finished).toBe(true);
    expect(authorization).toBe(sha256Hex(data) + '\n');
    expect(authorization.length).toBe(65);
    expect(result.taskOutput).toEqual({ count: 16, truncated: false });
    expect(result.resultFrame).toMatchObject({ stopReason: 'completed', toolCallsExecuted: 1 });
    expect(result.exitCode).toBe(0);
    expect(performance.now() - started).toBeLessThan(r.options.timeoutMs!);
    if (chunkSize === 'native') console.info('I05 bytes', data.length, 'elapsed ms', Math.round(performance.now() - started));
  });

  it.each([0, 5])('rejects a bad tail on fd%i', async fd => {
    let sent = false;
    await expect(inspect(quote(), child => {
      interceptWrite(child.stdio.at(fd) as Writable, bytes => {
        sent = true;
        return Buffer.concat([bytes, Buffer.from('!')]);
      });
    })).rejects.toThrow();
    expect(sent).toBe(true);
  });
});

describe.runIf(live)('O05 Darwin privilege and control', () => {
  it('resolves a relative temp root for the policy, child environment and cleanup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relative-seatbelt-'));
    try {
      const r = quote();
      r.options.baseTmpDir = path.relative(process.cwd(), root);
      expect(path.isAbsolute(r.options.baseTmpDir)).toBe(false);
      const result = await inspect(r, () => {});
      expect(result.taskOutput).toEqual({ totalFen: 3897 });
      expect(path.dirname(result.exclusiveTmpDir)).toBe(root);
      expect(result.sandboxProfile.exclusiveTmpDir).toBe(result.exclusiveTmpDir);
      expect(result.tmpDirCleaned).toBe(true);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { first: tenantPartition, expectedTenantEpoch: 2, expectedOpportunityEpoch: 1 },
    { first: partition, expectedTenantEpoch: 1, expectedOpportunityEpoch: 2 },
  ])('accepts a fresh opportunity ticket after $first advanced', async ({
    first, expectedTenantEpoch, expectedOpportunityEpoch,
  }) => {
    const memory = createControlEpochMemory();
    publishRevocationEpochAtomic(memory, first);
    const r = request('verify_opportunity', opportunity, [], opportunity, {
      memory, expectedTenantEpoch, expectedOpportunityEpoch,
    });
    expect((await execute(r)).taskOutput).toEqual({ matched: true, evidenceVersion: 7 });
  });

  it.each([
    { first: tenantPartition, second: partition, expectedTenantEpoch: 2, expectedOpportunityEpoch: 1 },
    { first: partition, second: tenantPartition, expectedTenantEpoch: 1, expectedOpportunityEpoch: 2 },
  ])('rejects a later revoke of $second after $first advanced first', async ({
    first, second, expectedTenantEpoch, expectedOpportunityEpoch,
  }) => {
    const memory = createControlEpochMemory();
    expect(publishRevocationEpochAtomic(memory, first).bucketEpoch).toBe(1);
    const r = request('verify_opportunity', opportunity, [], opportunity, {
      memory, expectedTenantEpoch, expectedOpportunityEpoch,
    });
    expect(r.options.controlEpoch).toBe(2);
    expect(publishRevocationEpochAtomic(memory, second).bucketEpoch).toBe(1);
    const ready = vi.fn();
    r.options.onControlReady = ready;
    await expect(execute(r)).rejects.toMatchObject({
      code: 'REVOKED', partitionKey: second, expectedEpoch: 0, observedEpoch: 1,
    });
    expect(ready).not.toHaveBeenCalled();
    await expect(execute(r)).rejects.toThrow(/reused ticket/);
  });

  it.each([
    { tenantBucket: 0, inflated: 'tenant' },
    { tenantBucket: 1, inflated: 'opportunity' },
  ])('rejects an inflated $inflated epoch before spawn even when the maximum matches', async ({
    tenantBucket, inflated,
  }) => {
    const memory = createControlEpochMemory();
    if (tenantBucket === 1) expect(publishRevocationEpochAtomic(memory, tenantPartition).bucketEpoch).toBe(1);
    const authorize = () => request('verify_opportunity', opportunity, [], opportunity, {
      memory, expectedTenantEpoch: 2, expectedOpportunityEpoch: 2,
    });
    const r = authorize();
    expect(r.options.controlEpoch).toBe(2);
    const spawned = vi.fn();
    events.subscribe(spawned);
    try {
      await expect(execute(r)).rejects.toThrow(`Expected ${inflated} epoch exceeds the live partition bucket`);

      // Once the live epochs catch up, only a fresh ticket may run.
      if (tenantBucket === 0) expect(publishRevocationEpochAtomic(memory, tenantPartition).bucketEpoch).toBe(1);
      expect(publishRevocationEpochAtomic(memory, partition).bucketEpoch).toBe(1);
      await expect(execute(r)).rejects.toThrow(/reused ticket/);
    } finally {
      events.unsubscribe(spawned);
    }
    expect(spawned).not.toHaveBeenCalled();
    expect((await execute(authorize())).taskOutput).toEqual({ matched: true, evidenceVersion: 7 });
  });

  it.each([
    { expectedTenantEpoch: 0 }, { expectedTenantEpoch: 1.5 }, { expectedTenantEpoch: 2 },
    { expectedOpportunityEpoch: 0 }, { expectedOpportunityEpoch: 1.5 }, { expectedOpportunityEpoch: 2 },
    { expectedOpportunityEpoch: null }, { opportunityId: null },
  ])('rejects inconsistent authorization epochs before launch %#', async override => {
    const r = quote();
    Object.assign(r.options.authorization!, override);
    r.options.onControlReady = vi.fn();
    await expect(execute(r)).rejects.toThrow(/epoch/i);
    expect(r.options.onControlReady).not.toHaveBeenCalled();
  });

  it('loads the read-only fixed entry with the exact policy on disk', async () => {
    const r = quote();
    let policy = '';
    const result = await inspect(r, child => {
      const [binary, flag, file, node, entry] = child.spawnargs;
      expect([binary, flag, node]).toEqual(['/usr/bin/sandbox-exec', '-f', fs.realpathSync(process.execPath)]);
      expect(child.spawnargs).toHaveLength(5);
      expect(child.stdio).toHaveLength(6);
      expect(fs.statSync(entry!).mode & 0o222).toBe(0);
      expect(fs.readFileSync(entry!, 'utf8')).toBe(controlledToolSource);
      policy = fs.readFileSync(file!, 'utf8');
      expect(policy).toContain('(deny default)');
      expect(policy).toContain('(deny network*)');
      expect(policy).toContain('(deny process-fork)');
    });
    expect(result.sandboxProfile).toMatchObject({
      platform: 'darwin', mechanism: 'seatbelt_profile', seatbeltProfileDigest: sha256Hex(policy),
    });
    const plan = resolveLowPrivUserPlan();
    expect(result.lowPrivUserActive).toBe(plan.canDropPrivilege);
    expect(result.lowPrivUserStatus).toBe(plan.canDropPrivilege ? 'ACTIVE' : 'PENDING_SUDO');
    expect(result.childUid).toBe(plan.canDropPrivilege ? plan.targetUid : plan.hostUid);
  });

  it.each(['option', 'environment'])('requires privilege drop via %s', async source => {
    const r = quote();
    if (source === 'option') r.options.requireLowPrivUser = true;
    else vi.stubEnv('OPCORBIT_REQUIRE_SANDBOX_PRIV_DROP', '1');
    try {
      if (resolveLowPrivUserPlan().canDropPrivilege) {
        expect((await execute(r)).lowPrivUserStatus).toBe('ACTIVE');
      } else {
        await expect(execute(r)).rejects.toMatchObject({ code: 'SANDBOX_UNSUPPORTED' });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['no authority', 'no shared memory', 'Map', 'inactive', 'stale', 'exact', 'tenant', 'cancelled'])(
    'refuses %s before spawn', async reason => {
      const r = quote();
      const ready = vi.fn();
      r.options.onControlReady = ready;
      if (reason === 'no authority') delete r.options.authorization;
      if (reason === 'no shared memory') Object.assign(r.options.authorization!, { memory: {} });
      if (reason === 'Map') Object.assign(r.options.authorization!, { memory: new Map() });
      if (reason === 'inactive') setControlHealthSync(r.memory, CONTROL_HEALTH_FAULTED);
      if (reason === 'stale') writeHeartbeatSync(r.memory, Date.now() - 1000);
      if (reason === 'exact') publishRevocationEpochAtomic(r.memory, partition);
      if (reason === 'tenant') publishRevocationEpochAtomic(r.memory, scope.tenantId + ':*');
      if (reason === 'cancelled') r.options.abortSignal = AbortSignal.abort();
      await expect(execute(r)).rejects.toThrow();
      expect(ready).not.toHaveBeenCalled();
    },
  );

  it('rechecks after fd5 finish and emits no task bytes if the epoch changed', async () => {
    const r = quote();
    let finished = false;
    let data = 0;
    await expect(inspect(r, proc => {
      proc.stdio.at(5)!.once('finish', () => {
        finished = true;
        publishRevocationEpochAtomic(r.memory, partition);
      });
      interceptWrite(proc.stdin!, chunk => { data += chunk.length; return chunk; });
    })).rejects.toThrow(/revoked/i);
    expect(finished).toBe(true);
    expect(data).toBe(0);
  });

  it.each(['C01', 'abort', 'deadline'] as const)('kills and reaps an unresponsive worker on %s', async reason => {
    const r = quote();
    const controller = new AbortController();
    r.options.abortSignal = controller.signal;
    if (reason === 'deadline') r.options.timeoutMs = 200;
    let child!: ChildProcess;
    let revoked = 0;
    let exited = 0;
    await expect(inspect(r, proc => {
      child = proc;
      expect(proc.kill('SIGSTOP')).toBe(true);
      proc.once('exit', () => { exited = performance.now(); });
      interceptWrite(proc.stdio[3] as Writable, bytes => {
        if (JSON.parse(bytes.toString()).frameType === 'control.revoke_now') revoked = performance.now();
        return bytes;
      });
      proc.stdin!.once('finish', () => {
        if (reason === 'C01') publishRevocationEpochAtomic(r.memory, partition);
        if (reason === 'abort') controller.abort();
      });
    })).rejects.toThrow(reason === 'C01' ? /revoked/i : reason === 'abort' ? /abort/i : /timeout/i);
    expect(revoked).toBeGreaterThan(0);
    expect(child.signalCode).toBe('SIGKILL');
    expect(exited - revoked).toBeGreaterThanOrEqual(140);
    expect(exited - revoked).toBeLessThan(1000);
    if (reason === 'C01') console.info('O05 SIGKILL exit ms', Math.round(exited - revoked));
  });
});

const inputKeys = [
  'approvalDigest args callId canonicalArgsSha256 controlEpoch destination evidenceVersion executionId',
  'executionMode index kind nonce op operationId policyEpoch purpose rawArgs rawCaptureSha256 recoveryId',
  'runId sandboxProfileDigest snapshot snapshotDigest step targetResourceId tenantId ticketId toolName version',
].join(' ');
const outputKeys = [
  'approvalDigest callId canonicalArgsSha256 controlEpoch destination evidenceVersion executionId',
  'executionMode index inputDigest nonce operationId policyEpoch purpose rawCaptureSha256 recoveryId',
  'result runId sandboxProfileDigest snapshotDigest step targetResourceId tenantId ticketId toolName uid version',
].join(' ');

describe('I06 codec', () => {
  it.runIf(live)('preserves supplementary Unicode characters but rejects isolated surrogates', async () => {
    const raw = { id: '𠮷' };
    const projected = { ...raw, limit: 10 };
    const valid = request('lookup', raw, [{ ...raw, value: '𠮷野' }], projected);
    expect((await execute(valid)).taskOutput).toEqual({ values: ['𠮷野'], truncated: false });
    for (const value of ['\uD800', '\uDFFF', 'a\0b']) {
      const bad = request('lookup', raw, [{ ...raw, value }], projected);
      const ready = vi.fn();
      bad.options.onControlReady = ready;
      await expect(execute(bad)).rejects.toThrow();
      expect(ready).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
    ['a'.repeat(55), '9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318'],
    ['a'.repeat(56), 'b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a'],
    ['a'.repeat(63), '7d3e74a05d7db15bce4ad9ec0658ea98e3f06eeecf16b4c6fff2da457ddc2f34'],
    ['a'.repeat(64), 'ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb'],
    ['a'.repeat(65), '635361c48bb9eab14198e76ea8ab7f1a41685d6ad62aa9146d301d4f17eb0ae0'],
  ])('matches SHA-256 vector %# and random chunk boundaries', (source, expected) => {
    expect(sha256Hex(source!)).toBe(expected);
    const incremental = createHash('sha256');
    for (let offset = 0; offset < source!.length;) {
      const next = offset + randomInt(1, 17);
      incremental.update(source!.slice(offset, next));
      offset = next;
    }
    expect(incremental.digest('hex')).toBe(expected);
  });

  it.runIf(live)('pins all frame keys, three LFs, canonical arguments, binding and output digests', async () => {
    let outbound = Buffer.alloc(0);
    let inbound = Buffer.alloc(0);
    let authorization = '';
    const result = await inspect(quote(), child => {
      interceptWrite(child.stdio.at(5) as Writable, bytes => {
        authorization = bytes.toString();
        return bytes;
      });
      interceptWrite(child.stdin!, bytes => {
        outbound = Buffer.from(bytes);
        return bytes;
      });
      child.stdout!.on('data', chunk => { inbound = Buffer.concat([inbound, chunk]); });
    });
    expect(authorization).toBe(sha256Hex(outbound) + '\n');
    const [start, invoke, task] = decode(outbound);
    const [out, finished] = decode(inbound);
    expect(outbound).toEqual(encode([start, invoke, task]));
    expect(inbound).toEqual(encode([out, finished]));
    expect(Object.keys(start).join(' ')).toBe(
      'allowedToolNames channel controlEpoch creditBudget executionId executionMode frameType inputDigest ' +
      'ipcVersion maxRetries maxSteps policyEpoch recoveryId runId sandbox tenantId timeoutMs toolCallConcurrency',
    );
    expect(Object.keys(invoke).join(' ')).toBe('atomicsEpochCheckedAtEgress callId channel frameType ipcVersion runId ticketId');
    expect(invoke.atomicsEpochCheckedAtEgress).toBe(true);
    expect(Object.keys(task).join(' ')).toBe('envelopeType ipcVersion payload runId');
    expect(Object.keys(task.payload).join(' ')).toBe(inputKeys);
    expect(Object.keys(out.payload).join(' ')).toBe(outputKeys);
    expect(canonicalizeJson(task.payload.rawArgs)).toBe('{"quantity":3,"unitFen":1299}');
    expect(task.payload.canonicalArgsSha256).toBe('4a4c7f2ca1e81ede91e36b7b087cc4acb7b7e8feb239a7c19bdc02aefb223f96');
    expect(task.payload.snapshotDigest).toBe(digest(task.payload.snapshot));
    expect(start.inputDigest).toBe(digest(task.payload));
    expect(out.payload.inputDigest).toBe(start.inputDigest);
    expect(out.payload.nonce).toBe(task.payload.nonce);
    expect(finished.outputDigest).toBe(digest(out.payload));
    expect(result.resultFrame).toEqual(finished);
    // Normalize only per-launch values before hashing the golden fixture.
    start.sandbox.exclusiveTmpDir = 'fixture-dir';
    start.sandbox.lowPrivOsUser = 'fixture-user';
    start.sandbox.seatbeltProfileDigest = task.payload.sandboxProfileDigest = out.payload.sandboxProfileDigest = 'a'.repeat(64);
    task.payload.nonce = out.payload.nonce = '00000000-0000-4000-8000-000000000000';
    start.inputDigest = out.payload.inputDigest = digest(task.payload);
    out.payload.uid = 1001;
    expect(sha256Hex(encode([start, invoke, task]))).toBe('5fac0ad5d263eff7d8ce745205d226955564a8b39b21e23db944acff16af750b');
    expect(digest(out.payload)).toBe('15b16e15c425a809b58715279f868145a369a5635c0bce453f8a3febc78bc0e8');
  });

  it.each([
    ['{"quantity":3,"quantity":4,"unitFen":1299}', /duplicate_keys.*Duplicate JSON key/],
    ['{"quantity":3,"\\u0071uantity":4,"unitFen":1299}', /duplicate_keys.*Duplicate JSON key/],
    ['{"quantity":3,"unitFen":"\\u0000"}', /Invalid Unicode or NUL/],
    ['{"quantity":3,"unitFen":"\\q"}', /truncated_payload.*Invalid escape character/],
    ['{"quantity":3,"unitFen":9007199254740992}', /Unsafe integer/],
    ['{"quantity":3,"unitFen":1299}x', /truncated_payload.*Unexpected trailing characters/],
    ['{"quantity":3,"unitFen":1299,"__proto__":{}}', /arg_swap.*Forbidden prototype-pollution key/],
  ] as const)('rejects malformed original arguments %# before egress', (raw, expected) => {
    const r = quote();
    r.task.rawArgs = raw;
    const profile = buildDarwinSandboxSpec({ exclusiveTmpDir: os.tmpdir() }).profile;
    expect(() => prepareControlledTool(r.options, profile, 5000)).toThrow(expected);
  });
});

describe.runIf(live)('I06 malformed wire with a matching independent digest', () => {
  // Drive the same fixed program inside a real policy. Only these negative wire fixtures
  // authorize invalid bytes so they reach parsing independently of the fd5 test.
  async function runWithMatchingDigest(mutate: (bytes: Buffer) => Buffer) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-wire-'));
    const tmp = path.join(root, 'exclusive');
    const program = path.join(root, 'worker.mjs');
    const profile = path.join(root, 'policy.sb');
    let child: ChildProcess | undefined;
    try {
      fs.mkdirSync(tmp);
      fs.writeFileSync(program, controlledToolSource, { mode: 0o444 });
      const spec = buildDarwinSandboxSpec({ exclusiveTmpDir: tmp, readableEntryPaths: [program] });
      fs.writeFileSync(profile, spec.seatbeltProfileText, { mode: 0o400 });
      const r = quote();
      const auth = new PassThrough();
      const fd0 = new PassThrough();
      const tool = prepareControlledTool(r.options, spec.profile, 5000);
      await tool.send(auth, fd0, r.checkPartitions);
      const original = fd0.read() as Buffer;
      expect(auth.read().toString()).toBe(sha256Hex(original) + '\n');
      const bad = mutate(original);
      expect(bad.equals(original)).toBe(false);
      child = spawn(spec.sandboxExecPath, ['-f', profile, spec.nodeRealPath, program], {
        cwd: tmp, env: { NODE_ENV: 'test', OPCORBIT_RUN_TMPDIR: tmp }, timeout: 3000, killSignal: 'SIGKILL',
        stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      });
      const exited = once(child, 'close');
      const chunks: Buffer[] = [];
      const control = child.stdio[3] as Writable;
      child.stdout!.on('data', chunk => chunks.push(chunk));
      child.stdout!.once('end', () => control.end());
      const fd5 = child.stdio.at(5) as Writable;
      await new Promise<void>(resolve => fd5.end(sha256Hex(bad) + '\n', resolve));
      child.stdin!.end(bad);
      return { exit: await exited, output: Buffer.concat(chunks), tool };
    } finally {
      if (child && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('rejects a substituted quantity at the host even when fd5 matches the modified fd0', async () => {
    const { output, tool } = await runWithMatchingDigest(bytes => {
      const [start, ticket, task] = decode(bytes);
      task.payload.rawArgs.quantity = task.payload.args.quantity = 4;
      task.payload.canonicalArgsSha256 = digest(task.payload.rawArgs);
      start.inputDigest = digest(task.payload);
      return encode([start, ticket, task]);
    });
    const [reply, finished] = decode(output);
    expect(reply.payload.result).toEqual({ totalFen: 5196 });
    expect(finished).toMatchObject({ stopReason: 'completed', outputDigest: digest(reply.payload) });
    await expect(tool.read(Readable.from([output]))).rejects.toThrow('Receipt digest mismatch');
  });

  const edits: Record<string, (b: Buffer) => Buffer> = {
    'escaped duplicate': b => Buffer.from(b.toString().replace('"creditBudget":1', '"creditBudget":1,"\\u0063reditBudget":1')),
    'embedded NUL': b => Buffer.from(b.toString().replace('run_test', 'run\\u0000test')),
    'invalid UTF-8': b => Buffer.concat([Buffer.from([0xc0, 0xaf]), b]),
    'unpaired surrogate': b => Buffer.from(b.toString().replace('run_test', 'run\\ud800test')),
    'illegal escape': b => Buffer.from(b.toString().replace('run_test', 'run\\xtest')),
    'unsafe integer': b => Buffer.from(b.toString().replace('"policyEpoch":2', '"policyEpoch":9007199254740992')),
    'reordered keys': b => Buffer.from(b.toString().replace('"quantity":3,"unitFen":1299', '"unitFen":1299,"quantity":3')),
    'trailing byte': b => Buffer.concat([b, Buffer.from('!')]),
    'blank line': b => Buffer.concat([Buffer.from('\n'), b]),
    'wrong order': b => encode(decode(b).reverse()),
    'truncated': b => b.subarray(0, -1),
    'wrong channel': b => Buffer.from(b.toString().replace('data_fd', 'control_fd')),
    'wrong profile': b => Buffer.from(b.toString().replace('"denyLoopback":true', '"denyLoopback":false')),
    'invalid UUID nonce': b => {
      const [start, ticket, task] = decode(b);
      task.payload.nonce = '0'.repeat(36);
      start.inputDigest = digest(task.payload);
      return encode([start, ticket, task]);
    },
    'unknown payload member': b => {
      const [start, ticket, envelope] = decode(b);
      envelope.payload.arbitrary = 1;
      start.inputDigest = digest(envelope.payload);
      return encode([start, ticket, envelope]);
    },
  };
  it.each(Object.entries(edits))('rejects %s at parse or binding', async (_, edit) => {
    const { exit, output } = await runWithMatchingDigest(edit);
    expect(exit).toEqual([1, null]);
    expect(output).toHaveLength(0);
  });

  it.each(['x', 'x'.repeat(65), 123])('rejects invalid lowPrivOsUser %# before compute', async value => {
    const { exit, output } = await runWithMatchingDigest(bytes => {
      const [start, ticket, task] = decode(bytes);
      start.sandbox.lowPrivOsUser = value;
      return encode([start, ticket, task]);
    });
    expect(exit).toEqual([1, null]);
    expect(output).toHaveLength(0);
  });

  it.each([16, 17])('enforces full-frame depth %i', async depth => {
    let extra: unknown = 'leaf';
    for (let d = 3; d < depth; d++) extra = [extra];
    const r = request('lookup', { id: 'a', extra }, [], { id: 'a', limit: 10 });
    if (depth === 16) expect((await execute(r)).taskOutput).toEqual({ missing: true });
    else await expect(execute(r)).rejects.toThrow();
  });
});
