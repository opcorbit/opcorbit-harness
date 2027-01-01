import { lstatSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { isAbsolute } from 'node:path';

const UNIX_SOCKET_PROBE_TIMEOUT_MS = 100;

function socketInUse(socketPath: string): Error {
  return Object.assign(new Error(`listen EADDRINUSE: Unix socket ${socketPath}`), {
    code: 'EADDRINUSE',
  });
}

export async function listenOnUnixSocket(socketPath: string, listen: () => Promise<void>): Promise<void> {
  // Serialize every bind, including the missing-path case between unlink and listen.
  // SQLite coordinates worker threads and processes. The empty file stays put:
  // ownership is the OS reservation, released even on SIGKILL, never a PID or TTL.
  const { DatabaseSync } = await import('node:sqlite');
  const lockPath = (isAbsolute(socketPath) ? socketPath : `${process.cwd()}/${socketPath}`) + '.lock';
  const entry = lstatSync(lockPath, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1 || entry.size !== 0)) throw socketInUse(socketPath);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (lstatSync(lockPath + suffix, { throwIfNoEntry: false })) throw socketInUse(socketPath);
  }
  const lock = new DatabaseSync(lockPath);
  try {
    try {
      // Never leave a rollback journal beside an empty lock after a crash.
      lock.exec('PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE');
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code === 5 || code === 6) throw socketInUse(socketPath); // SQLITE_BUSY / SQLITE_LOCKED
      throw error;
    }
    const current = lstatSync(lockPath);
    if (!current.isFile() || current.nlink !== 1 || current.size !== 0 ||
        (entry && (current.dev !== entry.dev || current.ino !== entry.ino))) {
      throw socketInUse(socketPath);
    }
    await reclaimStaleUnixSocket(socketPath);
    await listen();
  } finally {
    lock.close();
  }
}

async function reclaimStaleUnixSocket(socketPath: string): Promise<void> {
  const original = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
  if (!original) return;
  if (!original.isSocket()) throw socketInUse(socketPath);

  const stale = await new Promise<boolean>((resolve) => {
    const probe = connect({ path: socketPath });
    const finish = (canReclaim: boolean) => {
      probe.destroy();
      resolve(canReclaim);
    };
    probe.once('connect', () => finish(false));
    probe.once('error', (err: NodeJS.ErrnoException) => {
      finish(err.code === 'ECONNREFUSED' || err.code === 'ENOENT');
    });
    probe.setTimeout(UNIX_SOCKET_PROBE_TIMEOUT_MS, () => finish(false));
  });

  if (stale) {
    // Recheck the directory entry in case another process replaced it during the probe.
    const current = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
    if (!current) return;
    if (
      current.isSocket() &&
      current.dev === original.dev &&
      current.ino === original.ino &&
      current.ctimeNs === original.ctimeNs
    ) {
      try {
        unlinkSync(socketPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      return;
    }
  }

  throw socketInUse(socketPath);
}
