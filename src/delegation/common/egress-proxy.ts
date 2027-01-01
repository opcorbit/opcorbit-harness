import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { ByosClientKind } from './protocol';

/**
 * Exact official provider host allowlists per BYOS CLI client (verified empirically on macOS).
 * Third-party MCP hosts, arbitrary internet hosts, RFC1918, loopback, and cloud metadata
 * endpoints are strictly denied.
 */
export const OFFICIAL_PROVIDER_HOST_ALLOWLIST: Record<
  ByosClientKind,
  ReadonlySet<string>
> = {
  agy: new Set([
    'daily-cloudcode-pa.googleapis.com',
    'cloudcode-pa.googleapis.com',
    'aicode.googleapis.com',
    'www.googleapis.com',
    'oauth2.googleapis.com',
    'generativelanguage.googleapis.com',
    'accounts.google.com',
    'play.googleapis.com',
  ]),
  codex: new Set([
    'api.openai.com',
    'chatgpt.com',
    'auth.openai.com',
    'ab.chatgpt.com',
  ]),
};

export const MAX_UPSTREAM_PROXY_HEADER_BYTES = 8192;
export const DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS = 10_000;

export class InvalidUpstreamProxyConfigError extends Error {
  readonly code = 'INVALID_UPSTREAM_PROXY_CONFIG' as const;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidUpstreamProxyConfigError';
  }
}

export interface ControlledEgressProxyHandle {
  readonly port: number;
  readonly proxyUrl: string;
  readonly client: ByosClientKind;
  /**
   * P1-20: Synchronously and irreversibly marks the proxy closed, stops accepting new
   * connections immediately (`server.close()`), and destroys every tracked socket.
   */
  destroyAllTunnels: () => void;
  /** Alias for irreversible synchronous revocation close. */
  revoke: () => void;
  close: () => Promise<void>;
  getStats: () => {
    allowedCount: number;
    deniedCount: number;
    activeSockets: number;
    closed: boolean;
  };
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * P1-18: Canonical binary normalization of ANY IPv6 literal (compressed, full-expanded
 * `0000:0000:0000:0000:0000:ffff:7f00:0001`, mixed IPv4-tail `::ffff:127.0.0.1`, etc.)
 * into 8 unsigned 16-bit hextets. Returns null on malformed input.
 */
export function parseIpv6Hextets(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (!net.isIPv6(ip)) return null;

  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1 or 0:0:0:0:0:ffff:10.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSide(doubleColonParts[0]!);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv4Octets(v4: [number, number, number, number]): boolean {
  const [a, b, c] = v4;
  if (a === 0) return true; // 0.0.0.0/8 ("this host on this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918 private)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (RFC6598 CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918 private)
  // 192.0.0.0/24 (IETF protocol) & 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (deprecated 6to4 relay)
  if (a === 192 && b === 168) return true; // RFC1918 class-C /16 private range
  // P1-4: Default-block IANA non-globally-reachable benchmarking & documentation ranges!
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (RFC2544 benchmarking, Globally Reachable: False)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4, 255.255.255.255)
  return false;
}

/**
 * Returns `true` if the resolved IPv4/IPv6 address MUST be blocked after canonical
 * binary normalization (RFC1918, loopback, CGNAT, link-local/metadata, ULA, multicast,
 * IPv4-mapped IPv6 in any expanded or compressed form, and IPv4-compatible `::w.x.y.z`).
 */
export function isBlockedEgressIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  if (!ip) return true;
  const zoneIdx = ip.indexOf('%');
  const cleanIp = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;

  const ipv4 = parseIpv4Octets(cleanIp);
  if (ipv4) {
    return isBlockedIpv4Octets(ipv4);
  }

  const hextets = parseIpv6Hextets(cleanIp);
  if (!hextets) {
    // Unrecognized address format -> fail closed
    return true;
  }

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // Unspecified :: (all zeros)
  if (hextets.every((h) => h === 0)) return true;

