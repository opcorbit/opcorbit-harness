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
