import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  InvalidUpstreamProxyConfigError,
  isAllowedProviderConnectTarget,
  isBlockedEgressIpAddress,
  parseValidatedUpstreamProxyUrl,
  startControlledByosEgressProxy,
} from '@/delegation/common/egress-proxy';

describe('provider egress policy', () => {
  it.each([
    '0.5.0.1', '10.1.2.3', '100.64.0.1', '100.127.255.254',
    '127.1.2.3', '169.254.0.1', '172.16.0.1', '172.31.255.254',
    '192.168.0.1', '::1', 'fc00::1', 'fd00::1', 'fe80::1',
    '::ffff:127.0.0.1', '::FFFF:7F00:1', '0:0:0:0:0:ffff:a9fe:1',
    '64:ff9b:1::1', '192.0.0.1', '192.0.2.1',
    '::ffff:0:127.0.0.1', '::ffff:0:7f00:1', '0:0:0:0:ffff:0:7f00:1', '::ffff:0:1.1.1.1',
    '2002:7f00:1::', '2002:a9fe:a9fe::', '2001::1', '3fff::1', '3fff:fff:ffff::1',
  ])('blocks address %s', (address) => {
    expect(isBlockedEgressIpAddress(address)).toBe(true);
  });

  it.each([
    '100.63.255.254', '100.128.0.1', '172.15.255.254', '172.32.0.1', '2606:4700::1',
    '192.0.1.1', '192.0.3.1', '2607:f8b0:4005:80b::200e', '2a00:1450:4001::1',
    '2001:4860:4860::8888', '3fff:1000::1',
  ])(
    'accepts address %s at the IP classification layer',
    (address) => expect(isBlockedEgressIpAddress(address)).toBe(false),
  );

  it.each([
    '2130706433:443', '0177.0.0.1:443', '[::ffff:7f00:1]:443',
    'user@api.openai.com:443', 'https://api.openai.com:443', 'api.openai.com:80',
  ])('denies non-provider authority %s', (authority) => {
    expect(isAllowedProviderConnectTarget('codex', authority).allowed).toBe(false);
  });

  it.each([
    'http://2130706433:8080', 'http://0177.0.0.1:8080', 'http://@localhost:8080',
    'https:localhost:8080', 'ftp://localhost:8080', 'https://localhost:8080/?',
    'https://localhost:8080/#', 'https://localhost:8080/config/..',
    '   ', 'http://127.0.0.1:080', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://localhost:8080\n', '\rhttp://localhost:8080', '\thttp://localhost:8080',
    'http://local\thost:8080', 'http://localhost:8080\0', 'http://localhost:8080\x7f',
  ])('rejects upstream proxy URL %j before dialing', (url) => {
    expect(parseValidatedUpstreamProxyUrl(url)).toBeNull();
    expect(() => parseValidatedUpstreamProxyUrl(url, { strict: true }))
      .toThrow(InvalidUpstreamProxyConfigError);
  });

  it('rejects a trailing dot even on an explicitly approved proxy host', () => {
    const approvedHosts = new Set(['proxy.example.', 'proxy.example']);
    const url = 'https://proxy.example.:8443';
    expect(parseValidatedUpstreamProxyUrl(url, { approvedHosts })).toBeNull();
    expect(() => parseValidatedUpstreamProxyUrl(url, { approvedHosts, strict: true }))
      .toThrow(InvalidUpstreamProxyConfigError);
    expect(parseValidatedUpstreamProxyUrl('https://proxy.example:8443', { approvedHosts }))
      .toEqual({ protocol: 'https:', host: 'proxy.example', port: 8443 });
  });

  it.each([undefined, null, ''])('treats %j as unset even in strict mode', (raw) => {
    expect(parseValidatedUpstreamProxyUrl(raw, { strict: true })).toBeNull();
  });

  it.each([80, 443, 8080, 65535])('accepts canonical port %i', (port) => {
    expect(parseValidatedUpstreamProxyUrl(`http://127.0.0.1:${port}`, { strict: true })?.port)
      .toBe(port);
  });

  it('preserves HTTPS and returns a dialable IPv6 loopback host', () => {
    expect(parseValidatedUpstreamProxyUrl('https://[::1]:8443/', { strict: true }))
      .toEqual({ protocol: 'https:', host: '::1', port: 8443 });
  });

  // Keep even a failed DNS-policy check on loopback by chaining to a local 302 responder.
  async function connectViaRedirectingUpstream(address: string, family: number) {
    const upstream = http.createServer();
    const lookupFn = vi.fn(async () => [{ address, family }]);
    const upstreamRequests: { target?: string; host?: string }[] = [];
    upstream.on('connect', (req, socket) => {
      upstreamRequests.push({ target: req.url, host: req.headers.host });
      socket.end('HTTP/1.1 302 Found\r\nLocation: http://redirect.invalid/\r\n\r\n');
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');

    try {
      const proxy = await startControlledByosEgressProxy({
        client: 'codex',
        upstreamProxyUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
        lookupFn,
      });
      try {
        const request = http.request({
          host: '127.0.0.1',
          port: proxy.port,
          method: 'CONNECT',
          path: 'api.openai.com:443',
        });
        const response = once(request, 'connect');
        request.end();
        const [reply, socket] = await response;
        socket.destroy();
        expect(lookupFn.mock.calls).toEqual([['api.openai.com']]);
        expect(proxy.getStats()).toMatchObject({ allowedCount: 0, deniedCount: 1 });
        return { status: reply.statusCode, upstreamRequests };
      } finally {
        await proxy.close();
      }
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  }

  it.each(['::ffff:0:127.0.0.1', '2002:7f00:1::', '2001::1'])(
    'rejects CONNECT before contacting the upstream when DNS returns %s',
    async (address) => {
      expect(await connectViaRedirectingUpstream(address, 6))
        .toEqual({ status: 403, upstreamRequests: [] });
    },
  );

  it('denies upstream CONNECT redirects without resolving their Location', async () => {
    const { status, upstreamRequests } = await connectViaRedirectingUpstream('1.1.1.1', 4);
    expect(upstreamRequests).toEqual([{ target: '1.1.1.1:443', host: '1.1.1.1:443' }]);
    expect(status).toBe(502);
  });
});