  // Loopback ::1 (including full expanded 0000:0000:0000:0000:0000:0000:0000:0001)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    h7 === 1
  ) {
    return true;
  }

  // IPv4-mapped IPv6 ::ffff:0:0/96 (including full expanded 0000:...:ffff:7f00:0001)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0xffff
  ) {
    const mappedV4: [number, number, number, number] = [
      (h6 >> 8) & 0xff,
      h6 & 0xff,
      (h7 >> 8) & 0xff,
      h7 & 0xff,
    ];
    return isBlockedIpv4Octets(mappedV4);
  }

  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765) is blocked regardless of the IPv4 tail.
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return true;
  }
  // Deprecated IPv4-compatible ::w.x.y.z (0:0:0:0:0:0:x:y)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }

  // NAT64 well-known prefix 64:ff9b::/96 -> classify embedded IPv4
  if (
    h0 === 0x0064 &&
    h1 === 0xff9b &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0
  ) {
    const mappedV4: [number, number, number, number] = [
      (h6 >> 8) & 0xff,
      h6 & 0xff,
      (h7 >> 8) & 0xff,
      h7 & 0xff,
    ];
    return isBlockedIpv4Octets(mappedV4);
  }

  // 100::/64 (RFC6666 discard-only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 64:ff9b:1::/48 is reserved for local-use IPv4/IPv6 translation.
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 1) return true;
  // Teredo (2001::/32) and 6to4 (2002::/16) tunnel traffic via IPv4.
  if ((h0 === 0x2001 && h1 === 0) || h0 === 0x2002) return true;
  // 2001:2::/48 (RFC5180 IPv6 benchmarking)
  if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0x0000) return true;
  // 2001:db8::/32 (RFC3849 documentation)
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  // 3fff::/20 (RFC 9637 documentation)
  if (h0 === 0x3fff && (h1 & 0xf000) === 0) return true;
  // fc00::/7 (ULA)
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((h0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (deprecated site-local)
  if ((h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

function isPureIpv6Ula(rawIp: string): boolean {
  const hextets = parseIpv6Hextets(rawIp);
  if (!hextets) return false;
  return (hextets[0]! & 0xfe00) === 0xfc00;
}

export function isAllowedProviderConnectTarget(
  client: ByosClientKind,
  rawAuthority: string,
): { allowed: true; host: string; port: 443 } | { allowed: false; reason: string } {
  const trimmed = rawAuthority.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('@')) {
    return { allowed: false, reason: 'MALFORMED_CONNECT_AUTHORITY' };
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx <= 0) {
    return { allowed: false, reason: 'MISSING_CONNECT_PORT' };
  }
  const host = trimmed.slice(0, colonIdx).toLowerCase();
  const portRaw = trimmed.slice(colonIdx + 1);
  if (!/^\d{1,5}$/.test(portRaw)) {
    return { allowed: false, reason: 'INVALID_CONNECT_PORT' };
  }
  const port = Number.parseInt(portRaw, 10);
  if (port !== 443) {
    return { allowed: false, reason: `NON_443_PORT_DENIED:${port}` };
  }
  // Reject raw IP literals & internal suffixes immediately
  if (
    net.isIP(host) !== 0 ||
    host.startsWith('[') ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { allowed: false, reason: 'RAW_IP_OR_INTERNAL_HOST_DENIED' };
  }
  const allowlist = OFFICIAL_PROVIDER_HOST_ALLOWLIST[client];
  if (!allowlist.has(host)) {
    return { allowed: false, reason: `HOST_NOT_IN_PROVIDER_ALLOWLIST:${host}` };
  }
  return { allowed: true, host, port: 443 };
}

export interface ValidatedUpstreamProxy {
  protocol: 'http:' | 'https:';
  host: string;
  port: number;
}

function isApprovedUpstreamProxyHost(
  host: string,
  approvedHosts?: ReadonlySet<string>,
): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1') {
    return true;
  }
  if (approvedHosts && approvedHosts.has(normalized)) {
    return true;
  }
  const envApproved = process.env.OPCORBIT_BYOS_APPROVED_UPSTREAM_PROXY_HOSTS?.trim();
  if (envApproved) {
    const allowed = new Set(
      envApproved
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    return allowed.has(normalized);
  }
  return false;
}

/**
 * Validates an optional host upstream HTTP/HTTPS proxy URL (e.g. local loopback proxy).
 * P1-18:
 * - Preserves `protocol` (`http:` vs `https:`) so HTTPS proxies NEVER downgrade to plaintext TCP.
 * - Rejects embedded credentials, query params, fragments, non-root paths, and unapproved hosts.
 * - Absent or empty input disables the hop. Invalid input (including whitespace alone)
 *   throws `InvalidUpstreamProxyConfigError` in strict mode and returns `null` otherwise.
 */
export function parseValidatedUpstreamProxyUrl(
  raw: string | null | undefined,
  options?: { strict?: boolean; approvedHosts?: ReadonlySet<string> },
): ValidatedUpstreamProxy | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const fail = (reason: string): null => {
    if (options?.strict) {
      throw new InvalidUpstreamProxyConfigError(reason);
    }
    return null;
  };
  if (/[\x00-\x1f\x7f]/.test(raw)) return fail('Control characters in upstream proxy URL');
  const input = raw.trim();
  if (!input) return fail('INVALID_UPSTREAM_PROXY_URL: whitespace-only upstream proxy URL');
  // WHATWG URL parsing can erase userinfo, normalize paths, and rewrite legacy IPv4 forms.
  const authority = /^https?:\/\/(\[[a-f\d:.]+\]|[a-z\d.-]+)(?::[1-9]\d{0,4})?\/?$/i.exec(input);
  if (!authority) return fail('Expected an HTTP(S) upstream proxy URL with only a host and optional port');

  try {
    const parsed = new URL(input);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fail(`Unsupported upstream proxy scheme: ${parsed.protocol}`);
    }
    const ipv6 = parsed.hostname.startsWith('[');
    if (!ipv6 && parsed.hostname !== authority[1]!.toLowerCase()) {
      return fail('Upstream proxy host must use its canonical spelling');
    }
    const host = ipv6 ? parsed.hostname.slice(1, -1) : parsed.hostname;
    if (authority[1]!.endsWith('.') || host.endsWith('.')) {
      return fail('Upstream proxy host must not end with a dot');
    }
    if (!isApprovedUpstreamProxyHost(host, options?.approvedHosts)) {
      return fail('Upstream proxy host is not in approved loopback/allowlist endpoints');
    }
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return fail(`Invalid upstream proxy port: ${String(port)}`);
    }
    return { protocol: parsed.protocol, host, port };
  } catch (err) {
    if (err instanceof InvalidUpstreamProxyConfigError) throw err;
    return fail('Malformed upstream proxy URL');
  }
}

