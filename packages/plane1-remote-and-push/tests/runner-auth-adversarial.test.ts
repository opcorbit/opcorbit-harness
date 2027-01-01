import { timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { basename, dirname } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_TIMESTAMP_SKEW_MS,
  ERR_RUNNER_AUTH_INVALID_SIGNATURE,
  ERR_RUNNER_AUTH_MISSING_HEADERS,
  ERR_RUNNER_AUTH_NONCE_REPLAY,
  ERR_RUNNER_AUTH_TIMESTAMP_SKEW,
  ERR_RUNNER_COMMAND_FORBIDDEN,
  ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
  ERR_RUNNER_STALE_CONTROL_EPOCH,
  NonceReplayGuard,
  RUNNER_HEADER_KEY_ID,
  RUNNER_HEADER_NONCE,
  RUNNER_HEADER_SIGNATURE,
  RUNNER_HEADER_TIMESTAMP,
  RemoteRunnerServer,
  computeRunnerHmacSignature,
  signRunnerRequest,
  verifyRunnerRequest,
  type RunnerDispatchRequest,
} from '../src/runner/index';

vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return { ...crypto, timingSafeEqual: vi.fn(crypto.timingSafeEqual) };
});

const activeSecret = 'a'.repeat(16);
const previousSecret = 'b'.repeat(16);
const nonce = 'nonce-0000000000';
const healthPath = '/v1/runner/health';
const dispatchPath = '/v1/runner/dispatch';
const currentMs = Date.UTC(2027, 0, 1);
const skew = DEFAULT_MAX_TIMESTAMP_SKEW_MS;

function signedFixture(timestamp = String(currentMs)) {
  const message = { method: 'GET', pathWithQuery: healthPath + '?probe=1', rawBody: '' };
  const signature = computeRunnerHmacSignature({ ...message, secret: activeSecret, nonce, timestamp });
  return {
    message,
    headers: {
      [RUNNER_HEADER_TIMESTAMP]: timestamp,
      [RUNNER_HEADER_NONCE]: nonce,
      [RUNNER_HEADER_SIGNATURE]: signature,
      [RUNNER_HEADER_KEY_ID]: 'default',
    },
  };
}

