#!/usr/bin/env tsx
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { MipHttpServer } from '../server/http-server.js';
import { isMipSessionToken, isMipTriageConfig } from '../server/route-handler.js';
import {
  bindMipServicePort, type EnqueueMergeCandidateInput, type HumanApprovalReceipt, type MipServicePort,
} from '../server/service-port.js';

const USAGE = `mip triage <owner/repo> [--config-file <json>] [--now-iso <time>]
mip triage-apply <proposal-id> --receipt-file <json>
mip plan <proposal-id> [--max-batch-issues-per-pr <1-4>]
mip run <plan-id> [--receipt-file <json>]
mip run list | get <run-id> | abort <run-id> --reason <text>
mip merge-queue [list | enqueue --input-file <json> | process-next]
mip merge-queue approve <queue-item-id> --receipt-file <json>
mip merge-queue reject <queue-item-id> --reason <text>
mip serve [--port <port>] [--config-module <local-module>]

Optional: set PLANE1_MIP_CONFIG_MODULE (or --config-module) to a local module exporting
mipServiceDeps; if omitted, mip falls back to the built-in default runtime.
Use --runtime-url <loopback-url> or PLANE1_MIP_RUNTIME_URL with the command invocations
that need to share the state of a running mip serve process.
Set PLANE1_MIP_SESSION_TOKEN to the same random Bearer token (at least 16 bytes)
in serve, connecting CLI commands and the BFF. If unset, serve generates a
private 32-byte random token encoded as hex and keeps it in memory.`;

const COMMANDS = new Set(['triage', 'triage-apply', 'plan', 'run', 'merge-queue', 'serve']);
const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  'config-file': { type: 'string' },
  'config-module': { type: 'string' },
  'runtime-url': { type: 'string' },
  'now-iso': { type: 'string' },
  'receipt-file': { type: 'string' },
  'max-batch-issues-per-pr': { type: 'string' },
  'input-file': { type: 'string' },
  reason: { type: 'string' },
  port: { type: 'string' },
} as const;

export interface MipCliOptions {
  service?: MipServicePort;
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  signal?: AbortSignal;
  sessionToken?: string;
}

class UsageError extends Error {}
class FactoryUnavailableError extends Error {}
class RuntimeResponseError extends Error {
  constructor(readonly status: number) { super(`MIP runtime returned HTTP ${status}`); }
}

function required(value: string | undefined, label: string): string {
  if (!value?.trim()) throw new UsageError(`Missing ${label}`);
  return value;
}

