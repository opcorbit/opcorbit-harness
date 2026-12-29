#!/usr/bin/env node

import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { Pool } from 'pg';
import { computeParamsHash } from '../../../src/commands/executor';
import { RemoteRunnerCoordinator } from '../../plane1-remote-and-push/src/runner/coordinator.js';
import { Ip01DetachSessionManager, SqliteIp01DetachStore } from '../src/ip01-detach-session.ts';
import { loadIp01PendingDispatches } from '../src/ip01-formal-dispatch.ts';
import { readIp01Config } from '../src/ip01-isolation.ts';

const { IP01_RUNNER_URL, IP01_RUNNER_NODE_ID, IP01_RUNNER_SECRET, IP01_STOP_CONTROL_URL, IP01_STOP_CONTROL_TOKEN,
  IP01_PROJECT_ID, IP01_TENANT_ID, IP01_OWNER_ACTOR_ID } = process.env;
if (!IP01_RUNNER_URL || !IP01_RUNNER_NODE_ID || !IP01_RUNNER_SECRET || !IP01_STOP_CONTROL_URL ||
    !IP01_STOP_CONTROL_TOKEN || !IP01_PROJECT_ID || !IP01_TENANT_ID || !IP01_OWNER_ACTOR_ID) {
  throw new Error('Independent IP01 control configuration is incomplete');
}

if (process.env.OPCORBIT_BUILD_PROFILE === 'commercial') throw new Error('IP01 requires internal preview');
const endpoint = '/control/v1/ip01/detached-stop';
const { identity, pgUrl } = readIp01Config(process.env);
const principal = { tenantId: IP01_TENANT_ID, actorId: IP01_OWNER_ACTOR_ID, projectId: IP01_PROJECT_ID };
const pool = new Pool({ connectionString: pgUrl, connectionTimeoutMillis: 3000, statement_timeout: 3000 });
pool.on('error', () => {});
const url = new URL(IP01_STOP_CONTROL_URL);
const port = Number(url.port);
if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !port ||
    url.origin === new URL(identity.runtimeUrl).origin || url.pathname !== endpoint || url.username || url.password) {
  throw new Error('Independent control must use a separate IP01 loopback port');
}

const store = new SqliteIp01DetachStore(join(identity.root, 'ip01-detached.sqlite'));
const node = new URL(IP01_RUNNER_URL);
const coordinator = new RemoteRunnerCoordinator({
  sharedSecret: IP01_RUNNER_SECRET, dispatchLedgerDir: join(identity.root, 'runner-dispatch-ledger'),
});
coordinator.registerNode({
  nodeId: IP01_RUNNER_NODE_ID, endpointUrl: node.origin, role: 'plane1_mac_runner', plane: 'plane1',
  platform: process.env.IP01_RUNNER_PLATFORM === 'darwin' ? 'darwin' : 'linux',
});
const manager = new Ip01DetachSessionManager({
  store,
  launch: async () => { throw new Error('Independent control does not launch work'); },
  read: (assignment, operationId, afterSeq) => coordinator.readDetached(assignment.nodeId, operationId, afterSeq),
  stopThroughControl: async ({ binding, assignment, stopOperationId }) => {
    const receipt = await coordinator.abortDetached(assignment.nodeId, binding.operationId,
      assignment.leaseExpiresAt, assignment.endpointUrl,
      { controlEpoch: binding.controlEpoch, reason: 'manual_stop' });
    return { ...receipt, stopOperationId };
  },
});
const token = Buffer.from(IP01_STOP_CONTROL_TOKEN);
const requestSchema = z.object({
  projectId: z.literal(IP01_PROJECT_ID),
  stopOperationId: z.string().min(8).max(128),
  binding: z.object({ operationId: z.string().min(8).max(128) }),
});

const server = createServer(async (req, res) => {
  const send = (status: number, data: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  if (req.method !== 'POST' || req.url !== endpoint || req.headers.host !== url.host) return send(404, { ok: false });
  const presented = Buffer.from(typeof req.headers['x-opcorbit-control-token'] === 'string'
    ? req.headers['x-opcorbit-control-token'] : '');
  if (presented.length !== token.length || !timingSafeEqual(presented, token)) return send(401, { ok: false });
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk);
      length += bytes.length;
      if (length > 8192) return send(413, { ok: false });
      chunks.push(bytes);
    }
    const input = requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    let record = store.find(input.binding.operationId);
    if (!record) {
      const [pending] = await loadIp01PendingDispatches(pool, principal, input.binding.operationId);
      if (!pending) return send(404, { ok: false });
      manager.submit(pending.binding);
      record = store.get(input.binding.operationId);
    }
    const { binding, assignment } = record;
    if (binding.tenantId !== IP01_TENANT_ID || binding.actorId !== IP01_OWNER_ACTOR_ID ||
        (binding.projectId && binding.projectId !== IP01_PROJECT_ID) ||
        (assignment && (assignment.nodeId !== IP01_RUNNER_NODE_ID || assignment.endpointUrl !== node.origin))) {
      return send(404, { ok: false });
    }
    if (!binding.projectId) {
      const [pending] = await loadIp01PendingDispatches(pool, principal, binding.operationId);
      if (!pending || computeParamsHash(pending.binding) !== computeParamsHash(binding)) {
        return send(404, { ok: false });
      }
    }
    if (input.stopOperationId === binding.operationId) return send(422, { ok: false });
    if (record.stop && record.stop.operationId !== input.stopOperationId) {
      return send(409, { ok: false, code: 'STOP_OPERATION_CONFLICT' });
    }
    await manager.stop(binding.operationId, input.stopOperationId);
    const { phase, stop } = manager.view(binding.operationId);
    if (!stop || stop.operationId !== input.stopOperationId) {
      return send(412, { ok: false, code: 'STOP_TARGET_SETTLED' });
    }
    if (!stop.proof) return send(202, { ok: true, phase, stop });
    return send(200, { ...stop.proof, ok: true, status: 'aborted', phase, survivingPids: [], stop });

  } catch {
    return send(422, { ok: false, code: 'INVALID_CONTROL_REQUEST' });
  }
});
server.listen(port, '127.0.0.1');

const shutdown = () => {
  manager.dispose();
  server.close(() => { store.close(); void pool.end(); });
  server.closeAllConnections();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
