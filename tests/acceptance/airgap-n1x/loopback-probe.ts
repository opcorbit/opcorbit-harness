import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { vi } from 'vitest';

type DialOptions = {
  hostname?: string;
  host?: string;
  socketPath?: string;
  path?: string;
  lookup?: unknown;
  agent?: { options?: { lookup?: unknown } } | boolean;
};

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopback(host: string): boolean {
  return LOOPBACK.has(host.toLowerCase().replace(/^\[([^\]]+)\]$/, '$1'));
}

function unwrapConnectArgs(args: unknown[]): unknown[] {
  let current = args;
  while (Array.isArray(current[0])) current = current[0];
  return current;
}

function extractHttpOptions(input: unknown, overrides?: unknown): DialOptions | undefined {
  if (typeof input === 'object' && input !== null && !(input instanceof URL)) {
    return input as DialOptions;
  }
  if (typeof overrides === 'object' && overrides !== null) {
    return overrides as DialOptions;
  }
  return undefined;
}

function httpHost(input: unknown, overrides?: unknown): string {
  const options = extractHttpOptions(input, overrides);
  const agentLookup = typeof options?.agent === 'object' && options.agent !== null
    ? options.agent.options?.lookup
    : undefined;
  if (options?.socketPath || options?.lookup != null || agentLookup != null) return '';
  if (typeof input === 'string' || input instanceof URL) {
    const urlHost = new URL(input).hostname;
    return options?.hostname || urlHost || options?.host || 'localhost';
  }
  return options?.hostname || options?.host || 'localhost';
}

function socketHost(args: unknown[]): string {
  // net.connect/tls.connect may pass a normalized argument array to Socket.connect.
  const [input, host] = unwrapConnectArgs(args);
  if (typeof input === 'number') {
    if (host === undefined || typeof host === 'function') return 'localhost';
    return typeof host === 'string' ? host : '';
  }
  if (typeof input === 'object' && input !== null) {
    const options = input as DialOptions;
    if (options.path || options.socketPath || options.lookup != null) return '';
    if (options.host !== undefined && (typeof options.host !== 'string' || !isLoopback(options.host))) {
      return '';
    }
    if (
      options.hostname !== undefined
      && (typeof options.hostname !== 'string' || !isLoopback(options.hostname))
    ) {
      return '';
    }
    return options.host ?? options.hostname ?? 'localhost';
  }
  return ''; // Unix socket path or an unrecognized overload.
}

export function installLoopbackProbe(allowLoopback = true) {
  const blocked: string[] = [];
  const observed: string[] = [];
  const restore: Array<() => void> = [];

  function check(api: string, host: string, isDns = false): void {
    if (allowLoopback && !isDns && isLoopback(host)) {
      observed.push(api);
      return;
    }
    blocked.push(api);
    throw new Error(`AIRGAP_BLOCKED: ${api}`);
  }

  const fetch = globalThis.fetch;
  restore.push(vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    check('fetch', url.hostname);
    return fetch(input, init);
  }).mockRestore);

  for (const [protocol, client] of [['http', http], ['https', https]] as const) {
    for (const method of ['request', 'get'] as const) {
      const original = client[method];
      const guarded = function (this: typeof client, ...args: unknown[]) {
        check(`${protocol}.${method}`, httpHost(args[0], args[1]));
        return Reflect.apply(original, this, args);
      };
      restore.push(vi.spyOn(client, method).mockImplementation(guarded as typeof original).mockRestore);
    }
  }

  // Covers net.connect/createConnection, tls.connect, and sockets opened by fetch or HTTP agents.
  const socketConnect = net.Socket.prototype.connect;
  const guardedConnect = function (this: net.Socket, ...args: unknown[]) {
    check('Socket.connect', socketHost(args));
    return Reflect.apply(socketConnect, this, args);
  };
  restore.push(vi.spyOn(net.Socket.prototype, 'connect')
    .mockImplementation(guardedConnect as typeof socketConnect).mockRestore);

  // Deny name resolution. The inference fixture uses a numeric loopback address.
  for (const resolver of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const method of ['lookup', 'lookupService', 'resolve', 'resolveAny', 'resolve4', 'resolve6',
      'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr',
      'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse'] as const) {
      if (method in resolver) {
        const subject = resolver as typeof dns;
        const original = subject[method];
        const guardedLookup = function (this: typeof resolver, ...args: unknown[]) {
          const host = args[0];
          // Node's server bind can call lookup with a literal. Numeric loopback takes
          // Node's IP fast path, which performs no name resolution.
          if (allowLoopback && method === 'lookup' && typeof host === 'string'
            && net.isIP(host) && isLoopback(host)) {
            return Reflect.apply(original, this, args);
          }
          check(`dns.${method}`, '', true);
        };
        restore.push(vi.spyOn(subject, method).mockImplementation(guardedLookup as typeof original).mockRestore);
      }
    }
  }

  syncBuiltinESMExports();
  return {
    blocked,
    observed,
    restore() {
      let firstError: unknown;
      try {
        for (const undo of restore.splice(0).reverse()) {
          try {
            undo();
          } catch (error) {
            firstError ??= error;
          }
        }
      } finally {
        syncBuiltinESMExports();
      }
      if (firstError !== undefined) throw firstError;
    },
  };
}
