import assert from 'node:assert/strict';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { types } from 'node:util';
import { z } from 'zod';
import {
  EXECUTOR_IPC_VERSION as ipcVersion, ExecutorRunResultFrameSchema, ExecutorToolTicketCallFrameSchema,
  ExecutorRunRequestFrameSchema, type OsSandboxProfile,
} from '@contracts/executor-ipc';
import { ActorIdSchema, Sha256HexSchema, TenantIdSchema } from '@contracts/identity';
import { OpportunityIdSchema } from '@contracts/opportunity';
import {
  assertNoNestedToolSwap, canonicalizeJson as canonical, parseStrictJson, sha256Hex, verifyCanonicalArgsMatch,
} from '@/ai/provider-api/raw-validator';
import { encodeNdjsonFrame, MAX_IPC_FRAME_BYTES } from './ipc-host';
import type { RunInOsSandboxOptions } from './sandbox-runner';

const id = z.string().min(1).max(128);
const quantity = z.int().min(1).max(100_000);
const fen = z.int().min(0).max(1_000_000_000);
const opportunity = z.strictObject({ opportunityId: OpportunityIdSchema });
const scope = {
  tenantId: TenantIdSchema, actorId: ActorIdSchema, conversationId: id,
  targetResourceId: id, evidenceVersion: z.int().positive(),
};
const evidence = z.strictObject({
  receiptId: id, evidenceVersion: z.int().positive(), outputDigests: z.array(Sha256HexSchema).min(1).max(64).readonly(),
});
function operation<N extends string, A extends z.ZodType, R extends z.ZodType>(name: N, args: A, row: R) {
  return z.strictObject({
    kind: z.literal('controlled_tool'), op: z.literal(name), args: args.readonly(), rawArgs: z.string().max(8192),
    canonicalArgsSha256: Sha256HexSchema, ticketId: id, callId: id, operationId: id,
    step: z.int().min(0).max(15), index: z.int().min(0).max(63),
    snapshot: z.strictObject({ ...scope, rows: z.array(row.readonly()).readonly(), truncated: z.boolean() }).readonly(),
  });
}
const tools = z.discriminatedUnion('op', [
  operation('quote_line_total', z.strictObject({ unitFen: fen, quantity }), z.never()),
  operation('verify_opportunity', opportunity, z.never()),
  operation('opportunity_evidence_read', opportunity, evidence),
  operation('fetch_quote', z.strictObject({ sku: id }), z.strictObject({ sku: id, unitFen: fen })),
  operation('verify_stock', z.strictObject({ sku: id, qty: quantity }), z.strictObject({ sku: id, available: z.int().nonnegative() })),
  operation('lookup', z.strictObject({ id, limit: z.int().min(1).max(32) }), z.strictObject({ id, value: id })),
]);
export type ControlledToolTask = Readonly<z.infer<typeof tools>>;
const missing = z.strictObject({ missing: z.literal(true) });
const results = {
  quote_line_total: z.strictObject({ totalFen: z.int().min(0).max(100_000_000_000_000) }),
  verify_opportunity: z.strictObject({ matched: z.literal(true), evidenceVersion: z.int().positive() }),
  opportunity_evidence_read: z.strictObject({ count: z.int().min(0).max(32), truncated: z.boolean() }),
  fetch_quote: z.union([missing, z.strictObject({ unitFen: fen })]),
  verify_stock: z.union([missing, z.strictObject({ inStock: z.boolean() })]),
  lookup: z.union([missing, z.strictObject({ values: z.array(id).min(1).max(32), truncated: z.boolean() })]),
};