describe('Runner HMAC verifier', () => {
  it.each([
    ['short digest', (hex: string) => hex.slice(2), ERR_RUNNER_AUTH_INVALID_SIGNATURE],
    ['long digest', (hex: string) => hex + '00', ERR_RUNNER_AUTH_INVALID_SIGNATURE],
    ['non-hex digit', (hex: string) => 'g' + hex.slice(1), ERR_RUNNER_AUTH_INVALID_SIGNATURE],
    ['uppercase hex', (hex: string) => hex.toUpperCase(), ERR_RUNNER_AUTH_INVALID_SIGNATURE],
    ['mixed-case hex', (hex: string) => hex.replace(/[a-f]/, (c) => c.toUpperCase()), ERR_RUNNER_AUTH_INVALID_SIGNATURE],
    ['empty signature', () => '', ERR_RUNNER_AUTH_MISSING_HEADERS],
  ] as const)('rejects %s before comparing or consuming the nonce', (_label, change, code) => {
    const { message, headers } = signedFixture();
    const changed = change(headers[RUNNER_HEADER_SIGNATURE]);
    expect(changed).not.toBe(headers[RUNNER_HEADER_SIGNATURE]);
    const replayGuard = new NonceReplayGuard();
    const compare = vi.mocked(timingSafeEqual);
    compare.mockClear();

    expect(verifyRunnerRequest({
      ...message, secret: activeSecret, nowMs: currentMs, replayGuard,
      headers: { ...headers, [RUNNER_HEADER_SIGNATURE]: changed },
    })).toMatchObject({ ok: false, code });
    expect(compare).not.toHaveBeenCalled();
    expect(replayGuard.size).toBe(0);
  });

  it.each([0, 15, 31])('compares a one-byte mismatch at digest offset %i using the real constant-time primitive', (offset) => {
    const { message, headers } = signedFixture();
    const modified = Buffer.from(headers[RUNNER_HEADER_SIGNATURE], 'hex');
    modified.writeUInt8(modified.readUInt8(offset) ^ 1, offset);
    const replayGuard = new NonceReplayGuard();
    const context = { ...message, secret: activeSecret, nowMs: currentMs, replayGuard };
    const compare = vi.mocked(timingSafeEqual);
    compare.mockClear();

    expect(verifyRunnerRequest({
      ...context, headers: { ...headers, [RUNNER_HEADER_SIGNATURE]: modified.toString('hex') },
    })).toMatchObject({ ok: false, code: ERR_RUNNER_AUTH_INVALID_SIGNATURE });
    expect(verifyRunnerRequest({ ...context, headers })).toMatchObject({ ok: true });
    expect(compare.mock.calls.map(([left, right]) => [left.byteLength, right.byteLength]))
      .toEqual([[32, 32], [32, 32]]);
    expect(compare.mock.results.map(({ value }) => value)).toEqual([false, true]);
  });

  it('requires the active key even if the older key claims the active key ID', () => {
    const { message } = signedFixture();
    const replayGuard = new NonceReplayGuard();
    const context = { ...message, nowMs: currentMs, replayGuard, secret: activeSecret };
    const signing = { ...message, timestampMs: currentMs, nonce, keyId: 'key-2' };
    expect(verifyRunnerRequest({
      ...context, headers: signRunnerRequest({ ...signing, secret: previousSecret }),
    })).toMatchObject({ ok: false, code: ERR_RUNNER_AUTH_INVALID_SIGNATURE });
    expect(verifyRunnerRequest({
      ...context, headers: signRunnerRequest({ ...signing, secret: activeSecret }),
    })).toMatchObject({ ok: true, keyId: 'key-2' });
  });

  it.each([
    ['method', { method: 'POST' }],
    ['path', { pathWithQuery: dispatchPath + '?probe=1' }],
    ['query', { pathWithQuery: healthPath + '?probe=2' }],
    ['body bytes', { rawBody: '\r\n' }],
  ] as const)('binds the signature to the %s', (_label, changed) => {
    const { message, headers } = signedFixture();
    const replayGuard = new NonceReplayGuard();
    expect(verifyRunnerRequest({
      ...message, ...changed, headers, secret: activeSecret, nowMs: currentMs, replayGuard,
    })).toMatchObject({ ok: false, code: ERR_RUNNER_AUTH_INVALID_SIGNATURE });
    expect(replayGuard.size).toBe(0);
  });

  it.each([RUNNER_HEADER_TIMESTAMP, RUNNER_HEADER_NONCE, RUNNER_HEADER_SIGNATURE, RUNNER_HEADER_KEY_ID])(
    'rejects duplicate %s across raw, normalized and comma-joined representations',
    (name) => {
      const { message, headers } = signedFixture();
      const value = headers[name];
      const replayGuard = new NonceReplayGuard();
      const context = { ...message, secret: activeSecret, nowMs: currentMs, replayGuard };
      for (const duplicate of [
        { ...headers, [name.toUpperCase()]: value },
        { ...headers, [name]: [value, value] },
        { ...headers, [name]: [value, value].join(', ') },
      ]) {
        expect(verifyRunnerRequest({ ...context, headers: duplicate }).ok).toBe(false);
        expect(replayGuard.size).toBe(0);
      }
      const uppercaseNames = Object.fromEntries(
        Object.entries(headers).map(([key, val]) => [key.toUpperCase(), val]),
      );
      expect(verifyRunnerRequest({ ...context, headers: uppercaseNames })).toMatchObject({ ok: true });
    },
  );

  it.each([
    ['nine digits', '999999999', 999_999_999, false],
    ['ten-digit epoch milliseconds', '1000000000', 1_000_000_000, true],
    ['thirteen-digit epoch milliseconds', '1000000000000', 1_000_000_000_000, true],
    ['epoch seconds on a millisecond clock', String(currentMs / 1_000), currentMs, false],
    ['decimal text', String(currentMs) + '.0', currentMs, false],
    ['scientific notation', currentMs.toExponential(), currentMs, false],
    ['negative timestamp', '-' + currentMs, currentMs, false],
    ['lower edge inclusive', String(currentMs - skew), currentMs, true],
    ['one millisecond too old', String(currentMs - skew - 1), currentMs, false],
    ['upper edge inclusive', String(currentMs + skew), currentMs, true],
    ['one millisecond too far in the future', String(currentMs + skew + 1), currentMs, false],
  ] as const)('handles timestamp boundary %s', (_label, timestamp, nowMs, accepted) => {
    const { message, headers } = signedFixture(timestamp);
    const replayGuard = new NonceReplayGuard();
    const result = verifyRunnerRequest({ ...message, headers, nowMs, replayGuard, secret: activeSecret });
    expect(result).toMatchObject(accepted
      ? { ok: true, timestampMs: Number(timestamp) }
      : { ok: false, code: ERR_RUNNER_AUTH_TIMESTAMP_SKEW });
    expect(replayGuard.size).toBe(Number(accepted));
  });

  it.each([0, 400])('keeps a nonce for the full acceptance window at +%i days', (days) => {
    const issuedAt = currentMs + days * 86_400_000;
    const { message, headers } = signedFixture(String(issuedAt));
    const replayGuard = new NonceReplayGuard({ ttlMs: 1_000 });
    const verifyAt = (nowMs: number) =>
      verifyRunnerRequest({ ...message, headers, nowMs, replayGuard, secret: activeSecret });
    expect(verifyAt(issuedAt - skew)).toMatchObject({ ok: true });
    expect(verifyAt(issuedAt + skew)).toMatchObject({ ok: false, code: ERR_RUNNER_AUTH_NONCE_REPLAY });
    expect(verifyAt(issuedAt + skew + 1)).toMatchObject({ ok: false, code: ERR_RUNNER_AUTH_TIMESTAMP_SKEW });
    replayGuard.prune(issuedAt + skew + 1);
    expect(replayGuard.size).toBe(0);
  });

  it('preserves reservations under capacity pressure and admits fresh nonces after expiry', () => {
    const guard = new NonceReplayGuard({ maxEntries: 100, ttlMs: 1_000 });
    for (let i = 0; i < 100; i++) {
      expect(guard.consume('nonce-' + i, currentMs)).toBe(true);
    }
    expect(guard.consume('extra', currentMs)).toBe(false);
    expect(guard.consume('nonce-0', currentMs)).toBe(false);
    expect(guard.size).toBe(100);
    expect(guard.consume('extra', currentMs + 1_000)).toBe(true);
    expect(guard.size).toBe(1);
  });
});

