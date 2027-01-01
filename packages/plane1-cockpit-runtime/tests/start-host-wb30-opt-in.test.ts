import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { Plane1RuntimeServer } from '../src/server.ts';

const flag = 'OPCORBIT_WB30_ENABLE_LIVE_BYOS';

it('E02 passes only a strict legacy opt-in at the actual constructor', () => {
  const file = ts.createSourceFile('host.ts', readFileSync(new URL('../scripts/start-host.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true);
  for (const name of ['startLegacyHost', 'launchIp01Host']) {
    const fn = file.statements.filter(ts.isFunctionDeclaration).find(f => f.name?.text === name)!;
    const calls: ts.NewExpression[] = [];
    function visit(node: ts.Node) {
      if (ts.isNewExpression(node) && node.expression.getText() === 'Plane1RuntimeServer') calls.push(node);
      ts.forEachChild(node, visit);
    }
    visit(fn);
    expect(calls).toHaveLength(1);
    const options = calls[0]!.arguments![0] as ts.ObjectLiteralExpression;
    const keys = options.properties.filter(p => p.name?.getText() === 'wb30EnableLiveByos');
    if (name === 'launchIp01Host') {
      expect(keys).toHaveLength(0);
      expect(fn.getText()).not.toContain(flag);
    } else {
      expect(keys.map(k => k.getText())).toEqual(["wb30EnableLiveByos: process.env." + flag + " === '1'"]);
    }
  }
});

it.each(['IP01_CHANNELS', 'IP01_ROOT', ''])('E02 isolates inherited host selection %s', key => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('IP01_')));
  const probe = `
    import { isIp01HostRequested } from './src/ip01-isolation.ts';
    import { Plane1RuntimeServer } from './src/server.ts';
    import assert from 'node:assert/strict';
    assert.equal(isIp01HostRequested(process.env), ${Boolean(key)});
    if (isIp01HostRequested(process.env))
      assert.throws(() => new Plane1RuntimeServer({ quotaCollectors: [] }), /ERR_IP01_LIVE_BYOS_FORBIDDEN/);
  `;
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe], {
    env: { ...env, [flag]: '1', ...(key && { [key]: 'fixture' }) },
  });
});

it('E02 health requires both switches and excludes formal execution, without starting a CLI', async () => {
  try {
    for (const value of [undefined, '0', 'true', '1']) for (const enableWb30 of [false, true]) {
      vi.stubEnv(flag, value);
      for (const formal of [false, true]) {
        const dataDir = mkdtempSync(join(tmpdir(), 'opt-in-'));
        const server = new Plane1RuntimeServer({ dataDir, enableWb30, port: 0, quotaCollectors: [],
          serveHostApp: false, ...(formal && { executionMode: 'byok' as const }) });
        try {
          const { url } = await server.start();
          const response = await fetch(url + '/api/plane1/health', { headers: { 'x-opcorbit-session-token': server.sessionToken } });
          expect(await response.json()).toMatchObject({ wb30Enabled: enableWb30,
            wb30LiveByosEnabled: enableWb30 && !formal && value === '1' });
        } finally {
          await server.stop();
          rmSync(dataDir, { recursive: true, force: true });
        }
      }
    }
  } finally { vi.unstubAllEnvs(); }
}, 30_000);