// Inspect data descriptors before parsing or serializing any caller-owned property.
function plain(value: unknown, depth = 0): void {
  assert(depth <= 16, 'Maximum tool data depth exceeded');
  if (typeof value === 'number') assert(Number.isSafeInteger(value), 'Unsafe integer in tool data');
  if (typeof value === 'string') assert(!/[\0\uD800-\uDFFF]/u.test(value), 'Invalid Unicode or NUL in tool data');
  if (!value || typeof value !== 'object') return;
  assert(!types.isProxy(value) && [Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(value)));
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value)) assert(keys.length === value.length + 1 && keys.at(-1) === 'length');
  for (const [i, key] of keys.entries()) {
    if (Array.isArray(value) && key === 'length') continue;
    if (Array.isArray(value)) assert(key === String(i));
    const d = Object.getOwnPropertyDescriptor(value, key)!;
    assert(typeof key === 'string' && d.enumerable && 'value' in d);
    plain(d.value, depth + 1);
  }
}

const digest = (v: unknown) => sha256Hex(canonical(v));
const line = (v: unknown) => encodeNdjsonFrame(v, canonical);

// Linux and Darwin share one dispatch permit per consumed ticket, including failed attempts.
const dispatched = new WeakSet<object>();
export function claimControlledTicket(options: RunInOsSandboxOptions) {
  const task = options.task;
  assert(!types.isProxy(task), 'Proxy tasks are not allowed');
  const ticketId = Object.getOwnPropertyDescriptor(task, 'ticketId')?.value;
  const ticket = options.authorization?.tickets.getTicket(ticketId);
  assert(ticket && ticket.status === 'consumed' && !dispatched.has(ticket), 'Missing or reused ticket');
  dispatched.add(ticket);
  return ticket;
}