/**
 * Starts a per-run controlled HTTP CONNECT egress proxy bound strictly to `127.0.0.1:0`.
 *
 * Security invariants (P1-1 + P1-18 + P1-20):
 * - Seatbelt allows outbound traffic ONLY to this ephemeral `127.0.0.1:<port>`.
 * - Only HTTP `CONNECT <allowlisted_official_host>:443` is permitted; plain HTTP returns 405.
 * - Direct connections resolve DNS inside the trusted host process, reject ALL private/loopback/
 *   CGNAT/metadata/IPv4-mapped IPv6 addresses (canonical binary check), and connect to the
 *   validated IP directly.
 * - Upstream chained proxies require explicit approval, enforce TLS for `https://` (never
 *   plaintext downgrade!), fail closed on invalid config, and enforce 10s handshake timeout +
 *   strict 8192-byte header cap calculated from the header-end offset.
 * - `revoke()` / `destroyAllTunnels()` synchronously sets `closed = true`, calls `server.close()`
 *   immediately (zero post-revocation connection window!), and destroys every active socket.
 */
export async function startControlledByosEgressProxy(options: {
  client: ByosClientKind;
  upstreamProxyUrl?: string;
  approvedUpstreamProxyHosts?: ReadonlySet<string>;
  handshakeTimeoutMs?: number;
  lookupFn?: (
    hostname: string,
  ) => Promise<Array<{ address: string; family: number }>>;
  checkRevocationSync?: () => {
    revoked: boolean;
    heartbeatExpired?: boolean;
    reason?: string;
  };
}): Promise<ControlledEgressProxyHandle> {
  const activeSockets = new Set<Duplex>();
  let allowedCount = 0;
  let deniedCount = 0;
  let closed = false;
  let serverCloseCalled = false;

  // P1-18: Strict fail-closed on invalid/unapproved upstream proxy config (no silent direct fallback!)
  const upstreamProxy = parseValidatedUpstreamProxyUrl(
    options.upstreamProxyUrl,
    {
      strict: true,
      approvedHosts: options.approvedUpstreamProxyHosts,
    },
  );
  const handshakeTimeoutMs =
    options.handshakeTimeoutMs ?? DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS;

  const lookup =
    options.lookupFn ??
    ((hostname: string) =>
      dns.promises.lookup(hostname, { all: true, verbatim: true }));

  const isRevokedOrClosed = (): boolean => {
    if (closed) return true;
    if (options.checkRevocationSync) {
      const rev = options.checkRevocationSync();
      if (rev.revoked || rev.heartbeatExpired) {
        return true;
      }
    }
    return false;
  };

  const trackSocket = (sock: Duplex) => {
    activeSockets.add(sock);
    sock.once('close', () => {
      activeSockets.delete(sock);
    });
  };

  const server = http.createServer((_req, res) => {
    deniedCount += 1;
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('CONNECT_ONLY_EGRESS_PROXY');
  });

  // P1-20: Synchronous irreversible revocation close
  const destroyAllTunnels = () => {
    closed = true;
    if (!serverCloseCalled) {
      serverCloseCalled = true;
      try {
        server.close();
      } catch {
        // best-effort synchronous listener close
      }
    }
    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    activeSockets.clear();
  };

  // P0-C: Controlled bidirectional chunk forwarder (replaces raw .pipe()) that checks
  // `isRevokedOrClosed()` synchronously BEFORE EVERY SINGLE `write()` (initial head,
  // leftover, bidirectional data chunks, and drain resumes), guaranteeing ZERO new
  // bytes leave the proxy after control-plane revocation is published!
  const attachGuardedTunnel = (
    clientSock: Duplex,
    upstreamSock: Duplex,
    initialHead?: Buffer,
    initialLeftover?: Buffer,
  ) => {
    const bridgeDirection = (src: Duplex, dst: Duplex) => {
      src.on('data', (chunk: Buffer) => {
        if (isRevokedOrClosed() || dst.destroyed || src.destroyed) {
          destroyAllTunnels();
          return;
        }
        const ok = dst.write(chunk);
        if (!ok && !src.destroyed) {
          src.pause();
        }
      });
      dst.on('drain', () => {
        if (isRevokedOrClosed() || dst.destroyed || src.destroyed) {
          destroyAllTunnels();
          return;
        }
        src.resume();
      });
      src.once('end', () => {
        if (!dst.destroyed) {
          dst.end();
        }
      });
    };

    if (isRevokedOrClosed() || clientSock.destroyed || upstreamSock.destroyed) {
      destroyAllTunnels();
      return;
    }

    // Write initial leftover/head ONLY after synchronous revocation check
    if (initialLeftover && initialLeftover.length > 0) {
      if (isRevokedOrClosed() || clientSock.destroyed) {
        destroyAllTunnels();
        return;
      }
      clientSock.write(initialLeftover);
    }
    if (initialHead && initialHead.length > 0) {
      if (isRevokedOrClosed() || upstreamSock.destroyed) {
        destroyAllTunnels();
        return;
      }
      upstreamSock.write(initialHead);
    }

    bridgeDirection(clientSock, upstreamSock);
    bridgeDirection(upstreamSock, clientSock);
  };

  server.on('connect', (req, clientSocket, head) => {
    trackSocket(clientSocket);
    if (isRevokedOrClosed()) {
      deniedCount += 1;
      destroyAllTunnels();
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
      }
      return;
    }

    const check = isAllowedProviderConnectTarget(options.client, req.url ?? '');
    if (!check.allowed) {
      deniedCount += 1;
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    void (async () => {
      // D11: Unified end-to-end handshake deadline starts BEFORE DNS lookup and covers
      // DNS + TCP + TLS + upstream proxy response headers!
      const deadlineAt = Date.now() + handshakeTimeoutMs;
      let established = false;
      let timedOut = false;
      let trackedUpstream: Duplex | null = null;

      const unifiedTimer = setTimeout(() => {
        if (!established) {
          timedOut = true;
          deniedCount += 1;
          if (trackedUpstream && !trackedUpstream.destroyed) {
            trackedUpstream.destroy();
          }
          if (!clientSocket.destroyed) {
            clientSocket.write(
              'HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n',
            );
            clientSocket.destroy();
          }
        }
      }, handshakeTimeoutMs);
      const clearUnifiedTimer = () => clearTimeout(unifiedTimer);
      clientSocket.once('close', clearUnifiedTimer);

      try {
        const remainingForDns = Math.max(1, deadlineAt - Date.now());
        const records = await Promise.race<
          Array<{ address: string; family: number }> | null | 'DNS_TIMEOUT'
        >([
          lookup(check.host).catch(() => null),
          new Promise<'DNS_TIMEOUT'>((resolve) =>
            setTimeout(() => resolve('DNS_TIMEOUT'), remainingForDns),
          ),
        ]);

        if (timedOut || clientSocket.destroyed) {
          clearUnifiedTimer();
          return;
        }
        if (isRevokedOrClosed()) {
          clearUnifiedTimer();
          deniedCount += 1;
          destroyAllTunnels();
          return;
        }
        if (records === 'DNS_TIMEOUT' || Date.now() >= deadlineAt) {
          clearUnifiedTimer();
          deniedCount += 1;
          if (!clientSocket.destroyed) {
            clientSocket.write(
              'HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n',
            );
            clientSocket.destroy();
          }
          return;
        }

        const hasHardForbiddenNonUla = (
          recs: Array<{ address: string; family: number }>,
        ) =>
          recs.some(
            (rec) =>
              isBlockedEgressIpAddress(rec.address) &&
              !isPureIpv6Ula(rec.address),
          );

        // D11: Require valid non-empty DNS AND at least 1 allowed (non-blocked) IP with ZERO
        // hard-forbidden IPs for BOTH direct and chained upstream proxy connections!
        if (!records || records.length === 0) {
          clearUnifiedTimer();
          deniedCount += 1;
          if (!clientSocket.destroyed) {
            clientSocket.write(
              'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n',
            );
            clientSocket.destroy();
          }
          return;
        }

        const safeRecord = records.find(
          (rec) => !isBlockedEgressIpAddress(rec.address),
        );
        if (!safeRecord || hasHardForbiddenNonUla(records)) {
          clearUnifiedTimer();
          deniedCount += 1;
          if (!clientSocket.destroyed) {
            clientSocket.write(
              'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n',
            );
            clientSocket.destroy();
          }
          return;
        }

        if (upstreamProxy) {
          // P1-18: Use verified TLS for https:// upstream proxies (NEVER downgrade to plaintext!)
          const upSock: net.Socket | tls.TLSSocket =
            upstreamProxy.protocol === 'https:'
              ? tls.connect({
                  host: upstreamProxy.host,
                  port: upstreamProxy.port,
                  servername:
                    net.isIP(upstreamProxy.host) === 0
                      ? upstreamProxy.host
                      : undefined,
                  rejectUnauthorized: true,
                })
              : net.connect(upstreamProxy.port, upstreamProxy.host);
          trackedUpstream = upSock;
          trackSocket(upSock);
          upSock.once('close', clearUnifiedTimer);

          let respBuf = Buffer.alloc(0);

          const onUpstreamConnected = () => {
            if (timedOut || isRevokedOrClosed() || clientSocket.destroyed) {
              clearUnifiedTimer();
              upSock.destroy();
              destroyAllTunnels();
              return;
            }
            // P1-4: Bind chained upstream CONNECT strictly to the verified globally-reachable IP
            // literal (NEVER send an unbound hostname that upstream could re-resolve to a private
            // or benchmark address!). Client TLS SNI inside the tunnel still authenticates the hostname.
            const verifiedConnectTarget =
              safeRecord.family === 6
                ? `[${safeRecord.address}]:443`
                : `${safeRecord.address}:443`;
            upSock.write(
              `CONNECT ${verifiedConnectTarget} HTTP/1.1\r\nHost: ${verifiedConnectTarget}\r\n\r\n`,
            );
          };

          if (upstreamProxy.protocol === 'https:') {
            upSock.once('secureConnect', onUpstreamConnected);
          } else {
            upSock.once('connect', onUpstreamConnected);
          }

          const onData = (chunk: Buffer) => {
            if (established) return;
            if (timedOut || isRevokedOrClosed() || clientSocket.destroyed) {
              clearUnifiedTimer();
              upSock.destroy();
              destroyAllTunnels();
              return;
            }
            respBuf = Buffer.concat([respBuf, chunk]);
            const headerEnd = respBuf.indexOf('\r\n\r\n');

            // P1-18: Enforce 8192-byte header cap consistently via header-end offset!
            if (
              (headerEnd === -1 &&
                respBuf.length > MAX_UPSTREAM_PROXY_HEADER_BYTES) ||
              (headerEnd !== -1 &&
                headerEnd + 4 > MAX_UPSTREAM_PROXY_HEADER_BYTES)
            ) {
              clearUnifiedTimer();
              deniedCount += 1;
              upSock.destroy();
              if (!clientSocket.destroyed) {
                clientSocket.write(
                  'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n',
                );
                clientSocket.destroy();
              }
              return;
            }
            if (headerEnd === -1) return;

            clearUnifiedTimer();
            upSock.off('data', onData);

            const headerText = respBuf.subarray(0, headerEnd).toString('latin1');
            const firstCrLf = headerText.indexOf('\r\n');
            const statusLine =
              firstCrLf >= 0 ? headerText.slice(0, firstCrLf) : headerText;
            if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
              deniedCount += 1;
              if (!clientSocket.destroyed) {
                clientSocket.write(
                  'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n',
                );
                clientSocket.destroy();
              }
              upSock.destroy();
              return;
            }

            if (isRevokedOrClosed() || clientSocket.destroyed) {
              upSock.destroy();
              destroyAllTunnels();
              return;
            }

            established = true;
            allowedCount += 1;
            const leftover = respBuf.subarray(headerEnd + 4);
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            attachGuardedTunnel(clientSocket, upSock, head, leftover);
          };

          upSock.on('data', onData);
          upSock.on('error', () => {
            clearUnifiedTimer();
            if (!clientSocket.destroyed) {
              if (!established) {
                clientSocket.write(
                  'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n',
                );
              }
              clientSocket.destroy();
            }
          });
          clientSocket.on('error', () => {
            clearUnifiedTimer();
            if (!upSock.destroyed) upSock.destroy();
          });
          return;
        }

        // Direct validated connection directly to approved non-blocked IP
        const upstream = net.connect({
          host: safeRecord.address,
          port: 443,
          family: safeRecord.family === 6 ? 6 : 4,
        });
        trackedUpstream = upstream;
        trackSocket(upstream);
        upstream.once('close', clearUnifiedTimer);

        upstream.once('connect', () => {
          clearUnifiedTimer();
          if (timedOut || isRevokedOrClosed() || clientSocket.destroyed) {
            upstream.destroy();
            destroyAllTunnels();
            return;
          }
          established = true;
          allowedCount += 1;
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          attachGuardedTunnel(clientSocket, upstream, head);
        });

        upstream.on('error', () => {
          clearUnifiedTimer();
          if (!clientSocket.destroyed) {
            if (!established) {
              clientSocket.write(
                'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n',
              );
            }
            clientSocket.destroy();
          }
        });

        clientSocket.on('error', () => {
          clearUnifiedTimer();
          if (!upstream.destroyed) upstream.destroy();
        });
      } catch {
        clearUnifiedTimer();
        deniedCount += 1;
        if (!clientSocket.destroyed) {
          clientSocket.write(
            'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n',
          );
          clientSocket.destroy();
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const proxyUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    proxyUrl,
    client: options.client,
    destroyAllTunnels,
    revoke: destroyAllTunnels,
    close: async () => {
      destroyAllTunnels();
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
    getStats: () => ({
      allowedCount,
      deniedCount,
      activeSockets: activeSockets.size,
      closed,
    }),
  };
}
