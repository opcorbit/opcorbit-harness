import { execFile } from 'node:child_process';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { pgAcquireIdempotencyAdvisoryLock } from '@/storage';

const execFileAsync = promisify(execFile);

/**
 * Minimal real PostgreSQL v3 wire-protocol Duplex server for deterministic
 * driver-level testing of `pg@8` + `pg-pool@3` checked-out socket drops (Codex R7-1).
 */
function createFakePgWireStream(options: {
  acquiredValue?: 't' | 'f';
  onStreamCreated?: (stream: Duplex) => void;
}): Duplex {
  let startupDone = false;
  let recvBuf = Buffer.alloc(0);

  const buildMsg = (tag: string, body: Buffer): Buffer => {
    const out = Buffer.alloc(1 + 4 + body.length);
    out.write(tag, 0, 'ascii');
    out.writeInt32BE(4 + body.length, 1);
    body.copy(out, 5);
    return out;
  };

  const readyForQuery = (): Buffer => buildMsg('Z', Buffer.from('I', 'ascii'));

  const buildSingleBoolRowResponse = (colName: string, val: 't' | 'f'): Buffer => {
    const nameBuf = Buffer.from(`${colName}\0`, 'utf8');
    const rowDescBody = Buffer.alloc(2 + nameBuf.length + 18);
    rowDescBody.writeInt16BE(1, 0);
    nameBuf.copy(rowDescBody, 2);
    const metaOff = 2 + nameBuf.length;
    rowDescBody.writeInt32BE(0, metaOff); // table oid
    rowDescBody.writeInt16BE(0, metaOff + 4); // attr num
    rowDescBody.writeInt32BE(16, metaOff + 6); // bool oid (16)
    rowDescBody.writeInt16BE(1, metaOff + 10); // typelen
    rowDescBody.writeInt32BE(-1, metaOff + 12); // typemod
    rowDescBody.writeInt16BE(0, metaOff + 16); // text format
    const rowDesc = buildMsg('T', rowDescBody);

    const valBuf = Buffer.from(val, 'ascii');
    const dataRowBody = Buffer.alloc(2 + 4 + valBuf.length);
    dataRowBody.writeInt16BE(1, 0);
    dataRowBody.writeInt32BE(valBuf.length, 2);
    valBuf.copy(dataRowBody, 6);
    const dataRow = buildMsg('D', dataRowBody);

    const cmdComplete = buildMsg('C', Buffer.from('SELECT 1\0', 'utf8'));
    return Buffer.concat([rowDesc, dataRow, cmdComplete, readyForQuery()]);
  };

  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (!startupDone) {
        if (recvBuf.length >= 4) {
          const msgLen = recvBuf.readInt32BE(0);
          if (recvBuf.length >= msgLen) {
            recvBuf = recvBuf.subarray(msgLen);
            startupDone = true;
            // AuthenticationOk (R, len=8, code=0) + ReadyForQuery (Z, I)
            const authOkBody = Buffer.alloc(4);
            authOkBody.writeInt32BE(0, 0);
            this.push(Buffer.concat([buildMsg('R', authOkBody), readyForQuery()]));
          }
        }
        callback();
        return;
      }

      // Parse extended-query protocol messages (Parse 'P', Bind 'B', Describe 'D', Execute 'E', Sync 'S') or SimpleQuery 'Q'
      while (recvBuf.length >= 5) {
        const tag = String.fromCharCode(recvBuf[0]!);
        const len = recvBuf.readInt32BE(1);
        if (recvBuf.length < 1 + len) break;
        const payload = recvBuf.subarray(5, 1 + len);
        recvBuf = recvBuf.subarray(1 + len);

        if (tag === 'Q') {
          this.push(
            buildSingleBoolRowResponse('acquired', options.acquiredValue ?? 't'),
          );
        } else if (tag === 'P') {
          // ParseComplete ('1')
          this.push(buildMsg('1', Buffer.alloc(0)));
        } else if (tag === 'B') {
          // BindComplete ('2')
          this.push(buildMsg('2', Buffer.alloc(0)));
        } else if (tag === 'D') {
          // RowDescription emitted at Execute for simplicity; no-op here
          void payload;
        } else if (tag === 'E') {
          const nameBuf = Buffer.from('acquired\0', 'utf8');
          const rowDescBody = Buffer.alloc(2 + nameBuf.length + 18);
          rowDescBody.writeInt16BE(1, 0);
          nameBuf.copy(rowDescBody, 2);
          const metaOff = 2 + nameBuf.length;
          rowDescBody.writeInt32BE(0, metaOff);
          rowDescBody.writeInt16BE(0, metaOff + 4);
          rowDescBody.writeInt32BE(16, metaOff + 6);
          rowDescBody.writeInt16BE(1, metaOff + 10);
          rowDescBody.writeInt32BE(-1, metaOff + 12);
          rowDescBody.writeInt16BE(0, metaOff + 16);
          const valBuf = Buffer.from(options.acquiredValue ?? 't', 'ascii');
          const dataRowBody = Buffer.alloc(2 + 4 + valBuf.length);
          dataRowBody.writeInt16BE(1, 0);
          dataRowBody.writeInt32BE(valBuf.length, 2);
          valBuf.copy(dataRowBody, 6);
          this.push(
            Buffer.concat([
              buildMsg('T', rowDescBody),
              buildMsg('D', dataRowBody),
              buildMsg('C', Buffer.from('SELECT 1\0', 'utf8')),
            ]),
          );
        } else if (tag === 'S') {
          this.push(readyForQuery());
        } else if (tag === 'X') {
          this.push(null);
        }
      }
      callback();
    },
  });

  // `pg`'s Connection calls `setNoDelay(true)` + `connect(port, host)` and listens
  // for `'connect'` on custom Duplex streams.
  const socketLike = stream as unknown as {
    setNoDelay: () => Duplex;
    setKeepAlive: () => Duplex;
    ref: () => Duplex;
    unref: () => Duplex;
    connect: () => Duplex;
  };
  socketLike.setNoDelay = () => stream;
  socketLike.setKeepAlive = () => stream;
  socketLike.ref = () => stream;
  socketLike.unref = () => stream;
  socketLike.connect = () => {
    queueMicrotask(() => stream.emit('connect'));
    return stream;
  };

  options.onStreamCreated?.(stream);
  return stream;
}