describe('Runner loopback authentication and one-way admission', () => {
  const now = Date.now();
  const server = new RemoteRunnerServer({
    nodeId: 'runner-1', host: '127.0.0.1', port: 0, sharedSecret: activeSecret,
    allowedCommands: [process.execPath], now: () => now,
  });
  let port: number;
  beforeAll(async () => { ({ port } = await server.start()); });
  afterAll(() => server.close());

  function send(method: string, path: string, rawBody: string, auth: string[]) {
    const headers = ['Host', '127.0.0.1', 'Content-Length', String(Buffer.byteLength(rawBody)), ...auth];
    return new Promise<{ status: number | undefined; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch (error) {
            reject(error);
          }
        });
      });
      req.on('error', reject);
      req.setTimeout(3_000, () => req.destroy(new Error('Runner loopback request timed out')));
      req.end(rawBody);
    });
  }

  function sign(method: string, pathWithQuery: string, rawBody = '') {
    return signRunnerRequest({ method, pathWithQuery, rawBody, timestampMs: now, secret: activeSecret });
  }

  function dispatch(body: RunnerDispatchRequest) {
    const raw = JSON.stringify(body);
    return send('POST', dispatchPath, raw, Object.entries(sign('POST', dispatchPath, raw)).flat());
  }

  it.each([RUNNER_HEADER_TIMESTAMP, RUNNER_HEADER_NONCE, RUNNER_HEADER_SIGNATURE, RUNNER_HEADER_KEY_ID])(
    'rejects a differently cased duplicate %s on the wire and accepts one field',
    async (name) => {
      const signed = sign('GET', healthPath);
      const fields = Object.entries(signed).map(([key, value]) => [key.toUpperCase(), value]).flat();
      const ambiguous = await send('GET', healthPath, '', [...fields, name, signed[name]!]);
      expect(ambiguous.status).toBe(401);
      const legitimate = await send('GET', healthPath, '', fields);
      expect(legitimate).toMatchObject({ status: 200, body: { serverTime: new Date(now).toISOString() } });
    },
  );

  it('admits one signed dispatch under concurrent and serial nonce and dispatch ID replays', async () => {
    const task = { dispatchId: 'request-0001', command: process.execPath, args: ['-e', '0'], controlEpoch: 1 };
    const raw = JSON.stringify(task);
    const headers = Object.entries(sign('POST', dispatchPath, raw)).flat();
    const submit = () => send('POST', dispatchPath, raw, headers);
    const replies = await Promise.all(Array.from({ length: 16 }, submit));
    const admitted = replies.filter(({ status }) => status === 201);
    expect(admitted).toHaveLength(1);
    expect(admitted[0]?.body).toMatchObject({ ok: true, dispatchId: task.dispatchId });
    for (const reply of [...replies.filter(({ status }) => status !== 201), await submit()]) {
      expect(reply).toMatchObject({ status: 401, body: { code: ERR_RUNNER_AUTH_NONCE_REPLAY } });
    }

    for (const reply of [...await Promise.all(Array.from({ length: 4 }, () => dispatch(task))), await dispatch(task)]) {
      expect(reply).toMatchObject({
        status: 409, body: { code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH },
      });
    }
  });

  it('rejects unauthorized command forms, Plane 2 and stale control before reserving an ID', async () => {
    const task = { dispatchId: 'request-0002', command: process.execPath, args: ['-e', '0'], controlEpoch: 2 };
    for (const command of [basename(process.execPath), dirname(process.execPath)]) {
      expect(await dispatch({ ...task, command })).toMatchObject({
        status: 403, body: { code: ERR_RUNNER_COMMAND_FORBIDDEN },
      });
    }
    expect(await dispatch({ ...task, plane: 'plane2' })).toMatchObject({
      status: 403, body: { code: ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN },
    });
    const revocation = JSON.stringify({ controlEpoch: 2 });
    const path = '/v1/runner/revoke';
    expect(await send('POST', path, revocation, Object.entries(sign('POST', path, revocation)).flat()))
      .toMatchObject({ status: 200, body: { minControlEpoch: 2 } });
    expect(await dispatch({ ...task, controlEpoch: 1 })).toMatchObject({
      status: 409, body: { code: ERR_RUNNER_STALE_CONTROL_EPOCH },
    });
    expect(await dispatch(task)).toMatchObject({ status: 201, body: { dispatchId: task.dispatchId } });
  });
});