export function prepareControlledTool(options: RunInOsSandboxOptions, sandbox: OsSandboxProfile, timeoutMs: number) {
  const ticket = claimControlledTicket(options);
  const auth = options.authorization!;
  const { tickets } = auth;
  const taskInput = options.task;
  plain(taskInput);
  const task = Object.freeze(tools.parse(taskInput));
  const { op, args, snapshot, step, index, ticketId, callId, operationId, canonicalArgsSha256 } = task;
  const { tenantId, runId, executionId, recoveryId, executionMode, policyEpoch, controlEpoch } = options;
  const { actorId, conversationId, targetResourceId, evidenceVersion, opportunityId } = auth;
  const { rawCapture, toolName, purpose, destination, approvalRef } = ticket;
  const shared = { tenantId, runId, policyEpoch, controlEpoch, operationId, callId, targetResourceId, evidenceVersion };
  assert.deepEqual(z.object(scope).parse(snapshot), { tenantId, actorId, conversationId, targetResourceId, evidenceVersion });
  assert(Object.entries(shared).every(([k, v]) => ticket[k as keyof typeof shared] === v));
  assert(toolName === op && options.allowedToolNames?.length === 1 && options.allowedToolNames[0] === op);
  assert(rawCapture.capturePoint === (executionMode === 'byok' ? 'byok_sse_raw_bytes' : 'n1x_vllm_raw_response'));
  assert(executionMode !== 'byos_internal_self_use' && sandbox.platform === 'darwin');
  assert(opportunityId === null || OpportunityIdSchema.parse(opportunityId) === targetResourceId);
  if (op !== 'opportunity_evidence_read') assert(snapshot.rows.length <= 32);
  else assert(snapshot.rows.every(row => row.evidenceVersion <= evidenceVersion));
  if ('opportunityId' in args) assert(args.opportunityId === opportunityId && opportunityId === targetResourceId);
  const rawArgs = parseStrictJson(task.rawArgs);
  plain(rawArgs);
  assertNoNestedToolSwap({ toolName, args: rawArgs });
  assert(verifyCanonicalArgsMatch(rawCapture.canonicalArgsSha256, rawArgs) === canonicalArgsSha256);
  const projection = op === 'lookup' ? z.object({ id, limit: z.int().default(10) }).parse(rawArgs) : rawArgs;
  assert(canonical(projection) === canonical(args));
  const binding = {
    ...shared, executionId, recoveryId, executionMode, step, index, ticketId, toolName, purpose, destination,
    approvalDigest: sha256Hex(approvalRef), rawCaptureSha256: rawCapture.rawPayloadSha256, canonicalArgsSha256,
    sandboxProfileDigest: sandbox.seatbeltProfileDigest, nonce: randomUUID(), version: 1,
  };
  const rows = snapshot.rows.slice(0, 32);
  const envelope = { ipcVersion, runId };
  function encodePayload() {
    const input = { ...snapshot, rows, truncated: snapshot.truncated || rows.length < snapshot.rows.length };
    const receipt = { ...binding, snapshotDigest: digest(input) };
    const payload = { ...receipt, kind: task.kind, op, rawArgs, args, snapshot: input };
    return { receipt, inputDigest: digest(payload), frame: line({ ...envelope, envelopeType: 'task_payload', payload }) };
  }
  let request = encodePayload();
  while (Buffer.byteLength(request.frame) > 96 * 1024) {
    assert(rows.pop());
    request = encodePayload();
  }
  const { inputDigest, receipt, frame } = request;
  const start = ExecutorRunRequestFrameSchema.parse({
    ...options, ipcVersion, frameType: 'executor.run.start', channel: 'data_fd', creditBudget: 1,
    maxSteps: 1, maxRetries: 0, toolCallConcurrency: 1, timeoutMs, sandbox, inputDigest,
  });
  const check = () => {
    assert(tickets.getTicket(ticketId) === ticket && !tickets.isOperationExcluded(operationId));
    assert(Date.now() < Date.parse(ticket.expiresAt), 'Expired ticket');
  };
  return {
    async send(fd5: Writable, fd0: Writable, guard: () => void) {
      guard();
      const invoke = ExecutorToolTicketCallFrameSchema.parse({
        ...envelope, channel: 'data_fd', frameType: 'executor.tool.invoke_ticket', callId, ticketId,
        atomicsEpochCheckedAtEgress: true,
      });
      const bytes = Buffer.from(line(start) + line(invoke) + frame);
      assert(bytes.length <= Math.min(MAX_IPC_FRAME_BYTES, 128 * 1024));
      // pipeline waits for each writable to finish and honors drain on the data socket.
      await pipeline([sha256Hex(bytes) + '\n'], fd5);
      guard();
      await pipeline([bytes], fd0);
    },
    check,
    async read(stream: Readable) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        assert(size <= 8192);
        chunks.push(chunk);
      }
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
      const lines = text.split('\n');
      assert(lines.length === 3 && lines[2] === '');
      const [first, last] = lines;
      const schema = z.object({ uid: z.int().nonnegative(), result: results[op] });
      const { payload } = z.object({ payload: schema }).parse(parseStrictJson(first!));
      if ('matched' in payload.result) assert(payload.result.evidenceVersion === evidenceVersion);
      const output = { ...receipt, inputDigest, ...payload };
      const resultFrame = ExecutorRunResultFrameSchema.strict().parse(parseStrictJson(last!));
      assert(resultFrame.executionId === executionId && resultFrame.runId === runId);
      assert(resultFrame.stopReason === 'completed');
      assert(resultFrame.toolCallsExecuted === 1 && resultFrame.outputDigest);
      assert(
        timingSafeEqual(Buffer.from(resultFrame.outputDigest), Buffer.from(digest(output))),
        'Receipt digest mismatch',
      );
      assert(text === line({ ...envelope, envelopeType: 'task_output', payload: output }) + line(resultFrame));
      return { resultFrame, taskOutput: payload.result, uid: payload.uid };
    },
  };
}

