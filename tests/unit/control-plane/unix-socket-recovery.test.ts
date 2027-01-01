import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fetchControlHealth, startControlPlane, type ControlPlaneHandle } from '@/control-plane';

describe.skipIf(process.platform === 'win32')('Unix control socket recovery', () => {
  it('reclaims a socket left by a process killed without shutdown', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'c01-crash-'));
    const socketPath = join(directory, 'ctl.sock');
    const child = spawn(process.execPath, ['-e', `
      require('node:net').createServer().listen(process.argv[1], () => process.send('listening'));
    `, socketPath], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(child, 'exit');
    let recovered: ControlPlaneHandle | undefined;

    try {
      const [message] = await Promise.race([once(child, 'message'), exited]);
      expect(message).toBe('listening');
      child.kill('SIGKILL');
      expect(await exited).toEqual([null, 'SIGKILL']);
      expect((await lstat(socketPath)).isSocket()).toBe(true);

      recovered = await startControlPlane({ socketPath, registerAsActive: false });
      expect(await fetchControlHealth({ socketPath })).toMatchObject({
        ok: true, threadId: recovered.threadId,
      });
    } finally {
      child.kill('SIGKILL');
      await exited;
      await recovered?.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps exactly one healthy listener when two workers reclaim after a lock holder dies', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'c01-race-'));
    const socketPath = join(directory, 'ctl.sock');
    const options = { socketPath, registerAsActive: false };
    const child = spawn(process.execPath, ['-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1] + '.lock');
      db.exec('PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE');
      process.once('message', () => {
        require('node:net').createServer().listen(process.argv[1], () => process.send('listening'));
      });
      process.send('locked');
    `, socketPath], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(child, 'exit');
    const listeners: ControlPlaneHandle[] = [];
    try {
      expect((await Promise.race([once(child, 'message'), exited]))[0]).toBe('locked');
      // Stop in the reclaim-to-listen gap with no directory entry to probe.
      await expect(startControlPlane(options).then((handle) => listeners.push(handle)))
        .rejects.toMatchObject({ code: 'EADDRINUSE' });
      child.send('bind');
      expect((await Promise.race([once(child, 'message'), exited]))[0]).toBe('listening');
      child.kill('SIGKILL');
      expect(await exited).toEqual([null, 'SIGKILL']);
      expect((await lstat(socketPath)).isSocket()).toBe(true);
      const attempts = await Promise.allSettled([startControlPlane(options), startControlPlane(options)]);
      for (const result of attempts) {
        if (result.status === 'fulfilled') listeners.push(result.value);
      }
      expect(listeners).toHaveLength(1);
      expect(attempts.filter((result) => result.status === 'rejected')).toMatchObject([
        { reason: { code: 'EADDRINUSE' } },
      ]);
      expect((await lstat(socketPath)).isSocket()).toBe(true);
      expect(await fetchControlHealth({ socketPath })).toMatchObject({ ok: true, threadId: listeners[0]!.threadId });
    } finally {
      child.kill('SIGKILL');
      await exited;
      await Promise.all(listeners.map((handle) => handle.stop()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a symlink at the socket lock path without opening its target', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'c01-lock-'));
    const socketPath = join(directory, 'ctl.sock');
    const target = join(directory, 'other');
    await writeFile(target, 'untouched');
    await symlink(target, socketPath + '.lock');
    let contender: ControlPlaneHandle | undefined;
    try {
      const attempt = startControlPlane({ socketPath, registerAsActive: false }).then((handle) => (contender = handle));
      await expect(attempt).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect((await lstat(socketPath + '.lock')).isSymbolicLink()).toBe(true);
      expect(await readFile(target, 'utf8')).toBe('untouched');
    } finally {
      await contender?.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('leaves a symlink and its target intact when binding is refused', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'c01-link-'));
    const socketPath = join(directory, 'ctl.sock');
    const targetPath = join(directory, 'sentinel');
    await writeFile(targetPath, 'untouched');
    await symlink(targetPath, socketPath);
    let contender: ControlPlaneHandle | undefined;
    try {
      const attempt = startControlPlane({ socketPath, registerAsActive: false }).then((handle) => {
        contender = handle;
        return handle;
      });
      await expect(attempt).rejects.toThrow('EADDRINUSE');
      expect((await lstat(socketPath)).isSymbolicLink()).toBe(true);
      expect(await readFile(targetPath, 'utf8')).toBe('untouched');
    } finally {
      await contender?.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