describe('Codex R7-1: pgAcquireIdempotencyAdvisoryLock checked-out client error/end handling', () => {
  it('handles abrupt Duplex socket error/drop on checked-out lockClient with ZERO unhandled error events and flips isHeld() to false', async () => {
    const unhandledErrors: unknown[] = [];
    const onUncaught = (err: unknown) => {
      unhandledErrors.push(err);
    };
    process.on('uncaughtException', onUncaught);

    let activeStream: Duplex | null = null;
    const pool = new Pool({
      user: 'test',
      database: 'test',
      max: 2,
      stream: () =>
        createFakePgWireStream({
          acquiredValue: 't',
          onStreamCreated: (s) => {
            activeStream = s;
          },
        }),
    });

    try {
      const lock = await pgAcquireIdempotencyAdvisoryLock(pool, {
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        scope: 'POST:/api/v1/conversations/conv_r7/messages',
        idempotencyKey: 'idem_r7_socket_drop',
      });
      expect(lock.acquired).toBe(true);
      if (!lock.acquired) return;
      expect(lock.isHeld()).toBe(true);
      expect(activeStream).not.toBeNull();

      // Simulate abrupt TCP ECONNRESET on the checked-out pg.Client while held!
      activeStream!.destroy(
        Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      );
      await new Promise((r) => setTimeout(r, 20));

      // ZERO unhandled 'error' event emitted, and isHeld() immediately reports false!
      expect(unhandledErrors).toHaveLength(0);
      expect(lock.isHeld()).toBe(false);

      // Idempotent release destroys broken client cleanly with ZERO unhandled errors
      await lock.release();
      await lock.release();
      expect(unhandledErrors).toHaveLength(0);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      await pool.end().catch(() => {});
    }
  });

  it('detaches error/end listeners cleanly across repeated healthy acquire/release cycles (zero listener leak)', async () => {
    const pool = new Pool({
      user: 'test',
      database: 'test',
      max: 1,
      stream: () => createFakePgWireStream({ acquiredValue: 't' }),
    });
    try {
      let firstClient: unknown = null;
      let errCountFirst = 0;
      let endCountFirst = 0;
      for (let i = 0; i < 6; i += 1) {
        const lock = await pgAcquireIdempotencyAdvisoryLock(pool, {
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          scope: 'POST:/api/v1/conversations/conv_r7/messages',
          idempotencyKey: `idem_r7_reuse_${i}`,
        });
        expect(lock.acquired).toBe(true);
        if (!lock.acquired) return;
        if (i === 0) {
          firstClient = lock.client;
          errCountFirst = lock.client.listenerCount('error');
          endCountFirst = lock.client.listenerCount('end');
        } else {
          // Same pooled client reused with ZERO growing listeners!
          expect(lock.client).toBe(firstClient);
          expect(lock.client.listenerCount('error')).toBe(errCountFirst);
          expect(lock.client.listenerCount('end')).toBe(endCountFirst);
        }
        await lock.release();
        expect(lock.isHeld()).toBe(false);
      }
    } finally {
      await pool.end().catch(() => {});
    }
  });

  it('R7-1b: bare Node child process (ZERO uncaughtException handler) survives same-tick ReadyForQuery(I) + destroy/FATAL 57P01 on checkout with exit code 0 and 0 leaked clients', async () => {
    const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
    const script = `
      import { Duplex } from 'node:stream';
      import { Pool } from 'pg';
      import { pgAcquireIdempotencyAdvisoryLock } from './src/storage/core-state-pg';

      function buildMsg(tag: string, body: Buffer): Buffer {
        const out = Buffer.alloc(1 + 4 + body.length);
        out.write(tag, 0, 'ascii');
        out.writeInt32BE(4 + body.length, 1);
        body.copy(out, 5);
        return out;
      }

      function runCase(mode: 'econnreset' | 'fatal_57p01'): Promise<void> {
        return new Promise<void>(async (resolve, reject) => {
          const pool = new Pool({
            user: 'test',
            database: 'test',
            max: 1,
            stream: () => {
              let startupDone = false;
              let recvBuf = Buffer.alloc(0);
              const stream = new Duplex({
                read() {},
                write(chunk: Buffer, _enc, cb) {
                  recvBuf = Buffer.concat([recvBuf, chunk]);
                  if (!startupDone && recvBuf.length >= 4) {
                    const msgLen = recvBuf.readInt32BE(0);
                    if (recvBuf.length >= msgLen) {
                      recvBuf = recvBuf.subarray(msgLen);
                      startupDone = true;
                      const authOk = Buffer.alloc(4);
                      authOk.writeInt32BE(0, 0);
                      const backendKey = Buffer.alloc(8);
                      backendKey.writeInt32BE(4242, 0);
                      backendKey.writeInt32BE(99, 4);
                      const rfq = buildMsg('Z', Buffer.from('I', 'ascii'));
                      const handshake = Buffer.concat([
                        buildMsg('R', authOk),
                        buildMsg('K', backendKey),
                        rfq,
                      ]);
                      // SAME-TICK delivery: ReadyForQuery(I) triggers pg-pool checkout,
                      // followed SYNCHRONOUSLY in the exact same setImmediate tick by socket drop / FATAL 57P01!
                      setImmediate(() => {
                        this.push(handshake);
                        if (mode === 'fatal_57p01') {
                          const errFields = Buffer.from(
                            'SFATAL\\0C57P01\\0Mterminating connection due to administrator command\\0\\0',
                            'utf8',
                          );
                          this.push(buildMsg('E', errFields));
                          this.destroy();
                        } else {
                          this.destroy(
                            Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
                          );
                        }
                      });
                    }
                  }
                  cb();
                },
              });
              const s = stream as unknown as Record<string, unknown>;
              s.setNoDelay = () => stream;
              s.setKeepAlive = () => stream;
              s.ref = () => stream;
              s.unref = () => stream;
              s.connect = () => {
                queueMicrotask(() => stream.emit('connect'));
                return stream;
              };
              return stream;
            },
          });

          try {
            let rejected = false;
            try {
              await pgAcquireIdempotencyAdvisoryLock(pool, {
                tenantId: 'tenant_synth_001',
                actorId: 'approver_a',
                scope: 'POST:/api/v1/conversations/conv_r7_1b/messages',
                idempotencyKey: 'idem_r7_1b_' + mode,
              });
            } catch {
              rejected = true;
            }
            if (!rejected) {
              throw new Error('Expected pgAcquireIdempotencyAdvisoryLock to reject for ' + mode);
            }
            await new Promise((r) => setTimeout(r, 25));
            if (pool.totalCount !== 0 || pool.idleCount !== 0 || pool.waitingCount !== 0) {
              throw new Error(
                'Leaked pool client in ' + mode + ': total=' + pool.totalCount + ' idle=' + pool.idleCount,
              );
            }
            await pool.end();
            resolve();
          } catch (e) {
            await pool.end().catch(() => {});
            reject(e);
          }
        });
      }

      (async () => {
        await runCase('econnreset');
        await runCase('fatal_57p01');
        console.log('R7_1B_BARE_CHILD_OK');
      })().catch((e) => {
        console.error(e);
        process.exit(1);
      });
    `;

    const { stdout } = await execFileAsync(tsxBin, ['-e', script], {
      cwd: process.cwd(),
      timeout: 15_000,
    });
    expect(stdout).toContain('R7_1B_BARE_CHILD_OK');
  }, 20_000);

  it('R8-2: destroys client via done(true) when transaction status is non-idle (T/E) instead of returning in-transaction client to lockPool', async () => {
    const pool = new Pool({
      user: 'test',
      database: 'test',
      max: 1,
      stream: () => createFakePgWireStream({ acquiredValue: 't' }),
    });
    try {
      const lock = await pgAcquireIdempotencyAdvisoryLock(pool, {
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        scope: 'POST:/api/v1/conversations/conv_r8_2/messages',
        idempotencyKey: 'idem_r8_2_tx_status',
      });
      expect(lock.acquired).toBe(true);
      if (!lock.acquired) return;

      // Simulate BEGIN query_timeout leaving client in 'T' (in-transaction) state even after unlock query!
      const origQuery = lock.client.query.bind(lock.client);
      lock.client.query = (async (...args: unknown[]) => {
        const res = await (origQuery as (...a: unknown[]) => Promise<unknown>)(
          ...args,
        );
        (lock.client as unknown as { _txStatus: string })._txStatus = 'T';
        return res;
      }) as typeof lock.client.query;

      await lock.release();
      expect(lock.isHeld()).toBe(false);
      // Client MUST have been destroyed via done(true), NOT returned idle to lockPool!
      expect(pool.idleCount).toBe(0);
      expect(pool.totalCount).toBe(0);
    } finally {
      await pool.end().catch(() => {});
    }
  });
});