function integer(value: string | undefined, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new UsageError(`${label} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

async function jsonFile<T>(file: string | undefined, label: string): Promise<T> {
  const path = required(file, label);
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as T;
  } catch {
    // Keep operator file locations and contents out of CLI diagnostics.
  }
  throw new UsageError(`${label} must point to a readable JSON object`);
}

async function importOptional<T>(modulePath: string): Promise<T> {
  try {
    return (await import(modulePath)) as T;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error &&
        error.code === 'ERR_MODULE_NOT_FOUND' && 'url' in error &&
        error.url === new URL(modulePath, import.meta.url).href) {
      throw new FactoryUnavailableError();
    }
    throw error;
  }
}

async function loadProductionService(
  configModule: string | undefined,
): Promise<{ service: MipServicePort; dispose?: () => Promise<void> }> {
  if (configModule === undefined) {
    const { createDefaultMipRuntime } = await importOptional<{
      createDefaultMipRuntime: () => { service: Parameters<typeof bindMipServicePort>[0]; dispose: () => Promise<void> };
    }>('../default-runtime.js');
    const runtime = createDefaultMipRuntime();
    return { service: bindMipServicePort(runtime.service), dispose: runtime.dispose };
  }
  const module = await importOptional<{
    createMipPipelineService: (deps: object) => Parameters<typeof bindMipServicePort>[0] | Promise<Parameters<typeof bindMipServicePort>[0]>;
  }>('../pipeline-service.js');
  const path = required(configModule, '--config-module or PLANE1_MIP_CONFIG_MODULE');
  const { mipServiceDeps }: { mipServiceDeps?: object } = await import(pathToFileURL(resolve(path)).href);
  if (!mipServiceDeps || typeof mipServiceDeps !== 'object' || Array.isArray(mipServiceDeps)) {
    throw new UsageError('The config module must export mipServiceDeps');
  }
  return { service: bindMipServicePort(await module.createMipPipelineService(mipServiceDeps)) };
}

function connectRuntime(raw: string, sessionToken: string | undefined): MipServicePort {
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?\/?$/i.exec(raw.trim());
  if (!match || Number(match[2] ?? 80) > 65535) throw new UsageError('MIP runtime URL must be a loopback HTTP origin');
  if (!isMipSessionToken(sessionToken)) {
    throw new UsageError('Set PLANE1_MIP_SESSION_TOKEN to the runtime Bearer token (at least 16 bytes)');
  }
  const endpoint = new URL(raw.trim().toLowerCase());
  if (endpoint.hostname === 'localhost') endpoint.hostname = '127.0.0.1';

  async function rpc<T>(path: string, body?: object): Promise<T> {
    const headers = new Headers({
      accept: 'application/json', origin: endpoint.origin, authorization: `Bearer ${sessionToken}`,
    });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await fetch(new URL(path, endpoint), {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers, redirect: 'error', cache: 'no-store',
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new RuntimeResponseError(response.status);
    }
    return (await response.json()) as T;
  }

  function itemPath(collection: string, id: string): string {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id) || id === '.' || id === '..') throw new UsageError('Invalid resource ID');
    return `/${collection}/${encodeURIComponent(id)}`;
  }

  return {
    getHealth: () => rpc('/health'),
    runTriage: (input) => rpc('/triage', input),
    applyTriage: (input) => rpc('/triage/apply', input),
    buildPlan: (input) => rpc('/plan', input),
    startExecution: (input) => rpc('/runs', input),
    async getRun(runId) {
      try {
        return await rpc(itemPath('runs', runId));
      } catch (error) {
        if (error instanceof RuntimeResponseError && error.status === 404) return null;
        throw error;
      }
    },
    listRuns: () => rpc('/runs'),
    abortRun: ({ runId, reason }) => rpc(`${itemPath('runs', runId)}/abort`, { reason }),
    listMergeQueue: () => rpc('/merge-queue'),
    enqueueMergeCandidate: (input) => rpc('/merge-queue/enqueue', input),
    processNextMergeCandidate: () => rpc('/merge-queue/process-next', {}),
    approveAndMerge: ({ queueItemId, receipt }) => rpc(`${itemPath('merge-queue', queueItemId)}/approve`, { receipt }),
    rejectMergeCandidate: ({ queueItemId, reason }) => rpc(`${itemPath('merge-queue', queueItemId)}/reject`, { reason }),
  };
}

async function serve(
  service: MipServicePort, options: MipCliOptions,
  port: number | undefined, output: (message: string) => void,
): Promise<void> {
  if (options.signal?.aborted) return;
  const sessionToken = options.sessionToken ?? process.env.PLANE1_MIP_SESSION_TOKEN ?? randomBytes(32).toString('hex');
  if (!isMipSessionToken(sessionToken)) {
    throw new UsageError('PLANE1_MIP_SESSION_TOKEN must be a random Bearer token of at least 16 bytes');
  }
  const server = new MipHttpServer(service, { port, sessionToken });
  const address = await server.start();
  const localStop = new AbortController();
  const signal = options.signal ?? localStop.signal;
  const stop = () => localStop.abort();

  if (!options.signal) {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
  try {
    output(JSON.stringify(address));
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    }
  } finally {
    if (!options.signal) {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    await server.stop();
  }
}

export async function runMipCli(argv: readonly string[], options: MipCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? ((message) => process.stdout.write(`${message}\n`));
  const stderr = options.stderr ?? ((message) => process.stderr.write(`${message}\n`));
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
  } catch {
    stderr(USAGE);
    return 2;
  }

  const { positionals: [command, argument, id, ...rest], values } = parsed;
  if (!command || values.help || command === 'help') {
    stdout(USAGE);
    return 0;
  }

  let loaded: { service: MipServicePort; dispose?: () => Promise<void> } | undefined;
  try {
    if (!COMMANDS.has(command) || rest.length ||
        (id !== undefined && command !== 'run' && command !== 'merge-queue')) {
      throw new UsageError('Unknown command or unexpected argument');
    }
    const runtimeUrl = values['runtime-url'] ?? process.env.PLANE1_MIP_RUNTIME_URL;
    const service = options.service ?? (command !== 'serve' && runtimeUrl
      ? connectRuntime(runtimeUrl, options.sessionToken ?? process.env.PLANE1_MIP_SESSION_TOKEN)
      : (loaded = await loadProductionService(values['config-module'] ?? process.env.PLANE1_MIP_CONFIG_MODULE)).service);
    const output = (data: unknown) => stdout(JSON.stringify(data, null, 2));
    const receipt = () => jsonFile<HumanApprovalReceipt>(values['receipt-file'], '--receipt-file');

    switch (command) {
      case 'triage': {
        const file = values['config-file'];
        const config = file === undefined ? undefined : await jsonFile<unknown>(file, '--config-file');
        if (config !== undefined && !isMipTriageConfig(config)) {
          throw new UsageError('--config-file must contain valid staleWarnDays and/or staleCloseDays thresholds');
        }
        output(await service.runTriage({
          repoSlug: required(argument, 'owner/repo'),
          config,
          nowIso: values['now-iso'],
        }));
        break;
      }
      case 'triage-apply':
        output(await service.applyTriage({ proposalId: required(argument, 'proposal ID'), receipt: await receipt() }));
        break;
      case 'plan':
        output(await service.buildPlan({
          proposalId: required(argument, 'proposal ID'),
          maxBatchIssuesPerPr: integer(values['max-batch-issues-per-pr'], '--max-batch-issues-per-pr', 1, 4),
        }));
        break;
      case 'run':
        if (argument === 'list' && id === undefined) output(await service.listRuns());
        else if (argument === 'get') {
          const run = await service.getRun(required(id, 'run ID'));
          if (!run) {
            stderr('Run not found');
            return 1;
          }
          output(run);
        } else if (argument === 'abort') {
          output(await service.abortRun({ runId: required(id, 'run ID'), reason: required(values.reason, '--reason') }));
        } else if (id === undefined && argument !== 'list') {
          output(await service.startExecution({
            planId: required(argument, 'plan ID'),
            yellowApprovalReceipt: values['receipt-file'] ? await receipt() : undefined,
          }));
        } else throw new UsageError('Unexpected run argument');
        break;
      case 'merge-queue':
        if ((argument === undefined || argument === 'list') && id === undefined) output(await service.listMergeQueue());
        else if (argument === 'process-next' && id === undefined) output(await service.processNextMergeCandidate());
        else if (argument === 'enqueue' && id === undefined) {
          const input = await jsonFile<EnqueueMergeCandidateInput>(values['input-file'], '--input-file');
          output(await service.enqueueMergeCandidate(input));
        } else if (argument === 'approve') {
          output(await service.approveAndMerge({ queueItemId: required(id, 'queue item ID'), receipt: await receipt() }));
        } else if (argument === 'reject') {
          output(await service.rejectMergeCandidate({ queueItemId: required(id, 'queue item ID'), reason: required(values.reason, '--reason') }));
        } else throw new UsageError('Unknown merge-queue command');
        break;
      case 'serve':
        if (argument !== undefined) throw new UsageError('Unexpected serve argument');
        await serve(service, options, integer(values.port, '--port', 0, 65535), stdout);
        break;
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(error.message);
      stderr(USAGE);
      return 2;
    }
    if (error instanceof FactoryUnavailableError) stderr('MIP runtime engine is unavailable. Apply the core pipeline slice.');
    else if (error instanceof RuntimeResponseError) stderr(error.message);
    else stderr('MIP command failed. Check the local runtime and approval state.');
    return 1;
  } finally {
    await loaded?.dispose?.();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runMipCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