// Fixed read-only entry. Canonical re-encoding rejects duplicate keys, alternate spellings and partial frames.
export const controlledToolSource = String.raw`import assert from 'node:assert/strict';
import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';

let done = false;
let postDonePongSent = false;
const control = createInterface({ input: new Socket({fd: 3}) });
control.on('close', () => process.exit(done && postDonePongSent ? 0 : 129));
control.on('line', line => {
  const ping = JSON.parse(line);
  if (ping.frameType !== 'control.heartbeat_ping') process.exit(130);
  writeFileSync(4, JSON.stringify({...ping, frameType:'control.heartbeat_pong'}) + '\n');
  // Ordinary heartbeats may precede the host's final ping after stdout EOF.
  if (done) postDonePongSent = true;
});
async function receive(stream, limit, hash) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    assert(size <= limit);
    hash?.update(chunk);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function canonical(v, depth = 0) {
  assert(depth <= 16);
  if (Array.isArray(v)) return '[' + v.map(x => canonical(x, depth+1)).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => {
    assert(!['constructor','prototype','__proto__'].includes(k));
    return canonical(k) + ':' + canonical(v[k], depth+1);
  }).join(',') + '}';
  if (typeof v === 'string') assert(!/[\0\uD800-\uDFFF]/u.test(v));
  if (typeof v === 'number') assert(Number.isSafeInteger(v));
  return JSON.stringify(v);
}
const digest = v => createHash('sha256').update(canonical(v)).digest('hex');
function keys(obj, names) {
  assert.deepEqual(Object.keys(obj), names.split(' ').sort());
}
const hex = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const id = v => typeof v === 'string' && v.length > 0 && v.length <= 128;
const integer = (v, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max;
const authorization = await receive(new Socket({fd: 5}), 65);
assert(authorization.length === 65 && /^[0-9a-f]{64}\n$/.test(authorization.toString()));
const hash = createHash('sha256');
const bytes = await receive(process.stdin, 131072, hash);
if (!timingSafeEqual(authorization, Buffer.from(hash.digest('hex') + '\n'))) process.exit(131);
const text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes);
const lines = text.split('\n');
assert(lines.length === 4 && !lines.pop() && Buffer.byteLength(lines[2]) < 98304);
const [start, invoke, task] = lines.map(line => {
  const value = JSON.parse(line);
  assert(canonical(value) === line);
  return value;
});
const {kind, op, rawArgs, args, snapshot, ...binding} = task.payload;
keys(binding, 'approvalDigest callId canonicalArgsSha256 controlEpoch evidenceVersion executionId executionMode ' +
  'destination index nonce operationId policyEpoch purpose rawCaptureSha256 recoveryId runId sandboxProfileDigest ' +
  'snapshotDigest step targetResourceId tenantId ticketId toolName version');
const {runId, executionId, ticketId, callId, toolName, targetResourceId, evidenceVersion} = binding;
const envelope = {ipcVersion:'1.0.0', runId};
const data = {...envelope, channel:'data_fd'};
assert.deepEqual(task, {...envelope, envelopeType:'task_payload', payload:task.payload});
assert.deepEqual(invoke, {...data, frameType:'executor.tool.invoke_ticket', ticketId, callId, atomicsEpochCheckedAtEgress:true});
const {recoveryId, tenantId, policyEpoch, controlEpoch, executionMode} = binding;
assert([runId, executionId, recoveryId, ticketId, callId, binding.operationId, tenantId, targetResourceId].every(id));
assert([binding.approvalDigest, binding.rawCaptureSha256, binding.sandboxProfileDigest].every(hex));
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
assert(typeof binding.nonce === 'string' && uuidV4.test(binding.nonce));
assert(['byok','n1x_vllm'].includes(executionMode));
assert(integer(binding.step,0,15) && integer(binding.index,0,63) && integer(evidenceVersion,1));
assert(integer(controlEpoch,1) && integer(policyEpoch,0));
const {sandbox, timeoutMs, creditBudget, inputDigest} = start;
assert.deepEqual(start, {...data, frameType:'executor.run.start', executionId, recoveryId, tenantId,
  policyEpoch, controlEpoch, executionMode, sandbox, timeoutMs, creditBudget, inputDigest,
  maxSteps:1, maxRetries:0, toolCallConcurrency:1, allowedToolNames:[op]});
assert(kind === 'controlled_tool' && binding.version === 1 && toolName === op && inputDigest === digest(task.payload));
assert(creditBudget === 1 && integer(timeoutMs,1,180000));
assert(typeof sandbox.lowPrivOsUser === 'string' && integer(sandbox.lowPrivOsUser.length,2,64));
assert.deepEqual(sandbox, {
  platform:'darwin', mechanism:'seatbelt_profile', seatbeltProfileDigest:binding.sandboxProfileDigest,
  exclusiveTmpDir:process.env.OPCORBIT_RUN_TMPDIR, lowPrivOsUser:sandbox.lowPrivOsUser,
  denyAllNetwork:true, denyLoopback:true, denyUnixSockets:true, denyForkExecPostInit:true,
  ipcTransport:'inherited_anonymous_socketpair', pipeEofSelfExit:true, pgAuthMode:'scram-sha-256',
  executorExcludedFromPgHba:true, hostSensitiveFileReadProbeBlocked:true, prewarmProvenNeverDispatched:false,
});
keys(snapshot, 'tenantId actorId conversationId targetResourceId evidenceVersion rows truncated');
assert(snapshot.targetResourceId === targetResourceId && snapshot.evidenceVersion === evidenceVersion);
assert(snapshot.tenantId === tenantId && binding.snapshotDigest === digest(snapshot));
assert(binding.canonicalArgsSha256 === digest(rawArgs));
assert.deepEqual(args, op === 'lookup' ? {id:rawArgs.id, limit:'limit' in rawArgs ? rawArgs.limit : 10} : rawArgs);
const {rows, truncated} = snapshot;
assert(Array.isArray(rows) && rows.length <= 32 && typeof truncated === 'boolean');
function compute() {
  if (op === 'quote_line_total') {
    keys(args, 'quantity unitFen');
    assert(!rows.length && integer(args.unitFen,0,1e9) && integer(args.quantity,1,1e5));
    const totalFen = args.unitFen * args.quantity;
    assert(Number.isSafeInteger(totalFen));
    return {totalFen};
  }
  if (op === 'verify_opportunity' || op === 'opportunity_evidence_read') {
    keys(args, 'opportunityId');
    assert(args.opportunityId === targetResourceId && /^[a-z0-9][a-z0-9_-]{2,63}$/.test(targetResourceId));
    if (op === 'verify_opportunity') {
      assert(!rows.length);
      return {matched:true, evidenceVersion};
    }
    for (const row of rows) {
      keys(row, 'evidenceVersion outputDigests receiptId');
      assert(id(row.receiptId) && integer(row.evidenceVersion,1,evidenceVersion));
      assert(integer(row.outputDigests.length,1,64) && row.outputDigests.every(hex));
    }
    return {count:new Set(rows.map(row => row.receiptId)).size, truncated};
  }
  if (op === 'lookup') {
    assert(id(args.id) && integer(args.limit,1,32));
    for (const row of rows) {
      keys(row, 'id value');
      assert(id(row.id) && id(row.value));
    }
    const matches = rows.filter(row => row.id === args.id);
    const values = matches.slice(0,args.limit).map(row => row.value);
    return values.length ? {values, truncated:truncated || values.length < matches.length} : {missing:true};
  }
  assert(op === 'fetch_quote' || op === 'verify_stock');
  const price = op === 'fetch_quote';
  keys(args, price ? 'sku' : 'sku qty');
  assert(id(args.sku) && (price || integer(args.qty,1,1e5)));
  for (const row of rows) {
    keys(row, price ? 'sku unitFen' : 'sku available');
    assert(id(row.sku) && (price ? integer(row.unitFen,0,1e9) : integer(row.available,0)));
  }
  const row = rows.find(row => row.sku === args.sku);
  if (!row) return {missing:true};
  return price ? {unitFen:row.unitFen} : {inStock:row.available >= args.qty};
}
const payload = {...binding, inputDigest, uid:process.getuid(), result:compute()};
function reply() {
  const finished = {...data, executionId, frameType:'executor.run.finished', stopReason:'completed',
    outputDigest:digest(payload), toolCallsExecuted:1, finishedAt:new Date().toISOString()};
  return canonical({...envelope, envelopeType:'task_output', payload}) + '\n' + canonical(finished) + '\n';
}
let output = reply();
while (Buffer.byteLength(output) > 8192) {
  assert(payload.result.values?.length > 1);
  payload.result.values.pop();
  payload.result.truncated = true;
  output = reply();
}
writeFileSync(1, output);
closeSync(1);
done = true;
`;
