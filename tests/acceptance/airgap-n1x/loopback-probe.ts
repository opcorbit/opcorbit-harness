import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { vi } from 'vitest';

type DialOptions = { hostname?: string; host?: string; socketPath?: string; path?: string };

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopback(host: string): boolean {
  return LOOPBACK.has(host.toLowerCase().replace(/^\[(.*)\]$/, '$1'));
}

function httpHost(input: unknown, overrides?: unknown): string {
  const options = (typeof input === 'object' && !(input instanceof URL) ? input : overrides) as
    | DialOptions
    | undefined;
  if (options?.socketPath) return '';
  const host = options?.hostname || options?.host;
  if (host) return host;
  if (typeof input === 'string' || input instanceof URL) return new URL(input).hostname;
  return 'localhost';
}

function socketHost(input: unknown, host: unknown): string {
  // net.connect passes a normalized argument array to Socket.connect.
  if (Array.isArray(input)) return socketHost(input[0], input[1]);
  if (typeof input === 'number') return typeof host === 'string' ? host : 'localhost';
  if (typeof input === 'object' && input !== null) {
    const options = input as DialOptions;
    return options.path || options.socketPath ? '' : (options.host ?? 'localhost');
  }
  return ''; // Unix socket path or an unrecognized overload.
}

export function installLoopbackProbe(allowLoopback = true) {
  const blocked: string[] = [];
  const observed: string[] = [];
  const restore: Array<() => void> = [];

  function check(api: string, host: string, isDns = false): void {
    observed.push(api);
    if (allowLoopback && !isDns && isLoopback(host)) return;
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

  // Covers net.connect/createConnection and sockets opened by fetch or HTTP agents.
  const socketConnect = net.Socket.prototype.connect;
  const guardedConnect = function (this: net.Socket, ...args: unknown[]) {
    check('Socket.connect', socketHost(args[0], args[1]));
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
      for (const undo of restore.reverse()) undo();
      syncBuiltinESMExports();
    },
  };
}
